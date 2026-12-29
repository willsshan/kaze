// 会话、消息、用量的持久化。会话带 agent_id：属于哪个 Agent（见 agent/agents.ts）。
import { METRICS_MIGRATION, METRIC_FIELDS, type BehaviorDay, type TurnMetrics } from './agent/metrics.ts';
import { randomUUID } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { openDb, tx, type DB } from './sqlite.ts';
import { indexText } from './search/cjk.ts';
import { searchChats, type ChatSearchOptions } from './search/chats.ts';
import { stripTaskPrefix, stripTime } from './agent/prompt.ts';
import { SCHEDULE_GRANTS_MIGRATION, SCHEDULE_MIGRATION } from './schedule/schedule.ts';
import { AGENT_SKILLS_MIGRATION, AGENTS_MIGRATION } from './agent/agents.ts';
import { GROUPS_MIGRATION, GROUPS_V2_MIGRATION } from './group/groups.ts';
import { SERVER_KEY_MIGRATION, SERVERS_MIGRATION } from './ssh/servers.ts';
import { VISION_MIGRATION } from './vision/vision.ts';
import { DATABASES_MIGRATION } from './databases/databases.ts';

export type Session = {
  id: string; agentId: string; title: string; createdAt: number; updatedAt: number;
  /** 「服务商/模型」，null 表示用默认主模型 */
  model: string | null;
  thinking: string | null;
  /** 绑定的工作文件夹（绝对路径），null 是普通对话 */
  workspace: string | null;
  /** 审批方式，null 表示用设置里的默认 */
  approval: string | null;
  /** 群聊里某个成员背后的对话：属于哪个群聊话题（界面上不单独显示）；普通对话和群聊话题是 null */
  parentId: string | null;
  /** 连着哪台服务器（服务器 id），null 是普通对话 */
  server: string | null;
  /** 这个对话单独改过的服务器权限（read / ask / auto），null 跟着服务器的设置 */
  serverPerm: string | null;
  /** 连着哪个数据库（数据库 id），null 是普通对话（普通对话也能查用户加的所有数据库） */
  db: string | null;
  /** 这个对话单独改过的数据库权限，null 跟着数据库的设置 */
  dbPerm: string | null;
  /** 不带记忆的对话：不读常驻记忆和以前的对话，也不写记忆、不复盘；Agent 翻以前的对话时也翻不到它 */
  memoryOff: boolean;
  /** 单聊交互模式：chat=正常执行模式，plan=只读规划模式（先对齐方案再动手） */
  interactionMode: 'chat' | 'plan';
  /** 独立 Git Worktree 会话所属的主项目目录（用于侧边栏归组与共享项目记忆）；普通会话为 null */
  worktreeParent: string | null;
  /** 独立 Git Worktree 会话创建时绑定的分支名；普通会话为 null */
  worktreeBranch: string | null;
};

/** 群聊话题里的一条：用户的话、成员的发言，以及「由谁回答」「没有补充」「接力到上限」「任务单」「独立验收」这类卡片 */
export type GroupMessageKind = 'user' | 'agent' | 'route' | 'pass' | 'cap' | 'notice' | 'plan' | 'review';
export type GroupMessage = { seq: number; speaker: string; kind: GroupMessageKind; text: string; meta: Record<string, unknown>; createdAt: number };

export type UsageRecord = {
  sessionId: string | null;
  purpose: 'chat' | 'title' | 'review' | 'rollover' | 'compact' | 'cron' | 'test' | 'onboarding' | 'note' | 'approve' | 'route' | 'project-route' | 'vision' | 'subagent' | 'commit-message' | 'suggest';
  logicalModel: string;
  provider: string;
  model: string;
  input: number; // 未命中缓存的输入
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  costUsd: number;
};

