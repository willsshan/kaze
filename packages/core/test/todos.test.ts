import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Journal } from '../src/vault/journal.ts';
import { Vault } from '../src/vault/vault.ts';
import { buildTools } from '../src/agent/tools.ts';
import {
  DEFAULT_GROUP, TODO_DIR, TodoReminders, Todos, dueLabel, reorderIn, formatLine, nextDue, parseLine, parseRepeat, parseTodos, formatRepeat, repeatLabel, toggleIn, type TodoRef,
} from '../src/todos/todos.ts';

const ref = (group: string, text: string, raw: string): TodoRef => ({ group, line: text.split('\n').indexOf(raw), raw });

describe('一行待办', () => {
  it('认得 Obsidian Tasks 的写法，写回去不丢东西', () => {
    const line = '- [ ] 交周报 #工作 ⏫ 🔁 every week on Monday ➕ 2026-10-01 📅 2026-11-09 ⏰ 15:00 ^abc';
    const p = parseLine(line)!;
    expect(p).toMatchObject({ text: '交周报 #工作', done: false, due: '2026-11-09', time: '15:00', important: true, repeat: { type: 'weekly', days: [1] }, extra: ['➕ 2026-10-01', '^abc'] });
    expect(formatLine(p)).toBe(line);
    expect(parseLine('- [x] 订机票 ✅ 2026-11-01')).toMatchObject({ text: '订机票', done: true, doneOn: '2026-11-01' });
    // 认不出的重复、不存在的日期原样留着
    const odd = parseLine('- [ ] 浇花 🔁 every 2 weeks 📅 2026-02-30')!;
    expect(odd).toMatchObject({ text: '浇花', repeat: null, due: null });
    expect(formatLine(odd)).toContain('🔁 every 2 weeks');
    expect(formatLine(odd)).toContain('📅 2026-02-30');
    expect(parseLine('普通的一行')).toBeNull();
    expect(parseLine('* [X] 星号也算')).toMatchObject({ text: '星号也算', done: true });
  });

  it('重复：写法、中文、下一次', () => {
    for (const s of ['every day', 'every weekday', 'every week', 'every week on Monday, Wednesday', 'every month', 'every month on the 31st']) expect(formatRepeat(parseRepeat(s)!)).toBe(s);
    expect(repeatLabel(parseRepeat('every week on Monday, Friday')!, null)).toBe('每周一、周五');
    expect(repeatLabel({ type: 'weekly', days: [] }, '2026-11-04')).toBe('每周三');
    expect(repeatLabel({ type: 'monthly', day: null }, '2026-11-15')).toBe('每月 15 号');
    // 2026-11-02 是周一
    expect(nextDue({ type: 'daily' }, '2026-11-02', '2026-11-02')).toBe('2026-11-03');
    expect(nextDue({ type: 'weekdays' }, '2026-11-06', '2026-11-06')).toBe('2026-11-09');
    expect(nextDue({ type: 'weekly', days: [] }, '2026-11-02', '2026-11-01')).toBe('2026-11-09');
    expect(nextDue({ type: 'weekly', days: [1, 3] }, '2026-11-02', '2026-11-02')).toBe('2026-11-04');
    expect(nextDue({ type: 'monthly', day: 31 }, '2026-10-31', '2026-10-31')).toBe('2026-11-30'); // 11 月没有 31 号，按月底
    // 拖了好几天才做完的每日待办：下一次是明天，不是一串过期的
    expect(nextDue({ type: 'daily' }, '2026-10-20', '2026-11-02')).toBe('2026-11-03');
  });
});

