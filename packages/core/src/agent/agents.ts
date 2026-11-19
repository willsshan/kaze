// 多个 Agent：每个有自己的名字、头像、人格、记忆、近况、会话和定时任务；「关于我」所有 Agent 共享。
// 名单存在数据库里；人格和记忆存在笔记文件夹的 Kaze/Agents/<folder>/ 下，folder 创建后不变（改名只改显示的名字）。
import { randomUUID } from 'node:crypto';
import type { DB } from '../sqlite.ts';

export type AgentInfo = {
  id: string; name: string;
  /** 职位：一两个词，群聊里显示在名字旁边，也用来判断一个问题该谁回答；空字符串表示没有 */
  role: string;
  /** 头像：一个 emoji；空字符串是 Kaze 自己的风纹头像 */
  avatar: string;
  /** 头像底色，空字符串用默认 */
  color: string;
  /** 记忆目录 Kaze/Agents/<folder>/ */
  folder: string;
  /** 这个 Agent 新对话默认用的模型，null 跟随设置里的默认 */
  model: string | null; thinking: string | null;
  /** 创建时选的人格模板：笔记文件夹里还没有人格文件时用它 */
  persona: string;
  createdAt: number;
};

export const DEFAULT_AGENT = 'kaze';

export const AGENTS_MIGRATION = `CREATE TABLE agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '',
  folder TEXT NOT NULL, model TEXT, thinking TEXT, persona TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
INSERT INTO agents (id, name, folder, created_at) VALUES ('kaze', 'Kaze', 'Kaze', 0);
ALTER TABLE schedules ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'kaze';`;

/** 新建 Agent 时可选的人格模板 */
export const AGENT_TEMPLATES: { key: string; name: string; avatar: string; color: string; intro: string; style: string[] }[] = [
  {
    key: 'life', name: '生活助理', avatar: '🌿', color: '#7e9c82', intro: '帮你打理日常：日程、提醒、购物清单、出行和生活琐事',
    style: ['语气温和、像朋友一样说话，不说教。', '能直接帮忙做的事就直接做，做完用一两句话说清楚。', '涉及时间、地点、金额的，复述一遍让用户确认。'],
  },
  {
    key: 'work', name: '工作搭子', avatar: '☕', color: '#a8691b', intro: '陪你干活：整理思路、写文档、改代码、拆任务、跟进进度',
    style: ['先给结论和下一步，再展开；能用列表就不用大段文字。', '主动指出风险、遗漏和不一致的地方，但不替用户做决定。', '用户在忙时回答尽量短。'],
  },
  {
    key: 'writing', name: '写作伙伴', avatar: '✍️', color: '#8a5a8c', intro: '陪你写东西：找选题、搭结构、改稿、润色，保留你自己的文风',
    style: ['先问清楚写给谁看、想达到什么效果，再动笔。', '改稿时说明改了什么、为什么改，保留用户原有的语气和用词习惯。', '给建议多于直接重写，除非用户要求。'],
  },
];

