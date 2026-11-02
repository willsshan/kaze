// 待办：存在笔记文件夹的 Kaze/待办/ 里，一个分组一篇 Markdown，一条待办一行，写法和 Obsidian Tasks 插件一样：
//   - [ ] 交周报 ⏫ 🔁 every week on Monday 📅 2026-11-09 ⏰ 15:00
//   	- [ ] 汇总数据
//   - [x] 订机票 ✅ 2026-11-01
// ⏫ 重要，🔁 重复，📅 哪天到期，⏰ 几点（Kaze 自己加的，Tasks 插件当它是普通文字），✅ 哪天做完；缩进的是子任务。
// 文件里别的内容（标题、说明、用户自己写的段落）原样保留：改一条只动它那几行。
import { createHash } from 'node:crypto';
import { sha256, type Actor, type Journal } from '../vault/journal.ts';
import { KAZE_AREA, VaultError, type Vault } from '../vault/vault.ts';

export const TODO_DIR = `${KAZE_AREA}/待办`;
export const DEFAULT_GROUP = '收件箱';

/** 重复：每周不写周几、每月不写几号的，按到期那天算 */
export type TodoRepeat =
  | { type: 'daily' }
  | { type: 'weekdays' }
  /** days：1 = 周一 … 7 = 周日 */
  | { type: 'weekly'; days: number[] }
  | { type: 'monthly'; day: number | null };

export type Todo = {
  /** 用来指认这一条：分组、在文件里第几行（从 0 数）、那一行的原文。文件被别处改过、行号变了，就按原文找 */
  group: string; line: number; raw: string;
  /** 给模型用的短编号：分组和原文的哈希，改过一次就会变 */
  id: string;
  text: string;
  done: boolean;
  /** 哪天做完的 YYYY-MM-DD */
  doneOn: string | null;
  /** 哪天到期 YYYY-MM-DD；time 是几点 HH:MM，只有设了几点才到点发通知 */
  due: string | null;
  time: string | null;
  repeat: TodoRepeat | null;
  important: boolean;
  /** Tasks 插件的其他字段（➕ 创建日期、🔼 优先级、^块编号…）：显示时不管，改这一行时原样带上 */
  extra: string[];
  subtasks: Todo[];
};

export type TodoGroup = { name: string; path: string; todos: Todo[] };
export type TodoRef = { group: string; line: number; raw: string };
export type TodoInput = { text: string; due?: string | null; time?: string | null; repeat?: TodoRepeat | null; important?: boolean };
export type TodoPatch = Partial<TodoInput> & { group?: string };
/** 谁改的：界面上是用户，对话里是 Kaze */
export type TodoMeta = { actor: Actor; sessionId?: string | null; reason?: string };

export class TodoError extends Error {}

// ---------- 日期 ----------

const pad = (n: number) => String(n).padStart(2, '0');
export const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
function toDate(s: string): Date {
  const m = DATE_RE.exec(s);
  if (!m) throw new TodoError(`日期要写成 YYYY-MM-DD：「${s}」`);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (ymd(d) !== s) throw new TodoError(`没有这一天：「${s}」`);
  return d;
}
const addDays = (s: string, n: number) => { const d = toDate(s); d.setDate(d.getDate() + n); return ymd(d); };
/** 周一 = 1 … 周日 = 7 */
const isoDay = (s: string) => ((toDate(s).getDay() + 6) % 7) + 1;
export const dayDiff = (a: string, b: string) => Math.round((toDate(a).getTime() - toDate(b).getTime()) / 86_400_000);

function checkDate(s: string | null | undefined): string | null {
  if (!s?.trim()) return null;
  toDate(s.trim());
  return s.trim();
}
function checkTime(s: string | null | undefined): string | null {
  if (!s?.trim()) return null;
  const m = TIME_RE.exec(s.trim());
  if (!m) throw new TodoError(`时间要写成 HH:MM：「${s}」`);
  return `${pad(Number(m[1]))}:${m[2]}`;
}

// ---------- 重复 ----------

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** Tasks 插件的写法：every day / every weekday / every week on Monday, Wednesday / every month on the 15th */
export function formatRepeat(r: TodoRepeat): string {
  switch (r.type) {
    case 'daily': return 'every day';
    case 'weekdays': return 'every weekday';
    case 'weekly': return r.days.length ? `every week on ${r.days.map((d) => DAY_NAMES[d]).join(', ')}` : 'every week';
    case 'monthly': return r.day ? `every month on the ${ordinal(r.day)}` : 'every month';
  }
}

