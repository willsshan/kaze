import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { TodoGroupView, TodoPatch, TodoRef, TodoView } from '@kaze/core';
import { api, type TodoData } from './api.ts';
import { mod, modDown } from './platform.ts';
import { Composer, starIcon, TodoEditor } from './todo-editor.tsx';
import { TodoCalendar } from './todo-calendar.tsx';
import { SMART, addDays, monthDay, resolveView, summarize, todoSections, weekday, weekNames, type Order, type Smart, type View } from './todo-view.ts';

type Act = (f: () => Promise<TodoData>, notice?: string) => Promise<boolean>;
const DEFAULT_GROUP = '收件箱';
const VIEW_KEY = 'kaze.todos.view';
const loadView = () => { try { return localStorage.getItem(VIEW_KEY) || 'today'; } catch { return 'today'; } };
const saveView = (v: View) => { try { localStorage.setItem(VIEW_KEY, v); } catch { /* 记不住也没关系 */ } };

const ref = (t: TodoView): TodoRef => ({ group: t.group, line: t.line, raw: t.raw });
// 相同分组可能有两条原文相同的待办，Core 给模型用的短编号也会相同。
const rowKey = (t: TodoView) => `${t.group}:${t.line}:${t.id}`;

/** 正在拖的那条；level 是它在哪一层：'' 是待办，子任务是父待办的编号（只能在同一层里排） */
type Dragging = { todo: TodoView; level: string };
type DragApi = { dragging: Dragging | null; start: (d: Dragging) => void; end: () => void; drop: (target: TodoView, where: 'before' | 'after') => void };
const DragCtx = createContext<DragApi>({ dragging: null, start: () => {}, end: () => {}, drop: () => {} });

/**
 * 一条待办（或子任务）的拖动：左边的手柄开始拖（整行都能拖的话，输入框里就没法用鼠标选字了），整行接住。
 * 只有分组的手动排序能改变文件顺序，其他视图可拖到日历和侧栏。
 */
function useSortable(todo: TodoView, level: string, sortable: boolean) {
  const ctx = useContext(DragCtx);
  const [over, setOver] = useState<'before' | 'after' | null>(null);
  const d = ctx.dragging;
  const can = sortable && !!d && d.level === level && d.todo.group === todo.group && d.todo.line !== todo.line;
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
  const cls = `${can && over ? `drop-${over}` : ''} ${d && rowKey(d.todo) === rowKey(todo) && d.level === level ? 'dragging' : ''}`;
  return { grip, zone, cls };
}

const gripIcon = <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden><circle cx="3" cy="3" r="1.1" /><circle cx="7" cy="3" r="1.1" /><circle cx="3" cy="7" r="1.1" /><circle cx="7" cy="7" r="1.1" /><circle cx="3" cy="11" r="1.1" /><circle cx="7" cy="11" r="1.1" /></svg>;