describe('一篇待办', () => {
  const doc = [
    '# 工作', '', '一些说明，不是待办。', '',
    '- [ ] 交周报 🔁 every week on Monday 📅 2026-11-02',
    '\t- [ ] 汇总数据',
    '\t- [ ] 发给老板',
    '- [ ] 订会议室',
    '', '## 备注', '\t- [ ] 没有父待办的缩进行',
  ].join('\n');

  it('子任务挂在父待办下面，标题和段落打断', () => {
    const todos = parseTodos(doc, '工作');
    expect(todos.map((t) => [t.text, t.subtasks.map((s) => s.text)])).toEqual([
      ['交周报', ['汇总数据', '发给老板']], ['订会议室', []], ['没有父待办的缩进行', []],
    ]);
    expect(todos[0].line).toBe(4);
  });

  it('勾上重复的：这一条连子任务做完，上面插一条下一次的', () => {
    const raw = '- [ ] 交周报 🔁 every week on Monday 📅 2026-11-02';
    const out = toggleIn(doc, ref('工作', doc, raw), true, '2026-11-02', '工作').split('\n');
    expect(out.slice(4, 10)).toEqual([
      '- [ ] 交周报 🔁 every week on Monday 📅 2026-11-09',
      '\t- [ ] 汇总数据',
      '\t- [ ] 发给老板',
      '- [x] 交周报 🔁 every week on Monday 📅 2026-11-02 ✅ 2026-11-02',
      '\t- [x] 汇总数据 ✅ 2026-11-02',
      '\t- [x] 发给老板 ✅ 2026-11-02',
    ]);
    expect(out.slice(0, 4)).toEqual(['# 工作', '', '一些说明，不是待办。', '']);
  });

  it('最后一个子任务勾上，整条也做完；取消一个，整条又没做完', () => {
    let t = toggleIn(doc, ref('工作', doc, '\t- [ ] 汇总数据'), true, '2026-11-01', '工作');
    expect(parseTodos(t, '工作')[0].done).toBe(false);
    t = toggleIn(t, ref('工作', t, '\t- [ ] 发给老板'), true, '2026-11-01', '工作');
    const todos = parseTodos(t, '工作');
    // 整条做完了，又是重复的：上面多了下一次（提前做完的，下一次还是按原来的到期日往后排）
    expect(todos[0]).toMatchObject({ done: false, due: '2026-11-09' });
    expect(todos[1]).toMatchObject({ done: true, doneOn: '2026-11-01' });
    t = toggleIn(t, ref('工作', t, '\t- [x] 汇总数据 ✅ 2026-11-01'), false, '2026-11-01', '工作');
    expect(parseTodos(t, '工作')[1]).toMatchObject({ done: false, doneOn: null });
  });

  it('行号对不上按原文找；原文也变了就报错', () => {
    const raw = '- [ ] 订会议室';
    const moved = `新加的一行\n${doc}`;
    expect(toggleIn(moved, { group: '工作', line: 7, raw }, true, '2026-11-02', '工作')).toContain('- [x] 订会议室 ✅ 2026-11-02');
    expect(() => toggleIn(doc, { group: '工作', line: 7, raw: '- [ ] 订会议室 📅 2026-11-03' }, true, '2026-11-02', '工作')).toThrow('刚被改过');
  });
});

