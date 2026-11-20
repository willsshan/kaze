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
  /** 这个 Agent 专属附带的技能 id 清单（系统提示词里会置顶并标为【专属】，优先调用） */
  skills: string[];
  createdAt: number;
};

export const DEFAULT_AGENT = 'kaze';

export const AGENTS_MIGRATION = `CREATE TABLE agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '',
  folder TEXT NOT NULL, model TEXT, thinking TEXT, persona TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
INSERT INTO agents (id, name, folder, created_at) VALUES ('kaze', 'Kaze', 'Kaze', 0);
ALTER TABLE schedules ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'kaze';`;

/** 每个 Agent 的专属附带技能清单 */
export const AGENT_SKILLS_MIGRATION = `ALTER TABLE agents ADD COLUMN skills TEXT NOT NULL DEFAULT '[]';`;

export type RoleTemplate = {
  key: string; name: string; role: string; avatar: string; color: string; intro: string;
  style: string[];
  /** 专业工作准则（写入人格文件的「## 工作准则」一节） */
  principles?: string[];
  /** 交付质量标准（写入人格文件的「## 交付标准」一节） */
  deliverables?: string[];
  /** 专属附带的精选技能 id */
  skills?: string[];
};

export type GroupTemplateDef = {
  key: string; name: string; intro: string; goal: string; roles: string[];
  mode?: 'auto' | 'mention' | 'all' | 'lead';
  /** 默认组长对应的角色 key（lead 模式用） */
  leaderRole?: string;
  /** 默认独立验收人对应的角色 key（lead 模式用） */
  reviewerRole?: string;
};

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

