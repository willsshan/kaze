import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { TodoGroupView, TodoInput, TodoPatch, TodoRef, TodoRepeat, TodoView } from '@kaze/core';
import { api, type TodoData } from './api.ts';

// 「待办」页：左边是今天 / 计划 / 重要 / 全部和各个分组，右边是清单。
// 待办存在笔记文件夹的 Kaze/待办/ 里，一个分组一篇笔记；在 Obsidian 里改了，回到这页会自动刷新。

type View = 'today' | 'planned' | 'important' | 'all' | `g:${string}`;
type Item = { todo: TodoView; group: string };

const SMART: { id: View; name: string; empty: string }[] = [
  { id: 'today', name: '今天', empty: '今天没有要做的，也没有过期的。' },
  { id: 'planned', name: '计划', empty: '还没有设了日期的待办。' },
  { id: 'important', name: '重要', empty: '还没有标成重要的待办。点待办右边的星星就能标上。' },
  { id: 'all', name: '全部', empty: '还没有待办。在上面写一条，回车就记下了。' },
];
const DEFAULT_GROUP = '收件箱';
const VIEW_KEY = 'kaze.todos.view';
const loadView = (): View => { try { return (localStorage.getItem(VIEW_KEY) as View) || 'today'; } catch { return 'today'; } };
const saveView = (v: View) => { try { localStorage.setItem(VIEW_KEY, v); } catch { /* 记不住也没关系 */ } };

const ref = (t: TodoView): TodoRef => ({ group: t.group, line: t.line, raw: t.raw });
const open = (t: TodoView) => !t.done;
const addDays = (day: string, n: number) => { const [y, m, d] = day.split('-').map(Number); const x = new Date(y, m - 1, d + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const weekdayOf = (day: string) => { const [y, m, d] = day.split('-').map(Number); return WEEK[new Date(y, m - 1, d).getDay()]; };

// ---------- 拖动 ----------

/** 正在拖的那条；level 是它在哪一层：'' 是待办，子任务是父待办的编号（只能在同一层里排） */
type Dragging = { todo: TodoView; level: string };
type DragApi = { dragging: Dragging | null; start: (d: Dragging) => void; end: () => void; drop: (target: TodoView, where: 'before' | 'after') => void };
const DragCtx = createContext<DragApi>({ dragging: null, start: () => {}, end: () => {}, drop: () => {} });

/**
 * 一条待办（或子任务）的拖动：左边的手柄开始拖（整行都能拖的话，输入框里就没法用鼠标选字了），整行接住。
 * sortable 为 false 的（今天、计划这些按日期排的视图）只能拖走、放到左边的分组上，不能在这里排
 */
function useSortable(todo: TodoView, level: string, sortable: boolean) {
  const ctx = useContext(DragCtx);
  const [over, setOver] = useState<'before' | 'after' | null>(null);
  const d = ctx.dragging;
  const can = sortable && !!d && d.level === level && d.todo.group === todo.group && d.todo.id !== todo.id;
  useEffect(() => { if (!d) setOver(null); }, [d]);
  const grip = {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.stopPropagation();
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', todo.text);
      const row = e.currentTarget.parentElement;
      if (row) e.dataTransfer.setDragImage(row, 16, 16);
      ctx.start({ todo, level });
    },
    onDragEnd: () => ctx.end(),
  };
  const zone = {
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!can) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      const r = e.currentTarget.getBoundingClientRect();
      setOver(e.clientY < r.top + r.height / 2 ? 'before' : 'after');
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null); },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!can || !over) return;
      e.preventDefault();
      e.stopPropagation();
      ctx.drop(todo, over);
    },
  };
  const cls = `${can && over ? `drop-${over}` : ''} ${d?.todo.id === todo.id && d.level === level ? 'dragging' : ''}`;
  return { grip, zone, cls };
}

const gripIcon = <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden><circle cx="3" cy="3" r="1.1" /><circle cx="7" cy="3" r="1.1" /><circle cx="3" cy="7" r="1.1" /><circle cx="7" cy="7" r="1.1" /><circle cx="3" cy="11" r="1.1" /><circle cx="7" cy="11" r="1.1" /></svg>;