/** 认不出的（比如 every 2 weeks）返回 null，那一段原样留在 extra 里，不会丢 */
export function parseRepeat(s: string): TodoRepeat | null {
  const t = s.trim().toLowerCase().replace(/\s+/g, ' ');
  if (t === 'every day') return { type: 'daily' };
  if (t === 'every weekday') return { type: 'weekdays' };
  if (t === 'every week') return { type: 'weekly', days: [] };
  const w = /^every week on (.+)$/.exec(t);
  if (w) {
    const days = w[1].split(/,|\band\b/).map((x) => DAY_NAMES.findIndex((n) => n.toLowerCase() === x.trim())).filter((d) => d > 0);
    return days.length ? { type: 'weekly', days: [...new Set(days)].sort() } : null;
  }
  if (t === 'every month') return { type: 'monthly', day: null };
  const m = /^every month on the (\d{1,2})(?:st|nd|rd|th)$/.exec(t);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 31) return { type: 'monthly', day: Number(m[1]) };
  return null;
}

const WEEK = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
export function repeatLabel(r: TodoRepeat, due: string | null): string {
  switch (r.type) {
    case 'daily': return '每天';
    case 'weekdays': return '工作日';
    case 'weekly': return r.days.length ? `每${r.days.map((d) => WEEK[d]).join('、')}` : due ? `每${WEEK[isoDay(due)]}` : '每周';
    case 'monthly': return `每月 ${r.day ?? (due ? Number(due.slice(8)) : 1)} 号`;
  }
}

/** 下一次到期：从「原来的到期日」和「今天」里晚的那天往后找。拖了好几天才做完的每日待办，下一次是明天，不会一下冒出一串过期的 */
export function nextDue(r: TodoRepeat, due: string | null, today: string): string {
  const base = due && dayDiff(due, today) > 0 ? due : today;
  const anchor = due ?? today;
  if (r.type === 'monthly') {
    const want = r.day ?? Number(anchor.slice(8));
    const b = toDate(base);
    for (let i = 0; i < 24; i++) {
      const first = new Date(b.getFullYear(), b.getMonth() + i, 1);
      const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      // 没有 31 号的月份按月底算
      const d = ymd(new Date(first.getFullYear(), first.getMonth(), Math.min(want, last)));
      if (dayDiff(d, base) > 0) return d;
    }
  }
  const days = r.type === 'weekly' ? (r.days.length ? r.days : [isoDay(anchor)]) : r.type === 'weekdays' ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7];
  for (let i = 1; i <= 7; i++) {
    const d = addDays(base, i);
    if (days.includes(isoDay(d))) return d;
  }
  return addDays(base, 1);
}

// ---------- 一行 ----------

const TASK_LINE = /^(\s*)[-*+] \[([ xX])\] ?(.*)$/;
/** Tasks 插件的字段标记，🔁 的内容到下一个标记为止 */
const MARKS = '📅|📆|🗓️?|⏳|🛫|➕|✅|❌|⏰|⏫|🔺|🔼|🔽|🆔|⛔|🏁';
const FIELD = new RegExp(`\\s*(🔁\\s*.+?(?=\\s*(?:${MARKS}|\\^[\\w-]+\\s*$|$))|(?:📅|📆|🗓️?|⏳|🛫|➕|✅|❌)\\s*\\d{4}-\\d{2}-\\d{2}|⏰\\s*\\d{1,2}:\\d{2}|⏫|🔺|🔼|🔽|(?:🆔|⛔|🏁)\\s*\\S+|\\^[\\w-]+\\s*$)`, 'gu');

type Parsed = Omit<Todo, 'group' | 'line' | 'raw' | 'id' | 'subtasks'> & { indent: string };

