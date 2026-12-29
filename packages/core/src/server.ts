// 本地 HTTP 服务：只监听 127.0.0.1，所有请求都要带启动时生成的令牌。
// 对话用 SSE 流式返回；以后的工具审批、通知推送再加 WebSocket。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { NOTE_KINDS, draftNote, linkedNote, noteFolders, saveNote, type NoteKind } from './notes/session-note.ts';
import { THINKING_LEVELS, type ConfigStore, type Config, type McpServerConfig, type ThinkingLevel } from './config.ts';
import type { ModelGateway } from './llm/gateway.ts';
import type { Runtime } from './agent/runtime.ts';
import type { Session, Store } from './store.ts';
import type { Approvals } from './agent/approvals.ts';
import { type Journal, sha256 } from './vault/journal.ts';
import { boardRequests, boardSessions, pendingRelayCount } from './session-board.ts';
import type { Notes } from './vault/notes.ts';
import { detectObsidianVaults, defaultVaultPath } from './vault/detect.ts';
import { LIMITS, TARGET_NAMES, countChars, countItems, type MemoryService, type Target } from './memory/memory.ts';
import type { Background } from './memory/background.ts';
import type { Skills } from './skills/skills.ts';
import type { McpManager } from './mcp/mcp.ts';
import { renderSkill } from './skills/skills.ts';
import { estimateTokens } from './memory/memory.ts';
import { explainModelError, introAnswer, testModel, type IntroKind } from './onboarding.ts';
import { VaultError } from './vault/vault.ts';
import { repeatText, whenText, type Repeat, type Scheduler, type Schedule } from './schedule/schedule.ts';
import { parseSchedule } from './schedule/parse.ts';
import { catalogLimits, MAGPIE } from './llm/providers.ts';
import { discoverLimits, fetchModelList, validateModelLimits } from './llm/model-limits.ts';
import type { CustomProvider } from './config.ts';
import { APPROVAL_MODES, type ApprovalMode } from './agent/approvals.ts';
import { Workspace, WorkspaceError, sensitivePaths } from './workspace/workspace.ts';
import { sandboxInfo } from './workspace/sandbox.ts';
import { fastFind } from './workspace/search.ts';
import { listWorkspaceTree, previewWorkspaceFile } from './workspace/preview.ts';
import { createSessionWorktree, gitCommit, gitDiff, gitPull, gitStatus, inspectManagedWorktree, listGitBranches, removeSessionWorktree } from './workspace/git.ts';
import { draftCommitMessage } from './workspace/commit-message.ts';
import { NextStepSuggester } from './agent/next-steps.ts';
import { gitPushBranch, prCiLogs, prCreate, prMerge, prReply, prStatus, type PrMergeMethod } from './workspace/forge.ts';
import type { Questions, QuestionAnswers } from './agent/questions.ts';
import type { Changes } from './workspace/changes.ts';
import { AGENT_TEMPLATES, AgentError, DEFAULT_AGENT, GROUP_TEMPLATES, ROLE_TEMPLATES, type Agents, type AgentInfo } from './agent/agents.ts';
import { GroupError, isGroupId, noticePath, type GroupInfo, type GroupMode, type Groups } from './group/groups.ts';
import type { GroupChat } from './group/chat.ts';
import { BALANCE_SOURCES, fetchBalance } from './llm/balance.ts';
import { buildCard, cardFileName, importCard, parseCard, previewCard } from './agent/card.ts';
import { INBOX, KAZE_AREA } from './vault/vault.ts';
import type { Servers, ServerPerm } from './ssh/servers.ts';
import { SERVER_PERMS } from './ssh/servers.ts';
import type { Ssh } from './ssh/ssh.ts';
import { serverRoutes } from './ssh/routes.ts';
import { databaseRoutes } from './databases/routes.ts';
import type { Databases } from './databases/databases.ts';
import type { DbClients } from './databases/client.ts';
import type { BrowserManager } from './browser/browser.ts';
import type { ComputerUseManager } from './computer/manager.ts';
import { PREVIEW_CSP, PreviewStore, type ThemeVars } from './rich/preview.ts';
import { importDshSessions, scanDshSessions } from './import/dsh.ts';
import { TodoError, viewOf, ymd, type TodoInput, type TodoPatch, type TodoRef, type Todos } from './todos/todos.ts';

export type AppDeps = {
  token: string; store: Store; runtime: Runtime; config: ConfigStore; notes: Notes; journal: Journal; approvals: Approvals;
  memory: MemoryService; background: Background; gateway: ModelGateway; skills: Skills; mcp: McpManager; scheduler: Scheduler; todos: Todos;
  changes: Changes; agents: Agents; groups: Groups; groupChat: GroupChat;
  servers: Servers; ssh: Ssh;
  databases: Databases; dbClients: DbClients;
  browser?: BrowserManager;
  computer?: ComputerUseManager;
  preview?: PreviewStore;
  questions?: Questions;
  dataDir?: string;
};