/** onDueCount：今天要做的条数变了（侧栏图标上的数字跟着变） */
export function TodosPage({ onGoSettings, onDueCount }: { onGoSettings: () => void; onDueCount?: (n: number) => void }) {
  const [data, setData] = useState<TodoData | null>(null);
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const [view, setViewState] = useState<View>(loadView);
  const [error, setError] = useState<string | null>(null);
  const setView = (v: View) => { setViewState(v); saveView(v); };

  const reload = useCallback(async () => {
    try {
      setData(await api.todos());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void reload();
    // 在 Obsidian 里改了、到了第二天：回到窗口或过一会儿就刷新
    const t = setInterval(() => void reload(), 30_000);
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(t); window.removeEventListener('focus', onFocus); };
  }, [reload]);

  /** 改完 Core 把整份清单还回来；出错时也带着最新的清单 */
  const act = useCallback(async (f: () => Promise<TodoData>) => {
    setError(null);
    try {
      setData(await f());
    } catch (e) {
      setError((e as Error).message);
      void reload();
    }
  }, [reload]);

  const groups = data?.groups ?? [];
  const today = data?.today ?? '';
  const all: Item[] = useMemo(() => groups.flatMap((g) => g.todos.map((todo) => ({ todo, group: g.name }))), [groups]);
  const counts = useMemo(() => ({
    today: all.filter(({ todo }) => open(todo) && todo.dueIn !== null && todo.dueIn <= 0).length,
    planned: all.filter(({ todo }) => open(todo) && todo.dueIn !== null).length,
    important: all.filter(({ todo }) => open(todo) && todo.important).length,
    all: all.filter(({ todo }) => open(todo)).length,
  }), [all]);
  useEffect(() => { if (data?.available) onDueCount?.(counts.today); }, [data, counts.today, onDueCount]);
  const dragApi: DragApi = {
    dragging,
    start: setDragging,
    end: () => setDragging(null),
    drop: (target, where) => {
      const d = dragging;
      setDragging(null);
      if (d) void act(() => api.reorderTodo(ref(d.todo), ref(target), where));
    },
  };
  /** 拖到左边：分组上就挪过去，「今天」上就改成今天到期，「重要」上就标成重要 */
  const dropTo = (v: View) => {
    const d = dragging;
    setDragging(null);
    if (!d) return;
    const patch: TodoPatch = v.startsWith('g:') ? { group: v.slice(2) } : v === 'today' ? { due: today } : { important: true };
    void act(() => api.updateTodo(ref(d.todo), patch));
  };
  // 分组被删了或改了名：退回「今天」
  const group = view.startsWith('g:') ? groups.find((g) => g.name === view.slice(2)) : undefined;
  useEffect(() => { if (data && view.startsWith('g:') && !group) setView('today'); }, [data, view, group]);

  if (!data) return <div className="page"><div className="drag page-drag" />{error && <p className="error">{error}</p>}</div>;

  if (!data.available) {
    return (
      <div className="page">
        <div className="drag page-drag" />
        <h1>待办</h1>
        <p className="muted">待办存在笔记文件夹里（Kaze/待办/，一个分组一篇笔记）。先选一个笔记文件夹，就能开始记了。</p>
        <button className="btn-primary" onClick={onGoSettings}>去设置笔记文件夹</button>
      </div>
    );
  }

  const title = group ? group.name : SMART.find((s) => s.id === view)!.name;
  const defaults: Partial<TodoInput> & { group: string } = {
    group: group?.name ?? DEFAULT_GROUP,
    ...(view === 'today' ? { due: today } : {}),
    ...(view === 'important' ? { important: true } : {}),
  };

  return (
    <div className="page todos-page">
      <div className="drag page-drag" />
      <h1>待办</h1>
      <p className="muted">存在笔记文件夹的 Kaze/待办/ 里，一个分组一篇笔记，用 Obsidian 也能直接打开、勾选。在对话里说「记个待办……」也行。</p>
      <DragCtx.Provider value={dragApi}>
      <div className="todos-layout">
        <Sidebar groups={groups} view={view} counts={counts} dragging={dragging} onDropTo={dropTo} onView={setView} onCreate={(name) => act(() => api.addTodoGroup(name)).then(() => setView(`g:${name.trim()}`))} />
        <div className="todo-main">
          <div className="todo-head">
            <h2>{title}</h2>
            {group && <GroupMenu group={group} onRename={(to) => act(() => api.renameTodoGroup(group.name, to)).then(() => setView(`g:${to.trim()}`))} onDelete={() => act(() => api.deleteTodoGroup(group.name))} />}
          </div>
          <Composer key={view} today={today} groups={groups} defaults={defaults} showGroup={!group} onAdd={(g, input) => act(() => api.addTodo(g, input))} />
          {error && <p className="error">{error}</p>}
          <List view={view} group={group} items={all} today={today} groups={groups} act={act} />
        </div>
      </div>
      </DragCtx.Provider>
    </div>
  );
}

