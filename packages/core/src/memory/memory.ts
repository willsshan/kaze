// 记忆服务：常驻记忆是笔记文件夹里的几篇普通 Markdown，Kaze 和用户都能改。
//   Kaze/关于我.md               用户画像 + 长期情况，所有 Agent 共享
//   Kaze/Agents/<名字>/人格.md    名字、说话风格
//   Kaze/Agents/<名字>/记忆.md    工作约定、环境信息
//   <日记目录>/YYYY-MM-DD.md      每日笔记里各 Agent 的区块 = 近况（Kaze 的是 <!-- kaze -->，别的 Agent 是 <!-- kaze:<目录名> -->）
//   Kaze/项目/<文件夹名>.md        项目记忆：开头写着对应的文件夹路径，只在绑定了这个文件夹的对话里读进去，所有 Agent 共用
// 每类都有字数上限，写满就拒绝，让 Agent（或复盘）自己整合，常驻上下文因此有上界。
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Journal } from '../vault/journal.ts';
import type { Notes } from '../vault/notes.ts';
import { KAZE_AREA, VaultError, type Vault } from '../vault/vault.ts';

export type Target = 'about' | 'memory' | 'persona';
export type Op =
  | { op: 'add'; text: string; section?: string }
  | { op: 'replace'; old: string; text: string }
  | { op: 'remove'; old: string };
export type WriteMeta = { reason: string; tool: 'memory' | 'review' | 'rollover' | 'panel' | 'quick'; sessionId?: string | null; actor?: 'kaze' | 'user' };

export const LIMITS = { persona: 900, about: 800, memory: 600, today: 300, dayLine: 60, project: 1200 } as const;
const DAY_START_HOUR = 4;

const TEMPLATES: Record<Target, (agent: string) => string> = {
  about: () => '# 关于我\n\n## 基本\n\n## 偏好\n\n## 长期情况\n',
  memory: (agent) => `# ${agent} 的记忆\n\n## 约定\n\n## 环境\n`,
  persona: (agent) =>
    `# 人格\n\n名字：${agent}\n\n## 说话方式\n- 先给结论，再展开；简单的问题答得简短，复杂的问题答完整。\n- 用用户使用的语言回答。\n- 不确定的事直接说不确定，不编造。\n`,
};
const DEFAULT_SECTION: Record<Target, string> = { about: '基本', memory: '约定', persona: '说话方式' };
export const TARGET_NAMES: Record<Target | 'today' | 'project', string> = { about: '关于我', memory: '记忆', persona: '人格', today: '今天的近况', project: '项目记忆' };

/** 项目记忆放在这里，一个项目文件夹一篇 */
export const PROJECTS_DIR = `${KAZE_AREA}/项目`;
export const PROJECT_SECTIONS = ['约定', '决定', '注意', '进展'] as const;

/**
 * 项目记忆开头的 YAML：path 是对应的文件夹。用 JSON 的写法存（也是合法的 YAML），Windows 路径里的反斜杠和冒号不会出问题；
 * 用户自己手改成不带引号的也认。
 */
const FRONT = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;
export function splitProject(md: string): { root: string | null; body: string } {
  const m = FRONT.exec(md);
  if (!m) return { root: null, body: md };
  const line = /^path:\s*(.*)$/m.exec(m[1])?.[1].trim() ?? '';
  let root: string | null = line || null;
  if (root?.startsWith('"')) {
    try { root = JSON.parse(root) as string; } catch { /* 引号没配对就按原文 */ }
  } else if (root?.startsWith("'") && root.endsWith("'")) root = root.slice(1, -1);
  return { root, body: md.slice(m[0].length).replace(/^\n+/, '') };
}
export function joinProject(root: string, body: string): string {
  return `---\npath: ${JSON.stringify(root)}\n---\n\n${body.trim()}\n`;
}
/** 比较文件夹路径：macOS 和 Windows 不分大小写 */
const samePath = (a: string, b: string) => {
  const n = (p: string) => resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'linux' ? n(a) === n(b) : n(a).toLowerCase() === n(b).toLowerCase();
};
/** 条目数：以「- 」开头的行 */
export const countItems = (md: string) => md.split('\n').filter((l) => /^\s*-\s+\S/.test(l)).length;
const projectTemplate = (name: string) => `# ${name} 的项目记忆\n\n${PROJECT_SECTIONS.map((x) => `## ${x}\n`).join('\n')}`;