const MIGRATIONS = [
  `CREATE TABLE sessions (
     id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE messages (
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL, role TEXT NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL,
     PRIMARY KEY (session_id, seq));
   CREATE TABLE usage (
     id INTEGER PRIMARY KEY, session_id TEXT, purpose TEXT NOT NULL, logical_model TEXT NOT NULL,
     provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL,
     cache_write INTEGER NOT NULL, output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
     cost_usd REAL NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX usage_created ON usage(created_at);`,
  // M2：写入日志。改前改后的内容按哈希存在 blobs/ 目录，表里只记哈希
  `CREATE TABLE write_journal (
     id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, root TEXT NOT NULL, path TEXT NOT NULL,
     before_hash TEXT, after_hash TEXT, summary TEXT NOT NULL, reason TEXT NOT NULL,
     actor TEXT NOT NULL, session_id TEXT, tool TEXT, reverted_by INTEGER);
   CREATE INDEX write_journal_created ON write_journal(created_at);`,
  // M3：会话开始时冻结的常驻记忆快照；复盘进度；历史对话全文索引；后台任务的小状态
  `ALTER TABLE sessions ADD COLUMN snapshot TEXT;
   ALTER TABLE sessions ADD COLUMN snapshot_day TEXT;
   ALTER TABLE sessions ADD COLUMN reviewed_upto INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE message_index (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE INDEX message_index_session ON message_index(session_id);
   CREATE VIRTUAL TABLE message_fts USING fts5(body, content='', contentless_delete=1);
   CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // 每个会话可以单独选模型和思考强度（null 表示用默认）
  `ALTER TABLE sessions ADD COLUMN model TEXT;
   ALTER TABLE sessions ADD COLUMN thinking TEXT;`,
  // 长对话压缩：compact_upto 是第一条保留原文的消息序号，之前的都由摘要代替
  `ALTER TABLE sessions ADD COLUMN compact_upto INTEGER;
   ALTER TABLE sessions ADD COLUMN compact_summary TEXT;`,
  // 提醒和定时任务
  SCHEDULE_MIGRATION,
  // 全局搜索：清空历史对话索引，打开时重建（去掉定时任务的开场说明）
  `DELETE FROM message_index;
   INSERT INTO message_fts (message_fts) VALUES ('delete-all');`,
  // 在文件夹里干活：会话绑定的工作文件夹、审批方式（null 用默认）；Kaze 改过的文件，改前改后都存下来，可以撤销
  `ALTER TABLE sessions ADD COLUMN workspace TEXT;
   ALTER TABLE sessions ADD COLUMN approval TEXT;
   CREATE TABLE workspace_changes (
     id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, root TEXT NOT NULL, path TEXT NOT NULL,
     before TEXT, after TEXT NOT NULL, created_at INTEGER NOT NULL, reverted_at INTEGER);
   CREATE INDEX workspace_changes_session ON workspace_changes(session_id);`,
  // 多个 Agent：名单；定时任务属于哪个 Agent
  AGENTS_MIGRATION,
  // 群聊：群、话题里的发言、每个成员背后的对话；Agent 的职位
  GROUPS_MIGRATION,
  // 连服务器：服务器名单、操作记录；对话连着哪台服务器、这个对话单独设的权限
  SERVERS_MIGRATION,
  // 看图：替看不了图的模型看过的图片，按内容记下转述
  VISION_MIGRATION,
  // 不带记忆的对话
  `ALTER TABLE sessions ADD COLUMN memory_off INTEGER NOT NULL DEFAULT 0;`,
  // 服务器指定密钥文件登录
  SERVER_KEY_MIGRATION,
  // 定时任务的授权单
  SCHEDULE_GRANTS_MIGRATION,
  // 数据库
  DATABASES_MIGRATION,
  // 对话连着哪个数据库、这个对话单独设的数据库权限
  `ALTER TABLE sessions ADD COLUMN db TEXT;
   ALTER TABLE sessions ADD COLUMN db_perm TEXT;`,
  // 群聊第二版：组长拆任务与独立验收人
  GROUPS_V2_MIGRATION,
  // 每个 Agent 的专属附带技能清单
  AGENT_SKILLS_MIGRATION,
  // 单聊交互模式（chat / plan）
  `ALTER TABLE sessions ADD COLUMN interaction_mode TEXT;`,
  // 独立 Git Worktree 会话归属的主项目路径与分支名
  `ALTER TABLE sessions ADD COLUMN worktree_parent TEXT;
   ALTER TABLE sessions ADD COLUMN worktree_branch TEXT;`,
  `ALTER TABLE databases ADD COLUMN sasl TEXT;`,
  METRICS_MIGRATION,
  "ALTER TABLE sessions ADD COLUMN work_checkpoint TEXT;",
  // 看板记录最后一轮的异常收尾。中断时可能只留下半条回答，不能从末条消息推断为完成。
  `ALTER TABLE sessions ADD COLUMN last_outcome TEXT;
   CREATE INDEX message_index_board ON message_index(session_id, role, seq);
   CREATE INDEX group_pending_cap ON group_messages(session_id, seq) WHERE kind='cap';`,
];

/** 升级跨过第 7 个版本（全局搜索）时，把已有的对话重新索引一遍 */
const REINDEX_AT = 7;

export class Store {
  readonly db: DB;

  constructor(path: string) {
    this.db = openDb(path);
    const v = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    for (let i = v; i < MIGRATIONS.length; i++) {
      tx(this.db, () => {
        this.db.exec(MIGRATIONS[i]);
        this.db.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
    // 升级到有历史检索（或索引规则变了）的版本时，把已有的对话重新补进索引
    if (v > 0 && v < REINDEX_AT) this.backfillMessageIndex();
  }

  private backfillMessageIndex() {
    const rows = this.db.prepare('SELECT session_id, seq, json, created_at FROM messages ORDER BY session_id, seq').all() as { session_id: string; seq: number; json: string; created_at: number }[];
    tx(this.db, () => {
      for (const r of rows) this.indexMessage(r.session_id, r.seq, JSON.parse(r.json) as AgentMessage, r.created_at);
    });
  }

  private indexMessage(sessionId: string, seq: number, m: AgentMessage, at: number) {
    if (m.role !== 'user' && m.role !== 'assistant') return;
    this.indexText(sessionId, seq, m.role, messageText(m), at);
  }

  private indexText(sessionId: string, seq: number, role: 'user' | 'assistant', text: string, at: number) {
    if (!text.trim()) return;
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO message_index (session_id, seq, role, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, seq, role, text, at);
    this.db.prepare('INSERT INTO message_fts (rowid, body) VALUES (?, ?)').run(Number(lastInsertRowid), indexText(text));
  }

  /** 跨会话搜索，给界面用：按会话分组，带高亮片段和消息序号 */
  searchChats(query: string, opts?: ChatSearchOptions) {
    return searchChats(this.db, query, opts);
  }

  /** 给 Agent 翻历史用：不分组，取最相关的几条，片段长一些；owners：只搜这些 Agent（或群）的对话 */
  searchMessages(query: string, limit = 5, excludeSession?: string, owners?: string[]) {
    const r = searchChats(this.db, query, { excludeSession, owners, perSession: limit, sessions: limit * 2, radius: 100, skipMemoryOff: true });
    return r.sessions
      .flatMap((s) => s.hits.map((h) => ({ sessionId: s.id, title: s.title, role: h.role, createdAt: h.createdAt, score: h.score, text: h.snippet.map((x) => x.text).join('') })))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ score: _, ...h }) => h);
  }

  getSnapshot(sessionId: string): { snapshot: string | null; day: string | null } {
    const r = this.db.prepare('SELECT snapshot, snapshot_day AS day FROM sessions WHERE id = ?').get(sessionId) as { snapshot: string | null; day: string | null } | undefined;
    return r ?? { snapshot: null, day: null };
  }

  setSnapshot(sessionId: string, snapshot: string, day: string) {
    this.db.prepare('UPDATE sessions SET snapshot = ?, snapshot_day = ? WHERE id = ?').run(snapshot, day, sessionId);
  }

  /** 有新消息没复盘过的会话 */
  pendingReviews(): { id: string; updatedAt: number; reviewedUpto: number; lastSeq: number; userTurns: number }[] {
    return this.db
      .prepare(
        `SELECT s.id, s.updated_at AS updatedAt, s.reviewed_upto AS reviewedUpto, max(m.seq) AS lastSeq,
           sum(CASE WHEN m.role = 'user' AND m.seq >= s.reviewed_upto THEN 1 ELSE 0 END) AS userTurns
         FROM sessions s JOIN messages m ON m.session_id = s.id
         WHERE s.parent_id IS NULL AND s.memory_off = 0
         GROUP BY s.id HAVING max(m.seq) >= s.reviewed_upto AND userTurns > 0`,
      )
      .all() as never;
  }

  loadMessagesFrom(sessionId: string, fromSeq: number): AgentMessage[] {
    return (this.db.prepare('SELECT json FROM messages WHERE session_id = ? AND seq >= ? ORDER BY seq').all(sessionId, fromSeq) as { json: string }[])
      .map((r) => JSON.parse(r.json) as AgentMessage);
  }

  getCompaction(sessionId: string): { upto: number; summary: string } | null {
    const r = this.db.prepare('SELECT compact_upto, compact_summary FROM sessions WHERE id = ?').get(sessionId) as { compact_upto: number | null; compact_summary: string | null } | undefined;
    return r?.compact_upto != null && r.compact_summary ? { upto: r.compact_upto, summary: r.compact_summary } : null;
  }

  getWork(sessionId: string): string | null {
    const row = this.db.prepare('SELECT work_checkpoint FROM sessions WHERE id = ?').get(sessionId) as {work_checkpoint: string | null} | undefined;
    return row?.work_checkpoint ?? null;
  }

  setWork(sessionId: string, work: string | null) {
    this.db.prepare('UPDATE sessions SET work_checkpoint = ? WHERE id = ?').run(work, sessionId);
  }

  setCompaction(sessionId: string, upto: number, summary: string) {
    this.db.prepare('UPDATE sessions SET compact_upto = ?, compact_summary = ? WHERE id = ?').run(upto, summary, sessionId);
  }

  setReviewed(sessionId: string, upto: number) {
    this.db.prepare('UPDATE sessions SET reviewed_upto = ? WHERE id = ?').run(upto, sessionId);
  }

  kvGet(key: string): string | null {
    return (this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  kvSet(key: string, value: string) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  createSession(
    agentId = 'kaze',
    title = '新对话',
    workspace: string | null = null,
    parentId: string | null = null,
    server: string | null = null,
    db: string | null = null,
    worktree: { parent: string; branch: string } | null = null,
  ): Session {
    const now = Date.now();
    const worktreeParent = worktree?.parent ?? null;
    const worktreeBranch = worktree?.branch ?? null;
    const s: Session = {
      id: randomUUID(), agentId, title, createdAt: now, updatedAt: now, model: null, thinking: null,
      workspace, approval: null, parentId, server, serverPerm: null, db, dbPerm: null, memoryOff: false,
      interactionMode: 'chat', worktreeParent, worktreeBranch,
    };
    this.db
      .prepare('INSERT INTO sessions (id, agent_id, title, created_at, updated_at, workspace, parent_id, server, db, worktree_parent, worktree_branch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.id, s.agentId, s.title, s.createdAt, s.updatedAt, workspace, parentId, server, db, worktreeParent, worktreeBranch);
    return s;
  }

  /** 为历史 Worktree 会话回填主项目目录与分支名 */
  setSessionWorktree(id: string, parent: string | null, branch: string | null) {
    this.db.prepare('UPDATE sessions SET worktree_parent = ?, worktree_branch = ? WHERE id = ?').run(parent, branch, id);
  }

  /** 统计仍有几个会话绑定在同一工作目录（避免分叉或同 Worktree 多会话删掉共享目录） */
  countSessionsByWorkspace(workspace: string): number {
    const r = this.db.prepare('SELECT count(*) AS n FROM sessions WHERE workspace = ?').get(workspace) as { n: number };
    return r?.n ?? 0;
  }

  /** 列出绑定在同一工作目录的所有顶层会话（供整组删除 Worktree 时校验与清理） */
  listSessionsByWorkspace(workspace: string): Session[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE workspace = ? AND parent_id IS NULL ORDER BY updated_at DESC')
      .all(workspace) as Record<string, never>[];
    return rows.map(toSession);
  }

  /** 同步同一 Worktree 下全部会话记录的当前分支名（用户在 Worktree 里切换分支后保持侧边栏一致） */
  syncWorktreeBranch(workspace: string, branch: string) {
    this.db.prepare('UPDATE sessions SET worktree_branch = ? WHERE workspace = ? AND worktree_parent IS NOT NULL').run(branch, workspace);
  }

  /** 列出尚未标记主项目路径的工作区会话（供启动时自动修复历史 Worktree 归组） */
  listUnlinkedWorkspaceSessions(): { id: string; workspace: string }[] {
    return this.db
      .prepare('SELECT id, workspace FROM sessions WHERE workspace IS NOT NULL AND worktree_parent IS NULL')
      .all() as { id: string; workspace: string }[];
  }

  /** 导入外部历史会话（例如 DSH）：保留原始创建/更新时间、自动建全文检索索引，并标记已复盘避免触发批量旧会话后台复盘 */
  importSession(input: { agentId?: string; title: string; workspace: string | null; createdAt: number; updatedAt: number; messages: AgentMessage[] }): Session {
    const id = randomUUID();
    const agentId = input.agentId ?? 'kaze';
    const createdAt = Math.max(0, Math.round(input.createdAt || Date.now()));
    const updatedAt = Math.max(createdAt, Math.round(input.updatedAt || createdAt));
    const s: Session = {
      id, agentId, title: input.title, createdAt, updatedAt,
      model: null, thinking: null, workspace: input.workspace, approval: null,
      parentId: null, server: null, serverPerm: null, db: null, dbPerm: null, memoryOff: false, interactionMode: 'chat',
      worktreeParent: null, worktreeBranch: null,
    };
    tx(this.db, () => {
      this.db
        .prepare('INSERT INTO sessions (id, agent_id, title, created_at, updated_at, workspace, reviewed_upto) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(s.id, s.agentId, s.title, s.createdAt, s.updatedAt, s.workspace, input.messages.length);
      const ins = this.db.prepare('INSERT INTO messages (session_id, seq, role, json, created_at) VALUES (?, ?, ?, ?, ?)');
      input.messages.forEach((m, i) => {
        const ts = typeof (m as { timestamp?: unknown }).timestamp === 'number' ? ((m as { timestamp: number }).timestamp || updatedAt) : updatedAt;
        ins.run(s.id, i, m.role, JSON.stringify(m), ts);
        this.indexMessage(s.id, i, m, ts);
      });
    });
    return s;
  }

  getSession(id: string): Session | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Record<string, never> | undefined;
    return r && toSession(r);
  }

  listSessions(agentId = 'kaze', limit?: number): Session[] {
    const rows = limit == null
      ? this.db
          .prepare('SELECT * FROM sessions WHERE agent_id = ? AND parent_id IS NULL ORDER BY updated_at DESC')
          .all(agentId)
      : this.db
          .prepare('SELECT * FROM sessions WHERE agent_id = ? AND parent_id IS NULL ORDER BY updated_at DESC LIMIT ?')
          .all(agentId, limit);
    return (rows as Record<string, never>[]).map(toSession);
  }

  setSessionModel(id: string, model: string | null, thinking: string | null) {
    this.db.prepare('UPDATE sessions SET model = ?, thinking = ? WHERE id = ?').run(model, thinking, id);
  }

  setSessionServerPerm(id: string, perm: string | null) {
    this.db.prepare('UPDATE sessions SET server_perm = ? WHERE id = ?').run(perm, id);
  }

  setSessionDbPerm(id: string, perm: string | null) {
    this.db.prepare('UPDATE sessions SET db_perm = ? WHERE id = ?').run(perm, id);
  }

  setSessionApproval(id: string, approval: string | null) {
    this.db.prepare('UPDATE sessions SET approval = ? WHERE id = ?').run(approval, id);
  }

  setSessionMode(id: string, mode: 'chat' | 'plan') {
    this.db.prepare('UPDATE sessions SET interaction_mode = ? WHERE id = ?').run(mode === 'plan' ? 'plan' : 'chat', id);
  }

  /**
   * 回退会话到第 fromSeq 条消息之前（删除 fromSeq 及之后的全部消息与检索索引），
   * 返回该条用户消息的原始时间戳（供回滚 workspace_changes）与原始文本（供填回输入框）。
   */
  rewindSession(sessionId: string, fromSeq: number): { turnCreatedAt: number | null; restoredText: string } {
    const target = this.db
      .prepare('SELECT json, created_at FROM messages WHERE session_id = ? AND seq = ?')
      .get(sessionId, fromSeq) as { json: string; created_at: number } | undefined;
    if (!target) throw new Error('找不到对应的消息节点');
    const parsed = JSON.parse(target.json) as AgentMessage;
    const restoredText = messageText(parsed);

    tx(this.db, () => {
      const idxRows = this.db
        .prepare('SELECT id FROM message_index WHERE session_id = ? AND seq >= ?')
        .all(sessionId, fromSeq) as { id: number }[];
      const unindex = this.db.prepare('DELETE FROM message_fts WHERE rowid = ?');
      for (const r of idxRows) unindex.run(r.id);
      this.db.prepare('DELETE FROM message_index WHERE session_id = ? AND seq >= ?').run(sessionId, fromSeq);
      this.db.prepare('DELETE FROM messages WHERE session_id = ? AND seq >= ?').run(sessionId, fromSeq);

      const comp = this.getCompaction(sessionId);
      if (comp && comp.upto >= fromSeq) {
        this.db.prepare('UPDATE sessions SET compact_upto = NULL, compact_summary = NULL WHERE id = ?').run(sessionId);
      }
      this.db.prepare('UPDATE sessions SET work_checkpoint = NULL, last_outcome = NULL, reviewed_upto = min(reviewed_upto, ?), updated_at = ? WHERE id = ?').run(fromSeq, Date.now(), sessionId);
    });
    return { turnCreatedAt: target.created_at, restoredText };
  }

  /**
   * 从指定消息序号之前分叉出一个新会话（保留之前的完整上下文与会话配置，不改动原会话）。
   * 若传了 beforeSeq，还会把 beforeSeq 那条用户消息作为草稿文本返回，方便立即换种思路重试。
   */
  forkSession(sessionId: string, beforeSeq?: number): { session: Session; draftText: string } {
    const src = this.getSession(sessionId);
    if (!src) throw new Error('原会话不存在');
    let draftText = '';
    if (beforeSeq != null) {
      const target = this.db
        .prepare('SELECT json FROM messages WHERE session_id = ? AND seq = ?')
        .get(sessionId, beforeSeq) as { json: string } | undefined;
      if (target) draftText = messageText(JSON.parse(target.json) as AgentMessage);
    }
    const rows = (beforeSeq != null
      ? this.db.prepare('SELECT seq, role, json, created_at FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq').all(sessionId, beforeSeq)
      : this.db.prepare('SELECT seq, role, json, created_at FROM messages WHERE session_id = ? ORDER BY seq').all(sessionId)
    ) as { seq: number; role: string; json: string; created_at: number }[];

    const now = Date.now();
    const id = randomUUID();
    const title = `${src.title.replace(/\s*·\s*分支$/, '')} · 分支`.slice(0, 60);
    const forked: Session = {
      ...src,
      id,
      title,
      createdAt: now,
      updatedAt: now,
      parentId: null,
    };

    tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sessions (id, agent_id, title, created_at, updated_at, model, thinking, workspace, approval, server, server_perm, db, db_perm, memory_off, interaction_mode, worktree_parent, worktree_branch, reviewed_upto)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          forked.id, forked.agentId, forked.title, now, now, forked.model, forked.thinking,
          forked.workspace, forked.approval, forked.server, forked.serverPerm, forked.db, forked.dbPerm,
          forked.memoryOff ? 1 : 0, forked.interactionMode, forked.worktreeParent, forked.worktreeBranch, rows.length,
        );
      const ins = this.db.prepare('INSERT INTO messages (session_id, seq, role, json, created_at) VALUES (?, ?, ?, ?, ?)');
      rows.forEach((r, idx) => {
        ins.run(forked.id, idx, r.role, r.json, r.created_at);
        if (!forked.memoryOff) this.indexMessage(forked.id, idx, JSON.parse(r.json) as AgentMessage, r.created_at);
      });
    });

    return { session: forked, draftText };
  }

  /** 带不带记忆：只在还没聊过的时候能换（见 server.ts） */
  setMemoryOff(id: string, off: boolean) {
    this.db.prepare('UPDATE sessions SET memory_off = ? WHERE id = ?').run(off ? 1 : 0, id);
  }

  /** 用户在这个对话里说过话没有 */
  hasUserMessages(sessionId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' LIMIT 1").get(sessionId);
  }

  renameSession(id: string, title: string) {
    this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
  }

  /**
   * 删除一个对话：消息、检索索引、在工作文件夹里改文件的记录（存着改前改后的全文）一起删掉，
   * 删掉的内容在数据库文件里也清零。改笔记的记录留着（改的是笔记本身，还能撤销），只是不再指向这个对话。
   */
  deleteSession(id: string) {
    tx(this.db, () => {
      const rows = this.db.prepare('SELECT id FROM message_index WHERE session_id = ?').all(id) as { id: number }[];
      const unindex = this.db.prepare('DELETE FROM message_fts WHERE rowid = ?');
      for (const r of rows) unindex.run(r.id);
      for (const sql of [
        'DELETE FROM message_index WHERE session_id = ?',
        'DELETE FROM workspace_changes WHERE session_id = ?',
        'DELETE FROM messages WHERE session_id = ?',
        'DELETE FROM turn_metrics WHERE session_id = ?',
        'DELETE FROM group_messages WHERE session_id = ?',
        'UPDATE write_journal SET session_id = NULL WHERE session_id = ?',
        'UPDATE schedules SET session_id = NULL WHERE session_id = ?',
        'UPDATE schedules SET created_in = NULL WHERE created_in = ?',
        'UPDATE usage SET session_id = NULL WHERE session_id = ?',
        // 服务器的操作记录留着（是服务器的记录），只是不再指向这个对话
        'UPDATE server_log SET session_id = NULL WHERE session_id = ?',
        'UPDATE database_log SET session_id = NULL WHERE session_id = ?',
        'DELETE FROM sessions WHERE id = ?',
      ]) this.db.prepare(sql).run(id);
    });
  }

  loadMessages(sessionId: string): AgentMessage[] {
    return (this.db
      .prepare('SELECT json FROM messages WHERE session_id = ? ORDER BY seq')
      .all(sessionId) as { json: string }[]).map((r) => JSON.parse(r.json) as AgentMessage);
  }

  /** 带库里序号的消息，界面显示和搜索定位用 */
  loadMessagesWithSeq(sessionId: string): { seq: number; message: AgentMessage }[] {
    return (this.db
      .prepare('SELECT seq, json FROM messages WHERE session_id = ? ORDER BY seq')
      .all(sessionId) as { seq: number; json: string }[]).map((r) => ({ seq: r.seq, message: JSON.parse(r.json) as AgentMessage }));
  }

  // 附件随原工具消息一起复制、回退和删除。仅在同一会话、同一版本上原子替换。
  officeMessage(sessionId: string, revision: string) {
    return this.db.prepare(`SELECT seq, json FROM messages WHERE session_id = ? AND role = 'toolResult'
      AND json_extract(json, '$.details.activity.revision') = ?`).get(sessionId, revision) as { seq: number; json: string } | undefined;
  }

  replaceOfficeMessage(sessionId: string, before: { seq: number; json: string }, message: AgentMessage) {
    return tx(this.db, () => {
      const result = this.db.prepare('UPDATE messages SET json = ? WHERE session_id = ? AND seq = ? AND json = ?')
        .run(JSON.stringify(message), sessionId, before.seq, before.json);
      if (result.changes !== 1) return false;
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), sessionId);
      return true;
    });
  }

  /** 追加从 fromSeq 开始的新消息（Agent 的消息记录只会在末尾增长）。 */
  appendMessages(sessionId: string, messages: AgentMessage[], fromSeq: number, outcome: 'stopped' | 'failed' | null = null) {
    const now = Date.now();
    // 群聊成员背后的对话不进检索：群聊话题本身已经按发言建了索引
    const hidden = !!this.getSession(sessionId)?.parentId;
    tx(this.db, () => {
      const ins = this.db.prepare('INSERT INTO messages (session_id, seq, role, json, created_at) VALUES (?, ?, ?, ?, ?)');
      messages.forEach((m, i) => {
        ins.run(sessionId, fromSeq + i, m.role, JSON.stringify(m), now);
        if (!hidden) this.indexMessage(sessionId, fromSeq + i, m, now);
      });
      this.db.prepare('UPDATE sessions SET updated_at = ?, last_outcome = ? WHERE id = ?').run(now, outcome, sessionId);
    });
  }

  // ---------- 群聊 ----------

  /** 群聊话题里成员背后的对话 */
  childSessions(parentId: string): Session[] {
    return (this.db.prepare('SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at').all(parentId) as Record<string, never>[]).map(toSession);
  }

  /** 记一条群聊发言；用户的话和成员的发言进检索（成员的发言带上名字），返回序号 */
  appendGroupMessage(sessionId: string, m: { speaker: string; kind: GroupMessageKind; text: string; meta?: Record<string, unknown>; label?: string }): number {
    const now = Date.now();
    let seq = 0;
    tx(this.db, () => {
      const last = this.db.prepare('SELECT max(seq) AS n FROM group_messages WHERE session_id = ?').get(sessionId) as { n: number | null };
      seq = (last.n ?? -1) + 1;
      this.db
        .prepare('INSERT INTO group_messages (session_id, seq, speaker, kind, text, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sessionId, seq, m.speaker, m.kind, m.text, JSON.stringify(m.meta ?? {}), now);
      if (m.kind === 'user') this.indexText(sessionId, seq, 'user', m.text, now);
      else if (m.kind === 'agent') this.indexText(sessionId, seq, 'assistant', m.label ? `${m.label}：${m.text}` : m.text, now);
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    });
    return seq;
  }

  loadGroupMessages(sessionId: string, fromSeq = 0): GroupMessage[] {
    return (this.db.prepare('SELECT * FROM group_messages WHERE session_id = ? AND seq >= ? ORDER BY seq').all(sessionId, fromSeq) as Record<string, never>[])
      .map((r) => ({ seq: r.seq, speaker: r.speaker, kind: r.kind, text: r.text, meta: JSON.parse(r.meta || '{}') as Record<string, unknown>, createdAt: r.created_at }));
  }

  /** 群聊里的一条提示改了（比如接力上限的卡片被处理了） */
  setGroupMessageMeta(sessionId: string, seq: number, meta: Record<string, unknown>) {
    this.db.prepare('UPDATE group_messages SET meta = ? WHERE session_id = ? AND seq = ?').run(JSON.stringify(meta), sessionId, seq);
  }

  /** 成员背后的对话已经看过群聊话题里的第几条之前的发言 */
  getSeen(sessionId: string): number {
    return (this.db.prepare('SELECT seen_upto FROM sessions WHERE id = ?').get(sessionId) as { seen_upto: number } | undefined)?.seen_upto ?? 0;
  }

  setSeen(sessionId: string, upto: number) {
    this.db.prepare('UPDATE sessions SET seen_upto = ? WHERE id = ?').run(upto, sessionId);
  }

  /** 有新发言没复盘过的群聊话题 */
  pendingGroupReviews(): { id: string; updatedAt: number; reviewedUpto: number; userTurns: number }[] {
    return this.db
      .prepare(
        `SELECT s.id, s.updated_at AS updatedAt, s.reviewed_upto AS reviewedUpto,
           sum(CASE WHEN g.kind = 'user' AND g.seq >= s.reviewed_upto THEN 1 ELSE 0 END) AS userTurns
         FROM sessions s JOIN group_messages g ON g.session_id = s.id
         GROUP BY s.id HAVING max(g.seq) >= s.reviewed_upto AND userTurns > 0`,
      )
      .all() as never;
  }

  recordUsage(u: UsageRecord) {
    this.db
      .prepare(
        `INSERT INTO usage (session_id, purpose, logical_model, provider, model, input, cache_read, cache_write,
         output, reasoning, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(u.sessionId, u.purpose, u.logicalModel, u.provider, u.model, u.input, u.cacheRead, u.cacheWrite,
        u.output, u.reasoning, u.costUsd, Date.now());
  }

  recordMetrics(sessionId: string, m: TurnMetrics) {
    this.db.prepare('INSERT INTO turn_metrics (session_id, created_at, ' + METRIC_FIELDS.join(', ') + ') VALUES (?, ?, '
      + METRIC_FIELDS.map(() => '?').join(', ') + ')')
      .run(sessionId, Date.now(), ...METRIC_FIELDS.map((k) => m[k]));
  }

  behaviorSince(sinceMs: number): BehaviorDay[] {
    const totals = METRIC_FIELDS.map((k) => 'sum(' + k + ') AS ' + k).join(', ');
    return this.db.prepare("SELECT date(created_at/1000, 'unixepoch', 'localtime') AS day, count(*) AS turns, "
      + 'sum(calls = 0 AND stopped = 0 AND requests > 0) AS direct, ' + totals
      + ' FROM turn_metrics WHERE created_at >= ? GROUP BY day ORDER BY day').all(sinceMs) as BehaviorDay[];
  }

  usageSince(sinceMs: number) {
    return this.db
      .prepare(
        `SELECT purpose, count(*) AS calls, sum(input) AS input, sum(cache_read) AS cacheRead, sum(cache_write) AS cacheWrite,
         sum(output) AS output, sum(cost_usd) AS costUsd FROM usage WHERE created_at >= ? GROUP BY purpose`,
      )
      .all(sinceMs) as { purpose: string; calls: number; input: number; cacheRead: number; cacheWrite: number; output: number; costUsd: number }[];
  }

  sessionUsage(sessionId: string) {
    return this.db
      .prepare(`SELECT sum(input + cache_read + cache_write + output) AS tokens, sum(cost_usd) AS costUsd FROM usage
        WHERE session_id = ? OR session_id IN (SELECT id FROM sessions WHERE parent_id = ?)`)
      .get(sessionId, sessionId) as { tokens: number | null; costUsd: number | null };
  }
}

function toSession(r: Record<string, never>): Session {
  return {
    id: r.id, agentId: r.agent_id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at,
    model: r.model ?? null, thinking: r.thinking ?? null, workspace: r.workspace ?? null, approval: r.approval ?? null,
    parentId: r.parent_id ?? null, server: r.server ?? null, serverPerm: r.server_perm ?? null,
    db: r.db ?? null, dbPerm: r.db_perm ?? null, memoryOff: !!r.memory_off,
    interactionMode: (r.interaction_mode as string | null) === 'plan' ? 'plan' : 'chat',
    worktreeParent: r.worktree_parent ?? null,
    worktreeBranch: r.worktree_branch ?? null,
  };
}

/** 消息里给人看的文字：用户消息去掉时间标记，助手消息只取文字部分 */
export function messageText(m: AgentMessage): string {
  const c = (m as { content: unknown }).content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.flatMap((p: { type: string; text?: string }) => (p.type === 'text' && p.text ? [p.text] : [])).join('') : '';
  return m.role === 'user' ? stripTaskPrefix(stripTime(text)) : text;
}