// ---------- 左栏 ----------

function Sidebar({ groups, view, counts, dragging, onDropTo, onView, onCreate }: {
  groups: TodoGroupView[]; view: View; counts: Record<'today' | 'planned' | 'important' | 'all', number>;
  dragging: Dragging | null; onDropTo: (v: View) => void;
  onView: (v: View) => void; onCreate: (name: string) => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [hover, setHover] = useState<View | null>(null);
  useEffect(() => { if (!dragging) setHover(null); }, [dragging]);
  // 拖着一条待办（不是子任务）时，哪些能放：别的分组、「今天」（还不是今天到期的）、「重要」（还没标的）
  const accepts = (id: View) => {
    const t = dragging && !dragging.level ? dragging.todo : null;
    if (!t || t.done) return false;
    if (id.startsWith('g:')) return id.slice(2) !== t.group;
    return (id === 'today' && t.dueIn !== 0) || (id === 'important' && !t.important);
  };
  const item = (id: View, label: ReactNode, n: number, icon: ReactNode) => (
    <button
      key={id}
      className={`todo-side-item ${view === id ? 'on' : ''} ${accepts(id) ? 'droppable' : ''} ${hover === id && accepts(id) ? 'drop-into' : ''}`}
      onClick={() => onView(id)}
      onDragOver={(e) => { if (!accepts(id)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setHover(id); }}
      onDragLeave={() => setHover((h) => (h === id ? null : h))}
      onDrop={(e) => { if (!accepts(id)) return; e.preventDefault(); onDropTo(id); }}
    >
      {icon}<span className="todo-side-name">{label}</span>{n > 0 && <span className="tab-count">{n}</span>}
    </button>
  );
  return (
    <nav className="todo-side">
      {SMART.map((s) => item(s.id, s.name, counts[s.id as keyof typeof counts], SMART_ICONS[s.id as keyof typeof SMART_ICONS]))}
      <div className="todo-side-label">分组</div>
      {groups.map((g) => item(`g:${g.name}`, g.name, g.todos.filter(open).length, <span className="todo-side-dot" />))}
      {adding ? (
        <input
          className="todo-side-new" autoFocus value={name} placeholder="分组名，回车建好"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => { if (!name.trim()) setAdding(false); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setAdding(false); setName(''); }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void onCreate(name).then(() => { setAdding(false); setName(''); });
          }}
        />
      ) : (
        <button className="todo-side-item add" onClick={() => setAdding(true)}>＋ 新分组</button>
      )}
    </nav>
  );
}