export function parseLine(line: string): Parsed | null {
  const m = TASK_LINE.exec(line);
  if (!m) return null;
  const p: Parsed = { indent: m[1], text: '', done: m[2] !== ' ', doneOn: null, due: null, time: null, repeat: null, important: false, extra: [] };
  const body = m[3].replace(FIELD, (_all, f: string) => {
    const field = f.trim();
    const date = validDate(/\d{4}-\d{2}-\d{2}/.exec(field)?.[0]);
    if (field.startsWith('🔁')) {
      const r = parseRepeat(field.replace(/^🔁\s*/u, ''));
      if (r && !p.repeat) p.repeat = r;
      else p.extra.push(field);
    } else if (/^(📅|📆|🗓)/u.test(field) && date && !p.due) p.due = date;
    else if (field.startsWith('✅') && date && !p.doneOn) p.doneOn = date;
    else if (field.startsWith('⏰') && !p.time) p.time = checkTimeSoft(/\d{1,2}:\d{2}/.exec(field)?.[0] ?? '');
    else if (field === '⏫' || field === '🔺') p.important = true;
    else p.extra.push(field);
    return ' ';
  });
  p.text = body.replace(/\s+/g, ' ').trim();
  return p;
}
function validDate(s: string | undefined): string | null {
  try {
    return s ? checkDate(s) : null;
  } catch {
    return null;
  }
}
function checkTimeSoft(s: string): string | null {
  try {
    return checkTime(s);
  } catch {
    return null;
  }
}

export function formatLine(t: Pick<Todo, 'text' | 'done' | 'doneOn' | 'due' | 'time' | 'repeat' | 'important' | 'extra'>, indent = ''): string {
  const tail = t.extra.filter((x) => x.startsWith('^'));
  const parts = [
    t.text.replace(/\s*\n\s*/g, ' ').trim(),
    t.important ? '⏫' : '',
    t.repeat ? `🔁 ${formatRepeat(t.repeat)}` : '',
    ...t.extra.filter((x) => !x.startsWith('^')),
    t.due ? `📅 ${t.due}` : '',
    t.due && t.time ? `⏰ ${t.time}` : '',
    t.done && t.doneOn ? `✅ ${t.doneOn}` : '',
    ...tail,
  ].filter(Boolean);
  return `${indent}- [${t.done ? 'x' : ' '}] ${parts.join(' ')}`;
}

// ---------- 一篇 ----------

const idOf = (group: string, raw: string) => createHash('sha1').update(`${group}\n${raw}`).digest('hex').slice(0, 6);

/** 不缩进的是待办，紧跟在它后面、缩进的是它的子任务（再往里缩的也算它的子任务）；前面没有待办的缩进行当普通待办 */
export function parseTodos(text: string, group: string): Todo[] {
  const lines = text.split('\n');
  const out: Todo[] = [];
  let parent: Todo | null = null;
  lines.forEach((raw, line) => {
    const p = parseLine(raw);
    if (!p) {
      // 空行不打断子任务；别的不缩进的内容（标题、段落）打断
      if (raw.trim() && !/^\s/.test(raw)) parent = null;
      return;
    }
    const { indent, ...rest } = p;
    const t: Todo = { ...rest, group, line, raw, id: idOf(group, raw), subtasks: [] };
    if (indent && parent) parent.subtasks.push(t);
    else {
      out.push(t);
      parent = indent ? null : t;
    }
  });
  return out;
}

/** 按行号和原文找回一条：行号对得上最好；对不上就按原文找，只找到一处才算 */
function locate(lines: string[], ref: TodoRef): number {
  if (lines[ref.line] === ref.raw) return ref.line;
  const hits = lines.flatMap((l, i) => (l === ref.raw ? [i] : []));
  if (hits.length === 1) return hits[0];
  throw new TodoError('这条待办刚被改过，刷新一下再试');
}

/** 这一行加上它的子任务占的行：后面缩进更深的任务行（中间的空行也算） */
function blockEnd(lines: string[], i: number): number {
  const indent = TASK_LINE.exec(lines[i])?.[1].length ?? 0;
  let end = i + 1;
  for (let j = i + 1; j < lines.length; j++) {
    if (!lines[j].trim()) continue;
    const m = TASK_LINE.exec(lines[j]);
    if (!m || m[1].length <= indent) break;
    end = j + 1;
  }
  return end;
}

const indentOf = (line: string) => TASK_LINE.exec(line)?.[1] ?? '';

/** 在文件末尾加一行（文件不存在就建一篇，带分组名做标题） */
function appendLines(text: string | null, group: string, add: string[]): string {
  if (text === null) return `# ${group}\n\n${add.join('\n')}\n`;
  const body = text.replace(/\n*$/, '');
  // 接在待办后面直接换行；接在标题、段落后面空一行
  const gap = !body ? '' : TASK_LINE.test(body.slice(body.lastIndexOf('\n') + 1)) ? '\n' : '\n\n';
  return `${body}${gap}${add.join('\n')}\n`;
}