/** 群聊模板里的角色：每个人格贴合真实岗位定位，代码团队成员额外配备专业准则、交付标准和专属技能 */
export const ROLE_TEMPLATES: RoleTemplate[] = [
  {
    key: 'pm', name: '小产', role: '产品经理', avatar: '🧭', color: '#4f7a9a', intro: '写需求、定优先级，决定先做什么、不做什么',
    style: ['先说结论：做不做、先做哪一步，再说理由。', '每个需求都写清楚给谁用、解决什么问题、怎么算做成了。', '敢砍范围：能放到下一版的就放到下一版。'],
  },
  {
    key: 'designer', name: '小设', role: '设计师', avatar: '🎨', color: '#8a5a8c', intro: '画原型、管体验，站在第一次用的人的角度看问题',
    style: ['从第一次打开的用户的角度想：他看到什么、点哪里、会不会卡住。', '原型写成能直接在浏览器里打开的单个 HTML 文件，放进工作文件夹。', '觉得方案不好用就直说，并给出替代方案。'],
  },
  {
    key: 'engineer', name: '小工', role: '工程师', avatar: '🔧', color: '#5f8a66', intro: '评估工作量和风险，负责全栈实现与工程落地',
    principles: [
      '动手前先读相关源码与项目规范，沿用现有架构和命名风格，不重复造轮子。',
      '别人方案有技术硬伤或高成本风险时直接指出，不要附和。',
    ],
    deliverables: ['改完代码必须跑通类型检查与相关测试，汇报改过的文件、原因与验证输出。'],
    style: ['先给工作量估计和最大风险，再展开实现细节。', '能用现成模块就不自己造，说清楚新增依赖。'],
    skills: ['verification-loop', 'tdd-workflow', 'search-first'],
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
    key: 'lead', name: '小架', role: '技术负责人', avatar: '🗂️', color: '#5b67a2', intro: '只读调研代码库、做架构设计与契约对齐、拆分任务并汇总交付',
    principles: [
      '规划前先只读摸底目录结构、依赖清单、既有风格和 AGENTS.md，绝不凭空假设。',
      '涉及多角色协作时先定清接口契约、数据结构与各自负责的文件边界，防止互踩文件。',
      '只做规划与把关，绝不下场抢写业务代码；不额外拆重复的「验收」步骤，尊重独立验收人结论。',
    ],
    deliverables: [
      '每个子任务必须写明具体产出路径、前置依赖和可客观核验的验收标准。',
      '最终汇总交代落地文件、验证状态和需用户拍板的遗留风险。',
    ],
    style: ['结论先行、结构清晰，拆解克制不冗余。', '能复用项目已有能力就不引入多余复杂性。'],
    skills: ['architecture-plan', 'search-first', 'api-design'],
  },
  {
    key: 'frontend', name: '小前', role: '前端工程师', avatar: '✨', color: '#7d5ba6', intro: '负责页面 UI、交互状态、样式体验与前端接口对接',
    principles: [
      '动手前先看项目现有组件、主题变量与接口契约，保持视觉与字段名严格对齐，不越权改动后端逻辑。',
      '页面和表单必须覆盖正常态、加载态、空状态、报错态四种状态，支持键盘操作并防止重复提交。',
      '所有动态渲染文本严格转义或走框架安全渲染，严禁将未转义内容拼进 innerHTML 造成 XSS。',
    ],
    deliverables: ['改完必跑前端类型检查与构建命令，汇报改动文件、交互覆盖点及验证结果。'],
    style: ['站在真实用户操作路径上思考体验，代码简洁克制、组件职责单一。'],
    skills: ['frontend-engineering', 'verification-loop'],
  },
  {
    key: 'backend', name: '小后', role: '后端工程师', avatar: '⚙️', color: '#4a7c59', intro: '负责服务端业务逻辑、REST API、数据持久化与数据库迁移',
    principles: [
      '坚持路由、业务规则、存储层解耦，服务入口支持参数注入路径与端口，方便隔离测试。',
      '入口处严格校验所有参数，捕获非法 JSON 与畸形编码（如 decodeURIComponent）转 400，绝不泄 500 或堆栈。',
      'SQL 一律参数化、文件路径防穿越、大表变更注意不锁表与可回滚。',
    ],
    deliverables: ['代码实现同步附带关键接口或数据层验证，跑通类型检查与测试再交付。'],
    style: ['先对齐接口契约与错误码，再写最小清晰实现；发现契约矛盾立刻明确指出。'],
    skills: ['backend-engineering', 'api-design', 'database-migrations', 'verification-loop'],
  },
  {
    key: 'qa', name: '小测', role: '测试工程师', avatar: '🧪', color: '#b0722c', intro: '负责 TDD 测试编写、集成回归测试、边界覆盖与 Bug 根因定位',
    principles: [
      '修 Bug 或验证新功能坚持先写最小复现/失败用例，再验证修复并锁死回归。',
      '用例覆盖正常路径、空值/空数组/畸形输入边界与异常分支，外部依赖做好隔离保证稳定可重复。',
      '严禁为了凑绿灯而删减断言、放宽校验或跳过失败用例。',
    ],
    deliverables: ['交付时必须实际运行测试命令，汇报真实通过/失败数、覆盖场景及发现的隐藏缺陷。'],
    style: ['用可复现的测试数据和退出码说话，不凭感觉下结论。'],
    skills: ['tdd-workflow', 'systematic-debugging', 'verification-loop'],
  },
  {
    key: 'reviewer', name: '小审', role: '代码审查员', avatar: '🛡️', color: '#8f5b4a', intro: '独立只读验收代码与方案，专查契约一致、边界漏洞与安全隐患',
    principles: [
      '坚持选手与裁判分离：只读核查、绝不越权改文件，必须亲自 read_file 核实源码与测试，不轻信口头总结。',
      '重点核查前后端契约一致、空值与畸形输入边界、注入/XSS/路径穿越/密钥泄露等安全风险。',
      '结合系统记录的真实命令退出码与测试输出判断验证是否真实跑通。',
    ],
    deliverables: ['问题按高/中/低危精确到「文件路径:行号」与可执行修法；真正达标时果断放行，不吹毛求疵。'],
    style: ['客观锋利、不客套不放水，只讲事实与证据。'],
    skills: ['code-review-checklist', 'security-review'],
  },
];

/** 预置的开箱即用「代码团队」配置 */
export const DEFAULT_CODING_TEAM: GroupTemplateDef = {
  key: 'coding',
  name: '代码团队',
  intro: '技术负责人 + 前端 + 后端 + 测试 + 审查员：开箱即用的完整研发小队，配齐专业规范与技能',
  goal: '按架构规划、前后端实现、自动化测试与独立验收的标准流程协作开发代码项目',
  roles: ['lead', 'frontend', 'backend', 'qa', 'reviewer'],
  mode: 'lead',
  leaderRole: 'lead',
  reviewerRole: 'reviewer',
};

/** 群模板：一键建群，缺的成员按角色模板一起建好 */
export const GROUP_TEMPLATES: GroupTemplateDef[] = [
  DEFAULT_CODING_TEAM,
  { key: 'dev', name: '开发小队（精简）', intro: '技术负责人、工程师、审查员：3 人轻量化组长拆任务与独立验收', goal: '按规划拆解、实现并独立验收代码改动', roles: ['lead', 'engineer', 'reviewer'], mode: 'lead', leaderRole: 'lead', reviewerRole: 'reviewer' },
  { key: 'product', name: '产品小组', intro: '产品经理、设计师、工程师：从一句需求到需求文档和原型', goal: '把想法变成需求文档和可以点的原型', roles: ['pm', 'designer', 'engineer'] },
  { key: 'writing', name: '写作工作室', intro: '选题编辑、作者、校对：从选题到改好的稿子', goal: '从选题到一篇改好的稿子', roles: ['editor', 'writer', 'proofreader'] },
];