const icon = (d: ReactNode) => <svg className="todo-side-icon" width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>;
const SMART_ICONS = {
  today: icon(<><circle cx="10" cy="10" r="3.2" /><path d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M4.7 15.3 6 14M14 6l1.3-1.3" /></>),
  planned: icon(<><rect x="3.5" y="4.5" width="13" height="12" rx="2" /><path d="M3.5 8.5h13M7 2.8v3M13 2.8v3" /></>),
  important: icon(<path d="m10 3.2 2 4.3 4.6.5-3.4 3.1 1 4.6L10 13.4l-4.2 2.3 1-4.6L3.4 8l4.6-.5Z" />),
  all: icon(<path d="M7.5 5.5h9M7.5 10h9M7.5 14.5h9M3.8 5.5h.01M3.8 10h.01M3.8 14.5h.01" />),
};

function GroupMenu({ group, onRename, onDelete }: { group: TodoGroupView; onRename: (to: string) => Promise<void>; onDelete: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(group.name);
  if (renaming) {
    return (
      <span className="todo-group-menu">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => {
          if (e.key === 'Escape') setRenaming(false);
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void onRename(name).then(() => setRenaming(false));
        }} />
        <button className="link small" onClick={() => setRenaming(false)}>取消</button>
      </span>
    );
  }
  const n = group.todos.length;
  return (
    <span className="todo-group-menu">
      <span className="muted small">{group.path}</span>
      <button className="link small" onClick={() => { setName(group.name); setRenaming(true); }}>改名</button>
      <button className="link small danger-link" onClick={() => {
        if (confirm(`删掉分组「${group.name}」${n ? `和里面的 ${n} 条待办` : ''}？\n删掉的笔记可以在「改动记录」里找回来。`)) onDelete();
      }}>删除分组</button>
    </span>
  );
}

// ---------- 清单 ----------

function List({ view, group, items, today, groups, act }: {
  view: View; group?: TodoGroupView; items: Item[]; today: string; groups: TodoGroupView[]; act: (f: () => Promise<TodoData>) => Promise<void>;
}) {
  const [showDone, setShowDone] = useState(false);
  // 只有分组视图按文件里的顺序显示，能拖着排；别的视图按日期排，只能拖到左边
  const row = (it: Item, showGroup: boolean) => <TodoRow key={`${it.group}:${it.todo.id}`} item={it} today={today} groups={groups} showGroup={showGroup} sortable={!!group && !it.todo.done} act={act} />;
  const byDue = (a: Item, b: Item) => (a.todo.dueIn ?? 9e9) - (b.todo.dueIn ?? 9e9) || (a.todo.time ?? '99').localeCompare(b.todo.time ?? '99');

  if (group) {
    const mine = items.filter((it) => it.group === group.name);
    const done = mine.filter((it) => it.todo.done);
    return (
      <>
        <Section items={mine.filter((it) => open(it.todo))} empty={done.length ? '这个分组的都做完了。' : '这个分组还没有待办。'} render={(it) => row(it, false)} />
        {done.length > 0 && (
          <>
            <button className="todo-done-toggle" onClick={() => setShowDone(!showDone)}>{showDone ? '收起' : '显示'}已完成的 {done.length} 条</button>
            {showDone && <div className="todo-list done">{[...done].sort((a, b) => (b.todo.doneOn ?? '').localeCompare(a.todo.doneOn ?? '')).map((it) => row(it, false))}</div>}
          </>
        )}
      </>
    );
  }

  const live = items.filter((it) => open(it.todo));
  const empty = SMART.find((s) => s.id === view)!.empty;
  if (view === 'today') {
    const due = live.filter((it) => it.todo.dueIn !== null && it.todo.dueIn <= 0).sort(byDue);
    const overdue = due.filter((it) => it.todo.dueIn! < 0);
    if (!overdue.length) return <Section items={due} empty={empty} render={(it) => row(it, true)} />;
    return (
      <>
        <Section title="已过期" warn items={overdue} empty="" render={(it) => row(it, true)} />
        <Section title="今天" items={due.filter((it) => it.todo.dueIn === 0)} empty="今天到期的都做完了。" render={(it) => row(it, true)} />
      </>
    );
  }
  if (view === 'planned') {
    const planned = live.filter((it) => it.todo.dueIn !== null).sort(byDue);
    if (!planned.length) return <Section items={[]} empty={empty} render={(it) => row(it, true)} />;
    const buckets: [string, (n: number) => boolean, boolean?][] = [
      ['已过期', (n) => n < 0, true], ['今天', (n) => n === 0], ['明天', (n) => n === 1],
      ['这一周', (n) => n >= 2 && n < 7], ['以后', (n) => n >= 7],
    ];
    return <>{buckets.map(([name, test, warn]) => {
      const list = planned.filter((it) => test(it.todo.dueIn!));
      return list.length ? <Section key={name} title={name} warn={warn} items={list} empty="" render={(it) => row(it, true)} /> : null;
    })}</>;
  }
  if (view === 'important') return <Section items={live.filter((it) => it.todo.important).sort(byDue)} empty={empty} render={(it) => row(it, true)} />;
  // 全部：按分组
  if (!live.length) return <Section items={[]} empty={empty} render={(it) => row(it, false)} />;
  return <>{groups.map((g) => {
    const list = live.filter((it) => it.group === g.name);
    return list.length ? <Section key={g.name} title={g.name} items={list} empty="" render={(it) => row(it, false)} /> : null;
  })}</>;
}

function Section({ title, warn, items, empty, render }: { title?: string; warn?: boolean; items: Item[]; empty: string; render: (it: Item) => ReactNode }) {
  if (!items.length && !empty) return null;
  return (
    <>
      {title && <div className={`todo-section ${warn ? 'warn' : ''}`}>{title}<span className="tab-count">{items.length}</span></div>}
      {items.length ? <div className="todo-list">{items.map(render)}</div> : <p className="muted small todo-empty">{empty}</p>}
    </>
  );
}

// ---------- 一条 ----------

function TodoRow({ item, today, groups, showGroup, sortable, act }: {
  item: Item; today: string; groups: TodoGroupView[]; showGroup: boolean; sortable: boolean; act: (f: () => Promise<TodoData>) => Promise<void>;
}) {
  const t = item.todo;
  const dnd = useSortable(t, '', sortable);
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const subsDone = t.subtasks.filter((s) => s.done).length;
  const toggle = (x: TodoView, done: boolean) => act(() => api.toggleTodo(ref(x), done));

  if (editing) {
    return (
      <div className="todo-row editing">
        <Editor
          today={today} groups={groups} showGroup
          initial={{ text: t.text, due: t.due, time: t.time, repeat: t.repeat, important: t.important, group: item.group }}
          repeatText={t.repeatText}
          submitLabel="保存"
          onCancel={() => setEditing(false)}
          onSubmit={(patch) => act(() => api.updateTodo(ref(t), patch)).then(() => setEditing(false))}
        />
      </div>
    );
  }
  const dueClass = t.dueIn === null || t.done ? '' : t.dueIn < 0 ? 'overdue' : t.dueIn === 0 ? 'today' : '';
  return (
    <div className={`todo-row ${t.done ? 'done' : ''} ${dnd.cls}`} {...dnd.zone}>
      {!t.done && <span className="todo-grip" title="拖动：排顺序，或者拖到左边的分组、今天、重要上" {...dnd.grip}>{gripIcon}</span>}
      <Check done={t.done} onClick={() => void toggle(t, !t.done)} />
      <div className="todo-body">
        <button className="todo-text" title="点一下修改" onClick={() => setEditing(true)}>{t.text}</button>
        <div className="todo-meta">
          {t.dueText && !t.done && <span className={`todo-due ${dueClass}`}>{t.dueText}</span>}
          {t.repeatText && <span className="todo-repeat">↻ {t.repeatText}</span>}
          {t.done && t.doneOn && <span>{Number(t.doneOn.slice(5, 7))}月{Number(t.doneOn.slice(8))}日做完</span>}
          {t.subtasks.length > 0 && <button className="todo-subcount" onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '子任务'} {subsDone}/{t.subtasks.length}</button>}
          {showGroup && <span className="todo-group">{item.group}</span>}
        </div>
        {/* 没有子任务时点「加子任务」：只出一个输入框，什么都没写就收起来 */}
        {expanded && (
          <Subtasks todo={t} onToggle={(s, d) => void toggle(s, d)} act={act} autoFocus={!t.subtasks.length} onBlurEmpty={t.subtasks.length ? undefined : () => setExpanded(false)} />
        )}
      </div>
      <div className="todo-actions">
        {!t.done && t.subtasks.length === 0 && <button className="todo-icon-btn" title="加子任务" onClick={() => setExpanded(true)}>{subIcon}</button>}
        <button className="todo-icon-btn" title="删除" onClick={() => {
          if (t.subtasks.length && !confirm(`删掉「${t.text}」和它的 ${t.subtasks.length} 条子任务？`)) return;
          void act(() => api.deleteTodo(ref(t)));
        }}>{trashIcon}</button>
        <button className={`todo-star ${t.important ? 'on' : ''}`} title={t.important ? '取消重要' : '标成重要'} onClick={() => void act(() => api.updateTodo(ref(t), { important: !t.important }))}>{starIcon}</button>
      </div>
    </div>
  );
}