export function TodosPage({ onGoSettings, onJournal, onDueCount }: {
  onGoSettings: () => void; onJournal: () => void; onDueCount: (n: number) => void;
}) {
  const [data, setData] = useState<TodoData | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const revision = useRef(0);
  const pending = useRef(0);
  const writes = useRef(Promise.resolve());

  // Obsidian 的修改和跨日变化需要定时刷新。旧的读取结果不能覆盖刚提交的更改。
  const reload = useCallback(async () => {
    if (pending.current) return;
    const mark = ++revision.current;
    try {
      const fresh = await api.todos();
      if (mark === revision.current) { setData(fresh); setLoadError(''); }
    } catch (e) {
      if (mark === revision.current) setLoadError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void reload();
    const timer = setInterval(reload, 30_000);
    window.addEventListener('focus', reload);
    return () => { clearInterval(timer); window.removeEventListener('focus', reload); };
  }, [reload]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2800);
    return () => clearTimeout(timer);
  }, [notice]);

  // 每次写入都会返回完整清单，按点击顺序应用。只有写入成功后才能清空草稿或切换分组。
  const act: Act = useCallback(async (f, message) => {
    revision.current++;
    pending.current++;
    setError('');
    const result = writes.current.then(f);
    writes.current = result.then(() => {}, () => {});
    let failed = false;
    try {
      setData(await result);
      setLoadError('');
      setNotice(message ?? '');
      return true;
    } catch (e) {
      setError((e as Error).message);
      failed = true;
      return false;
    } finally {
      pending.current--;
      if (!pending.current && failed) void reload();
    }
  }, [reload]);

  const [viewState, setViewState] = useState(loadView);
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<Order>('default');
  const [dragging, setDragging] = useState<Dragging | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLDivElement>(null);
  const groups = data?.groups ?? [];
  const today = data?.today ?? '';
  const view = resolveView(viewState, groups);
  const group = groups.find(g => view === `g:${g.name}`);
  const searching = !!query.trim();
  const all = useMemo(() => groups.flatMap(g => g.todos), [groups]);
  const { counts, dates, finishedToday, overdue } = useMemo(() => summarize(all, today), [all, today]);
  useEffect(() => { if (data) onDueCount(counts.today); }, [data, counts.today, onDueCount]);
  useEffect(() => {
    if (data?.available && view !== viewState) { setViewState(view); saveView(view); }
  }, [data, view, viewState]);
  const setView = (v: View, day: string | null = null) => {
    setViewState(v);
    saveView(v);
    setSelected(day);
    setOrder('default');
    setQuery('');
    main.current?.scrollTo(0, 0);
  };
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey || e.shiftKey || e.defaultPrevented) return;
      if (modDown(e) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        search.current?.select();
      }
      if (e.metaKey || e.ctrlKey || e.key.toLowerCase() !== 'n' || (e.target as HTMLElement).closest?.('input, textarea, select, [contenteditable]')) return;
      if (search.current?.value.trim()) return;
      const add = main.current?.querySelector<HTMLButtonElement>('.todo-composer-closed');
      if (add) add.click();
      else main.current?.querySelector<HTMLInputElement>('.todo-composer input')?.focus();
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);

  if (!data) return <div className="page"><div className="drag page-drag" /><h1>待办</h1>
    {loadError ? <p className="error" role="alert">{loadError}<button className="link" onClick={reload}>重试</button></p> : <p className="muted">正在读取待办…</p>}
  </div>;
  if (!data.available) return (
    <div className="page todo-setup">
      <div className="drag page-drag" />
      <h1>待办</h1>
      <div className="todo-empty">
        <EmptyArt />
        <h2>选一个笔记文件夹，开始安排待办</h2>
        <p>每个分组会保存为 Kaze/待办/ 下的一篇 Markdown 笔记。<br />你可以在这里安排日期和提醒，也可以在 Obsidian 里勾选。</p>
        <button className="btn-primary" onClick={onGoSettings}>去设置笔记文件夹</button>
      </div>
    </div>
  );

  const dragApi: DragApi = {
    dragging, start: setDragging, end: () => setDragging(null),
    drop: (target, where) => {
      setDragging(null);
      if (dragging) void act(() => api.reorderTodo(ref(dragging.todo), ref(target), where));
    },
  };
  const dropTo = (patch: TodoPatch) => {
    setDragging(null);
    if (dragging && !dragging.level) void act(() => api.updateTodo(ref(dragging.todo), patch));
  };
  const day = view === 'today' ? today : view === 'planned' ? selected : null;
  const calendar = !searching && (view === 'today' || view === 'planned');
  const sections = todoSections(all, today, view, selected, query, order);
  const n = sections.reduce((sum, s) => sum + (s.collapsible ? 0 : s.rows.length), 0);
  const title = searching ? '搜索结果' : group?.name ?? (day && view === 'planned' ? monthDay(day) : SMART[view as Smart]);
  const defaults = {
    group: group?.name ?? DEFAULT_GROUP, text: '', time: null, repeat: null,
    due: day ?? (view === 'planned' ? today : null), important: view === 'important',
  };
  const createGroup = async (name: string, from?: string) => {
    const to = name.trim().replace(/\s+/g, ' ');
    const ok = await act(() => from ? api.renameTodoGroup(from, to) : api.addTodoGroup(to));
    if (ok) setView(`g:${to}`);
    return ok;
  };
  const switchQuery = (value: string) => {
    setQuery(value);
    setOrder('default');
    main.current?.scrollTo(0, 0);
  };
  const defaultSort = searching ? '按截止日期' : group ? '手动排序' :
    view === 'all' || view === 'unscheduled' ? '按分组' : '按截止日期';
  const scope = day ?? view;
  return (
    <DragCtx.Provider value={dragApi}>
      <div className="todos-page">
        <div className="todo-side">
          <div className="drag todo-side-head"><h1>待办</h1></div>
          <label className="todo-search">
            {searchIcon}
            <input ref={search} placeholder="搜索全部待办" aria-label="搜索全部待办" value={query}
              onChange={e => switchQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) { switchQuery(''); e.currentTarget.blur(); } }} />
            {query ? <button aria-label="清空搜索" onClick={() => switchQuery('')}>×</button> : <kbd>{mod('K')}</kbd>}
          </label>
          <Sidebar groups={groups} view={searching ? null : view} counts={counts} dragging={dragging} today={today}
            onDropTo={dropTo} onView={setView} onCreate={createGroup} />
          <button className="todo-journal" onClick={onJournal} title="待办保存在笔记文件夹的 Kaze/待办/ 下。查看或撤销改动">
            {historyIcon}改动记录
          </button>
        </div>
        <div ref={main} className="todo-main">
          <div className="drag todo-drag" />
          <div className="todo-sheet">
            <header className="todo-heading">
              <div>
                <div className="todo-title">
                  <h2>{title}</h2>
                  {!searching && day && <span>{day === today && view === 'today' ? monthDay(day) : day.slice(0, 4) + ' 年'} · {weekNames[weekday(day) - 1]}</span>}
                </div>
                <div className="todo-summary" aria-live="polite">
                  {searching ? `共找到 ${n} 条待办` : view === 'done' ? `累计完成 ${n} 条` : `${n} 条待处理`}
                  {!searching && view === 'today' && overdue > 0 && <span>含 {overdue} 条逾期</span>}
                </div>
              </div>
              {!searching && view === 'today' && <TodayProgress done={finishedToday} open={counts.today} onClick={() => setView('done')} />}
              {!searching && group && <GroupMenu key={group.name} group={group} onRename={to => createGroup(to, group.name)}
                onDelete={async () => { if (await act(() => api.deleteTodoGroup(group.name))) setView('today'); }} />}
            </header>
            {calendar && <TodoCalendar today={today} selected={day} dates={dates}
              onPick={date => date === today ? setView('today') : setView('planned', date)}
              dragging={!!dragging && !dragging.level} onDrop={date => dropTo({ due: date })} />}
            {view !== 'done' && <div hidden={searching}>
              <Composer key={scope} today={today} groups={groups} initial={defaults}
                onSubmit={patch => {
                  const { group: target, ...input } = { ...defaults, ...patch };
                  return act(() => api.addTodo(target, input), `已添加到「${target}」${input.due ? ' · ' + monthDay(input.due) : ''}`);
                }} />
            </div>}
            {(error || loadError) && <div className="error todo-error" role="alert">
              {error || loadError}
              {error ? <button onClick={() => setError('')} aria-label="关闭提示">×</button> : <button onClick={reload}>重试</button>}
            </div>}
            <div key={searching ? 'search' : scope} className="todo-sections">
              {!n && <Empty view={view} day={day} searching={searching} done={finishedToday} unscheduled={counts.unscheduled}
                onClear={() => switchQuery('')} onUnscheduled={() => setView('unscheduled')} />}
              {sections.map((section, i) => (
                <TodoSection key={section.title} title={section.title} count={section.rows.length} warn={section.warn} collapsible={section.collapsible}
                  sort={i === 0 && n > 1 && (searching || view !== 'done') && (
                    <select aria-label="待办排序" value={order} onChange={e => setOrder(e.target.value as Order)}>
                      <option value="default">{defaultSort}</option>
                      {!searching && (group || view === 'all') && <option value="due">按截止日期</option>}
                      <option value="important">重要优先</option>
                    </select>
                  )}>
                  {section.rows.map(todo => <TodoRow key={rowKey(todo)} todo={todo} today={today} groups={groups}
                    showGroup={searching || (!group && (view !== 'all' || order !== 'default'))}
                    sortable={!searching && !!group && order === 'default' && !todo.done}
                    query={query} act={act} />)}
                </TodoSection>
              ))}
            </div>
          </div>
          {notice && <div className="todo-notice" role="status">{notice}</div>}
        </div>
      </div>
    </DragCtx.Provider>
  );
}

