// 群聊：用户把几个 Agent 拉进一个群，@ 谁谁就接活，成员看得到彼此的发言、能互相接力。
// 一个群有好几个话题（就是群里的对话）：话题是 sessions 里 agent_id 为群 id 的一行，发言存在 group_messages；
// 每个成员在每个话题里背后有一个自己的对话（parent_id 指向话题），用它自己的人格、记忆、模型和工具，
// 轮到它说话时把它没看过的新发言整理成一条消息发给它，它的回答再记回群里。
// 群公告是笔记文件夹里的 Kaze/群聊/<群名>.md：目标、已定的事、待办，成员发言前都会看到。
import { randomUUID } from 'node:crypto';
import type { DB } from '../sqlite.ts';
import { KAZE_AREA } from '../vault/vault.ts';
import type { AgentInfo } from '../agent/agents.ts';
import type { GroupMessage } from '../store.ts';

/** 没 @ 人时谁回答：挑一个最合适的 / 只回应 @ 的 / 所有人 / 组长拆任务（只读规划→隔离执行→独立验收） */
export type GroupMode = 'auto' | 'mention' | 'all' | 'lead';
export const GROUP_MODES: GroupMode[] = ['auto', 'mention', 'all', 'lead'];

export type GroupInfo = {
  id: string; name: string;
  /** 成员的 Agent id，按发言顺序 */
  members: string[];
  /** 群公告文件名 Kaze/群聊/<folder>.md，创建后不变（改群名不改文件） */
  folder: string;
  /** 新话题默认绑定的工作文件夹 */
  workspace: string | null;
  mode: GroupMode;
  /** 一条消息最多接力几次 */
  relayCap: number;
  /** 组长拆任务模式下的组长 Agent id；null 默认群里第一位成员 */
  leader: string | null;
  /** 组长拆任务模式下的默认独立验收人 Agent id；null 自动挑选非执行成员 */
  reviewer: string | null;
  createdAt: number;
};

export const GROUP_PREFIX = 'g-';
export const GROUP_DIR = `${KAZE_AREA}/群聊`;
export const RELAY_CAP = { default: 6, min: 2, max: 12 };

export const GROUPS_MIGRATION = `CREATE TABLE groups (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, members TEXT NOT NULL, folder TEXT NOT NULL, workspace TEXT,
  mode TEXT NOT NULL DEFAULT 'auto', relay_cap INTEGER NOT NULL DEFAULT 6, created_at INTEGER NOT NULL);
CREATE TABLE group_messages (
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, speaker TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, PRIMARY KEY (session_id, seq));
ALTER TABLE sessions ADD COLUMN parent_id TEXT;
ALTER TABLE sessions ADD COLUMN seen_upto INTEGER NOT NULL DEFAULT 0;
CREATE INDEX sessions_parent ON sessions(parent_id);
ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT '';`;

/** 群聊第二版：组长拆任务编排（组长与默认独立验收人） */
export const GROUPS_V2_MIGRATION = `ALTER TABLE groups ADD COLUMN leader TEXT;
ALTER TABLE groups ADD COLUMN reviewer TEXT;`;

export class GroupError extends Error {}

export const isGroupId = (id: string | null | undefined): id is string => !!id && id.startsWith(GROUP_PREFIX);

export function noticePath(folder: string): string {
  return `${GROUP_DIR}/${folder}.md`;
}

export function noticeTemplate(name: string, goal?: string): string {
  return `# ${name}\n\n## 目标\n${goal?.trim() ? `- ${goal.trim()}\n` : ''}\n## 已定的事\n\n## 待办\n`;
}

function checkName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) throw new GroupError('给群起个名字');
  if (Array.from(name).length > 16) throw new GroupError('群名最多 16 个字');
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || name.startsWith('.')) throw new GroupError('群名里不能有 / \\ : * ? " < > | 这些符号，也不能以「.」开头');
  return name;
}