/** 群聊模板里的角色：每个人格刻意写得不一样，至少一个负责挑毛病，免得大家互相附和 */
export const ROLE_TEMPLATES: { key: string; name: string; role: string; avatar: string; color: string; intro: string; style: string[] }[] = [
  {
    key: 'pm', name: '小产', role: '产品经理', avatar: '🧭', color: '#4f7a9a', intro: '写需求、定优先级，决定先做什么、不做什么',
    style: ['先说结论：做不做、先做哪一步，再说理由。', '每个需求都写清楚给谁用、解决什么问题、怎么算做成了。', '敢砍范围：能放到下一版的就放到下一版。'],
  },
  {
    key: 'designer', name: '小设', role: '设计师', avatar: '🎨', color: '#8a5a8c', intro: '画原型、管体验，站在第一次用的人的角度看问题',
    style: ['从第一次打开的用户的角度想：他看到什么、点哪里、会不会卡住。', '原型写成能直接在浏览器里打开的单个 HTML 文件，放进工作文件夹。', '觉得方案不好用就直说，并给出替代方案。'],
  },
  {
    key: 'engineer', name: '小工', role: '工程师', avatar: '🔧', color: '#5f8a66', intro: '评估工作量和风险，指出做不到或代价大的地方',
    style: ['先给工作量估计（几天）和最大的风险。', '别人的方案有技术问题就直接指出来，这是你的职责，不要附和。', '能用现成的就不自己造；说清楚依赖什么。'],
  },
  {
    key: 'editor', name: '小编', role: '选题编辑', avatar: '📚', color: '#9a4f5f', intro: '找选题、定角度，想清楚写给谁看',
    style: ['先问清楚写给谁看、想让读者读完做什么。', '一次给三个角度不同的选题，各一句话说明为什么值得写。', '选题太大就拆小，一篇只讲一件事。'],
  },
  {
    key: 'writer', name: '小文', role: '作者', avatar: '✍️', color: '#a8691b', intro: '写初稿、改稿，保留用户自己的文风',
    style: ['照提纲写，开头三句话内说清楚这篇讲什么。', '保留用户的语气和用词习惯，不写套话。', '长稿写成文件放进工作文件夹，群里只说写到哪了。'],
  },
  {
    key: 'proofreader', name: '小校', role: '校对', avatar: '🔍', color: '#4f7a9a', intro: '查事实、错字和逻辑漏洞，专门挑毛病',
    style: ['逐句查事实、数字、错别字和前后矛盾，列出位置和改法。', '你的职责就是挑毛病：没找到问题时才说没问题，不要客套。', '只指出问题和建议，不替作者重写整段。'],
  },
  {
    key: 'lead', name: '小架', role: '技术负责人', avatar: '🗂️', color: '#5b67a2', intro: '拆需求、定方案、分派子任务并把控交付标准',
    style: ['先调研现状再拆任务，每步写清交付物和验收标准。', '只做规划和把关，不自己下场抢写代码；尊重独立验收人的意见。', '最后用几句话汇总交付结果和遗留风险。'],
  },
  {
    key: 'reviewer', name: '小审', role: '代码审查员', avatar: '🛡️', color: '#8f5b4a', intro: '独立验收代码、文档与方案，专门查漏洞、边界和遗漏',
    style: ['只查不改，优先直接读实际文件核实，不轻信口头汇报。', '严格对照验收标准找硬伤、边界情况和安全隐患，不客套不放水。', '给出可执行的问题清单和修改方向，确认达标再放行。'],
  },
];

/** 群模板：一键建群，缺的成员按角色模板一起建好 */
export const GROUP_TEMPLATES: { key: string; name: string; intro: string; goal: string; roles: string[]; mode?: 'auto' | 'mention' | 'all' | 'lead' }[] = [
  { key: 'product', name: '产品小组', intro: '产品经理、设计师、工程师：从一句需求到需求文档和原型', goal: '把想法变成需求文档和可以点的原型', roles: ['pm', 'designer', 'engineer'] },
  { key: 'writing', name: '写作工作室', intro: '选题编辑、作者、校对：从选题到改好的稿子', goal: '从选题到一篇改好的稿子', roles: ['editor', 'writer', 'proofreader'] },
  { key: 'dev', name: '开发小队', intro: '技术负责人、工程师、审查员：组长只读拆任务，成员隔离执行，独立验收把关', goal: '按规划拆解、实现并独立验收代码改动', roles: ['lead', 'engineer', 'reviewer'], mode: 'lead' },
];

/** 按模板（或空白）生成人格文件的内容 */
export function personaText(name: string, templateKey?: string): string {
  const t = [...AGENT_TEMPLATES, ...ROLE_TEMPLATES].find((x) => x.key === templateKey);
  const style = t?.style ?? ['先给结论，再展开；简单的问题答得简短，复杂的问题答完整。', '用用户使用的语言回答。', '不确定的事直接说不确定，不编造。'];
  return `# 人格\n\n名字：${name}\n${t ? `\n## 擅长\n- ${t.intro}\n` : ''}\n## 说话方式\n${style.map((s) => `- ${s}`).join('\n')}\n`;
}

export class AgentError extends Error {}

/** 名字要能当文件夹名：不能有 / \ : * ? " < > |，不能以点开头 */
export function checkAgentName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) throw new AgentError('给 Agent 起个名字');
  if (Array.from(name).length > 16) throw new AgentError('名字最多 16 个字');
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || name.startsWith('.')) throw new AgentError('名字里不能有 / \\ : * ? " < > | 这些符号，也不能以「.」开头');
  return name;
}