function TodayProgress({ done, open, onClick }: { done: number; open: number; onClick: () => void }) {
  const total = open + done;
  if (!total) return null;
  return <button className="todo-progress" title="查看完成记录" onClick={onClick}>
    <svg width="38" height="38" viewBox="0 0 40 40" fill="none" strokeWidth="3.5" aria-hidden>
      <circle cx="20" cy="20" r="16" stroke="var(--border)" />
      {done > 0 && <circle cx="20" cy="20" r="16" stroke="var(--sage)" strokeLinecap="round" pathLength="100" strokeDasharray={`${done / total * 100} 100`} transform="rotate(-90 20 20)" />}
      <path d="m14 20 4 4 8-8" stroke="var(--sage)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
    <span>今日完成<b>{done} / {total}</b></span>
  </button>;
}

// ---------- 左栏 ----------

function Sidebar({ today, groups, view, counts, dragging, onDropTo, onView, onCreate }: {
  groups: TodoGroupView[]; today: string; view: View | null; counts: Record<Smart, number>;
  dragging: Dragging | null; onDropTo: (patch: TodoPatch) => void;
  onView: (v: View) => void; onCreate: (name: string) => Promise<boolean>;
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
      key={id} data-view={id} aria-current={view === id ? 'page' : undefined}
      className={`todo-side-item ${view === id ? 'on' : ''} ${accepts(id) ? 'droppable' : ''} ${hover === id && accepts(id) ? 'drop-into' : ''}`}
      onClick={() => onView(id)}
      onDragOver={(e) => { if (!accepts(id)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setHover(id); }}
      onDragLeave={() => setHover((h) => (h === id ? null : h))}
      onDrop={(e) => { if (!accepts(id)) return; e.preventDefault(); onDropTo(id === 'today' ? { due: today } : id === 'important' ? { important: true } : { group: id.slice(2) }); }}
    >
      {icon}<span className="todo-side-name">{label}</span>{n > 0 && <span className="tab-count">{n}</span>}
    </button>
  );
  return (
    <nav className="todo-nav" aria-label="待办视图与分组">
      {(Object.keys(SMART) as Smart[]).map(id => item(id, SMART[id], counts[id], SMART_ICONS[id]))}
      <div className="todo-side-label">分组</div>
      {groups.map((g) => item(`g:${g.name}`, g.name, g.todos.filter(t => !t.done).length, g.name === DEFAULT_GROUP ? inboxIcon : <GroupDot name={g.name} />))}
      {adding ? (
        <input
          className="todo-side-new" autoFocus value={name} placeholder="分组名，回车建好"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => { if (!name.trim()) setAdding(false); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) { setAdding(false); setName(''); }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void onCreate(name).then(ok => { if (ok) { setAdding(false); setName(''); } });
          }}
        />
      ) : (
        <button className="todo-side-item add" onClick={() => setAdding(true)}>＋ 新分组</button>
      )}
    </nav>
  );
}