describe('待办存在笔记文件夹里', () => {
  const setup = () => {
    const root = join(mkdtempSync(join(tmpdir(), 'kaze-todos-')), 'notes');
    mkdirSync(root);
    const vault = Vault.init(root);
    const store = new Store(':memory:');
    const journal = new Journal(store.db, join(root, '..', 'blobs'));
    const todos = new Todos({ vault: () => vault, journal });
    return { root, vault, journal, todos, file: (g: string) => readFileSync(join(root, TODO_DIR, `${g}.md`), 'utf-8') };
  };
  const user = { actor: 'user' as const };

  it('加、改、勾、挪、删，每一步都进改动记录', () => {
    const { todos, file, journal } = setup();
    expect(todos.groups().map((g) => g.name)).toEqual([DEFAULT_GROUP]);
    const a = todos.add('工作', { text: '交周报', due: '2026-11-09', time: '9:30', repeat: { type: 'weekly', days: [] }, important: true }, user);
    expect(file('工作')).toBe('# 工作\n\n- [ ] 交周报 ⏫ 🔁 every week 📅 2026-11-09 ⏰ 09:30\n');
    const sub = todos.add('工作', { text: '汇总数据' }, user, a);
    expect(sub.text).toBe('汇总数据');
    expect(file('工作')).toContain('\n\t- [ ] 汇总数据\n');
    todos.add('', { text: '买牛奶' }, user);
    expect(todos.groups().map((g) => [g.name, g.todos.length])).toEqual([[DEFAULT_GROUP, 1], ['工作', 1]]);

    const [w] = todos.groups()[1].todos;
    todos.update(w, { text: '交周报（第 45 周）', due: null }, user);
    expect(file('工作')).toContain('- [ ] 交周报（第 45 周） ⏫ 🔁 every week\n');
    // 挪分组：子任务跟着走
    const [w2] = todos.groups()[1].todos;
    todos.update(w2, { important: false, group: DEFAULT_GROUP }, user);
    expect(file('工作')).toBe('# 工作\n');
    expect(file(DEFAULT_GROUP)).toBe('# 收件箱\n\n- [ ] 买牛奶\n- [ ] 交周报（第 45 周） 🔁 every week\n\t- [ ] 汇总数据\n');

    const milk = todos.groups()[0].todos[0];
    todos.toggle(milk, true, user, '2026-11-02');
    expect(file(DEFAULT_GROUP)).toContain('- [x] 买牛奶 ✅ 2026-11-02');
    todos.remove(todos.groups()[0].todos[1], user);
    expect(file(DEFAULT_GROUP)).toBe('# 收件箱\n\n- [x] 买牛奶 ✅ 2026-11-02\n');
    expect(journal.list().every((e) => e.tool === 'todos' && e.actor === 'user')).toBe(true);
    expect(journal.list().length).toBeGreaterThanOrEqual(7);
  });

  it('分组：新建、改名（标题一起改）、删除；不能重名，名字里不能有路径符号', () => {
    const { todos, root } = setup();
    todos.createGroup('生活', user);
    expect(() => todos.createGroup('生活', user)).toThrow('已经有');
    expect(() => todos.createGroup('a/b', user)).toThrow('不能有');
    todos.add('生活', { text: '交水费' }, user);
    todos.renameGroup('生活', '家里', user);
    expect(existsSync(join(root, TODO_DIR, '生活.md'))).toBe(false);
    expect(readFileSync(join(root, TODO_DIR, '家里.md'), 'utf-8')).toBe('# 家里\n\n- [ ] 交水费\n');
    todos.removeGroup('家里', user);
    expect(todos.groups().map((g) => g.name)).toEqual([DEFAULT_GROUP]);
  });

  it('用户在 Obsidian 里改过：保留用户写的，过时的指认会报错', () => {
    const { todos, root, file } = setup();
    const a = todos.add('工作', { text: '交周报' }, user);
    const path = join(root, TODO_DIR, '工作.md');
    writeFileSync(path, `# 工作\n\n> 本周重点\n\n- [ ] 交周报\n- [ ] 我自己加的 📅 2026-11-03\n`);
    todos.toggle(a, true, user, '2026-11-02');
    expect(file('工作')).toBe('# 工作\n\n> 本周重点\n\n- [x] 交周报 ✅ 2026-11-02\n- [ ] 我自己加的 📅 2026-11-03\n');
    expect(() => todos.toggle(a, true, user)).toThrow('刚被改过');
  });

  it('Windows 换行的文件改完还是 Windows 换行', () => {
    const { todos, root } = setup();
    const path = join(root, TODO_DIR, '工作.md');
    mkdirSync(join(root, TODO_DIR), { recursive: true });
    writeFileSync(path, '# 工作\r\n\r\n- [ ] 交周报\r\n');
    todos.toggle(todos.groups()[1].todos[0], true, user, '2026-11-02');
    expect(readFileSync(path, 'utf-8')).toBe('# 工作\r\n\r\n- [x] 交周报 ✅ 2026-11-02\r\n');
  });
});