export function createApp(deps: AppDeps) {
  const { token, store, runtime, config, notes, journal, approvals, memory, background, gateway, skills, mcp, scheduler, todos, changes, agents, groups, groupChat, servers, ssh, databases, dbClients, browser, computer, questions, dataDir } = deps;
  const preview = deps.preview ?? new PreviewStore();
  /** 工作区文件列表 5 秒短缓存，保证输入框敲 @ 模糊补全在毫秒级返回 */
  const fileIndexCache = new Map<string, { at: number; files: string[] }>();
  /** 请求里带的 agent（查询参数或请求体）对应的记忆；没带或找不到就是 Kaze */
  const memoryFor = (id: string | null | undefined) => runtime.memoryOf(agents.resolve(id));
  const app = new Hono();

  // 启动时自动为历史独立 Worktree 会话补齐主项目路径与分支名，让侧边栏归回所属项目文件夹下
  if (dataDir) {
    const wtRoot = join(dataDir, 'worktrees');
    for (const row of store.listUnlinkedWorkspaceSessions()) {
      const info = inspectManagedWorktree(row.workspace, wtRoot);
      if (info) store.setSessionWorktree(row.id, info.parent, info.branch);
    }
  }

  // 富交互 HTML 沙箱预览：凭 128 位随机 ID 访问，带独立严格 CSP（不暴露 Core API 令牌，也不削弱主窗口 CSP）
  app.get('/preview/:id', (c) => {
    const id = c.req.param('id');
    if (!/^[a-f0-9]{32}$/.test(id)) return c.text('not found', 404);
    const html = preview.get(id);
    if (!html) return c.text('not found', 404);
    c.header('Content-Security-Policy', PREVIEW_CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    return c.html(html);
  });

  app.use('*', async (c, next) => {
    if (c.req.header('authorization') !== `Bearer ${token}`) return c.json({ error: 'unauthorized' }, 401);
    await next();
  });

  app.post('/preview', async (c) => {
    const body = await c.req.json<{ html?: string; vars?: ThemeVars; dark?: boolean }>().catch(() => ({} as { html?: string; vars?: ThemeVars; dark?: boolean }));
    if (typeof body.html !== 'string' || !body.html.trim()) return c.json({ error: 'html 不能为空' }, 400);
    try {
      const { id } = preview.put(body.html, body.vars, !!body.dark);
      return c.json({ id, path: `/preview/${id}` });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.get('/browser/status', async (c) => {
    if (!browser) return c.json({ enabled: false, running: false, mode: 'dedicated', headless: true, browserName: null, version: null, detected: [], tabs: [] });
    return c.json(await browser.status());
  });
  app.post('/browser/test', async (c) => {
    if (!browser) return c.json({ ok: false, error: '浏览器模块未初始化' }, 400);
    return c.json(await browser.test());
  });
  app.post('/browser/close', async (c) => {
    await browser?.close();
    return c.json({ ok: true });
  });

  app.get('/computer/status', async (c) => {
    if (!computer) {
      return c.json({
        enabled: false, backend: 'native', ready: false, platform: process.platform,
        native: { supported: false, accessibility: null, screen: null, note: '电脑控制模块未初始化' },
        dsh: { state: 'off', command: null, tools: [] },
      });
    }
    return c.json(await computer.status());
  });
  app.post('/computer/test', async (c) => {
    if (!computer) return c.json({ ok: false, detail: '电脑控制模块未初始化' });
    return c.json(await computer.test());
  });

  // ---------- 一键导入 DSH（DeepSeek Harness）会话 ----------
  app.get('/import/dsh/scan', (c) => {
    const root = c.req.query('root') || undefined;
    const includeSubagents = c.req.query('includeSubagents') === '1' || c.req.query('includeSubagents') === 'true';
    try {
      return c.json(scanDshSessions(store, { root, includeSubagents }));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/import/dsh', async (c) => {
    const body = await c.req.json<{ root?: string; ids?: string[]; agent?: string; bindWorkspace?: boolean; includeSubagents?: boolean }>().catch(() => ({} as { root?: string; ids?: string[]; agent?: string; bindWorkspace?: boolean; includeSubagents?: boolean }));
    try {
      const agentId = agents.resolve(body.agent).id;
      return c.json(importDshSessions(store, {
        root: body.root,
        ids: body.ids,
        agentId,
        bindWorkspace: body.bindWorkspace,
        includeSubagents: body.includeSubagents,
      }));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.get('/health', (c) => c.json({ ok: true }));

  /** agent 也可以是群的 id：列出这个群的话题 */
  const ownerOf = (id: string | null | undefined) => (isGroupId(id) && groups.get(id) ? id : agents.resolve(id).id);
  app.get('/session-board', (c) => {
    c.header('Cache-Control', 'no-store');
    // 快速唤起窗口和定时任务不在主窗口的事件流内。
    const id = c.req.query('turn');
    if (id) return c.json(runtime.boardTurns().get(id) ?? null);
    const pending = boardRequests(store, approvals, questions);
    const topics = groupChat.busyIds();
    if (c.req.query('count')) return c.json({ count: pending.size + pendingRelayCount(store, new Set([...topics, ...pending.keys()])) });
    const turns = runtime.boardTurns();
    // 完整看板只在有写入、运行状态或待处理请求变化时返回。
    const { n } = store.db.prepare('SELECT total_changes() n').get() as { n: number };
    const version = sha256(JSON.stringify([n, topics, Array.from(turns, ([id, turn]) => [id, turn.at]),
      Array.from(pending.values()).flat().map(r => r.event.id)]));
    return c.json({ version, rows: version === c.req.query('since') ? null : boardSessions(store, turns, new Set(topics), pending) });
  });
  app.get('/sessions', (c) => c.json(store.listSessions(ownerOf(c.req.query('agent')))));
  // 跨会话搜索：q 搜索词；role=user|assistant 只搜提问或回答；days 只搜最近几天
  app.get('/search', (c) => {
    const q = (c.req.query('q') ?? '').slice(0, 200);
    const role = c.req.query('role');
    const days = Number(c.req.query('days') ?? 0);
    return c.json(store.searchChats(q, {
      role: role === 'user' || role === 'assistant' ? role : undefined,
      since: days > 0 ? Date.now() - days * 86_400_000 : undefined,
    }));
  });
  // 新对话；带 workspace 就绑定这个文件夹（可选 worktree=true 在独立 Git Worktree 分支里隔离开发；若传入的 workspace 本身就是已有 Worktree，则自动归入该 Worktree 允许多会话共享）
  app.post('/sessions', async (c) => {
    type Body = { workspace?: string; agent?: string; server?: string; db?: string; memoryOff?: boolean; worktree?: boolean; branch?: string; baseRef?: string };
    const body = await c.req.json<Body>().catch(() => ({}) as Body);
    // 群聊的新话题：传了 workspace 就用传入的，否则默认绑定群的工作文件夹（文件夹不在了就不绑）
    const group = isGroupId(body.agent) ? groups.get(body.agent) : undefined;
    if (group) {
      if (body.workspace) {
        try {
          return c.json(store.createSession(group.id, '新话题', new Workspace(body.workspace).root));
        } catch (e) {
          return c.json({ error: (e as Error).message }, 400);
        }
      }
      let ws: string | null = null;
      try {
        ws = group.workspace ? new Workspace(group.workspace).root : null;
      } catch {
        ws = null;
      }
      return c.json(store.createSession(group.id, '新话题', ws));
    }
    const agent = agents.resolve(body.agent).id;
    const created = (s: Session) => {
      if (body.memoryOff) store.setMemoryOff(s.id, true);
      return c.json({ ...s, memoryOff: !!body.memoryOff });
    };
    if (body.server) {
      if (!servers.get(body.server)) return c.json({ error: '没有这台服务器' }, 400);
      return created(store.createSession(agent, '新对话', null, null, body.server));
    }
    if (body.db) {
      if (!databases.get(body.db)) return c.json({ error: '没有这个数据库' }, 400);
      return created(store.createSession(agent, '新对话', null, null, null, body.db));
    }
    if (!body.workspace) return created(store.createSession(agent));
    try {
      const root = new Workspace(body.workspace).root;
      if (body.worktree && dataDir) {
        const wt = await createSessionWorktree(root, join(dataDir, 'worktrees'), body.branch, body.baseRef);
        return created(store.createSession(agent, '新对话', wt.worktreePath, null, null, null, { parent: root, branch: wt.branch }));
      }
      // 若传入的路径本身就是 Kaze 管理的已有 Worktree 目录，自动继承主项目归属与实时分支名，支持同一 Worktree 下开多个会话
      const existingWt = dataDir ? inspectManagedWorktree(root, join(dataDir, 'worktrees')) : null;
      if (existingWt) {
        const siblingParent = store.listSessionsByWorkspace(root).find((x) => x.worktreeParent)?.worktreeParent;
        return created(store.createSession(agent, '新对话', root, null, null, null, {
          parent: siblingParent ?? existingWt.parent,
          branch: existingWt.branch ?? 'worktree',
        }));
      }
      return created(store.createSession(agent, '新对话', root));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  // 带不带记忆：只在还没聊过的时候能换。聊过以后记忆已经用上了（或者说过的话不该被记下来），换了说不清
  app.put('/sessions/:id/memory', async (c) => {
    const id = c.req.param('id');
    const s = store.getSession(id);
    if (!s) return c.json({ error: 'not found' }, 404);
    if (s.parentId || groupChat.groupOf(id)) return c.json({ error: '群聊话题不能设置' }, 400);
    const { off } = await c.req.json<{ off: boolean }>();
    if (store.hasUserMessages(id)) return c.json({ error: '已经聊过了，不能再换。要不带记忆就新开一个对话' }, 409);
    store.setMemoryOff(id, !!off);
    runtime.reload(id);
    return c.json({ ok: true, memoryOff: !!off });
  });
  app.get('/sessions/:id', (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s) return c.json({ error: 'not found' }, 404);
    const group = groupChat.groupOf(s.id);
    const agent = agents.resolve(s.agentId);
    const model = gateway.resolveRef(s.model ?? agent.model);
    const ws = s.workspace ? (() => { try { return new Workspace(s.workspace!); } catch { return null; } })() : null;
    return c.json({
      ...s,
      // 群聊话题属于群；普通对话的 Agent 被删了就算 Kaze 的
      agentId: group ? s.agentId : agent.id,
      model: `${model.provider}/${model.id}`,
      // 存的强度这个模型没有时（比如 DeepSeek 没有「中」），显示实际用的那一档
      thinking: gateway.clampThinking(model, (s.thinking ?? agent.thinking ?? config.get().thinking) as ThinkingLevel),
      approval: runtime.approvalMode(s.id),
      workspaceMissing: !!s.workspace && !ws,
      // 连着笔记文件夹才有记忆可带，欢迎页上才给「不带记忆」的开关
      memoryAvailable: memory.available,
      // 绑定了文件夹（还在）、连着笔记文件夹、带记忆：这个文件夹的项目记忆有几条，标题栏上显示（Worktree 会话共享主仓库的项目记忆）
      project: ws && memory.available && !s.server && !s.memoryOff ? (() => { const projRoot = s.worktreeParent ?? ws.root; const p = memory.readProject(projRoot); return { root: projRoot, path: p.path, items: p.exists ? countItems(p.body) : 0 }; })() : null,
      server: s.server ? serverView(s.id, s.server) : null,
      database: s.db ? dbView(s.id, s.db) : null,
      usage: store.sessionUsage(s.id),
      ...(group ? { group: groupView(group) } : {}),
    });
  });
  app.put('/sessions/:id/title', async (c) => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: 'not found' }, 404);
    const { title } = await c.req.json<{ title: string }>();
    const t = (title ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!t) return c.json({ error: '名字不能为空' }, 400);
    store.renameSession(id, t);
    return c.json({ ok: true, title: t });
  });
  app.delete('/sessions/:id', (c) => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: 'not found' }, 404);
    const err = groupChat.groupOf(id) ? groupChat.deleteTopic(id) : runtime.deleteSession(id);
    return err ? c.json({ error: err }, 409) : c.json({ ok: true });
  });
  /** 对话连着的服务器：名字、用途、这个对话现在的权限；服务器被删了就是 missing */
  const serverView = (sessionId: string, serverId: string) => {
    const srv = servers.get(serverId);
    if (!srv) return { id: serverId, missing: true };
    const { id, name, env, host, user, port, alias } = srv;
    return { id, name, env, host, user, port, alias, perm: runtime.serverPerm(sessionId), serverPerm: srv.perm };
  };
  // 这个对话对服务器的权限（只看 / 每步问我 / 替我审批），立刻生效
  app.put('/sessions/:id/server-perm', async (c) => {
    const id = c.req.param('id');
    const s = store.getSession(id);
    const srv = s?.server ? servers.get(s.server) : undefined;
    if (!s || !srv) return c.json({ error: 'not found' }, 404);
    const { perm } = await c.req.json<{ perm: ServerPerm }>();
    if (!SERVER_PERMS.includes(perm)) return c.json({ error: 'bad perm' }, 400);
    if (perm === 'auto' && srv.env === 'prod') return c.json({ error: '生产服务器不能「替我审批」，最多「每步问我」' }, 400);
    store.setSessionServerPerm(id, perm);
    return c.json({ perm: runtime.serverPerm(id) });
  });
  /** 对话连着的数据库：名字、种类、用途、这个对话现在的权限；数据库被删了就是 missing */
  const dbView = (sessionId: string, dbId: string) => {
    const d = databases.get(dbId);
    if (!d) return { id: dbId, missing: true };
    const { id, name, kind, version, env, host, port, user, database, via } = d;
    return { id, name, kind, version, env, host, port, user, database, via, viaName: via ? servers.get(via)?.name ?? null : null, perm: runtime.dbPerm(sessionId, d), dbPerm: d.perm };
  };
  // 这个对话对数据库的权限，立刻生效；提示词里写着权限，空闲的 Agent 重建
  app.put('/sessions/:id/db-perm', async (c) => {
    const id = c.req.param('id');
    const s = store.getSession(id);
    const d = s?.db ? databases.get(s.db) : undefined;
    if (!s || !d) return c.json({ error: 'not found' }, 404);
    const { perm } = await c.req.json<{ perm: ServerPerm }>();
    if (!SERVER_PERMS.includes(perm)) return c.json({ error: 'bad perm' }, 400);
    if (perm === 'auto' && d.env === 'prod') return c.json({ error: '生产库不能「替我审批」，最多「每步问我」' }, 400);
    store.setSessionDbPerm(id, perm);
    runtime.reload(id);
    return c.json({ perm: runtime.dbPerm(id, d) });
  });
  serverRoutes(app, { servers, ssh, onChanged: () => runtime.invalidate() });
  databaseRoutes(app, { databases, clients: dbClients, servers, onChanged: () => runtime.invalidate() });

  // 这个对话的审批方式，立刻生效（包括正在等的下一次操作）
  app.put('/sessions/:id/approval', async (c) => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: 'not found' }, 404);
    const { mode } = await c.req.json<{ mode: ApprovalMode }>();
    if (!APPROVAL_MODES.includes(mode)) return c.json({ error: 'bad mode' }, 400);
    store.setSessionApproval(id, mode);
    return c.json({ ok: true });
  });

  // 单聊交互模式切换：chat（正常执行） / plan（只读规划）
  app.put('/sessions/:id/mode', async (c) => {
    const id = c.req.param('id');
    const s = store.getSession(id);
    if (!s) return c.json({ error: 'not found' }, 404);
    if (s.parentId || groupChat.groupOf(id)) return c.json({ error: '群聊话题不支持单独切换规划模式' }, 400);
    const { mode } = await c.req.json<{ mode: 'chat' | 'plan' }>();
    if (mode !== 'chat' && mode !== 'plan') return c.json({ error: 'bad mode' }, 400);
    store.setSessionMode(id, mode);
    runtime.reload(id);
    return c.json({ ok: true, interactionMode: mode });
  });

  // 按轮次一键回滚（同时回滚消息上下文与该轮之后的工作区文件改动）
  app.post('/sessions/:id/rewind', async (c) => {
    const id = c.req.param('id');
    const s = store.getSession(id);
    if (!s) return c.json({ error: 'not found' }, 404);
    if (groupChat.groupOf(id)) return c.json({ error: '群聊话题暂不支持按轮次回退' }, 400);
    const { seq } = await c.req.json<{ seq: number }>();
    if (typeof seq !== 'number' || seq < 0) return c.json({ error: 'bad seq' }, 400);
    try {
      return c.json({ ok: true, ...runtime.rewind(id, seq) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // 从任意轮次之前分叉出新会话
  app.post('/sessions/:id/fork', async (c) => {
    const id = c.req.param('id');
    const s = store.getSession(id);
    if (!s) return c.json({ error: 'not found' }, 404);
    if (groupChat.groupOf(id)) return c.json({ error: '群聊话题暂不支持分叉' }, 400);
    const body = await c.req.json<{ beforeSeq?: number }>().catch(() => ({} as { beforeSeq?: number }));
    try {
      return c.json(store.forkSession(id, body.beforeSeq));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // 工作文件夹文件模糊补全（供输入框敲 @ 毫秒级选文件）
  app.get('/sessions/:id/files', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ files: [] });
    let ws: Workspace;
    try {
      ws = new Workspace(s.workspace);
    } catch {
      return c.json({ files: [] });
    }
    const rawQ = (c.req.query('q') ?? '').trim().replace(/^@+/, '');
    const [pathQuery, rangeSuffix] = rawQ.includes(':') ? [rawQ.slice(0, rawQ.indexOf(':')), rawQ.slice(rawQ.indexOf(':'))] : [rawQ, ''];
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20), 1), 50);

    let cached = fileIndexCache.get(ws.root);
    if (!cached || Date.now() - cached.at > 5_000) {
      const found = await fastFind(ws, '*', '', 2_500);
      cached = { at: Date.now(), files: found.files };
      fileIndexCache.set(ws.root, cached);
    }

    const q = pathQuery.toLowerCase();
    const scored: { path: string; score: number }[] = [];
    for (const f of cached.files) {
      if (!q) {
        scored.push({ path: f, score: 100 - f.split('/').length });
        continue;
      }
      const lower = f.toLowerCase();
      const base = lower.split('/').pop() ?? lower;
      if (base === q) scored.push({ path: f, score: 1000 });
      else if (base.startsWith(q)) scored.push({ path: f, score: 800 - base.length });
      else if (base.includes(q)) scored.push({ path: f, score: 600 - base.length });
      else if (lower.includes(q)) scored.push({ path: f, score: 400 - lower.length });
      else {
        // 轻量字符子序列模糊匹配（如 @ wksptl -> workspace/tools.ts）
        let qi = 0;
        for (let i = 0; i < lower.length && qi < q.length; i++) {
          if (lower[i] === q[qi]) qi++;
        }
        if (qi === q.length) scored.push({ path: f, score: 200 - lower.length });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return c.json({
      files: scored.slice(0, limit).map((x) => `${x.path}${rangeSuffix}`),
    });
  });

  // 工作文件夹目录树浏览与文件直接预览（严格拦截敏感路径）
  app.get('/sessions/:id/tree', (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const deny = sensitivePaths(homedir(), dataDir ? [dataDir] : []);
    try {
      return c.json(listWorkspaceTree(s.workspace, c.req.query('dir') ?? '', deny));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.get('/sessions/:id/file', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s) return c.json({ error: 'not found' }, 404);
    const filePath = (c.req.query('path') ?? '').trim();
    if (!filePath) return c.json({ error: '缺少 path 参数' }, 400);
    const deny = sensitivePaths(homedir(), dataDir ? [dataDir] : []);
    try {
      // 助手给出的 Inbox 草稿相对笔记库，即使对话绑定了另一个项目。
      const note = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
      if (c.req.query('source') === 'markdown' && /^Kaze\/Inbox\/.+\.md$/i.test(note)) {
        const vault = notes?.vault;
        if (vault) {
          const rel = INBOX + note.slice(INBOX.length);
          if (rel.split('/').some((part) => part.startsWith('.'))) throw new VaultError('无效的收件箱笔记路径');
          const { abs } = vault.resolve(rel);
          if (!existsSync(abs)) throw new VaultError('笔记不存在：' + rel);
          return c.json(await previewWorkspaceFile(vault.root, rel, deny));
        }
        if (!s.workspace) throw new VaultError('请先在设置中连接笔记文件夹');
      }
      return c.json(await previewWorkspaceFile(s.workspace, filePath, deny));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // 列出指定项目文件夹的本地 Git 分支（供新建 Worktree 弹窗选择基准分支）
  app.get('/git/branches', async (c) => {
    const wsPath = (c.req.query('workspace') ?? '').trim();
    if (!wsPath) return c.json({ isRepo: false, current: null, branches: [] });
    try {
      const root = new Workspace(wsPath).root;
      return c.json(await listGitBranches(root));
    } catch {
      return c.json({ isRepo: false, current: null, branches: [] });
    }
  });

  // 整组删除一个受管理的独立 Worktree 及其下全部会话
  app.delete('/worktrees', async (c) => {
    if (!dataDir) return c.json({ error: '当前未启用 Worktree 存储目录' }, 400);
    const { workspace } = await c.req.json<{ workspace?: string }>().catch(() => ({ workspace: '' }));
    const target = (workspace ?? '').trim();
    if (!target) return c.json({ error: '缺少 workspace 参数' }, 400);
    const wtRoot = join(dataDir, 'worktrees');
    const sessionsInWt = store.listSessionsByWorkspace(target);
    const managed = inspectManagedWorktree(target, wtRoot);
    if (!managed && !sessionsInWt.some((s) => !!s.worktreeParent)) {
      return c.json({ error: '目标目录不是由 Kaze 管理的独立 Worktree，无法删除' }, 400);
    }
    for (const s of sessionsInWt) {
      if (runtime.isBusy(s.id)) return c.json({ error: `对话「${s.title}」正在回答中，请先停止再删除 Worktree` }, 409);
    }
    for (const s of sessionsInWt) {
      const err = runtime.deleteSession(s.id);
      if (err) return c.json({ error: err }, 409);
    }
    await removeSessionWorktree(target, wtRoot);
    return c.json({ ok: true, deletedSessions: sessionsInWt.length });
  });

  // 单聊 Git 状态、完整 Diff 与提交
  app.get('/sessions/:id/git', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ isRepo: false, branch: null, clean: true, staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, isWorktree: false, files: [] });
    const st = await gitStatus(s.workspace);
    if (s.worktreeParent && st.branch && st.branch !== s.worktreeBranch) {
      store.syncWorktreeBranch(s.workspace, st.branch);
    }
    return c.json(st);
  });
  app.get('/sessions/:id/git/diff', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    try {
      return c.json({ diff: await gitDiff(s.workspace, c.req.query('path') || undefined) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/commit', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const body = await c.req.json<{ message: string; paths?: string[] }>();
    try {
      return c.json(await gitCommit(s.workspace, body.message ?? '', body.paths));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/commit-message', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    try {
      const { paths } = await c.req.json<{ paths?: unknown }>();
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45_000)]);
      return c.json({ message: await draftCommitMessage(gateway, s.id, s.workspace, paths, signal, dataDir) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/push', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    try {
      return c.json(await gitPushBranch(s.workspace));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/pull', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    try {
      return c.json(await gitPull(s.workspace));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.get('/sessions/:id/git/pr', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const numRaw = c.req.query('number');
    const prNumber = numRaw ? Number(numRaw) || undefined : undefined;
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    try {
      return c.json(await prStatus(s.workspace, prNumber, refresh));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/pr', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const body = await c.req.json<{ title: string; body?: string; base?: string; draft?: boolean; autoPush?: boolean }>();
    try {
      return c.json(await prCreate(s.workspace, body));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.get('/sessions/:id/git/ci-logs', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const prNumber = c.req.query('number') ? Number(c.req.query('number')) || undefined : undefined;
    const tailLines = c.req.query('tailLines') ? Number(c.req.query('tailLines')) || undefined : undefined;
    try {
      return c.json(await prCiLogs(s.workspace, {
        prNumber,
        jobId: c.req.query('jobId') || undefined,
        runId: c.req.query('runId') || undefined,
        checkName: c.req.query('checkName') || undefined,
        tailLines,
        spillDir: dataDir ? join(dataDir, 'command-logs') : undefined,
      }));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/pr/reply', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const body = await c.req.json<{ prNumber?: number; body: string; commentId?: string }>();
    try {
      return c.json(await prReply(s.workspace, body));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/sessions/:id/git/pr/merge', async (c) => {
    const s = store.getSession(c.req.param('id'));
    if (!s?.workspace) return c.json({ error: '未绑定工作文件夹' }, 400);
    const body = await c.req.json<{ prNumber?: number; method?: PrMergeMethod; deleteRemoteBranch?: boolean }>().catch(() => ({} as { prNumber?: number; method?: PrMergeMethod; deleteRemoteBranch?: boolean }));
    try {
      return c.json(await prMerge(s.workspace, body));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // ---------- 工作文件夹里改过的文件 ----------
  // 群聊话题：合并每个成员改过的文件，标上是谁改的
  app.get('/sessions/:id/changes', (c) => {
    const id = c.req.param('id');
    if (!groupChat.groupOf(id)) return c.json(changes.list(id));
    return c.json(store.childSessions(id).flatMap((k) => changes.list(k.id).map((x) => ({ ...x, by: k.agentId }))).sort((a, b) => a.id - b.id));
  });
  app.get('/changes/:id', (c) => {
    try {
      return c.json(changes.diff(Number(c.req.param('id'))));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 404);
    }
  });
  app.post('/changes/:id/revert', async (c) => {
    try {
      return c.json(await changes.revert(Number(c.req.param('id'))));
    } catch (e) {
      return c.json({ error: e instanceof WorkspaceError ? e.message : `撤销失败：${(e as Error).message}` }, 400);
    }
  });
  app.patch('/sessions/:id', async (c) => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: 'not found' }, 404);
    const { model, thinking } = await c.req.json<{ model: string; thinking: ThinkingLevel }>();
    if (!THINKING_LEVELS.includes(thinking)) return c.json({ error: 'bad thinking level' }, 400);
    const synced = runtime.setModel(id, model, thinking);
    return c.json({ ok: true, ...synced });
  });
  // 旧配置只有模型 ID。首次加载时补齐一次，多个窗口共享请求；不能覆盖探测期间用户刚保存的设置。
  let migration: Promise<void> | undefined;
  const loadModelLimits = () => migration ??= (async () => {
    const old = config.get().providers.filter(p => !p.limits);
    if (!old.length) return;
    const signature = (p: CustomProvider) => JSON.stringify([p.id, p.api, p.baseUrl, p.models]);
    const updates = new Map(await Promise.all(old.map(async p =>
      [signature(p), await discoverLimits(p, gateway.apiKey(p.id) ?? '', { signal: AbortSignal.timeout(3000) })] as const)));
    const providers = config.get().providers;
    let changed = false;
    for (const p of providers) {
      const limits = updates.get(signature(p));
      if (p.limits || !limits || !Object.values(limits).some(l => l.contextWindow || l.maxTokens)) continue;
      p.limits = limits;
      changed = true;
    }
    if (!changed) return;
    config.update({ providers });
    gateway.refreshCustom();
    runtime.invalidate();
  })();
  app.get('/models', async (c) => {
    await loadModelLimits();
    const m = gateway.resolve('kaze-main');
    return c.json({ models: gateway.listModels(), defaultModel: `${m.provider}/${m.id}`, defaultThinking: gateway.clampThinking(m, config.get().thinking) });
  });
  const nextSteps = new NextStepSuggester({
    gateway,
    store,
    isBusy: (id) => runtime.isBusy(id) || groupChat.isBusy(id),
    groupInfo: (id) => {
      const g = groupChat.groupOf(id);
      if (!g) return undefined;
      return { name: g.name, members: g.members.flatMap((mid) => agents.get(mid)?.name ? [agents.get(mid)!.name] : []) };
    },
    serverName: (sid) => servers.get(sid)?.name,
    dbName: (did) => databases.get(did)?.name,
    changedFiles: (id) => {
      const list = groupChat.groupOf(id)
        ? store.childSessions(id).flatMap((k) => changes.list(k.id))
        : changes.list(id);
      return [...new Set(list.filter((c) => !c.reverted).map((c) => c.path))];
    },
  });

  app.get('/sessions/:id/messages', (c) => {
    const id = c.req.param('id');
    return c.json(groupChat.groupOf(id) ? groupChat.display(id) : runtime.displayMessages(id));
  });
  app.get('/sessions/:id/suggestions', async (c) => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: 'not found' }, 404);
    const suggestions = await nextSteps.suggest(id, c.req.raw.signal);
    return c.json({ suggestions });
  });

  app.put('/sessions/:id/attachments/:revision', async c => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: '会话不存在' }, 404);
    if (runtime.isBusy(id)) return c.json({ error: '请等本轮回答结束后再保存。' }, 409);
    try {
      const input = await c.req.json<import('./workspace/office.ts').OfficeInput>();
      const file = await runtime.editOffice(id, c.req.param('revision'), input);
      if (!file) return c.json({ error: '附件已变化或不存在，请重新打开后再编辑。' }, 409);
      return c.json(file);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.post('/sessions/:id/chat', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json<{ text: string; images?: { data: string; mimeType: string }[] }>();
    const text = body.text ?? '';
    // 图片：最多 10 张，常见格式，每张不超过 10 MB（界面上已经压缩过，一般几百 KB）
    const images = (Array.isArray(body.images) ? body.images : []).slice(0, 10)
      .filter((i) => typeof i?.data === 'string' && /^image\/(jpeg|png|webp|gif)$/.test(i.mimeType) && i.data.length < 14_000_000 && /^[A-Za-z0-9+/=]+$/.test(i.data.slice(0, 200)))
      .map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }));
    if (!text.trim() && !images.length) return c.json({ error: 'empty' }, 400);
    return streamSSE(c, async (stream) => {
      // 按顺序写出，并在结束前等全部写完，避免最后的 done 丢失
      let queue = Promise.resolve();
      const send = (e: unknown) => {
        queue = queue.then(() => stream.writeSSE({ data: JSON.stringify(e) }));
      };
      const group = groupChat.groupOf(id);
      stream.onAbort(() => (group ? groupChat.abort(id) : runtime.abort(id)));
      try {
        if (store.getSession(id)?.parentId) throw new Error('这是群聊成员背后的对话，请在群里说话');
        if (group) await groupChat.send(id, text, send, images);
        else await runtime.chat(id, text, send, { images });
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        send({ type: 'done' });
      }
      await queue;
    });
  });

  // 运行中插话纠偏（steer）与消息排队（queue）
  app.post('/sessions/:id/steer', async (c) => {
    const id = c.req.param('id');
    if (!store.getSession(id)) return c.json({ error: 'not found' }, 404);
    if (groupChat.groupOf(id)) return c.json({ error: '群聊话题不支持运行中插话' }, 400);
    const body = await c.req.json<{ text: string; mode?: 'steer' | 'queue'; images?: { data: string; mimeType: string }[] }>();
    const text = body.text ?? '';
    const images = (Array.isArray(body.images) ? body.images : []).slice(0, 10)
      .filter((i) => typeof i?.data === 'string' && /^image\/(jpeg|png|webp|gif)$/.test(i.mimeType) && i.data.length < 14_000_000)
      .map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }));
    if (!text.trim() && !images.length) return c.json({ error: 'empty' }, 400);
    const mode = body.mode === 'queue' ? 'queue' : 'steer';
    const accepted = runtime.steer(id, text, mode, images);
    return c.json({ ok: accepted, idle: !accepted, mode });
  });

  // 停止正在回答的这一轮。回答的事件流不断开，停下来的命令、最后的用量照常发回去
  app.post('/sessions/:id/stop', (c) => {
    const id = c.req.param('id');
    if (groupChat.groupOf(id)) groupChat.abort(id);
    else runtime.abort(id);
    return c.json({ ok: true });
  });

  // 群聊接力到上限：继续（接着流式返回）或先到这里
  app.post('/sessions/:id/relay/:seq/continue', async (c) => {
    const id = c.req.param('id');
    const seq = Number(c.req.param('seq'));
    if (!groupChat.groupOf(id)) return c.json({ error: 'not found' }, 404);
    return streamSSE(c, async (stream) => {
      let queue = Promise.resolve();
      const send = (e: unknown) => {
        queue = queue.then(() => stream.writeSSE({ data: JSON.stringify(e) }));
      };
      stream.onAbort(() => groupChat.abort(id));
      try {
        await groupChat.resume(id, seq, send);
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        send({ type: 'done' });
      }
      await queue;
    });
  });
  app.post('/sessions/:id/relay/:seq/end', (c) => {
    groupChat.endRelay(c.req.param('id'), Number(c.req.param('seq')));
    return c.json({ ok: true });
  });

  // ---------- 对话整理成笔记 ----------
  app.get('/sessions/:id/note', (c) => {
    const id = c.req.param('id');
    const vault = notes.vault;
    return c.json({
      vault: !!vault,
      existing: linkedNote(store, vault, id),
      folder: config.get().noteFolder,
      folders: vault ? noteFolders(vault) : [],
      kinds: NOTE_KINDS,
    });
  });
  // 生成草稿：流式返回模型写出的文字，最后给出整理好的草稿。不写文件
  app.post('/sessions/:id/note/draft', async (c) => {
    const id = c.req.param('id');
    const { kind, focus } = await c.req.json<{ kind?: NoteKind; focus?: string }>();
    const ctrl = new AbortController();
    return streamSSE(c, async (stream) => {
      let queue = Promise.resolve();
      const send = (e: unknown) => {
        queue = queue.then(() => stream.writeSSE({ data: JSON.stringify(e) }));
      };
      stream.onAbort(() => ctrl.abort());
      try {
        const draft = await draftNote({ gateway, store, notes, config }, id, { kind: kind && kind in NOTE_KINDS ? kind : 'auto', focus, signal: ctrl.signal }, (text) => send({ type: 'delta', text }));
        send({ type: 'draft', draft });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        send({ type: 'error', message: err instanceof VaultError ? msg : explainModelError(msg) });
      }
      send({ type: 'done' });
      await queue;
    });
  });
  app.post('/sessions/:id/note', async (c) => {
    try {
      return c.json(saveNote({ gateway, store, notes, config, journal }, c.req.param('id'), await c.req.json<{ path: string; content: string }>()));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.get('/sandbox/status', (c) => c.json({ ...sandboxInfo(), enabled: config.get().sandbox.enabled }));

  app.get('/settings', (c) => c.json(config.get()));
  app.put('/settings', async (c) => {
    const patch = await c.req.json<Partial<Config>>();
    if (patch.approval !== undefined && !APPROVAL_MODES.includes(patch.approval)) return c.json({ error: 'bad approval mode' }, 400);
    if (patch.thinking !== undefined && !THINKING_LEVELS.includes(patch.thinking)) return c.json({ error: 'bad thinking level' }, 400);
    let nextPatch: Partial<Config> = patch;
    if (patch.models !== undefined || patch.thinking !== undefined) {
      const current = config.get();
      const mainRef = patch.models?.['kaze-main'] ?? current.models['kaze-main'];
      const mainModel = gateway.models.getModel(mainRef.provider, mainRef.model);
      if (mainModel) {
        const clamped = gateway.clampThinking(mainModel, patch.thinking ?? current.thinking);
        nextPatch = { ...patch, thinking: clamped };
      }
    }
    const updated = config.update(nextPatch);
    if (patch.browser !== undefined) {
      await browser?.close();
      runtime.invalidate();
    }
    if (patch.computer !== undefined) {
      void computer?.refresh();
      runtime.invalidate();
    }
    if (patch.sandbox !== undefined || patch.models !== undefined || patch.thinking !== undefined) {
      runtime.invalidate();
    }
    return c.json(updated);
  });

  // ---------- 笔记文件夹 ----------
  app.get('/notes', (c) => c.json({ ...notes.status(), suggested: defaultVaultPath(), obsidian: detectObsidianVaults() }));
  app.put('/notes', async (c) => {
    const { path, create } = await c.req.json<{ path: string | null; create?: boolean }>();
    try {
      notes.open(path, !!create);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    const status = notes.status();
    if (status.error) return c.json({ error: status.error }, 400);
    config.update({ vault: status.path });
    if (status.path) groupChat.syncVaultFiles();
    runtime.invalidate();
    return c.json(status);
  });

  // ---------- 改动记录 ----------
  app.get('/journal', (c) => c.json(journal.list(Number(c.req.query('limit') ?? 200))));
  app.get('/journal/:id', (c) => {
    const e = journal.get(Number(c.req.param('id')));
    if (!e) return c.json({ error: 'not found' }, 404);
    return c.json({ ...e, diff: journal.diff(e), session: e.sessionId ? store.getSession(e.sessionId) ?? null : null });
  });
  app.post('/journal/:id/revert', (c) => {
    if (!notes.vault) return c.json({ error: '还没有连接笔记文件夹' }, 400);
    try {
      const undo = journal.revert(notes.vault, Number(c.req.param('id')));
      notes.reindexNow();
      return c.json(undo);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
  });

  // ---------- 群聊 ----------
  const groupView = (g: GroupInfo) => ({
    ...g,
    topics: (store.db.prepare('SELECT count(*) AS n FROM sessions WHERE agent_id = ? AND parent_id IS NULL').get(g.id) as { n: number }).n,
    noticePath: notes.vault ? noticePath(g.folder) : null,
  });
  const groupFail = (c: { json: (b: unknown, s: 400) => Response }, e: unknown) =>
    c.json({ error: e instanceof GroupError || e instanceof AgentError || e instanceof WorkspaceError ? e.message : String((e as Error).message ?? e) }, 400);
  app.get('/groups', (c) => c.json({
    groups: groups.list().map(groupView),
    templates: GROUP_TEMPLATES.map((t) => ({
      key: t.key, name: t.name, intro: t.intro, goal: t.goal, ...(t.mode ? { mode: t.mode } : {}),
      roles: t.roles.flatMap((k) => ROLE_TEMPLATES.filter((r) => r.key === k).map(({ key, name, role, avatar, color, intro, skills }) => ({ key, name, role, avatar, color, intro, skills: skills ?? [] }))),
    })),
  }));
  app.post('/groups', async (c) => {
    const b = await c.req.json<{ name: string; members?: string[]; roles?: string[]; goal?: string; workspace?: string | null; mode?: GroupMode; leader?: string | null; reviewer?: string | null }>();
    try {
      const r = groupChat.createGroup(b);
      return c.json({ group: groupView(r.group), created: r.created.map((a) => a.id) });
    } catch (e) {
      return groupFail(c, e);
    }
  });
  app.patch('/groups/:id', async (c) => {
    const id = c.req.param('id');
    if (!groups.get(id)) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json<{ name?: string; members?: string[]; workspace?: string | null; mode?: GroupMode; relayCap?: number; leader?: string | null; reviewer?: string | null }>();
    try {
      return c.json(groupView(groupChat.updateGroup(id, b)));
    } catch (e) {
      return groupFail(c, e);
    }
  });
  /** 删群：话题一起删；群公告留在笔记文件夹里 */
  app.delete('/groups/:id', (c) => {
    const g = groups.get(c.req.param('id'));
    if (!g) return c.json({ error: 'not found' }, 404);
    const err = groupChat.deleteGroup(g.id);
    return err ? c.json({ error: err }, 409) : c.json({ ok: true, notice: notes.vault ? noticePath(g.folder) : null });
  });
  app.get('/groups/:id/notice', (c) => {
    const g = groups.get(c.req.param('id'));
    if (!g) return c.json({ error: 'not found' }, 404);
    return c.json(groupChat.readNotice(g) ?? { path: null, content: '' });
  });
  app.put('/groups/:id/notice', async (c) => {
    const g = groups.get(c.req.param('id'));
    if (!g) return c.json({ error: 'not found' }, 404);
    if (!notes.vault) return c.json({ error: '先在设置里连接笔记文件夹，群公告存在里面' }, 400);
    const { content } = await c.req.json<{ content: string }>();
    try {
      groupChat.writeNotice(g, `${(content ?? '').trimEnd()}\n`, `修改群「${g.name}」的群公告`);
      return c.json({ ok: true });
    } catch (e) {
      return groupFail(c, e);
    }
  });

  // ---------- 多个 Agent ----------
  /** 名单里带上每个 Agent 有几个对话、几个定时任务 */
  const agentView = (a: AgentInfo) => {
    const counts = store.db.prepare('SELECT count(*) AS n FROM sessions WHERE agent_id = ?').get(a.id) as { n: number };
    return { ...a, sessions: counts.n, schedules: scheduler.list().filter((s) => s.agentId === a.id).length, isDefault: a.id === DEFAULT_AGENT };
  };
  /** 笔记文件夹里这个 Agent 目录是不是已经有了（删掉的 Agent 留下的） */
  const agentFolderUsed = (folder: string) => !!notes.vault && existsSync(join(notes.vault.root, KAZE_AREA, 'Agents', folder));
  app.get('/agents', (c) => c.json({ agents: agents.list().map(agentView), templates: AGENT_TEMPLATES.map(({ key, name, avatar, color, intro }) => ({ key, name, avatar, color, intro })) }));
  app.post('/agents', async (c) => {
    const b = await c.req.json<{ name: string; role?: string; avatar?: string; color?: string; template?: string; skills?: string[] }>();
    try {
      const vault = notes.vault;
      const a = agents.create(b, agentFolderUsed);
      // 连着笔记文件夹就把人格写成文件，用户在记忆面板和任何编辑器里都能改
      if (vault) runtime.memoryOf(a).replace('persona', a.persona, { reason: `新建 Agent「${a.name}」`, tool: 'panel', actor: 'user', summary: `新建 Agent「${a.name}」的人格` });
      return c.json(agentView(a));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.patch('/agents/:id', async (c) => {
    const id = c.req.param('id');
    const before = agents.get(id);
    if (!before) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json<{ name?: string; role?: string; avatar?: string; color?: string; skills?: string[] }>();
    try {
      const a = agents.update(id, { name: b.name, role: b.role, avatar: b.avatar, color: b.color, skills: b.skills });
      // 改了名字：人格文件里的「名字：」跟着改，下一个对话起就用新名字
      if (a.name !== before.name && notes.vault) {
        const persona = runtime.memoryOf(before).read('persona');
        if (/^名字[:：].*$/m.test(persona)) {
          runtime.memoryOf(a).replace('persona', persona.replace(/^名字[:：].*$/m, `名字：${a.name}`), { reason: `Agent 改名为「${a.name}」`, tool: 'panel', actor: 'user', summary: `人格：名字改成「${a.name}」` });
        }
      }
      runtime.invalidate();
      return c.json(agentView(a));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  /** 删掉一个 Agent：它的对话和定时任务一起删；笔记文件夹里的人格和记忆留着，用户自己决定要不要删 */
  app.delete('/agents/:id', (c) => {
    const id = c.req.param('id');
    const a = agents.get(id);
    if (!a) return c.json({ error: 'not found' }, 404);
    if (id === DEFAULT_AGENT) return c.json({ error: 'Kaze 自己不能删除' }, 400);
    const sessions = store.db.prepare('SELECT id FROM sessions WHERE agent_id = ?').all(id) as { id: string }[];
    if (sessions.some((s) => runtime.isBusy(s.id))) return c.json({ error: `「${a.name}」正在回答，先停止再删除` }, 409);
    for (const s of sessions) runtime.deleteSession(s.id);
    for (const s of scheduler.list()) if (s.agentId === id) scheduler.remove(s.id);
    groups.dropMember(id);
    try {
      agents.remove(id);
    } catch (e) {
      return c.json({ error: e instanceof AgentError ? e.message : String(e) }, 400);
    }
    return c.json({ ok: true, folder: `${KAZE_AREA}/Agents/${a.folder}` });
  });

  // ---------- 角色卡 ----------
  /** 导出：返回角色卡内容，由桌面端弹出「存储为」保存成文件 */
  app.post('/agents/:id/card', async (c) => {
    const a = agents.get(c.req.param('id'));
    if (!a) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json<{ memory?: boolean; skills?: string[] }>();
    const { card, skipped } = buildCard(a, runtime.memoryOf(a), skills, b);
    return c.json({ fileName: cardFileName(a.name), text: JSON.stringify(card, null, 2), skipped });
  });
  /** 导入前预览 */
  app.post('/agent-cards/preview', async (c) => {
    const b = await c.req.json<{ text: string }>();
    try {
      return c.json(previewCard(parseCard(b.text), agents, skills));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.post('/agent-cards/import', async (c) => {
    const b = await c.req.json<{ text: string; name: string; avatar?: string; color?: string; skills?: string[]; memory?: boolean }>();
    try {
      const r = importCard(parseCard(b.text), b, {
        agents, skills, memoryOf: (a) => runtime.memoryOf(a), vaultConnected: !!notes.vault, folderUsed: agentFolderUsed,
      });
      runtime.invalidate();
      return c.json({ agent: agentView(r.agent), skills: r.skills, warnings: r.warnings });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // ---------- 记忆 ----------
  app.get('/memory', (c) => {
    if (!memory.available) return c.json({ available: false });
    const m = memoryFor(c.req.query('agent'));
    // 别的 Agent 的人格和记忆不列在这里
    const own = (p: string) => !p.startsWith(`${KAZE_AREA}/Agents/`) || p.startsWith(`${KAZE_AREA}/Agents/${m.agent}/`);
    const recentChanges = journal.list(300).filter((e) => e.root === notes.vault!.root && m.isMemoryPath(e.path) && own(e.path)).slice(0, 8);
    return c.json({ available: true, ...m.overview(), recentChanges });
  });
  // 项目记忆：一个文件夹一篇，所有 Agent 共用；记忆页的「项目」分页用
  app.get('/memory/projects', (c) => {
    if (!memory.available) return c.json([]);
    return c.json(memory.projects().map((p) => ({ ...p, limit: LIMITS.project, missing: !existsSync(p.root) })));
  });
  app.get('/memory/project', (c) => {
    const root = c.req.query('root');
    if (!root || !memory.available) return c.json({ error: 'missing root' }, 400);
    const p = memory.readProject(root);
    return c.json({ root, ...p, chars: countChars(p.body), items: countItems(p.body), limit: LIMITS.project, missing: !existsSync(root) });
  });
  app.put('/memory/project', async (c) => {
    const { root, content } = await c.req.json<{ root: string; content: string }>();
    try {
      memory.replaceProject(root, content, { reason: '在记忆面板里直接修改', tool: 'panel', actor: 'user', summary: `${TARGET_NAMES.project}：手动修改` });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    return c.json({ ok: true });
  });
  app.post('/memory/project/relink', async (c) => {
    const { path, root } = await c.req.json<{ path: string; root: string }>();
    try {
      memory.relinkProject(path, root, { reason: '文件夹挪了位置，重新关联', tool: 'panel', actor: 'user', summary: `${TARGET_NAMES.project}：重新关联文件夹` });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    return c.json({ ok: true });
  });
  app.put('/memory/:target', async (c) => {
    const target = c.req.param('target') as Target;
    if (!['about', 'memory', 'persona'].includes(target)) return c.json({ error: 'unknown target' }, 400);
    const { content } = await c.req.json<{ content: string }>();
    try {
      memoryFor(c.req.query('agent')).replace(target, content, { reason: '在记忆面板里直接修改', tool: 'panel', actor: 'user', summary: `${TARGET_NAMES[target]}：手动修改` });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    return c.json({ ok: true });
  });
  // 立即跑一次后台复盘 / 某天的滚动（调试和「现在整理」按钮用）
  app.post('/memory/review', async (c) => {
    const { sessionId } = await c.req.json<{ sessionId?: string }>().catch(() => ({ sessionId: undefined }));
    if (sessionId) await background.review(sessionId);
    else await background.tick(true);
    return c.json({ ok: true });
  });
  app.post('/memory/rollover', async (c) => {
    const { day } = await c.req.json<{ day: string }>();
    await background.rollover(day);
    return c.json(memoryFor(c.req.query('agent')).day(day));
  });

  // ---------- 工具审批与结构化提问确认 ----------
  app.post('/questions/:id', async (c) => {
    const body = await c.req.json<{ answers?: QuestionAnswers | null }>().catch(() => ({ answers: null }));
    if (!questions?.answer(c.req.param('id'), body.answers ?? null)) {
      return c.json({ error: '这个提问已经失效' }, 404);
    }
    return c.json({ ok: true });
  });

  app.post('/approvals/:id', async (c) => {
    const { approve, remember, confirm } = await c.req.json<{ approve: boolean; remember?: boolean; confirm?: string }>();
    const r = approvals.answer(c.req.param('id'), approve, remember, confirm);
    if (r === 'mismatch') return c.json({ error: '服务器名不对，没有执行。照着提示一字不差地输入' }, 400);
    if (!r) return c.json({ error: '这个请求已经失效' }, 404);
    return c.json({ ok: true });
  });

  // ---------- 提醒和定时任务 ----------
  const view = (s: Schedule) => ({ ...s, repeatText: repeatText(s.repeat), nextText: s.nextRun ? whenText(s.nextRun) : null });
  app.get('/schedules', (c) => c.json(scheduler.list().map(view)));
  app.post('/schedules/parse', async (c) => {
    const { text } = await c.req.json<{ text: string }>();
    try {
      return c.json({ parsed: text?.trim() ? await parseSchedule(gateway, text) : null });
    } catch (e) {
      return c.json({ parsed: null, error: (e as Error).message });
    }
  });
  app.post('/schedules', async (c) => {
    const b = await c.req.json<{ kind: 'remind' | 'task'; title: string; prompt?: string | null; repeat: Repeat; agent?: string }>();
    try {
      return c.json(view(scheduler.add({ ...b, agentId: agents.resolve(b.agent).id })));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.put('/schedules/:id', async (c) => {
    const { enabled } = await c.req.json<{ enabled: boolean }>();
    try {
      scheduler.setEnabled(c.req.param('id'), enabled);
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  // 定时任务授权单上的一条：允许、不允许，或者收回（null）
  app.put('/schedules/:id/grants', async (c) => {
    const { key, state } = await c.req.json<{ key: string; state: 'allowed' | 'denied' | null }>();
    try {
      scheduler.setGrant(c.req.param('id'), key, state === 'allowed' || state === 'denied' ? state : null);
      return c.json(view(scheduler.get(c.req.param('id'))!));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  app.delete('/schedules/:id', (c) => c.json({ ok: scheduler.remove(c.req.param('id')) }));
  app.post('/schedules/:id/run', async (c) => {
    try {
      await scheduler.runNow(c.req.param('id'));
      return c.json(view(scheduler.get(c.req.param('id'))!));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // ---------- 待办 ----------
  // 每次改完都把整份清单还回去，界面直接换上
  const todoList = () => {
    const today = ymd(new Date());
    if (!todos.available) return { available: false, today, groups: [] };
    return { available: true, today, groups: todos.groups().map((g) => ({ ...g, todos: g.todos.map((t) => viewOf(t, today)) })) };
  };
  const todoAct = async (c: Context, f: (b: never) => void) => {
    try {
      f(await c.req.json<never>());
      return c.json(todoList());
    } catch (e) {
      if (e instanceof TodoError || e instanceof VaultError) return c.json({ error: e.message, ...todoList() }, 400);
      throw e;
    }
  };
  const user = { actor: 'user' as const };
  app.get('/todos', (c) => c.json(todoList()));
  app.post('/todos', (c) => todoAct(c, (b: { group: string; input: TodoInput; parent?: TodoRef }) => void todos.add(b.group, b.input, user, b.parent)));
  app.put('/todos', (c) => todoAct(c, (b: { ref: TodoRef; patch: TodoPatch }) => todos.update(b.ref, b.patch, user)));
  app.post('/todos/done', (c) => todoAct(c, (b: { ref: TodoRef; done: boolean }) => todos.toggle(b.ref, b.done, user)));
  app.post('/todos/reorder', (c) => todoAct(c, (b: { ref: TodoRef; target: TodoRef; where: 'before' | 'after' }) => todos.reorder(b.ref, b.target, b.where === 'before' ? 'before' : 'after', user)));
  // 侧栏图标上的数字：只要一个数，不用整份清单
  app.get('/todos/count', (c) => {
    try {
      return c.json({ due: todos.dueCount() });
    } catch {
      return c.json({ due: 0 });
    }
  });
  app.post('/todos/delete', (c) => todoAct(c, (b: { ref: TodoRef }) => todos.remove(b.ref, user)));
  app.post('/todos/groups', (c) => todoAct(c, (b: { name: string }) => todos.createGroup(b.name, user)));
  app.put('/todos/groups', (c) => todoAct(c, (b: { from: string; to: string }) => todos.renameGroup(b.from, b.to, user)));
  app.post('/todos/groups/delete', (c) => todoAct(c, (b: { name: string }) => todos.removeGroup(b.name, user)));

  // ---------- 快速唤起 ----------
  app.post('/quick/note', async (c) => {
    const { text } = await c.req.json<{ text: string }>();
    if (!text?.trim()) return c.json({ error: 'empty' }, 400);
    try {
      return c.json({ path: memory.quickNote(text) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // ---------- 首次引导 ----------
  app.post('/onboarding/test', async (c) => {
    const { provider } = await c.req.json<{ provider?: string }>().catch(() => ({ provider: undefined }));
    return c.json(await testModel(gateway, provider));
  });

  // ---------- 模型服务商 ----------
  /** 本机有没有在跑 magpie */
  const detectMagpie = async () => {
    try {
      return (await fetchModelList({ ...MAGPIE, api: 'openai' }, MAGPIE.key, [], AbortSignal.timeout(800))).models.length > 0;
    } catch {
      return false;
    }
  };
  app.get('/providers', async (c) => {
    const [magpie] = await Promise.all([detectMagpie(), loadModelLimits()]);
    return c.json({ providers: gateway.providers(), magpie });
  });
  app.post('/providers/:id/default', (c) => {
    try {
      gateway.setDefault(c.req.param('id'));
      runtime.invalidate();
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });
  // 探测新地址时不能把原地址保存在钥匙串里的 Key 带过去。
  const sameEndpoint = (id: string | undefined, baseUrl: string, api: CustomProvider['api']) =>
    config.get().providers.find(p => p.id === id && p.api === api && p.baseUrl === baseUrl.trim().replace(/\/+$/, ''));
  app.post('/providers/fetch-models', async (c) => {
    const b = await c.req.json<{ baseUrl: string; api: 'openai' | 'anthropic'; key?: string; provider?: string; selected?: string[] }>();
    const old = sameEndpoint(b.provider, b.baseUrl, b.api);
    const key = b.key?.trim() || (old && gateway.apiKey(old.id)) || '';
    try {
      const list = await fetchModelList(b, key, b.selected);
      return c.json({ ...list, catalogLimits: catalogLimits([...list.models, ...(b.selected ?? [])]) });
    } catch (e) {
      return c.json({ error: e instanceof Error && /fetch failed|ECONNREFUSED|ENOTFOUND/.test(String(e.cause ?? e.message)) ? '连不上这个地址，请检查网址' : (e as Error).message }, 400);
    }
  });
  /** 添加或修改自定义接口；magpie 一键接入时 id 传 magpie、不传别的，自动取它的模型列表 */
  app.post('/providers/custom', async (c) => {
    const b = await c.req.json<Partial<CustomProvider> & { probeKey?: string }>();
    let p: CustomProvider;
    try {
      if (b.id === MAGPIE.id && !b.baseUrl) {
        const { models, limits } = await fetchModelList({ ...MAGPIE, api: 'openai' }, MAGPIE.key);
        if (!models.length) throw new Error('magpie 里还没有可用的模型');
        p = { id: MAGPIE.id, name: 'magpie', api: 'openai', baseUrl: MAGPIE.baseUrl, models: models.slice(0, 12), key: MAGPIE.key };
        p.limits = await discoverLimits(p, MAGPIE.key, { listed: limits });
      } else {
        if (!b.name?.trim() || !b.baseUrl?.trim() || !b.models?.length) throw new Error('需要名字、地址和至少一个模型');
        new URL(b.baseUrl);
        const id = b.id || `custom-${b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || Math.random().toString(36).slice(2, 7)}`;
        p = { id, name: b.name.trim(), api: b.api === 'anthropic' ? 'anthropic' : 'openai', baseUrl: b.baseUrl.trim().replace(/\/+$/, ''), models: [...new Set(b.models.map((m) => m.trim()).filter(Boolean))] };
        if (!p.models.length) throw new Error('请填写模型名');
        const old = sameEndpoint(b.id, p.baseUrl, p.api);
        if (old?.key) p.key = old.key;
        p.manualLimits = validateModelLimits(p.models, b.manualLimits ?? old?.manualLimits);
        const key = b.probeKey?.trim() || (old && gateway.apiKey(old.id)) || '';
        // 保存时重新探测。短暂断网时沿用表单刚刚获取的值，不能把新填的手动值盖回去。
        const previous = validateModelLimits(p.models, b.limits ?? old?.limits);
        p.limits = await discoverLimits({ ...p, limits: previous }, key);
        for (const model of p.models) {
          const { contextWindow, maxTokens } = { ...p.manualLimits[model], ...p.limits[model] };
          if (contextWindow && maxTokens && maxTokens > contextWindow) throw new Error(`${model} 的最大输出不能超过上下文窗口`);
        }
      }
    } catch (e) {
      return c.json({ error: e instanceof TypeError ? '地址格式不对，应该像 https://example.com/v1' : (e as Error).message }, 400);
    }
    const list = (config.get().providers ?? []).filter((x) => x.id !== p.id);
    config.update({ providers: [...list, p] });
    gateway.refreshCustom();
    runtime.invalidate();
    return c.json({ ...p, key: undefined, catalogLimits: catalogLimits(p.models) });
  });
  app.delete('/providers/custom/:id', (c) => {
    const id = c.req.param('id');
    if (config.get().models['kaze-main'].provider === id || config.get().models['kaze-small'].provider === id) {
      return c.json({ error: '它正被设为默认，先把别的服务商设为默认再删除' }, 400);
    }
    config.update({ providers: (config.get().providers ?? []).filter((x) => x.id !== id) });
    runtime.invalidate();
    return c.json({ ok: true });
  });
  app.post('/onboarding/intro', async (c) => {
    const { kind, text } = await c.req.json<{ kind: IntroKind; text: string }>();
    if (!['name', 'doing', 'style'].includes(kind) || !text?.trim()) return c.json({ error: 'bad request' }, 400);
    if (!memory.available) return c.json({ error: '还没有连接笔记文件夹' }, 400);
    try {
      return c.json(await introAnswer(gateway, memory, kind, text));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // ---------- 技能 ----------
  const fail = (c: { json: (b: unknown, s: 400) => Response }, e: unknown) => c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
  app.get('/skills', (c) => {
    const list = skills.list();
    // 提示词里每个启用的技能占一行，外加一段固定说明
    const active = list.filter((s) => s.enabled && !s.error);
    const resident = active.length ? 40 + active.reduce((n, s) => n + estimateTokens(`- ${s.name}：${s.description}`), 0) : 0;
    return c.json({ dir: skills.root, skills: list, resident, presets: skills.presets() });
  });
  app.get('/skills/:id', (c) => {
    try {
      return c.json({ content: skills.read(c.req.param('id')) });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post('/skills', async (c) => {
    const b = await c.req.json<{ name?: string; description?: string; body?: string; importFrom?: string; preset?: string; presets?: string[] }>();
    try {
      const out = b.importFrom
        ? skills.import(b.importFrom)
        : b.presets || b.preset
          ? skills.installPresets(b.presets ?? [b.preset!])
          : [skills.create(b.name ?? '', b.description ?? '', b.body ?? '')];
      runtime.invalidate();
      return c.json(out);
    } catch (e) {
      return fail(c, e);
    }
  });
  app.put('/skills/:id', async (c) => {
    const b = await c.req.json<{ content?: string; enabled?: boolean; name?: string; description?: string; body?: string }>();
    try {
      const id = c.req.param('id');
      if (b.content !== undefined) skills.save(id, b.content);
      else if (b.name !== undefined) skills.save(id, renderSkill(b.name, b.description ?? '', b.body ?? ''));
      if (b.enabled !== undefined) skills.setEnabled(id, b.enabled);
      runtime.invalidate();
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.delete('/skills/:id', (c) => {
    try {
      skills.remove(c.req.param('id'));
      runtime.invalidate();
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ---------- MCP ----------
  app.get('/mcp', (c) => c.json(mcp.status()));
  app.post('/mcp', async (c) => {
    const b = await c.req.json<{ json?: string } & Record<string, unknown>>();
    try {
      return c.json(b.json !== undefined ? mcp.importJson(b.json) : [mcp.add(b as Partial<McpServerConfig>)]);
    } catch (e) {
      return fail(c, e);
    }
  });
  app.put('/mcp/:id', async (c) => {
    try {
      await mcp.update(c.req.param('id'), await c.req.json());
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });
  app.post('/mcp/:id/restart', async (c) => {
    await mcp.connect(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.delete('/mcp/:id', async (c) => {
    await mcp.remove(c.req.param('id'));
    return c.json({ ok: true });
  });

  /** 填了 Key 且支持查询的服务商的账户余额（DeepSeek、Kimi） */
  app.get('/balance', async (c) => {
    const ids = Object.keys(BALANCE_SOURCES).filter((p) => gateway.apiKey(p));
    const out = await Promise.all(ids.map(async (p) => {
      try {
        return await fetchBalance(p, gateway.apiKey(p)!);
      } catch (e) {
        return { provider: p, providerName: BALANCE_SOURCES[p].name, topUpUrl: BALANCE_SOURCES[p].topUpUrl, error: (e as Error).message };
      }
    }));
    return c.json(out);
  });
  app.get('/usage/behavior', (c) => {
    const days = Number(c.req.query('days') ?? 14);
    if (!Number.isInteger(days) || days < 1 || days > 365) return c.json({ error: '范围应为 1 到 365 天' }, 400);
    return c.json(store.behaviorSince(Date.now() - days * 86_400_000));
  });
  app.get('/usage', (c) => {
    const days = Number(c.req.query('days') ?? 14);
    return c.json(store.usageSince(Date.now() - days * 86_400_000));
  });

  return app;
}