const icon = (d: ReactNode) => <svg className="todo-side-icon" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>;
const searchIcon = icon(<><circle cx="8" cy="8" r="5.5" /><path d="m12 12 5 5" /></>);
const inboxIcon = icon(<path d="M2 11 5 4h10l3 7v5H2ZM2 11h5l1 2h4l1-2h5" />);
const historyIcon = icon(<path d="M3 9a7 7 0 1 1 1 5M3 5v4h4m3-3v4l3 2" />);
const SMART_ICONS = {
  unscheduled: icon(<><circle cx="10" cy="10" r="7.2" strokeDasharray="3 3.5" /><path d="M10 6v4l3 2" /></>),
  done: icon(<><circle cx="10" cy="10" r="7.2" /><path d="m6.5 10 2.3 2.4L14 7.5" /></>),
  today: icon(<><circle cx="10" cy="10" r="3.2" /><path d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M4.7 15.3 6 14M14 6l1.3-1.3" /></>),
  planned: icon(<><rect x="3.5" y="4.5" width="13" height="12" rx="2" /><path d="M3.5 8.5h13M7 2.8v3M13 2.8v3" /></>),
  important: icon(<path d="m10 3.2 2 4.3 4.6.5-3.4 3.1 1 4.6L10 13.4l-4.2 2.3 1-4.6L3.4 8l4.6-.5Z" />),
  all: icon(<path d="M7.5 5.5h9M7.5 10h9M7.5 14.5h9M3.8 5.5h.01M3.8 10h.01M3.8 14.5h.01" />),
};

function GroupMenu({ group, onRename, onDelete }: { group: TodoGroupView; onRename: (to: string) => Promise<boolean>; onDelete: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(group.name);
  if (renaming) {
    return (
      <span className="todo-group-menu">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) setRenaming(false);
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void onRename(name).then(ok => { if (ok) setRenaming(false); });
        }} />
        <button className="link small" onClick={() => setRenaming(false)}>取消</button>
      </span>
    );
  }
  const n = group.todos.length;
  return (
    <span className="todo-group-menu">
      <span className="muted small" title={group.path}>{group.path}</span>
      <button className="link small" onClick={() => { setName(group.name); setRenaming(true); }}>改名</button>
      <button className="link small danger-link" onClick={() => {
        if (confirm(`删掉分组「${group.name}」${n ? `和里面的 ${n} 条待办` : ''}？\n删掉的笔记可以在「改动记录」里找回来。`)) onDelete();
      }}>删除分组</button>
    </span>
  );
}