describe('到期提醒', () => {
  const setup = () => {
    const root = join(mkdtempSync(join(tmpdir(), 'kaze-todo-remind-')), 'notes');
    mkdirSync(root);
    const store = new Store(':memory:');
    const vault = Vault.init(root);
    const todos = new Todos({ vault: () => vault, journal: new Journal(store.db, join(root, '..', 'blobs')) });
    const sent: { title: string; body: string }[] = [];
    const r = new TodoReminders(todos, store, (n) => sent.push(n));
    return { todos, r, sent };
  };
  const at = (s: string) => new Date(s.replace(' ', 'T')).getTime();
  const user = { actor: 'user' as const };

  it('设了几点的到点发一条，不重复；第一次运行不翻旧账', () => {
    const { todos, r, sent } = setup();
    todos.add('工作', { text: '开周会', due: '2026-11-02', time: '10:00' }, user);
    todos.add('工作', { text: '早就过了', due: '2026-10-01', time: '10:00' }, user);
    r.tick(at('2026-11-02 09:59'));
    expect(sent).toEqual([]);
    r.tick(at('2026-11-02 10:00'));
    expect(sent).toEqual([{ title: '待办到点了', body: '开周会' }]);
    r.tick(at('2026-11-02 10:01'));
    expect(sent).toHaveLength(1);
  });

  it('电脑睡着错过的醒来补发并说明；做完的、子任务的父待办做完的不发', () => {
    const { todos, r, sent } = setup();
    const p = todos.add('工作', { text: '交周报' }, user);
    todos.add('工作', { text: '发给老板', due: '2026-11-02', time: '15:00' }, user, p);
    const done = todos.add('工作', { text: '已经做完的', due: '2026-11-02', time: '15:00' }, user);
    todos.toggle(done, true, user, '2026-11-02');
    r.tick(at('2026-11-02 14:00'));
    r.tick(at('2026-11-02 16:30'));
    expect(sent).toEqual([{ title: '待办到点了', body: '交周报 · 发给老板（原定 今天 15:00，当时电脑没开或在睡眠）' }]);
  });

  it('只写了日期的：早上 9 点汇总今天到期的一条；没有就不发', () => {
    const { todos, r, sent } = setup();
    r.tick(at('2026-11-01 08:00'));
    r.tick(at('2026-11-01 09:00'));
    expect(sent).toEqual([]);
    for (const text of ['交水费', '取快递', '回邮件', '买菜']) todos.add('', { text, due: '2026-11-02' }, user);
    todos.add('', { text: '过期的', due: '2026-10-30' }, user);
    r.tick(at('2026-11-02 08:59'));
    r.tick(at('2026-11-02 09:00'));
    expect(sent).toEqual([{ title: '今天有 4 条待办到期', body: '交水费、取快递、回邮件 等 4 条；另有 1 条已经过期' }]);
  });

  it('到期时间写成人话', () => {
    expect(dueLabel('2026-11-02', null, '2026-11-02')).toBe('今天');
    expect(dueLabel('2026-11-03', '09:00', '2026-11-02')).toBe('明天 09:00');
    expect(dueLabel('2026-11-06', null, '2026-11-02')).toBe('周五（11月6日）');
    expect(dueLabel('2026-10-30', null, '2026-11-02')).toBe('已过期 3 天（10月30日）');
    expect(dueLabel('2027-01-05', null, '2026-11-02')).toBe('2027年1月5日');
  });
});

describe('Kaze 用 todos 工具', () => {
  it('加、查、勾、删；定时任务里不能删', async () => {
    const root = join(mkdtempSync(join(tmpdir(), 'kaze-todo-tool-')), 'notes');
    mkdirSync(root);
    const store = new Store(':memory:');
    const vault = Vault.init(root);
    const journal = new Journal(store.db, join(root, '..', 'blobs'));
    const todos = new Todos({ vault: () => vault, journal });
    let unattended = false;
    const tool = buildTools({ sessionId: 's1', vault: () => vault, index: () => null, journal, webSearchKey: () => undefined, onWrite: () => {}, todos, unattended: () => unattended } as never).find((t) => t.name === 'todos')!;
    const run = async (args: Record<string, unknown>) => {
      const r = await tool.execute('c', args as never);
      return (r.content[0] as { text: string }).text;
    };
    const added = await run({ action: 'add', text: '交周报', group: '工作', due: '2099-01-05', time: '09:00', repeat: 'weekly', important: true });
    expect(added).toMatch(/^已加到「工作」：\[[0-9a-f]{6}\] 交周报｜到期 2099年1月5日 09:00（到点会发通知）/);
    const id = /\[([0-9a-f]{6})\]/.exec(added)![1];
    expect(await run({ action: 'add', text: '汇总数据', parent: id })).toContain('「交周报」下面');
    await run({ action: 'add', text: '买牛奶' });
    const list = await run({ action: 'list' });
    expect(list).toContain('【收件箱】');
    expect(list).toMatch(/☐ 交周报｜重要｜到期 2099年1月5日 09:00｜每周一/);
    expect(list).toMatch(/\n    \[[0-9a-f]{6}\] ☐ 汇总数据/);
    expect(await run({ action: 'list', filter: 'today' })).toContain('没有今天到期和已过期的待办');
    const milk = /\[([0-9a-f]{6})\] ☐ 买牛奶/.exec(list)![1];
    expect(await run({ action: 'done', id: milk })).toBe('已勾掉：买牛奶。');
    expect(await run({ action: 'done', id: milk })).toContain('没有编号');
    expect(await run({ action: 'list', filter: 'done' })).toContain('☑ 买牛奶');
    unattended = true;
    expect(await run({ action: 'delete', id })).toContain('不能删');
    unattended = false;
    expect(await run({ action: 'delete', id })).toContain('连同 1 条子任务');
    expect(journal.list().every((e) => e.actor === 'kaze' && e.sessionId === 's1')).toBe(true);
  });
});

