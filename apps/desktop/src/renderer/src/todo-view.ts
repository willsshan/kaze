import type { TodoGroupView, TodoPatch, TodoView } from '@kaze/core';

export const SMART = {
  today: '今天', planned: '计划', important: '重要', unscheduled: '未安排', all: '全部待办', done: '已完成',
};
export type Smart = keyof typeof SMART;
export type View = Smart | `g:${string}`;
export type Order = 'default' | 'due' | 'important';

export function resolveView(value: string | null, groups: TodoGroupView[]): View {
  if (value && (Object.hasOwn(SMART, value) || groups.some(g => value === `g:${g.name}`))) return value as View;
  return 'today';
}

// 日期是 Core 所在时区的日历日。只做日历运算，不把日期字符串当成本地时间戳。
const dateOf = (day: string) => new Date(day + 'T00:00:00Z');
const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const weekday = (day: string) => dateOf(day).getUTCDay() || 7;
export const weekNames = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
export const monthDay = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8))}日`;
export function addDays(day: string, n: number) {
  const d = dateOf(day);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}
export function addMonths(day: string, n: number) {
  const d = dateOf(day);
  const date = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + n + 1, 0);
  d.setUTCDate(Math.min(date, d.getUTCDate()));
  return ymd(d);
}

export function calendarDays(day: string, month: boolean) {
  const start = month ? day.slice(0, 8) + '01' : day;
  const offset = weekday(start) - 1;
  const end = month ? Number(addDays(addMonths(start, 1), -1).slice(8)) : 1;
  return Array.from({ length: Math.ceil((offset + end) / 7) * 7 }, (_, i) => addDays(start, i - offset));
}

export function summarize(todos: TodoView[], today: string) {
  const counts = { today: 0, planned: 0, important: 0, unscheduled: 0, all: 0, done: 0 };
  const dates = new Map<string, number>();
  let finishedToday = 0;
  let overdue = 0;
  for (const t of todos) {
    if (t.done) {
      counts.done++;
      if (t.doneOn === today) finishedToday++;
      continue;
    }
    counts.all++;
    if (t.important) counts.important++;
    if (!t.due) counts.unscheduled++;
    else {
      counts.planned++;
      dates.set(t.due, (dates.get(t.due) ?? 0) + 1);
      if (t.due <= today) counts.today++;
      if (t.due < today) overdue++;
    }
  }
  return { counts, dates, finishedToday, overdue };
}

const byDate = (a: TodoView, b: TodoView) =>
  (a.due ?? '9999').localeCompare(b.due ?? '9999') || (a.time ?? '99').localeCompare(b.time ?? '99');
const byImportance = (a: TodoView, b: TodoView) => Number(b.important) - Number(a.important) || byDate(a, b);
const byCompletion = (a: TodoView, b: TodoView) => (b.doneOn ?? '').localeCompare(a.doneOn ?? '');

export type Section = { title: string; rows: TodoView[]; warn?: boolean; collapsible?: boolean };
function bucket(rows: TodoView[], label: (t: TodoView) => string): Section[] {
  const buckets = new Map<string, TodoView[]>();
  for (const row of rows) {
    const name = label(row);
    if (!buckets.has(name)) buckets.set(name, []);
    buckets.get(name)!.push(row);
  }
  return Array.from(buckets, ([title, rows]) => ({ title, rows }));
}

export function todoSections(todos: TodoView[], today: string, view: View, day: string | null, query: string, order: Order): Section[] {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = query.trim() ? todos.filter(t => {
    const content = [t.group, t.text, ...t.subtasks.map(s => s.text)].join('\n').toLowerCase();
    return terms.every(term => content.includes(term));
  }) : todos;
  const live = matches.filter(t => !t.done);
  const done = matches.filter(t => t.done).sort(byCompletion);
  const sort = order === 'important' ? byImportance : byDate;
  const yesterday = addDays(today, -1);
  const dateTitle = (date: string) => {
    const prefix = today.slice(0, 4) === date.slice(0, 4) ? '' : date.slice(0, 4) + '年';
    return prefix + monthDay(date) + ' · ' + weekNames[weekday(date) - 1];
  };
  const parts: Section[] = [];
  const add = (title: string, rows: TodoView[], options?: Pick<Section, 'warn' | 'collapsible'>) => {
    if (rows.length) parts.push({ title, rows, ...options });
  };
  if (query.trim()) {
    add('待处理', live.sort(sort));
    add('已完成', done);
  } else if (view === 'done') {
    return bucket(done, t => !t.doneOn ? '未记录完成日期' : t.doneOn === today ? '今天' : t.doneOn === yesterday ? '昨天' : dateTitle(t.doneOn));
  } else if (view === 'today') {
    add('已逾期', live.filter(t => t.due && t.due < today).sort(sort), { warn: true });
    add('今天到期', live.filter(t => t.due === today).sort(sort));
    add('今天完成', done.filter(t => t.doneOn === today), { collapsible: true });
  } else if (view === 'planned') {
    if (day) {
      add('当天到期', live.filter(t => t.due === day).sort(sort));
      add('已完成', done.filter(t => t.due === day), { collapsible: true });
    } else {
      add('已逾期', live.filter(t => t.due && t.due < today).sort(sort), { warn: true });
      const upcoming = live.filter(t => t.due && t.due >= today).sort(byDate);
      const dates = bucket(upcoming, t => t.dueIn === 0 ? '今天' : t.dueIn === 1 ? '明天' : dateTitle(t.due!));
      for (const section of dates) add(section.title, section.rows.sort(sort));
    }
  } else if (view === 'important') {
    add('重要待办', live.filter(t => t.important).sort(sort));
  } else if (view === 'unscheduled') {
    add('未安排日期', live.filter(t => !t.due).sort(sort));
  } else if (view === 'all') {
    if (order === 'default') return bucket(live, t => t.group);
    add('待处理', live.sort(sort));
  } else {
    const mine = (t: TodoView) => t.group === view.slice(2);
    const rows = live.filter(mine);
    add('待处理', order === 'default' ? rows : rows.sort(sort));
    add('已完成', done.filter(mine), { collapsible: true });
  }
  return parts;
}

export type Draft = Pick<TodoView, 'text' | 'group' | 'due' | 'important' | 'time' | 'repeat'>;

export function draftPatch(initial: Draft, draft: Draft): TodoPatch {
  const { text, due, time, repeat, important, group } = draft;
  const patch: TodoPatch = {};
  if (text.trim() !== initial.text) patch.text = text.trim();
  if (group !== initial.group) patch.group = group;
  if (important !== initial.important) patch.important = important;
  if (due !== initial.due) patch.due = due;
  if (due && time !== initial.time) patch.time = time;
  const nextRepeat = due ? repeat : initial.due ? null : initial.repeat;
  if (JSON.stringify(nextRepeat) !== JSON.stringify(initial.repeat)) patch.repeat = nextRepeat;
  return patch;
}