function newLine(input: TodoInput, indent = ''): string {
  const text = input.text?.replace(/\s+/g, ' ').trim();
  if (!text) throw new TodoError('待办要写内容');
  if (text.length > 500) throw new TodoError('待办太长了，写成一句话，细节可以放子任务');
  const due = checkDate(input.due);
  return formatLine({ text, done: false, doneOn: null, due, time: due ? checkTime(input.time) : null, repeat: input.repeat ?? null, important: !!input.important, extra: [] }, indent);
}

/** 勾上或取消一条。勾上带子任务的：子任务一起勾；勾上重复的：上面插一条下一次的（子任务都还没做）；最后一个子任务勾上：整条也勾上 */
export function toggleIn(text: string, ref: TodoRef, done: boolean, today: string, group: string): string {
  const lines = text.split('\n');
  const i = locate(lines, ref);
  const p = parseLine(lines[i])!;
  const set = (j: number, d: boolean) => {
    const q = parseLine(lines[j]);
    if (!q || q.done === d) return;
    lines[j] = formatLine({ ...q, done: d, doneOn: d ? today : null }, q.indent);
  };
  if (p.indent) {
    // 子任务：找它的父待办
    const parent = parentOf(lines, i);
    set(i, done);
    if (parent >= 0) {
      const kids = lines.slice(parent + 1, blockEnd(lines, parent)).map(parseLine).filter((q): q is Parsed => !!q);
      const pp = parseLine(lines[parent])!;
      if (done && kids.every((k) => k.done) && !pp.done) return toggleIn(lines.join('\n'), { group, line: parent, raw: lines[parent] }, true, today, group);
      if (!done && pp.done) set(parent, false);
    }
    return lines.join('\n');
  }
  const end = blockEnd(lines, i);
  if (!done) {
    set(i, false);
    return lines.join('\n');
  }
  const block = lines.slice(i, end);
  for (let j = i; j < end; j++) set(j, true);
  if (p.repeat && !p.done) {
    // 下一次：子任务都恢复成没做；Tasks 插件也是把下一次插在上面
    const next = block.map((l, k) => {
      const q = parseLine(l);
      if (!q) return l;
      return formatLine(k === 0 ? { ...q, done: false, doneOn: null, due: nextDue(p.repeat!, p.due, today) } : { ...q, done: false, doneOn: null }, q.indent);
    });
    lines.splice(i, 0, ...next);
  }
  return lines.join('\n');
}

/** 改一条的内容、日期、重复、重要；返回改好的全文和这一条现在的位置 */
export function updateIn(text: string, ref: TodoRef, patch: TodoInput | Partial<TodoInput>): { text: string; ref: TodoRef } {
  const lines = text.split('\n');
  const i = locate(lines, ref);
  const p = parseLine(lines[i])!;
  const next = { ...p };
  if (patch.text !== undefined) {
    next.text = patch.text.replace(/\s+/g, ' ').trim();
    if (!next.text) throw new TodoError('待办要写内容');
  }
  if (patch.due !== undefined) next.due = checkDate(patch.due);
  if (patch.time !== undefined) next.time = checkTime(patch.time);
  if (!next.due) next.time = null;
  if (patch.repeat !== undefined) next.repeat = patch.repeat;
  if (patch.important !== undefined) next.important = patch.important;
  lines[i] = formatLine(next, p.indent);
  return { text: lines.join('\n'), ref: { group: ref.group, line: i, raw: lines[i] } };
}

/** 删掉一条（连同它的子任务）；返回删掉的那几行，挪分组时用 */
export function removeIn(text: string, ref: TodoRef): { text: string; removed: string[] } {
  const lines = text.split('\n');
  const i = locate(lines, ref);
  const removed = lines.splice(i, blockEnd(lines, i) - i);
  // 删的是最后几条：别在文件末尾留一串空行
  return { text: lines.join('\n').replace(/\n{2,}$/, '\n'), removed };
}

/** 往上找这一行的父待办（缩进更浅的那条任务行）；不缩进的没有父待办，返回 -1 */
function parentOf(lines: string[], i: number): number {
  const indent = indentOf(lines[i]).length;
  if (!indent) return -1;
  for (let j = i - 1; j >= 0; j--) {
    const m = TASK_LINE.exec(lines[j]);
    if (m && m[1].length < indent) return j;
    if (!m && lines[j].trim() && !/^\s/.test(lines[j])) return -1;
  }
  return -1;
}