function GroupDot({ name }: { name: string }) {
  const colors = ['var(--sage)', 'var(--warn)', '#7594bb', '#ad87b2', '#c57e72'];
  const index = Array.from(name).reduce((n, ch) => n + ch.charCodeAt(0), 0);
  return <span className="todo-side-dot" style={{ background: colors[index % colors.length] }} />;
}

function TodoSection({ title, count, warn, collapsible, children, sort }: {
  title: string; count: number; warn?: boolean; collapsible?: boolean; children: ReactNode; sort: ReactNode;
}) {
  const [open, setOpen] = useState(!collapsible);
  return <section>
    <div className={`todo-section ${warn ? 'warn' : ''}`}>
      <button onClick={() => setOpen(!open)} aria-expanded={open}>
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m3 5 4 4 4-4" /></svg>
        {title}<span>{count}</span>
      </button>
      {sort}
    </div>
    {open && <div className="todo-list">{children}</div>}
  </section>;
}

function EmptyArt() {
  return <svg className="todo-empty-art" viewBox="0 0 160 94" width="144" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <ellipse cx="82" cy="81" rx="65" ry="5" fill="var(--surface)" />
    <g transform="rotate(9 80 48)" stroke="var(--border-strong)" strokeWidth="1.6">
      <rect x="50" y="12" width="58" height="68" rx="7" fill="var(--card)" />
      <rect x="66" y="8" width="26" height="9" rx="4" fill="var(--accent-soft)" stroke="var(--accent)" />
      <path d="M77 33h20M77 48h20M77 63h13" strokeWidth="2.5" />
      <path d="m60 32 3 3 6-7m-9 19 3 3 6-7m-9 19 3 3 6-7" stroke="var(--sage)" strokeWidth="2.5" />
    </g>
    <path d="m117 33 3-8 3 8 8 3-8 3-3 8-3-8-8-3Z" fill="var(--accent)" />
    <path d="M30 40h10m-5-5v10m91 14h7m-3.5-3.5v7" stroke="var(--warn)" strokeWidth="2" />
  </svg>;
}

function Empty({ view, day, searching, done, unscheduled, onClear, onUnscheduled }: {
  view: View; day: string | null; searching: boolean; done: number; unscheduled: number; onClear: () => void; onUnscheduled: () => void;
}) {
  const message = searching ? '没有找到匹配的待办' :
    view === 'today' ? (done ? '今天的待办都完成了' : '今天还没有安排') :
    view === 'planned' ? day ? '这天没有待处理的事项' : '还没有设定日期的待办' :
    view === 'important' ? '点亮星标，重要的待办会出现在这里' :
    view === 'done' ? '完成待办后，可以在这里回顾' :
    view === 'unscheduled' ? '没有待安排的事项' : '清单里没有待处理的事项';
  return <div className="todo-empty">
    <EmptyArt />
    <strong>{message}</strong>
    {searching ? <button className="link" onClick={onClear}>清空搜索</button> :
      unscheduled > 0 && (view === 'today' || view === 'planned') ? <button className="link" onClick={onUnscheduled}>查看 {unscheduled} 条未安排的待办</button> :
      view !== 'done' && <span>按 N 添加待办，也可以在对话里说「记个待办」</span>}
  </div>;
}