function Subtasks({ todo, onToggle, act, autoFocus, onBlurEmpty }: {
  todo: TodoView; onToggle: (s: TodoView, done: boolean) => void; act: (f: () => Promise<TodoData>) => Promise<void>;
  autoFocus?: boolean; onBlurEmpty?: () => void;
}) {
  const [text, setText] = useState('');
  return (
    <div className="todo-subs">
      {todo.subtasks.map((s) => <SubRow key={s.id} sub={s} parent={todo} onToggle={onToggle} act={act} />)}
      {!todo.done && (
        <input
          className="todo-sub-add" autoFocus={autoFocus} value={text} placeholder="加一个子任务，回车"
          onChange={(e) => setText(e.target.value)}
          onBlur={() => { if (!text.trim()) onBlurEmpty?.(); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setText(''); onBlurEmpty?.(); }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && text.trim()) void act(() => api.addTodo(todo.group, { text }, ref(todo))).then(() => setText(''));
          }}
        />
      )}
    </div>
  );
}

function SubRow({ sub, parent, onToggle, act }: { sub: TodoView; parent: TodoView; onToggle: (s: TodoView, done: boolean) => void; act: (f: () => Promise<TodoData>) => Promise<void> }) {
  const dnd = useSortable(sub, parent.id, true);
  return (
    <div className={`todo-sub ${sub.done ? 'done' : ''} ${dnd.cls}`} {...dnd.zone}>
      {parent.subtasks.length > 1 && <span className="todo-grip" title="拖动排顺序" {...dnd.grip}>{gripIcon}</span>}
      <Check small done={sub.done} onClick={() => onToggle(sub, !sub.done)} />
      <span className="todo-sub-text">{sub.text}</span>
      <button className="todo-icon-btn" title="删除" onClick={() => void act(() => api.deleteTodo(ref(sub)))}>{trashIcon}</button>
    </div>
  );
}