/**
 * 拖动排序：把一条（连同子任务）挪到另一条的前面或后面。只在同一层里挪：
 * 都是待办，或者是同一条待办下的子任务；别的内容（标题、段落）不动
 */
export function reorderIn(text: string, ref: TodoRef, target: TodoRef, where: 'before' | 'after'): string {
  const lines = text.split('\n');
  const i = locate(lines, ref);
  const j = locate(lines, target);
  if (i === j) return text;
  const pi = parentOf(lines, i);
  if (pi !== parentOf(lines, j)) {
    throw new TodoError('子任务只能在同一条待办下面挪；待办之间的顺序和子任务分开排');
  }
  const end = blockEnd(lines, i);
  if (j > i && j < end) throw new TodoError('不能挪到自己的子任务里');
  const block = lines.splice(i, end - i);
  const k = j > i ? j - block.length : j;
  lines.splice(where === 'before' ? k : blockEnd(lines, k), 0, ...block);
  return lines.join('\n');
}

/** 加子任务：放在父待办现有子任务的最后；缩进跟着已有的子任务，没有就用一个 Tab（Obsidian 默认） */
export function addSubIn(text: string, parent: TodoRef, input: TodoInput): string {
  const lines = text.split('\n');
  const i = locate(lines, parent);
  if (indentOf(lines[i])) throw new TodoError('子任务下面不能再加子任务');
  const end = blockEnd(lines, i);
  const indent = end > i + 1 ? indentOf(lines[end - 1]) || '\t' : `${indentOf(lines[i])}\t`;
  lines.splice(end, 0, newLine(input, indent));
  // 已经做完的待办加了新的子任务，就又没做完了
  const p = parseLine(lines[i])!;
  if (p.done) lines[i] = formatLine({ ...p, done: false, doneOn: null }, p.indent);
  return lines.join('\n');
}

// ---------- 分组和读写 ----------