// ---------- 待办和子任务 ----------

function TodoRow({ todo: t, today, groups, showGroup, sortable, query, act }: {
  todo: TodoView; today: string; groups: TodoGroupView[]; showGroup: boolean; sortable: boolean; query: string; act: Act;
}) {
  const dnd = useSortable(t, '', sortable);
  const [editing, setEditing] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matchesSub = !!query.trim() && t.subtasks.some(s => terms.some(term => s.text.toLowerCase().includes(term)));
  const showSubs = expanded ?? matchesSub;
  const subsDone = t.subtasks.filter(s => s.done).length;
  const toggle = (x: TodoView) => act(() => api.toggleTodo(ref(x), !x.done));
  const update = (patch: TodoPatch, notice?: string) => act(() => api.updateTodo(ref(t), patch), notice);
  if (editing) {
    return <div className="todo-row editing">
      <TodoEditor today={today} groups={groups} initial={t} onCancel={() => setEditing(false)} onSubmit={update} />
    </div>;
  }
  const dueClass = t.dueIn === null ? '' : t.dueIn < 0 ? 'overdue' : t.dueIn === 0 ? 'today' : '';
  return (
    <div className={`todo-row ${t.done ? 'done' : ''} ${dnd.cls}`} {...dnd.zone}>
      {!t.done && <span className="todo-grip" title="拖动排序，或拖到日历、分组、今天、重要" {...dnd.grip}>{gripIcon}</span>}
      <Check todo={t} onClick={() => void toggle(t)} />
      <div className="todo-body">
        <button className="todo-text" title="编辑待办" onClick={() => setEditing(true)}>{t.text}</button>
        <div className="todo-meta">
          {t.dueText && !t.done && <button className={`todo-due ${dueClass}`} title="快速改期" aria-expanded={scheduling} onClick={() => setScheduling(!scheduling)}>
            {SMART_ICONS.planned}{t.dueText}
          </button>}
          {t.repeatText && <span className="todo-repeat">↻ {t.repeatText}</span>}
          {t.done && t.doneOn && <span>{monthDay(t.doneOn)}完成</span>}
          {t.subtasks.length > 0 && <button className="todo-subcount" aria-expanded={showSubs} onClick={() => setExpanded(!showSubs)}>
            <span><i style={{ width: `${subsDone / t.subtasks.length * 100}%` }} /></span>
            {showSubs ? '收起' : '子任务'} {subsDone}/{t.subtasks.length}
          </button>}
          {showGroup && <span className="todo-group"><GroupDot name={t.group} />{t.group}</span>}
        </div>
        {scheduling && <Reschedule todo={t} today={today} onCancel={() => setScheduling(false)} onSave={async due => {
          if (due === t.due || await update({ due }, due ? `已改到 ${monthDay(due)}` : '已移到未安排')) setScheduling(false);
        }} />}
        {showSubs && <Subtasks todo={t} onToggle={toggle} act={act} autoFocus={!t.subtasks.length}
          onBlurEmpty={t.subtasks.length ? undefined : () => setExpanded(false)} />}
      </div>
      <div className="todo-actions">
        {!t.done && <button className="todo-icon-btn" title="安排日期" aria-expanded={scheduling} onClick={() => setScheduling(!scheduling)}>{SMART_ICONS.planned}</button>}
        {!t.done && t.subtasks.length === 0 && <button className="todo-icon-btn" title="加子任务" onClick={() => setExpanded(true)}>{subIcon}</button>}
        <button className="todo-icon-btn" title="删除待办" onClick={() => {
          if (t.subtasks.length && !confirm(`删掉「${t.text}」和它的 ${t.subtasks.length} 条子任务？`)) return;
          void act(() => api.deleteTodo(ref(t)), '已删除，可在改动记录中撤销');
        }}>{trashIcon}</button>
        <button className={`todo-star ${t.important ? 'on' : ''}`} title={t.important ? '取消重要' : '标成重要'} aria-pressed={t.important}
          onClick={() => void update({ important: !t.important })}>{starIcon}</button>
      </div>
    </div>
  );
}