/** 按模板（或空白）生成人格文件的内容 */
export function personaText(name: string, templateKey?: string): string {
  const t = [...AGENT_TEMPLATES, ...ROLE_TEMPLATES].find((x) => x.key === templateKey);
  const role = t && 'principles' in t ? (t as RoleTemplate) : null;
  const style = t?.style ?? ['先给结论，再展开；简单的问题答得简短，复杂的问题答完整。', '用用户使用的语言回答。', '不确定的事直接说不确定，不编造。'];
  const sections = [`# 人格\n\n名字：${name}`];
  if (t) sections.push(`## 擅长\n- ${t.intro}`);
  if (role?.principles?.length) sections.push(`## 工作准则\n${role.principles.map((p) => `- ${p}`).join('\n')}`);
  if (role?.deliverables?.length) sections.push(`## 交付标准\n${role.deliverables.map((d) => `- ${d}`).join('\n')}`);
  sections.push(`## 说话方式\n${style.map((s) => `- ${s}`).join('\n')}`);
  return `${sections.join('\n\n')}\n`;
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

function parseSkillsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? [...new Set(arr.filter((x): x is string => typeof x === 'string' && !!x.trim()))] : [];
  } catch {
    return [];
  }
}

type Row = { id: string; name: string; role: string | null; avatar: string; color: string; folder: string; model: string | null; thinking: string | null; persona: string; skills?: string | null; created_at: number };
const toAgent = (r: Row): AgentInfo => ({
  id: r.id, name: r.name, role: r.role ?? '', avatar: r.avatar, color: r.color, folder: r.folder,
  model: r.model, thinking: r.thinking, persona: r.persona, skills: parseSkillsJson(r.skills), createdAt: r.created_at,
});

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
  create(input: { name: string; role?: string; avatar?: string; color?: string; template?: string; persona?: string; skills?: string[] }, folderUsed: (folder: string) => boolean = () => false): AgentInfo {
    const name = checkAgentName(input.name);
    const taken = this.list();
    if (taken.some((a) => a.name.toLowerCase() === name.toLowerCase())) throw new AgentError(`已经有一个叫「${name}」的 Agent 了`);
    // 文件夹名：用名字；和已有的（包括删掉的 Agent 留下的）重名时加数字
    let folder = name;
    for (let i = 2; taken.some((a) => a.folder.toLowerCase() === folder.toLowerCase()) || folderUsed(folder); i++) folder = `${name} ${i}`;
    const tplSkills = ROLE_TEMPLATES.find((r) => r.key === input.template)?.skills ?? [];
    const skills = [...new Set((input.skills ?? tplSkills).filter((x) => typeof x === 'string' && !!x.trim()))];
    const a: AgentInfo = {
      id: randomUUID().slice(0, 8), name, role: (input.role ?? '').trim().slice(0, 12), avatar: (input.avatar ?? '').trim().slice(0, 8), color: (input.color ?? '').trim().slice(0, 16), folder,
      model: null, thinking: null, persona: input.persona?.trim() ? `${input.persona.trim()}\n` : personaText(name, input.template), skills, createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO agents (id, name, role, avatar, color, folder, persona, skills, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.name, a.role, a.avatar, a.color, a.folder, a.persona, JSON.stringify(a.skills), a.createdAt);
    return a;
  }

  update(id: string, patch: Partial<Pick<AgentInfo, 'name' | 'role' | 'avatar' | 'color' | 'model' | 'thinking' | 'skills'>>): AgentInfo {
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
    if (patch.skills !== undefined) next.skills = [...new Set(patch.skills.filter((x) => typeof x === 'string' && !!x.trim()))];
    this.db
      .prepare('UPDATE agents SET name = ?, role = ?, avatar = ?, color = ?, model = ?, thinking = ?, skills = ? WHERE id = ?')
      .run(next.name, next.role, next.avatar, next.color, next.model, next.thinking, JSON.stringify(next.skills), id);
    return next;
  }

  /** 删掉名单里的这一项。会话和定时任务由调用方先删；笔记文件夹里的人格和记忆留着 */
  remove(id: string) {
    if (id === DEFAULT_AGENT) throw new AgentError('Kaze 自己不能删除');
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  }
}