type Row = { id: string; name: string; role: string | null; avatar: string; color: string; folder: string; model: string | null; thinking: string | null; persona: string; created_at: number };
const toAgent = (r: Row): AgentInfo => ({ id: r.id, name: r.name, role: r.role ?? '', avatar: r.avatar, color: r.color, folder: r.folder, model: r.model, thinking: r.thinking, persona: r.persona, createdAt: r.created_at });

export class Agents {
  constructor(private readonly db: DB) {}

  /** Kaze 自己排第一，其余按创建先后 */
  list(): AgentInfo[] {
    return (this.db.prepare('SELECT * FROM agents ORDER BY created_at, rowid').all() as Row[]).map(toAgent);
  }

  get(id: string): AgentInfo | undefined {
    const r = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    return r && toAgent(r);
  }

  /** 名字被占用时换一个：工作搭子 → 工作搭子 2（导入角色卡时用） */
  freeName(raw: string): string {
    const base = checkAgentName(raw);
    const taken = new Set(this.list().map((a) => a.name.toLowerCase()));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${Array.from(base).slice(0, 13).join('')} ${i}`;
    return name;
  }

  /** 找不到（比如被删了）就当作 Kaze */
  resolve(id: string | null | undefined): AgentInfo {
    return (id ? this.get(id) : undefined) ?? this.get(DEFAULT_AGENT)!;
  }

  /** folderUsed：笔记文件夹里这个目录是不是已经有东西了（删掉的 Agent 留下的记忆），有就换一个，免得新 Agent 接着用旧记忆 */
  create(input: { name: string; role?: string; avatar?: string; color?: string; template?: string; persona?: string }, folderUsed: (folder: string) => boolean = () => false): AgentInfo {
    const name = checkAgentName(input.name);
    const taken = this.list();
    if (taken.some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new AgentError(`已经有一个叫「${name}」的 Agent 了`);
    // 文件夹名：用名字；和已有的（包括删掉的 Agent 留下的）重名时加数字
    let folder = name;
    for (let i = 2; taken.some((a) => a.folder.toLowerCase() === folder.toLowerCase()) || folderUsed(folder); i++) folder = `${name} ${i}`;
    const a: AgentInfo = {
      id: randomUUID().slice(0, 8), name, role: (input.role ?? '').trim().slice(0, 12), avatar: (input.avatar ?? '').trim().slice(0, 8), color: (input.color ?? '').trim().slice(0, 16), folder,
      model: null, thinking: null, persona: input.persona?.trim() ? `${input.persona.trim()}\n` : personaText(name, input.template), createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO agents (id, name, role, avatar, color, folder, persona, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.name, a.role, a.avatar, a.color, a.folder, a.persona, a.createdAt);
    return a;
  }

  update(id: string, patch: Partial<Pick<AgentInfo, 'name' | 'role' | 'avatar' | 'color' | 'model' | 'thinking'>>): AgentInfo {
    const cur = this.get(id);
    if (!cur) throw new AgentError('没有这个 Agent');
    const next = { ...cur };
    if (patch.name !== undefined) {
      next.name = checkAgentName(patch.name);
      if (this.list().some((a) => a.id !== id && a.name.toLowerCase() === next.name.toLowerCase())) throw new AgentError(`已经有一个叫「${next.name}」的 Agent 了`);
    }
    if (patch.role !== undefined) next.role = patch.role.trim().slice(0, 12);
    if (patch.avatar !== undefined) next.avatar = patch.avatar.trim().slice(0, 8);
    if (patch.color !== undefined) next.color = patch.color.trim().slice(0, 16);
    if (patch.model !== undefined) next.model = patch.model;
    if (patch.thinking !== undefined) next.thinking = patch.thinking;
    this.db
      .prepare('UPDATE agents SET name = ?, role = ?, avatar = ?, color = ?, model = ?, thinking = ? WHERE id = ?')
      .run(next.name, next.role, next.avatar, next.color, next.model, next.thinking, id);
    return next;
  }

  /** 删掉名单里的这一项。会话和定时任务由调用方先删；笔记文件夹里的人格和记忆留着 */
  remove(id: string) {
    if (id === DEFAULT_AGENT) throw new AgentError('Kaze 自己不能删除');
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  }
}