describe('拖动排序', () => {
  const doc = ['# 工作', '', '- [ ] A', '\t- [ ] A1', '\t- [ ] A2', '- [ ] B', '- [ ] C', '\t- [ ] C1', '', '尾巴'].join('\n');
  const r = (raw: string) => ref('工作', doc, raw);

  it('待办连同子任务一起挪，前面后面都行，别的内容不动', () => {
    expect(reorderIn(doc, r('- [ ] A'), r('- [ ] C'), 'after').split('\n')).toEqual(['# 工作', '', '- [ ] B', '- [ ] C', '\t- [ ] C1', '- [ ] A', '\t- [ ] A1', '\t- [ ] A2', '', '尾巴']);
    expect(reorderIn(doc, r('- [ ] C'), r('- [ ] A'), 'before').split('\n')).toEqual(['# 工作', '', '- [ ] C', '\t- [ ] C1', '- [ ] A', '\t- [ ] A1', '\t- [ ] A2', '- [ ] B', '', '尾巴']);
    expect(reorderIn(doc, r('- [ ] B'), r('- [ ] B'), 'after')).toBe(doc);
  });

  it('子任务只在同一条待办下面挪', () => {
    expect(reorderIn(doc, r('\t- [ ] A2'), r('\t- [ ] A1'), 'before').split('\n').slice(2, 5)).toEqual(['- [ ] A', '\t- [ ] A2', '\t- [ ] A1']);
    expect(() => reorderIn(doc, r('\t- [ ] A1'), r('\t- [ ] C1'), 'after')).toThrow('同一条待办');
    expect(() => reorderIn(doc, r('\t- [ ] A1'), r('- [ ] B'), 'after')).toThrow('同一条待办');
  });

  it('分组里挪、今天要做的条数', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'kaze-todo-order-')), 'notes');
    mkdirSync(root);
    const store = new Store(':memory:');
    const vault = Vault.init(root);
    const todos = new Todos({ vault: () => vault, journal: new Journal(store.db, join(root, '..', 'blobs')) });
    const user = { actor: 'user' as const };
    todos.add('工作', { text: '一', due: '2026-11-02' }, user);
    todos.add('工作', { text: '二', due: '2026-10-01' }, user);
    const three = todos.add('工作', { text: '三', due: '2026-11-03' }, user);
    todos.add('生活', { text: '四', due: '2026-11-02' }, user);
    const [one] = todos.groups().find((g) => g.name === '工作')!.todos;
    todos.reorder(three, one, 'before', user);
    expect(todos.groups().find((g) => g.name === '工作')!.todos.map((t) => t.text)).toEqual(['三', '一', '二']);
    expect(() => todos.reorder(three, todos.groups().find((g) => g.name === '生活')!.todos[0], 'after', user)).toThrow('分组名上');
    expect(todos.dueCount('2026-11-02')).toBe(3);
    todos.toggle(todos.groups().find((g) => g.name === '生活')!.todos[0], true, user, '2026-11-02');
    expect(todos.dueCount('2026-11-02')).toBe(2);
  });
});