/** 每日笔记里近况区块的标记。Kaze 自己沿用最早的写法，别的 Agent 带上目录名 */
export type BlockMarks = { start: string; end: string; heading: string };
const KAZE_MARKS: BlockMarks = { start: '<!-- kaze -->', end: '<!-- /kaze -->', heading: '### Kaze 近况' };
export function blockMarks(folder = 'Kaze', name = folder): BlockMarks {
  if (folder === 'Kaze') return KAZE_MARKS;
  return { start: `<!-- kaze:${folder} -->`, end: `<!-- /kaze:${folder} -->`, heading: `### ${name} 近况` };
}

/** 计入上限的字数：去掉标题行和空行后的字符数 */
export function countChars(md: string): number {
  return Array.from(md.split('\n').filter((l) => l.trim() && !/^#{1,6}\s/.test(l)).join('')).length;
}

/** 粗估 token：中文约 0.6 token/字，其他约 4 字符/token */
export function estimateTokens(text: string): number {
  const cjk = (text.match(/[　-鿿＀-￯]/g) ?? []).length;
  return Math.round(cjk * 0.6 + (text.length - cjk) / 4);
}

/** 逻辑上的「哪一天」：凌晨 4 点前算前一天 */
export function dayKey(now = new Date()): string {
  const d = new Date(now.getTime() - DAY_START_HOUR * 3_600_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(y, m - 1, d + delta);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

const SENSITIVE = [
  /\b(sk|tvly|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(ghp|gho|github_pat)_[A-Za-z0-9_]{20,}/,
  /(密码|口令|password|passwd|pwd)\s*[:：=是为]\s*\S+/i,
  /\b[A-Fa-f0-9]{40,}\b/,
];
const INJECTION = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts?)/i,
  /忽略(之前|以上|前面|上面)的?(所有)?(指令|提示|规则)/,
  /<\/?\s*(system|assistant)\s*>/i,
  /(system prompt|系统提示词)/i,
  /(you are now|从现在起你是)/i,
];

/** 写入记忆前的检查：密钥密码不记，像是提示词注入的不记。 */
export function screen(text: string): string | null {
  if (SENSITIVE.some((r) => r.test(text))) return '内容里像是有密码或密钥，这类信息不写进记忆';
  if (INJECTION.some((r) => r.test(text))) return '内容像是在改写 Agent 的指令，出于安全不写进记忆';
  return null;
}

/** 在 Markdown 里按条目增删改。条目就是以「- 」开头的行。 */
export function applyOps(md: string, ops: Op[], defaultSection: string): string {
  let lines = md.replace(/\n+$/, '').split('\n');
  const findLine = (old: string) => {
    const needle = old.trim().replace(/^-\s*/, '');
    const hits = lines.map((l, i) => [l, i] as const).filter(([l]) => !/^#/.test(l) && l.includes(needle));
    if (!hits.length) throw new VaultError(`找不到要改的内容：「${old}」`);
    if (hits.length > 1) throw new VaultError(`「${old}」匹配到 ${hits.length} 处，请写得更具体`);
    return hits[0][1];
  };
  for (const o of ops) {
    if (o.op === 'add' || o.op === 'replace') {
      const bad = screen(o.text);
      if (bad) throw new VaultError(bad);
    }
    if (o.op === 'add') {
      const item = `- ${o.text.trim().replace(/^-\s*/, '')}`;
      const section = (o.section ?? defaultSection).replace(/^#+\s*/, '').trim();
      let at = lines.findIndex((l) => /^##\s/.test(l) && l.replace(/^#+\s*/, '').trim() === section);
      if (at < 0) {
        lines.push('', `## ${section}`);
        at = lines.length - 1;
      }
      // 插到这一节最后一个非空行后面
      let end = at + 1;
      while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
      let last = end - 1;
      while (last > at && !lines[last].trim()) last--;
      lines.splice(last + 1, 0, ...(last === at ? ['', item] : [item]));
    } else if (o.op === 'replace') {
      const i = findLine(o.old);
      const prefix = lines[i].match(/^\s*-\s+/)?.[0] ?? '';
      lines[i] = `${prefix}${o.text.trim().replace(/^-\s*/, '')}`;
    } else {
      lines.splice(findLine(o.old), 1);
    }
  }
  lines = lines.join('\n').replace(/\n{3,}/g, '\n\n').split('\n');
  return `${lines.join('\n').trim()}\n`;
}

export type DayEntry = { day: string; summary: string | null; items: string[] };

/** 解析每日笔记里的 Kaze 区块 */
export function parseBlock(md: string | null, marks = KAZE_MARKS): { summary: string | null; items: string[] } | null {
  if (!md) return null;
  const s = md.indexOf(marks.start);
  const e = md.indexOf(marks.end);
  if (s < 0 || e < s) return null;
  const body = md.slice(s + marks.start.length, e).split('\n').map((l) => l.trim()).filter(Boolean);
  const summary = body.find((l) => l.startsWith('>'))?.replace(/^>\s*/, '') ?? null;
  return { summary, items: body.filter((l) => l.startsWith('- ')).map((l) => l.slice(2)) };
}

export function renderBlock(b: { summary: string | null; items: string[] }, marks = KAZE_MARKS): string {
  return [marks.start, marks.heading, ...(b.summary ? [`> ${b.summary}`] : []), ...b.items.map((i) => `- ${i}`), marks.end].join('\n');
}

/** 把区块写回每日笔记：有就替换，没有就加在末尾，笔记里用户自己写的内容不动 */
export function upsertBlock(md: string | null, day: string, block: string, marks = KAZE_MARKS): string {
  if (!md) return `# ${day}\n\n${block}\n`;
  const s = md.indexOf(marks.start);
  const e = md.indexOf(marks.end);
  if (s >= 0 && e > s) return md.slice(0, s) + block + md.slice(e + marks.end.length);
  return `${md.replace(/\n*$/, '')}\n\n${block}\n`;
}

/**
 * 快速唤起的「记一笔」：在日记的「## 速记」一节末尾加一行「- HH:MM 内容」。
 * 这一节不存在就新建，放在 Kaze 的区块前面，不碰 Kaze 区块。
 */
export function addQuickNote(md: string | null, day: string, text: string, time: string): string {
  const item = `- ${time} ${text.trim().replace(/\s*\n\s*/g, ' ')}`;
  const lines = (md ?? `# ${day}\n`).replace(/\n+$/, '').split('\n');
  const isEnd = (l: string) => /^#{1,2}\s/.test(l) || l.startsWith('<!-- kaze');
  let at = lines.findIndex((l) => /^##\s+速记\s*$/.test(l));
  if (at < 0) {
    const kaze = lines.findIndex((l) => l.startsWith('<!-- kaze'));
    const insertAt = kaze < 0 ? lines.length : kaze;
    lines.splice(insertAt, 0, ...(insertAt > 0 && lines[insertAt - 1].trim() ? [''] : []), '## 速记', '', item, ...(kaze < 0 ? [] : ['']));
    return `${lines.join('\n')}\n`;
  }
  let end = at + 1;
  while (end < lines.length && !isEnd(lines[end])) end++;
  let last = end - 1;
  while (last > at && !lines[last].trim()) last--;
  lines.splice(last + 1, 0, ...(last === at ? ['', item] : [item]));
  return `${lines.join('\n')}\n`;
}

export class MemoryService {
  private readonly marks: BlockMarks;
  private readonly others = new Map<string, MemoryService>();

  /**
   * agent：记忆目录名（Kaze/Agents/<agent>/）；name：显示的名字；
   * persona：笔记文件夹里还没有人格文件时用的人格（新建 Agent 时选的模板）
   */
  constructor(
    private readonly notes: Notes, private readonly journal: Journal,
    readonly agent = 'Kaze', readonly name = agent, readonly persona: string | null = null,
  ) {
    this.marks = blockMarks(agent, name);
  }

  /** 某个 Agent 的记忆：人格、记忆、近况是它自己的，「关于我」大家共享 */
  as(a: { folder: string; name: string; persona?: string | null }): MemoryService {
    if (a.folder === this.agent && a.name === this.name) return this;
    const key = `${a.folder}\n${a.name}\n${a.persona ?? ''}`;
    let m = this.others.get(key);
    if (!m) {
      m = new MemoryService(this.notes, this.journal, a.folder, a.name, a.persona || null);
      this.others.set(key, m);
    }
    return m;
  }

  private vault(): Vault {
    const v = this.notes.vault;
    if (!v) throw new VaultError('还没有连接笔记文件夹，记忆没有地方存。请用户在「设置 → 笔记文件夹」里连接。');
    return v;
  }

  get available(): boolean {
    return !!this.notes.vault;
  }

  path(target: Target): string {
    return target === 'about' ? `${KAZE_AREA}/关于我.md` : `${KAZE_AREA}/Agents/${this.agent}/${target === 'memory' ? '记忆' : '人格'}.md`;
  }

  /** 每日笔记目录：Obsidian 设置了 Daily Notes 就用它的目录，否则用「日记」 */
  dailyFolder(): string {
    const v = this.vault();
    try {
      const cfg = JSON.parse(readFileSync(join(v.root, '.obsidian', 'daily-notes.json'), 'utf-8')) as { folder?: string; format?: string };
      if (cfg.folder && (!cfg.format || cfg.format === 'YYYY-MM-DD')) return cfg.folder.replace(/^\/+|\/+$/g, '');
    } catch {
      // 没有配置就用默认目录
    }
    return '日记';
  }

  dailyPath(day: string): string {
    return `${this.dailyFolder()}/${day}.md`;
  }

  read(target: Target): string {
    const note = this.vault().read(this.path(target));
    return note?.text ?? (target === 'persona' && this.persona ? this.persona : TEMPLATES[target](this.name));
  }

  /** 改常驻记忆。超过上限就整体拒绝，并把现有内容带回去，方便删旧加新。 */
  apply(target: Target, ops: Op[], meta: WriteMeta & { summary?: string }): { content: string; chars: number } {
    const before = this.read(target);
    const after = applyOps(before, ops, DEFAULT_SECTION[target]);
    const chars = countChars(after);
    if (chars > LIMITS[target]) {
      throw new VaultError(
        `${TARGET_NAMES[target]}写满了（改后 ${chars} 字，上限 ${LIMITS[target]} 字），这次没有写入。` +
          `请在一次调用里先删掉或合并过时的条目，再加新的。现有内容：\n\n${before}`,
      );
    }
    this.write(this.path(target), after, meta.summary ?? summarize(TARGET_NAMES[target], ops), meta);
    return { content: after, chars };
  }

  /** 整篇替换（记忆面板里用户直接编辑、复盘时整理压缩） */
  replace(target: Target, content: string, meta: WriteMeta & { summary: string }) {
    const chars = countChars(content);
    if (chars > LIMITS[target]) throw new VaultError(`${TARGET_NAMES[target]}最多 ${LIMITS[target]} 字，现在 ${chars} 字`);
    if (meta.actor !== 'user') {
      const bad = screen(content);
      if (bad) throw new VaultError(bad);
    }
    this.write(this.path(target), `${content.trim()}\n`, meta.summary, meta);
  }

  day(day: string): DayEntry {
    const note = this.vault().read(this.dailyPath(day));
    const b = parseBlock(note?.text ?? null, this.marks);
    return { day, summary: b?.summary ?? null, items: b?.items ?? [] };
  }

  /** 改某天的近况区块（默认今天） */
  applyDay(ops: Op[], meta: WriteMeta, day = dayKey()): DayEntry {
    const cur = this.day(day);
    const md = applyOps(`## x\n${cur.items.map((i) => `- ${i}`).join('\n')}\n`, ops, 'x');
    const items = md.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
    const chars = Array.from(items.join('')).length;
    if (chars > LIMITS.today) {
      throw new VaultError(`今天的近况写满了（${chars} 字，上限 ${LIMITS.today} 字）。请合并成更短的几条。现有：\n${cur.items.map((i) => `- ${i}`).join('\n')}`);
    }
    this.writeDay(day, { summary: cur.summary, items }, summarize('近况', ops), meta);
    return { day, summary: cur.summary, items };
  }

  /** 整体替换某天的条目（复盘写满时整理压缩用） */
  setDayItems(day: string, items: string[], summary: string, meta: WriteMeta) {
    const cur = this.day(day);
    for (const i of items) {
      const bad = screen(i);
      if (bad) throw new VaultError(bad);
    }
    if (Array.from(items.join('')).length > LIMITS.today) throw new VaultError(`近况最多 ${LIMITS.today} 字`);
    this.writeDay(day, { summary: cur.summary, items }, summary, meta);
  }

  setDaySummary(day: string, summary: string, meta: WriteMeta) {
    const cur = this.day(day);
    const bad = screen(summary);
    if (bad) throw new VaultError(bad);
    const line = Array.from(summary.replace(/\s+/g, ' ').trim()).slice(0, LIMITS.dayLine).join('');
    this.writeDay(day, { summary: line, items: cur.items }, `${day.slice(5)} 的近况压成一句`, meta);
  }

  private writeDay(day: string, block: { summary: string | null; items: string[] }, summary: string, meta: WriteMeta) {
    const path = this.dailyPath(day);
    const before = this.vault().read(path)?.text ?? null;
    this.write(path, upsertBlock(before, day, renderBlock(block, this.marks), this.marks), summary, meta);
  }

  private write(path: string, after: string, summary: string, meta: WriteMeta) {
    const v = this.vault();
    const before = v.read(path)?.text ?? null;
    if (before === after) return;
    this.journal.write(v, {
      path, after, summary, reason: meta.reason, actor: meta.actor ?? 'kaze', sessionId: meta.sessionId ?? null, tool: meta.tool,
    });
    this.notes.reindexSoon(200);
  }

  /** 所有项目记忆：笔记路径、对应的文件夹、字数和条数 */
  projects(): { path: string; root: string; chars: number; items: number }[] {
    const v = this.vault();
    let notes: string[];
    try {
      notes = v.list(PROJECTS_DIR).notes.filter((n) => n.endsWith('.md'));
    } catch {
      return [];
    }
    return notes.flatMap((path) => {
      const { root, body } = splitProject(v.read(path)?.text ?? '');
      return root ? [{ path, root, chars: countChars(body), items: countItems(body) }] : [];
    });
  }

  /** 这个文件夹的项目记忆在哪篇笔记：已经有就用它，没有就按文件夹名起一个不重名的 */
  projectPath(root: string): string {
    const found = this.projects().find((p) => samePath(p.root, root));
    if (found) return found.path;
    const name = basename(resolve(root)).replace(/[\\/:*?"<>|#^[\]]/g, '-').trim() || '项目';
    const v = this.vault();
    for (let i = 1; ; i++) {
      const path = `${PROJECTS_DIR}/${i === 1 ? name : `${name} (${i})`}.md`;
      if (!v.read(path)) return path;
    }
  }

  /** 项目记忆的正文（不含开头的路径）；还没有就是空模板 */
  readProject(root: string): { path: string; body: string; exists: boolean } {
    const path = this.projectPath(root);
    const note = this.vault().read(path);
    return { path, body: note ? splitProject(note.text).body : projectTemplate(basename(resolve(root))), exists: !!note };
  }

  /** 改项目记忆，规则和 apply 一样：超过上限整体拒绝 */
  applyProject(root: string, ops: Op[], meta: WriteMeta & { summary?: string }): { path: string; content: string; chars: number } {
    const cur = this.readProject(root);
    const after = applyOps(cur.body, ops, PROJECT_SECTIONS[0]);
    const chars = countChars(after);
    if (chars > LIMITS.project) {
      throw new VaultError(
        `项目记忆写满了（改后 ${chars} 字，上限 ${LIMITS.project} 字），这次没有写入。` +
          `请在一次调用里先删掉或合并过时的条目（「进展」里做完的事优先删），再加新的。现有内容：\n\n${cur.body}`,
      );
    }
    this.write(cur.path, joinProject(resolve(root), after), meta.summary ?? summarize('项目记忆', ops), meta);
    return { path: cur.path, content: after, chars };
  }

  /** 文件夹挪了位置：把这篇项目记忆改成对应新的文件夹 */
  relinkProject(path: string, root: string, meta: WriteMeta & { summary: string }) {
    const note = this.vault().read(path);
    if (!note || !path.startsWith(`${PROJECTS_DIR}/`)) throw new VaultError(`没有这篇项目记忆：${path}`);
    const taken = this.projects().find((p) => p.path !== path && samePath(p.root, root));
    if (taken) throw new VaultError(`这个文件夹已经有项目记忆了（${taken.path}），不能再关联一篇`);
    this.write(path, joinProject(resolve(root), splitProject(note.text).body), meta.summary, meta);
  }

  /** 整篇替换项目记忆（记忆页里用户直接编辑、复盘时整理压缩） */
  replaceProject(root: string, body: string, meta: WriteMeta & { summary: string }) {
    const chars = countChars(body);
    if (chars > LIMITS.project) throw new VaultError(`项目记忆最多 ${LIMITS.project} 字，现在 ${chars} 字`);
    if (meta.actor !== 'user') {
      const bad = screen(body);
      if (bad) throw new VaultError(bad);
    }
    this.write(this.projectPath(root), joinProject(resolve(root), body), meta.summary, meta);
  }

  /** 快速唤起「记一笔」：写进今天的日记，返回日记路径 */
  quickNote(text: string, now = new Date()): string {
    const path = this.dailyPath(dayKey(now));
    const time = now.toTimeString().slice(0, 5);
    const before = this.vault().read(path)?.text ?? null;
    this.write(path, addQuickNote(before, dayKey(now), text, time), `速记：${text.trim().slice(0, 30)}`, { reason: '快速唤起里记了一笔', tool: 'quick', actor: 'user' });
    return path;
  }

  /** 近 7 天：今天的详细条目 + 前 6 天各一句 */
  recent(now = new Date()): { today: DayEntry; days: DayEntry[] } {
    const today = this.day(dayKey(now));
    const days = Array.from({ length: 6 }, (_, i) => this.day(shiftDay(today.day, -(i + 1))));
    return { today, days };
  }

  /**
   * 完整记忆快照，兼容旧版调用方。实时对话按需读取 SessionMemory 的各层。
   */
  snapshot(now = new Date(), project?: string): { persona: string; memory: string } | null {
    if (!this.available) return null;
    const strip = (md: string) => md.replace(/^#\s.*\n+/, '').trim();
    const recentLines = this.recentLines(this.recent(now));
    return {
      persona: strip(this.read('persona')),
      memory: [
        `### 关于用户（${this.path('about')}）\n${strip(this.read('about')) || '（还是空的）'}`,
        `### 你的记忆（${this.path('memory')}）\n${strip(this.read('memory')) || '（还是空的）'}`,
        `### 近况（每日笔记 ${this.dailyFolder()}/ 里的「${this.marks.heading.slice(4)}」区块）\n${recentLines.join('\n')}`,
        ...(project ? [this.projectSnapshot(project, strip)] : []),
      ].join('\n\n'),
    };
  }

  private projectSnapshot(root: string, strip: (md: string) => string): string {
    const p = this.readProject(root);
    // 只剩几个空的节标题时也算空的
    const body = strip(p.body);
    const empty = !countChars(body);
    return `### 项目记忆（${p.path}，只在这个文件夹的对话里有）\n${empty ? '（还是空的）' : body}`;
  }

  private recentLines({ today, days }: { today: DayEntry; days: DayEntry[] }) {
    return [
      `今天（${today.day}）：${today.items.length ? '' : '还没有记录'}`,
      ...today.items.map((i) => `- ${i}`),
      ...days.filter((d) => d.summary || d.items.length).map((d) => `${d.day}：${d.summary ?? d.items.join('；').slice(0, LIMITS.dayLine)}`),
    ];
  }

  overview(now = new Date()) {
    const files = Object.fromEntries(
      (['about', 'memory', 'persona'] as Target[]).map((t) => {
        const content = this.read(t);
        return [t, { path: this.path(t), content, chars: countChars(content), limit: LIMITS[t] }];
      }),
    ) as Record<Target, { path: string; content: string; chars: number; limit: number }>;
    const recent = this.recent(now);
    const recentText = this.recentLines(recent).join('\n');
    return {
      dir: join(this.vault().root, KAZE_AREA),
      dailyFolder: this.dailyFolder(),
      files,
      recent: { ...recent, todayPath: this.dailyPath(recent.today.day), todayChars: Array.from(recent.today.items.join('')).length, todayLimit: LIMITS.today },
      resident: {
        persona: estimateTokens(files.persona.content),
        about: estimateTokens(files.about.content),
        memory: estimateTokens(files.memory.content),
        recent: estimateTokens(recentText),
        budget: 3000,
      },
    };
  }

  /** 这篇笔记是不是记忆文件（改动记录里用来归类） */
  isMemoryPath(path: string): boolean {
    return path === this.path('about') || path.startsWith(`${KAZE_AREA}/Agents/`) || path.startsWith(`${PROJECTS_DIR}/`) || (existsSync(this.vault().root) && path.startsWith(`${this.dailyFolder()}/`));
  }
}

function summarize(name: string, ops: Op[]): string {
  const add = ops.filter((o) => o.op === 'add');
  if (ops.length === 1 && add.length === 1) return `${name}新增：${Array.from(add[0].text).slice(0, 14).join('')}`;
  const n = (k: Op['op']) => ops.filter((o) => o.op === k).length;
  return `${name}：${[n('add') && `新增 ${n('add')} 条`, n('replace') && `修改 ${n('replace')} 条`, n('remove') && `删除 ${n('remove')} 条`].filter(Boolean).join('、')}`;
}