const BAD_NAME = /[\\/:*?"<>|#^[\]]/;
export function checkGroupName(name: string): string {
  const n = name.replace(/\s+/g, ' ').trim();
  if (!n) throw new TodoError('分组要有名字');
  if (n.length > 30) throw new TodoError('分组名太长了，30 个字以内');
  if (BAD_NAME.test(n) || n.startsWith('.')) throw new TodoError('分组名里不能有 / \\ : * ? " < > | # ^ [ ] 这些符号');
  return n;
}
const pathOf = (group: string) => `${TODO_DIR}/${checkGroupName(group)}.md`;

export class Todos {
  constructor(private readonly deps: { vault: () => Vault | null; journal: Journal; onWrite?: () => void }) {}

  get available(): boolean {
    return !!this.deps.vault();
  }

  private vault(): Vault {
    const v = this.deps.vault();
    if (!v) throw new TodoError('还没有连接笔记文件夹：待办存在笔记文件夹里，先在「设置 → 笔记文件夹」里选一个');
    return v;
  }

  /** 所有分组：收件箱在最前，其余按名字；没有任何分组时给一个空的收件箱 */
  groups(): TodoGroup[] {
    const v = this.vault();
    let notes: string[] = [];
    try {
      notes = v.list(TODO_DIR).notes.filter((n) => n.endsWith('.md'));
    } catch {
      notes = [];
    }
    const groups = notes.map((path) => {
      const name = path.slice(TODO_DIR.length + 1, -3);
      return { name, path, todos: parseTodos(v.read(path)?.text ?? '', name) };
    });
    if (!groups.some((g) => g.name === DEFAULT_GROUP)) groups.push({ name: DEFAULT_GROUP, path: pathOf(DEFAULT_GROUP), todos: [] });
    return groups.sort((a, b) => (a.name === DEFAULT_GROUP ? -1 : b.name === DEFAULT_GROUP ? 1 : a.name.localeCompare(b.name, 'zh')));
  }

  /** 所有待办摊平（子任务也在里面），给提醒和模型筛选用 */
  all(): { todo: Todo; parent: Todo | null }[] {
    return this.groups().flatMap((g) => g.todos.flatMap((t) => [{ todo: t, parent: null }, ...t.subtasks.map((s) => ({ todo: s, parent: t }))]));
  }

  /** 按给模型的短编号找 */
  byId(id: string): { todo: Todo; parent: Todo | null } {
    const want = id.trim().replace(/^\[|\]$/g, '').toLowerCase();
    const hits = this.all().filter((x) => x.todo.id === want);
    if (hits.length !== 1) throw new TodoError(hits.length ? '编号重复了，换个说法指认这条待办' : `没有编号 ${id} 的待办，先 list 看看（改过的待办编号会变）`);
    return hits[0];
  }

  add(group: string, input: TodoInput, meta: TodoMeta, parent?: TodoRef): Todo {
    const name = checkGroupName(parent?.group ?? (group || DEFAULT_GROUP));
    const line = newLine(input);
    const after = this.edit(name, meta, `待办：加「${input.text.trim().slice(0, 20)}」`, (text) => {
      if (parent) {
        if (text === null) throw new TodoError('这条待办已经不在了，刷新一下再试');
        return addSubIn(text, parent, input);
      }
      return appendLines(text, name, [line]);
    });
    // 新加的那一行：子任务按内容找，普通待办是最后一条
    const todos = parseTodos(after, name);
    const flat = todos.flatMap((t) => [t, ...t.subtasks]);
    return (parent ? flat.filter((t) => t.text === parseLine(line)!.text).at(-1) : todos.at(-1)) ?? flat.at(-1)!;
  }

  toggle(ref: TodoRef, done: boolean, meta: TodoMeta, today = ymd(new Date())) {
    this.edit(ref.group, meta, `待办：${done ? '做完' : '取消做完'}「${parseLine(ref.raw)?.text.slice(0, 20) ?? ''}」`, (text) => toggleIn(this.need(text), ref, done, today, ref.group));
  }

  update(ref: TodoRef, patch: TodoPatch, meta: TodoMeta) {
    const label = parseLine(ref.raw)?.text.slice(0, 20) ?? '';
    const { group, ...rest } = patch;
    // 先改内容，再按改过之后的那一行挪分组
    let cur = ref;
    if (Object.values(rest).some((v) => v !== undefined)) {
      this.edit(ref.group, meta, `待办：改「${label}」`, (text) => {
        const r = updateIn(this.need(text), ref, rest);
        cur = r.ref;
        return r.text;
      });
    }
    if (group && group !== ref.group) this.move(cur, group, meta);
  }

  /** 拖动排序：同一个分组里，挪到 target 的前面或后面 */
  reorder(ref: TodoRef, target: TodoRef, where: 'before' | 'after', meta: TodoMeta) {
    if (ref.group !== target.group) throw new TodoError('拖到别的分组，请放到左边的分组名上');
    this.edit(ref.group, meta, `待办：调整「${parseLine(ref.raw)?.text.slice(0, 20) ?? ''}」的顺序`, (text) => reorderIn(this.need(text), ref, target, where));
  }

  /** 今天要做的条数：今天到期的和已经过期的（不算子任务），侧栏图标上显示 */
  dueCount(today = ymd(new Date())): number {
    if (!this.available) return 0;
    return this.groups().reduce((n, g) => n + g.todos.filter((t) => !t.done && t.due && dayDiff(t.due, today) <= 0).length, 0);
  }

  remove(ref: TodoRef, meta: TodoMeta) {
    this.edit(ref.group, meta, `待办：删「${parseLine(ref.raw)?.text.slice(0, 20) ?? ''}」`, (text) => removeIn(this.need(text), ref).text);
  }

  /** 挪到别的分组：连同子任务，缩进按原样保留，放到那边的最后 */
  private move(ref: TodoRef, to: string, meta: TodoMeta) {
    const target = checkGroupName(to);
    if (indentOf(ref.raw)) throw new TodoError('子任务不能单独挪到别的分组');
    const { text, removed } = removeIn(this.need(this.read(ref.group)), ref);
    const label = parseLine(ref.raw)?.text.slice(0, 20) ?? '';
    this.edit(target, meta, `待办：「${label}」挪到「${target}」`, (t) => appendLines(t, target, removed.filter((l) => l.trim())));
    this.edit(ref.group, meta, `待办：「${label}」挪到「${target}」`, () => text);
  }

  createGroup(name: string, meta: TodoMeta) {
    const n = checkGroupName(name);
    if (this.read(n) !== null) throw new TodoError(`已经有「${n}」这个分组了`);
    this.edit(n, meta, `待办：新分组「${n}」`, () => `# ${n}\n`);
  }

  renameGroup(from: string, to: string, meta: TodoMeta) {
    const a = checkGroupName(from);
    const b = checkGroupName(to);
    if (a === b) return;
    if (this.read(b) !== null) throw new TodoError(`已经有「${b}」这个分组了`);
    const text = this.read(a) ?? `# ${a}\n`;
    // 标题还是旧名字的，一起改掉
    const renamed = text.replace(new RegExp(`^# ${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`, 'm'), `# ${b}`);
    this.edit(b, meta, `待办：分组「${a}」改名为「${b}」`, () => renamed);
    if (this.read(a) !== null) this.write(a, null, meta, `待办：分组「${a}」改名为「${b}」`);
  }

  /** 删掉分组（整篇笔记）。改动记录里能撤销 */
  removeGroup(name: string, meta: TodoMeta) {
    const n = checkGroupName(name);
    if (this.read(n) === null) throw new TodoError(`没有「${n}」这个分组`);
    this.write(n, null, meta, `待办：删掉分组「${n}」`);
  }

  private read(group: string): string | null {
    return this.vault().read(pathOf(group))?.text ?? null;
  }

  private need(text: string | null): string {
    if (text === null) throw new TodoError('这个分组已经不在了，刷新一下再试');
    return text;
  }

  /** 读出来、改、写回去：写的时候确认这期间没人改过（比如在 Obsidian 里正编辑着） */
  private edit(group: string, meta: TodoMeta, summary: string, f: (text: string | null) => string): string {
    const before = this.read(group);
    const after = f(before);
    if (after !== before) this.write(group, after, meta, summary, before);
    return after;
  }

  private write(group: string, after: string | null, meta: TodoMeta, summary: string, before?: string | null) {
    try {
      this.deps.journal.write(this.vault(), {
        path: pathOf(group), after, summary, reason: meta.reason ?? (meta.actor === 'user' ? '在「待办」页里改的' : '对话里让 Kaze 改的'),
        actor: meta.actor, sessionId: meta.sessionId ?? null, tool: 'todos',
        ...(before !== undefined ? { expectBefore: before === null ? null : sha256(before) } : {}),
      });
    } catch (e) {
      if (e instanceof VaultError && /刚刚被修改过/.test(e.message)) throw new TodoError('待办笔记刚在别处被改过，刷新一下再试');
      throw e;
    }
    this.deps.onWrite?.();
  }
}

// ---------- 给人看的到期时间 ----------

/** 今天 / 明天 15:00 / 周五 / 11月20日 / 已过期 3 天 */
export function dueLabel(due: string, time: string | null, today: string): string {
  const d = dayDiff(due, today);
  const md = `${Number(due.slice(5, 7))}月${Number(due.slice(8))}日`;
  const day =
    d < 0 ? `已过期 ${-d} 天（${md}）` :
    d === 0 ? '今天' : d === 1 ? '明天' : d === 2 ? '后天' :
    d < 7 ? `${WEEK[isoDay(due)]}（${md}）` :
    `${due.slice(0, 4) !== today.slice(0, 4) ? `${due.slice(0, 4)}年` : ''}${md}`;
  return time ? `${day} ${time}` : day;
}

// ---------- 到期提醒 ----------

/** 只写了日期的待办：每天这个时候把今天到期的合成一条通知 */
export const DIGEST_TIME = '09:00';
/** 电脑关着或睡着错过的，这么久以内的醒来补发 */
const CATCH_UP_MS = 12 * 3600_000;
const LATE_MS = 10 * 60_000;
const KV_KEY = 'todos.remindedUpTo';

const at = (day: string, time: string) => { const d = toDate(day); const [h, m] = time.split(':').map(Number); d.setHours(h, m, 0, 0); return d.getTime(); };

export type TodoNotice = { title: string; body: string };

/**
 * 设了几点的待办到点发一条通知；只写了日期的，每天早上 9 点把今天到期的合成一条（没有就不发，不为过期的天天催）。
 * 记着上次看到哪个时刻，重启、睡眠醒来只补发这之后的，不会重复
 */
export class TodoReminders {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly todos: Todos,
    private readonly kv: { kvGet(key: string): string | null; kvSet(key: string, value: string): void },
    private readonly notify: (n: TodoNotice) => void,
  ) {}

  start(everyMs = 30_000) {
    this.timer = setInterval(() => this.tick(), everyMs);
    this.timer.unref?.();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  tick(now = Date.now()) {
    if (!this.todos.available) return;
    const saved = Number(this.kv.kvGet(KV_KEY));
    // 第一次运行不翻旧账
    const from = Math.max(saved || now, now - CATCH_UP_MS);
    if (from >= now) {
      if (!saved) this.kv.kvSet(KV_KEY, String(now));
      return;
    }
    let open: { todo: Todo; parent: Todo | null }[];
    try {
      open = this.todos.all().filter((x) => !x.todo.done && x.todo.due && !x.parent?.done);
    } catch {
      return;
    }
    // 先记下看到哪了，再发通知：中途出错也不会重复发
    this.kv.kvSet(KV_KEY, String(now));
    const today = ymd(new Date(now));
    for (const { todo, parent } of open) {
      if (!todo.time) continue;
      const t = at(todo.due!, todo.time);
      if (t <= from || t > now) continue;
      const late = now - t > LATE_MS ? `（原定 ${dueLabel(todo.due!, todo.time, today)}，当时电脑没开或在睡眠）` : '';
      this.notify({ title: '待办到点了', body: `${parent ? `${parent.text} · ` : ''}${todo.text}${late}` });
    }
    const digest = at(today, DIGEST_TIME);
    if (digest > from && digest <= now) {
      const due = open.filter((x) => !x.todo.time && x.todo.due === today && !x.parent);
      if (due.length) {
        const overdue = open.filter((x) => !x.parent && dayDiff(x.todo.due!, today) < 0).length;
        const names = due.slice(0, 3).map((x) => x.todo.text).join('、') + (due.length > 3 ? ` 等 ${due.length} 条` : '');
        this.notify({ title: `今天有 ${due.length} 条待办到期`, body: `${names}${overdue ? `；另有 ${overdue} 条已经过期` : ''}` });
      }
    }
  }
}

// ---------- 给模型看的清单 ----------

export type TodoFilter = 'today' | 'week' | 'all' | 'done';

function modelLine(t: Todo, today: string, indent = ''): string {
  const meta = [
    t.important ? '重要' : '',
    t.due && !t.done ? `到期 ${dueLabel(t.due, t.time, today)}` : '',
    t.repeat ? repeatLabel(t.repeat, t.due) : '',
    t.done && t.doneOn ? `${t.doneOn} 做完` : '',
  ].filter(Boolean);
  return `${indent}[${t.id}] ${t.done ? '☑' : '☐'} ${t.text}${meta.length ? `｜${meta.join('｜')}` : ''}`;
}

/** 按筛选条件列出来：today 今天到期和已过期的，week 7 天内到期的，all 所有没做完的，done 最近做完的 */
export function listForModel(groups: TodoGroup[], filter: TodoFilter, today: string): string {
  const keep = (t: Todo) => {
    if (filter === 'done') return t.done;
    if (t.done) return false;
    if (filter === 'all') return true;
    if (!t.due) return false;
    return dayDiff(t.due, today) <= (filter === 'today' ? 0 : 7);
  };
  const out: string[] = [];
  for (const g of groups) {
    let todos = g.todos.filter((t) => keep(t) || (filter !== 'done' && !t.done && t.subtasks.some(keep)));
    if (filter === 'done') todos = todos.sort((a, b) => (b.doneOn ?? '').localeCompare(a.doneOn ?? '')).slice(0, 30);
    if (!todos.length) continue;
    out.push(`【${g.name}】`);
    for (const t of todos) {
      out.push(modelLine(t, today));
      for (const s of t.subtasks) if (filter === 'done' ? s.done : true) out.push(modelLine(s, today, '    '));
    }
  }
  return out.join('\n');
}

// ---------- 给界面的 ----------

/** 界面要的：到期和重复写成中文，dueIn 是离今天几天（负数是过期） */
export type TodoView = Omit<Todo, 'subtasks'> & { dueText: string | null; dueIn: number | null; repeatText: string | null; subtasks: TodoView[] };
export type TodoGroupView = { name: string; path: string; todos: TodoView[] };

export function viewOf(t: Todo, today: string): TodoView {
  return {
    ...t,
    dueText: t.due ? dueLabel(t.due, t.time, today) : null,
    dueIn: t.due ? dayDiff(t.due, today) : null,
    repeatText: t.repeat ? repeatLabel(t.repeat, t.due) : null,
    subtasks: t.subtasks.map((s) => viewOf(s, today)),
  };
}