function Reschedule({ todo, today, onSave, onCancel }: {
  todo: TodoView; today: string; onSave: (day: string | null) => Promise<void>; onCancel: () => void;
}) {
  // 改期只动截止日期，保留原来的提醒时间和重复规则。
  const [date, setDate] = useState(todo.due ?? today);
  return <div className="todo-reschedule" onKeyDown={e => { if (e.key === 'Escape') onCancel(); }}>
    <div>
      {[['今天', today], ['明天', addDays(today, 1)], ['下周一', addDays(today, 8 - weekday(today))]].map(([name, day]) =>
        <button key={name} disabled={todo.due === day} onClick={() => void onSave(day)}>{name}</button>)}
      {todo.due && !todo.repeat && <button title="同时取消提醒时间" onClick={() => void onSave(null)}>清除日期</button>}
    </div>
    <div>
      <input type="date" aria-label="改到指定日期" value={date} onChange={e => setDate(e.target.value)} />
      <button disabled={!date} onClick={() => void onSave(date)}>确定</button>
      <button onClick={onCancel}>取消</button>
    </div>
  </div>;
}

function Subtasks({ todo, onToggle, act, autoFocus, onBlurEmpty }: {
  todo: TodoView; onToggle: (s: TodoView) => void; act: Act;
  autoFocus?: boolean; onBlurEmpty?: () => void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    if (await act(() => api.addTodo(todo.group, { text }, ref(todo)))) setText('');
    setBusy(false);
  };
  return (
    <div className="todo-subs">
      {todo.subtasks.map(s => <SubRow key={rowKey(s)} sub={s} parent={todo} onToggle={onToggle} act={act} />)}
      {!todo.done && (
        <input
          className="todo-sub-add" autoFocus={autoFocus} value={text} readOnly={busy} placeholder="添加子任务，回车保存"
          onChange={e => setText(e.target.value)}
          onBlur={() => { if (!text.trim()) onBlurEmpty?.(); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') { setText(''); onBlurEmpty?.(); }
            if (e.key === 'Enter') void add();
          }}
        />
      )}
    </div>
  );
}

function SubRow({ sub, parent, onToggle, act }: { sub: TodoView; parent: TodoView; onToggle: (s: TodoView) => void; act: Act }) {
  const dnd = useSortable(sub, rowKey(parent), true);
  const [text, setText] = useState<string | null>(null);
  const save = async () => {
    if (!text?.trim()) return;
    if (text.trim() === sub.text || await act(() => api.updateTodo(ref(sub), { text }))) setText(null);
  };
  return (
    <div className={`todo-sub ${sub.done ? 'done' : ''} ${dnd.cls}`} {...dnd.zone}>
      {parent.subtasks.length > 1 && <span className="todo-grip" title="拖动排顺序" {...dnd.grip}>{gripIcon}</span>}
      <Check small todo={sub} onClick={() => onToggle(sub)} />
      {text === null ? <>
        <button className="todo-sub-text" title="编辑子任务" onClick={() => setText(sub.text)}>{sub.text}</button>
        {sub.dueText && !sub.done && <span className="muted small">{sub.dueText}</span>}
        <button className="todo-icon-btn" title="删除子任务" onClick={() => void act(() => api.deleteTodo(ref(sub)), '已删除，可在改动记录中撤销')}>{trashIcon}</button>
      </> : <>
        <input className="todo-sub-add" aria-label="子任务内容" autoFocus value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') setText(null);
            if (e.key === 'Enter') void save();
          }} />
        <button className="link small" onClick={() => void save()} disabled={!text.trim()}>保存</button>
        <button className="link small" onClick={() => setText(null)}>取消</button>
      </>}
    </div>
  );
}

function Check({ todo, small, onClick }: { todo: TodoView; small?: boolean; onClick: () => void }) {
  return (
    <button className={`todo-check ${todo.done ? 'on' : ''} ${small ? 'small' : ''}`} role="checkbox" aria-checked={todo.done}
      aria-label={todo.text} title={todo.done ? '标为未完成' : '标为完成'} onClick={onClick}>
      {todo.done && <svg viewBox="0 0 16 16" width="100%" height="100%"><path d="M4 8.5 6.8 11 12 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
    </button>
  );
}

const trashIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" /></svg>;
const subIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 3v6.5a1.5 1.5 0 0 0 1.5 1.5H12M9.5 8.5 12 11l-2.5 2.5" /></svg>;