type Row = { id: string; name: string; members: string; folder: string; workspace: string | null; mode: string; relay_cap: number; leader?: string | null; reviewer?: string | null; created_at: number };
const toGroup = (r: Row): GroupInfo => ({
  id: r.id, name: r.name, members: JSON.parse(r.members) as string[], folder: r.folder, workspace: r.workspace,
  mode: (GROUP_MODES as string[]).includes(r.mode) ? (r.mode as GroupMode) : 'auto', relayCap: r.relay_cap,
  leader: r.leader ?? null, reviewer: r.reviewer ?? null, createdAt: r.created_at,
});

export class Groups {
  constructor(private readonly db: DB) {}

  list(): GroupInfo[] {
    return (this.db.prepare('SELECT * FROM groups ORDER BY created_at, rowid').all() as Row[]).map(toGroup);
  }

  get(id: string): GroupInfo | undefined {
    const r = this.db.prepare('SELECT * FROM groups WHERE id = ?').get(id) as Row | undefined;
    return r && toGroup(r);
  }

  /** 某个 Agent 在哪些群里 */
  of(agentId: string): GroupInfo[] {
    return this.list().filter((g) => g.members.includes(agentId));
  }

  create(
    input: { name: string; members: string[]; workspace?: string | null; mode?: GroupMode; leader?: string | null; reviewer?: string | null },
    folderUsed: (folder: string) => boolean = () => false,
  ): GroupInfo {
    const name = checkName(input.name);
    const taken = this.list();
    if (taken.some((g) => g.name.toLowerCase() === name.toLowerCase())) throw new GroupError(`已经有一个叫「${name}」的群了`);
    const members = [...new Set(input.members)];
    if (members.length < 2) throw new GroupError('群里至少要有 2 个成员');
    const mode = input.mode && GROUP_MODES.includes(input.mode) ? input.mode : 'auto';
    const leader = input.leader && members.includes(input.leader) ? input.leader : null;
    const reviewer = input.reviewer && members.includes(input.reviewer) ? input.reviewer : null;
    let folder = name;
    for (let i = 2; taken.some((g) => g.folder.toLowerCase() === folder.toLowerCase()) || folderUsed(folder); i++) folder = `${name} ${i}`;
    const g: GroupInfo = {
      id: GROUP_PREFIX + randomUUID().slice(0, 8), name, members, folder, workspace: input.workspace ?? null,
      mode, relayCap: RELAY_CAP.default, leader, reviewer, createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO groups (id, name, members, folder, workspace, mode, relay_cap, leader, reviewer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(g.id, g.name, JSON.stringify(g.members), g.folder, g.workspace, g.mode, g.relayCap, g.leader, g.reviewer, g.createdAt);
    return g;
  }

  update(id: string, patch: { name?: string; members?: string[]; workspace?: string | null; mode?: GroupMode; relayCap?: number; leader?: string | null; reviewer?: string | null }): GroupInfo {
    const cur = this.get(id);
    if (!cur) throw new GroupError('没有这个群');
    const next = { ...cur };
    if (patch.name !== undefined) {
      next.name = checkName(patch.name);
      if (this.list().some((g) => g.id !== id && g.name.toLowerCase() === next.name.toLowerCase())) throw new GroupError(`已经有一个叫「${next.name}」的群了`);
    }
    if (patch.members !== undefined) {
      next.members = [...new Set(patch.members)];
      if (next.members.length < 2) throw new GroupError('群里至少要有 2 个成员');
    }
    if (patch.workspace !== undefined) next.workspace = patch.workspace;
    if (patch.mode !== undefined) {
      if (!GROUP_MODES.includes(patch.mode)) throw new GroupError('不认识的回答方式');
      next.mode = patch.mode;
    }
    if (patch.relayCap !== undefined) next.relayCap = Math.min(RELAY_CAP.max, Math.max(RELAY_CAP.min, Math.round(patch.relayCap)));
    if (patch.leader !== undefined) {
      if (patch.leader !== null && !next.members.includes(patch.leader)) throw new GroupError('组长必须是群里的成员');
      next.leader = patch.leader;
    }
    if (patch.reviewer !== undefined) {
      if (patch.reviewer !== null && !next.members.includes(patch.reviewer)) throw new GroupError('验收人必须是群里的成员');
      next.reviewer = patch.reviewer;
    }
    // 成员被移出时自动清掉失效的组长或验收人指定
    if (next.leader && !next.members.includes(next.leader)) next.leader = null;
    if (next.reviewer && !next.members.includes(next.reviewer)) next.reviewer = null;
    this.db
      .prepare('UPDATE groups SET name = ?, members = ?, workspace = ?, mode = ?, relay_cap = ?, leader = ?, reviewer = ? WHERE id = ?')
      .run(next.name, JSON.stringify(next.members), next.workspace, next.mode, next.relayCap, next.leader, next.reviewer, id);
    return next;
  }

  remove(id: string) {
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(id);
  }

  /** Agent 被删了：从所有群里移出；只剩不到 2 个人的群也留着，用户可以再拉人 */
  dropMember(agentId: string) {
    for (const g of this.of(agentId)) {
      const members = g.members.filter((m) => m !== agentId);
      const leader = g.leader === agentId ? null : g.leader;
      const reviewer = g.reviewer === agentId ? null : g.reviewer;
      this.db.prepare('UPDATE groups SET members = ?, leader = ?, reviewer = ? WHERE id = ?').run(JSON.stringify(members), leader, reviewer, g.id);
    }
  }
}

// ---------- 发言规则里用到的小函数 ----------

type Member = Pick<AgentInfo, 'id' | 'name' | 'role'>;

/** 消息里 @ 了谁：按出现的先后；@所有人 单独标出。名字长的优先匹配（「小产品」不会被当成「小产」） */
export function parseMentions(text: string, members: Member[]): { all: boolean; ids: string[] } {
  const byLength = [...members].sort((a, b) => Array.from(b.name).length - Array.from(a.name).length);
  const ids: string[] = [];
  let all = false;
  const re = /[@＠]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const rest = text.slice(m.index + 1);
    if (/^(所有人|全体成员|全体|大家|all\b)/i.test(rest)) { all = true; continue; }
    // 一般是 @名字；模型偶尔在 @ 和名字之间多吐几个乱字符（@sveč小设），在 @ 后面这一小段里找名字
    const token = /^[^\s，,。:：；;！!？?、]{1,24}/.exec(rest)?.[0] ?? '';
    const hit = byLength.find((x) => rest.startsWith(x.name)) ?? byLength.find((x) => token.includes(x.name));
    if (hit && !ids.includes(hit.id)) ids.push(hit.id);
  }
  return { all, ids };
}

/** 成员说「没有补充」：界面上只显示一行 */
export function isPass(text: string): boolean {
  return /^[\s（(【]*没有(什么)?补充[\s）)】。.!！]*$/.test(text);
}

/** 名字（职位） */
export const label = (a: Member) => (a.role ? `${a.name}（${a.role}）` : a.name);

/** 为什么轮到这个成员说话 */
export type TurnReason =
  | { kind: 'mention' }
  | { kind: 'all' }
  | { kind: 'relay'; from: string }
  | { kind: 'route'; why: string };

/**
 * 发给某个成员的一条消息：它上次说话之后群里的新发言（它自己说的不重复给），
 * 群公告有变化时附上全文，最后说明为什么轮到它、这次该怎么说。
 */
export function renderDelta(o: {
  me: Member; members: Member[]; messages: GroupMessage[]; reason: TurnReason;
  notice?: { path: string; text: string } | null;
}): string {
  const byId = new Map(o.members.map((m) => [m.id, m]));
  const name = (id: string) => (byId.get(id) ? label(byId.get(id)!) : '一位已经离开的成员');
  const lines: string[] = [];
  for (const m of o.messages) {
    if (m.kind === 'user') lines.push(`用户：${m.text}`);
    else if (m.kind === 'agent' && m.speaker !== o.me.id) lines.push(`${name(m.speaker)}：${m.text}`);
    else if (m.kind === 'pass' && m.speaker !== o.me.id) lines.push(`${name(m.speaker)}：没有补充`);
  }
  const parts: string[] = [];
  if (o.notice) parts.push(`【群公告（${o.notice.path}）】\n${o.notice.text.trim() || '（还是空的）'}`);
  parts.push(lines.length ? `【群里的新消息】\n${lines.join('\n\n')}` : '【群里没有新消息】');
  const r = o.reason;
  const turn =
    r.kind === 'relay' ? `${name(r.from)} @ 了你，现在轮到你（${o.me.name}）接着做。`
    : r.kind === 'all' ? `用户 @ 了所有人：每人依次说一次，现在轮到你（${o.me.name}）。这一轮不要 @ 别人接力；前面的人说过的不要重复，没有新内容就只回答「没有补充」。`
    : r.kind === 'route' ? `用户没有点名，Kaze 判断这条最适合由你（${o.me.name}）来回答：${r.why}。`
    : `用户 @ 了你，现在轮到你（${o.me.name}）发言。`;
  parts.push(`【轮到你了】\n${turn}`);
  return parts.join('\n\n');
}

/** 系统提示词里的「群聊」一节：成员名单和群里的规矩（话题中途不变，能命中缓存） */
export function groupSection(o: { group: Pick<GroupInfo, 'name'>; me: Member; members: (Member & { intro?: string })[]; noticePath: string | null }): string {
  const list = o.members.map((m) => `- ${label(m)}${m.id === o.me.id ? '：就是你' : m.intro ? `：${m.intro}` : ''}`).join('\n');
  return (
    `## 群聊\n你现在在用户建的群「${o.group.name}」里，和其他 Agent 一起帮用户干活。成员：\n${list}\n` +
    (o.noticePath ? `群公告在 ${o.noticePath}：这个群的目标、已定的事、待办。群公告里已定的事，大家都要遵守。\n` : '') +
    '\n规矩：\n' +
    `- 群里的新消息会整理好发给你，每条写成「名字（职位）：内容」，用户的话写成「用户：」。你看得到这个话题里所有人的发言。\n` +
    `- 你只代表自己（${o.me.name}）说话：不要替别人回答，不要写别人的台词，也不要替用户做决定。\n` +
    '- 像在群里说话：简短、直接，一次发言一般不超过 150 字，不写小标题、不列长清单。长的内容（需求文档、原型、代码）写成文件，群里只说结论和放在哪。\n' +
    '- 别人说过的不要重复；同意就简单说同意并补充新的，不同意就直说并给出理由。没有新内容时只回答「没有补充」四个字。\n' +
    `- 需要别的成员接着做时，在回答最后 @ 他的名字（比如 @${o.members.find((m) => m.id !== o.me.id)?.name ?? '名字'}），写清楚要他做什么；不需要就不要 @ 人。用户 @ 了所有人的那一轮不要 @ 别人。\n` +
    (o.noticePath ? `- 用户说「定了」「就这么办」「记下来」时，用 edit_note 把结论写进群公告的「已定的事」，再告诉用户记好了。\n` : '') +
    '- 你的记忆和人格只属于你；群里别的成员看不到你的私人记忆，你也看不到他们的。'
  );
}

/** 没 @ 人时，让小模型挑一个最合适的成员 */
export const ROUTE_PROMPT = `你在帮一个群聊决定这条消息由谁来回答。给你成员名单（名字、职位、擅长什么）、最近几条发言和用户的新消息，挑出最适合回答的一个人。
只输出一个 JSON：{"who":"名字","why":"不超过 12 个字的理由，比如：问的是工作量"}`;

export function routeInput(members: (Member & { intro?: string })[], recent: string[], text: string): string {
  return [
    `【成员】\n${members.map((m) => `- ${label(m)}${m.intro ? `：${m.intro}` : ''}`).join('\n')}`,
    recent.length ? `【最近的发言】\n${recent.join('\n')}` : '',
    `【用户的新消息】\n${text}`,
  ].filter(Boolean).join('\n\n');
}

/** 人格文件里「## 擅长」下的第一条，当作这个成员一句话的介绍 */
export function introOf(persona: string): string {
  const m = /##\s*擅长\s*\n+-\s*(.+)/.exec(persona);
  return m ? m[1].trim().slice(0, 40) : '';
}
