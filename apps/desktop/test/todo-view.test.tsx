import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parseTodos, toggleIn, updateIn, viewOf } from '../../../packages/core/src/todos/todos.ts';
import { TodoCalendar } from '../src/renderer/src/todo-calendar.tsx';
import { TodoEditor } from '../src/renderer/src/todo-editor.tsx';
import {
  addDays, addMonths, calendarDays, draftPatch, resolveView, summarize, todoSections, type Order, type View,
} from '../src/renderer/src/todo-view.ts';

const today = '2026-12-30';
const group = (name: string, markdown: string) => ({
  name, path: `Kaze/待办/${name}.md`, todos: parseTodos(markdown, name).map(t => viewOf(t, today)),
});
const groups = [
  group('工作', [
    '- [ ] 复盘 📅 2026-12-30 ⏰ 16:00',
    '  - [ ] 整理 API 反馈 📅 2026-12-29',
    '- [ ] 确认排期 📅 2026-12-30 ⏰ 09:30',
    '- [ ] 发布新版 ⏫ 📅 2026-12-30',
    '- [x] 历史事项',
    '- [ ] 准备年会 📅 2027-01-02',
  ].join('\n')),
  group('生活', [
    '- [ ] 交水费 📅 2026-12-28',
    '- [ ] 取快递 📅 2026-12-31',
    '- [ ] 读书 ⏫',
    '- [x] 整理书架 ✅ 2026-12-29',
    '- [x] API 学习 📅 2026-12-31 ✅ 2026-12-30',
  ].join('\n')),
];
const all = groups.flatMap(g => g.todos);
const sections = (view: View, order: Order = 'default', day: string | null = null, q = '') =>
  todoSections(all, today, view, day, q, order).map(s => [s.title, s.rows.map(t => t.text)]);

describe('待办日历', () => {
  it('从周一到周日，跨年、闰月和夏令时不会跳日', () => {
    expect(calendarDays(today, false)).toEqual([
      '2026-12-28', '2026-12-29', today, '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03',
    ]);
    expect(calendarDays('2027-01-03', false)).toEqual(calendarDays(today, false));
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    const leap = calendarDays('2024-02-10', true);
    expect(leap).toHaveLength(35);
    expect(leap).toContain('2024-02-29');
    expect(calendarDays('2026-03-01', true)).toHaveLength(42);
    expect(calendarDays('2027-02-01', true)).toHaveLength(28);
  });

  it('侧栏今天包含逾期，日历按实际截止日统计，子任务与已完成事项不重复计数', () => {
    const stats = summarize(all, today);
    expect(stats.counts).toEqual({ today: 4, planned: 6, important: 2, unscheduled: 1, all: 7, done: 3 });
    expect(stats.finishedToday).toBe(1);
    expect(stats.overdue).toBe(1);
    expect(stats.dates.get(today)).toBe(3);
    expect(stats.dates.get('2026-12-31')).toBe(1);
    expect(stats.dates.has('2026-12-29')).toBe(false);
    const html = renderToStaticMarkup(<TodoCalendar today={today} selected="2027-01-01" dates={stats.dates}
      dragging={false} onPick={() => {}} onDrop={() => {}} />);
    expect(html).toContain('2026-12-30 周三，3 条待处理');
    expect(html).toContain('aria-current="date"');
    expect(html).toContain('2027-01-01 周五，0 条待处理');
  });
});

describe('待办清单', () => {
  it('按时间排序，逾期和当天完成分别列出，重要优先仅改变段内顺序', () => {
    expect(sections('today')).toEqual([
      ['已逾期', ['交水费']], ['今天到期', ['确认排期', '复盘', '发布新版']], ['今天完成', ['API 学习']],
    ]);
    expect(sections('today', 'important')[1]).toEqual(['今天到期', ['发布新版', '确认排期', '复盘']]);
    expect(sections('planned').map(([label]) => label)).toEqual(['已逾期', '今天', '明天', '2027年1月2日 · 周六']);
    expect(sections('planned', 'default', '2026-12-31')).toEqual([['当天到期', ['取快递']], ['已完成', ['API 学习']]]);
    expect(sections('planned', 'default', '2027-01-01')).toEqual([]);
  });

  it('搜索覆盖分组、子任务和已完成项，忽略大小写，多词匹配同一条任务', () => {
    expect(sections('g:生活', 'default', null, '  工作  api ')).toEqual([['待处理', ['复盘']]]);
    expect(sections('today', 'default', null, 'Api')).toEqual([['待处理', ['复盘']], ['已完成', ['API 学习']]]);
    expect(sections('today', 'default', null, '无匹配')).toEqual([]);
    expect(sections('unscheduled')).toEqual([['未安排日期', ['读书']]]);
    expect(sections('done')).toEqual([['今天', ['API 学习']], ['昨天', ['整理书架']], ['未记录完成日期', ['历史事项']]]);
  });

  it('切换排序不改变 Markdown 中的手动顺序，已移除的分组和无效偏好退回今天', () => {
    expect(sections('g:工作', 'due')[0]).toEqual(['待处理', ['确认排期', '复盘', '发布新版', '准备年会']]);
    expect(sections('g:工作')[0]).toEqual(['待处理', ['复盘', '确认排期', '发布新版', '准备年会']]);
    expect(sections('all').map(([label]) => label)).toEqual(['工作', '生活']);
    expect(resolveView('g:工作', groups)).toBe('g:工作');
    expect(resolveView('g:已删除', groups)).toBe('today');
    expect(resolveView('constructor', groups)).toBe('today');
    expect(resolveView(null, groups)).toBe('today');
  });
});

describe('重复和改期', () => {
  it('编辑时保留原有多选星期和提醒时间，只提交改动，循环到下一个选中的星期', () => {
    const raw = '- [ ] 汇总 🔁 every week on Wednesday, Friday 📅 2026-12-30 ⏰ 09:00 ^report';
    const t = group('工作', raw).todos[0];
    const html = renderToStaticMarkup(<TodoEditor today={today} groups={groups} initial={t} onSubmit={async () => true} onCancel={() => {}} />);
    expect(html).toContain('aria-pressed="true">周三');
    expect(html).toContain('aria-pressed="true">周五');
    const patch = draftPatch(t, { ...t, due: '2026-12-31' });
    expect(patch).toEqual({ due: '2026-12-31' });
    const result = updateIn(raw, t, patch);
    const next = toggleIn(result.text, result.ref, true, '2026-12-31', '工作');
    expect(next.split('\n')[0]).toBe('- [ ] 汇总 🔁 every week on Wednesday, Friday 📅 2027-01-01 ⏰ 09:00 ^report');
  });

  it('清除日期同时取消重复，新草稿清空日期后不会提交隐藏的重复和提醒', () => {
    const t = group('工作', '- [ ] 周报 🔁 every week 📅 2026-12-30 ⏰ 18:00').todos[0];
    expect(draftPatch(t, { ...t, due: null })).toEqual({ due: null, repeat: null });
    const initial = { ...t, text: '', due: null, time: null, repeat: null };
    expect(draftPatch(initial, { ...t, due: null })).toEqual({ text: '周报' });
  });
});