function Check({ done, small, onClick }: { done: boolean; small?: boolean; onClick: () => void }) {
  return (
    <button className={`todo-check ${done ? 'on' : ''} ${small ? 'small' : ''}`} role="checkbox" aria-checked={done} title={done ? '改回没做完' : '做完了'} onClick={onClick}>
      {done && <svg viewBox="0 0 16 16" width="100%" height="100%"><path d="M4 8.5 6.8 11 12 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
    </button>
  );
}

// ---------- 新建和修改 ----------

type Draft = { text: string; due: string | null; time: string | null; repeat: TodoRepeat | null; important: boolean; group: string };
type RepeatKey = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'keep';

function repeatKey(r: TodoRepeat | null): RepeatKey {
  if (!r) return 'none';
  if (r.type === 'weekly') return r.days.length ? 'keep' : 'weekly';
  if (r.type === 'monthly') return r.day ? 'keep' : 'monthly';
  return r.type;
}

function Composer({ today, groups, defaults, showGroup, onAdd }: {
  today: string; groups: TodoGroupView[]; defaults: Partial<TodoInput> & { group: string }; showGroup: boolean;
  onAdd: (group: string, input: TodoInput) => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  const [n, setN] = useState(0);
  const initial: Draft = { text: '', due: defaults.due ?? null, time: null, repeat: null, important: !!defaults.important, group: defaults.group };
  if (!adding) {
    return <button className="todo-composer-closed" onClick={() => setAdding(true)}><span className="todo-plus">＋</span>添加待办</button>;
  }
  return (
    <div className="todo-composer">
      <Editor
        key={n} today={today} groups={groups} showGroup={showGroup} initial={initial} submitLabel="添加" keepOpen
        onCancel={() => setAdding(false)}
        onSubmit={async (patch) => {
          const d = { ...initial, ...patch } as Draft;
          await onAdd(d.group, { text: d.text, due: d.due, time: d.time, repeat: d.repeat, important: d.important });
          setN(n + 1);
        }}
      />
    </div>
  );
}

/** 写内容、选日期 / 几点 / 重复 / 重要 / 分组。只把改过的交上去 */
function Editor({ today, groups, showGroup, initial, repeatText, submitLabel, keepOpen, onSubmit, onCancel }: {
  today: string; groups: TodoGroupView[]; showGroup: boolean; initial: Draft; repeatText?: string | null; submitLabel: string; keepOpen?: boolean;
  onSubmit: (patch: TodoPatch) => Promise<void>; onCancel: () => void;
}) {
  const [d, setD] = useState<Draft>(initial);
  const [rk, setRk] = useState<RepeatKey>(repeatKey(initial.repeat));
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));

  const submit = async () => {
    if (!d.text.trim() || busy) return;
    const repeat: TodoRepeat | null | undefined =
      rk === 'keep' ? undefined : rk === 'none' || !d.due ? null : rk === 'weekly' ? { type: 'weekly', days: [] } : rk === 'monthly' ? { type: 'monthly', day: null } : { type: rk };
    const patch: TodoPatch = {};
    if (d.text.trim() !== initial.text) patch.text = d.text.trim();
    if (d.due !== initial.due) patch.due = d.due;
    if ((d.due ? d.time : null) !== initial.time) patch.time = d.due ? d.time : null;
    if (repeat !== undefined && JSON.stringify(repeat) !== JSON.stringify(initial.repeat)) patch.repeat = repeat;
    if (d.important !== initial.important) patch.important = d.important;
    if (d.group !== initial.group) patch.group = d.group;
    if (!Object.keys(patch).length) return onCancel();
    setBusy(true);
    try {
      await onSubmit(patch);
      if (keepOpen) input.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const tomorrow = addDays(today, 1);
  return (
    <div className="todo-editor" onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}>
      <input
        ref={input} className="todo-editor-text" autoFocus value={d.text} placeholder="要做什么？回车记下"
        onChange={(e) => set({ text: e.target.value })}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(); }}
      />
      <div className="todo-editor-opts">
        <button className={`chip-btn ${d.due === today ? 'on' : ''}`} onClick={() => set({ due: d.due === today ? null : today })}>今天</button>
        <button className={`chip-btn ${d.due === tomorrow ? 'on' : ''}`} onClick={() => set({ due: d.due === tomorrow ? null : tomorrow })}>明天</button>
        <label className={`todo-opt ${d.due && d.due !== today && d.due !== tomorrow ? 'on' : ''}`} title="选日期">
          <input type="date" value={d.due ?? ''} onChange={(e) => set({ due: e.target.value || null })} />
        </label>
        {d.due && (
          <>
            <label className={`todo-opt ${d.time ? 'on' : ''}`} title="几点（到点发通知）">
              <input type="time" value={d.time ?? ''} onChange={(e) => set({ time: e.target.value || null })} />
            </label>
            <select className={`todo-opt ${rk !== 'none' ? 'on' : ''}`} value={rk} onChange={(e) => setRk(e.target.value as RepeatKey)} title="重复">
              <option value="none">不重复</option>
              <option value="daily">每天</option>
              <option value="weekdays">工作日</option>
              <option value="weekly">每{weekdayOf(d.due)}</option>
              <option value="monthly">每月 {Number(d.due.slice(8))} 号</option>
              {rk === 'keep' && <option value="keep">{repeatText ?? '保持原样'}</option>}
            </select>
          </>
        )}
        <button className={`chip-btn ${d.important ? 'on' : ''}`} onClick={() => set({ important: !d.important })}>{starIcon}重要</button>
        {showGroup && (
          <select className="todo-opt" value={d.group} onChange={(e) => set({ group: e.target.value })} title="分组">
            {[...new Set([d.group, ...groups.map((g) => g.name)])].map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
        )}
        <span className="todo-editor-actions">
          <button className="link small" onClick={onCancel}>{keepOpen ? '收起' : '取消'}</button>
          <button className="btn-primary small" disabled={!d.text.trim() || busy} onClick={() => void submit()}>{submitLabel}</button>
        </span>
      </div>
      {d.due && d.time && <div className="muted small todo-editor-hint">到点会发系统通知。</div>}
    </div>
  );
}

const starIcon = <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" aria-hidden><path d="m10 3.2 2 4.3 4.6.5-3.4 3.1 1 4.6L10 13.4l-4.2 2.3 1-4.6L3.4 8l4.6-.5Z" /></svg>;
const trashIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" /></svg>;
const subIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 3v6.5a1.5 1.5 0 0 0 1.5 1.5H12M9.5 8.5 12 11l-2.5 2.5" /></svg>;
