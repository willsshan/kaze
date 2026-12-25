import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { Agent, Group } from './api.ts';
import { AgentAvatar } from './agents.tsx';
import { GroupAvatar } from './groups.tsx';
import { NavIcon } from './brand.tsx';
import { mod, modDown } from './platform.ts';

// 最左边的窄栏：上面是 Agent 和群的头像，下面是各个页面的入口。
// 头像只放置顶的和最近用过的几个，其余的在「全部」列表里找，Agent 再多也不会把页面入口挤走。

export type RailView = 'chat' | 'board' | 'memory' | 'todos' | 'reminders' | 'servers' | 'extensions' | 'journal' | 'usage' | 'settings';

/** 总数不超过这么多就全放在栏里，不分置顶和最近 */
const SHOW_ALL = 7;
/** 最近用过的最多放几个 */
const MAX_RECENT = 5;

function load(key: string, fallback: string[]): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, v: string[]) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 记不住也没关系 */ }
}

const pinIcon = <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M7.5 3.5h5l-.8 4.2 2.8 2.8H5.5l2.8-2.8ZM10 10.5V17" /></svg>;
const editIcon = <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10.5 2.75 13.25 5.5 5.5 13.25H2.75V10.5Z" /></svg>;
const check = <svg className="mp-check" viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>;

export function Rail({ agents, groups, currentId, view, names, settingsTip, settingsBad, boardDue, todoDue, onSwitch, onView, onNew, onEdit, onImport, onNewGroup }: {
  agents: Agent[]; groups: Group[];
  /** 待办图标上的数字：今天到期和已过期的条数 */
  todoDue: number; boardDue: number;
  /** 当前选中的 Agent 或群的 id */
  currentId: string;
  view: RailView; names: Record<RailView, string>;
  /** 设置图标上的小点：后台状态 */
  settingsTip: string; settingsBad: boolean;
  onSwitch: (id: string) => void; onView: (v: RailView) => void;
  onNew: () => void; onEdit: (a: Agent) => void; onImport: () => void; onNewGroup: () => void;
}) {
  const [pinned, setPinned] = useState(() => load('kaze.rail.pinned', ['kaze']));
  const [recent, setRecent] = useState(() => load('kaze.rail.recent', []));
  useEffect(() => save('kaze.rail.pinned', pinned), [pinned]);
  useEffect(() => save('kaze.rail.recent', recent), [recent]);

  // 群聊排在普通 Agent 前面，开箱预置的「代码团队」打开就能在左栏看到
  const all = useMemo(() => [...groups.map((g) => g.id), ...agents.map((a) => a.id)], [agents, groups]);
  const exists = (id: string) => all.includes(id);
  const pins = pinned.filter(exists);
  // 最近用过的不够几个时按原来的顺序补上，刚升级还没有记录时栏里也不会只剩 Kaze
  const rest = all.length <= SHOW_ALL
    ? all.filter((id) => !pins.includes(id))
    : [...new Set([...recent.filter(exists), ...all])].filter((id) => !pins.includes(id)).slice(0, MAX_RECENT);

  // 切到一个栏里没有的（从搜索结果、通知、新建进来的）：放进「最近」
  useEffect(() => {
    if (!all.includes(currentId) || pinned.includes(currentId) || recent.includes(currentId)) return;
    setRecent((r) => [currentId, ...r].slice(0, MAX_RECENT * 2));
  }, [currentId, all, pinned, recent]);

  const togglePin = (id: string) => {
    if (pinned.includes(id)) {
      setPinned((p) => p.filter((x) => x !== id));
      setRecent((r) => [id, ...r.filter((x) => x !== id)].slice(0, MAX_RECENT * 2));
    } else {
      setPinned((p) => [...p, id]);
    }
  };

  // 全部列表：⌘J 或点头像下面的方格打开
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const popRef = useRef<HTMLDivElement>(null);
  const allBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modDown(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') { e.preventDefault(); setOpen((v) => !v); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (!open) { setQ(''); return; }
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popRef.current?.contains(t) && !allBtn.current?.contains(t)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setOpen(false); allBtn.current?.focus({ preventScroll: true }); } };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const pick = (id: string) => {
    if (!pinned.includes(id)) setRecent((r) => [id, ...r.filter((x) => x !== id)].slice(0, MAX_RECENT * 2));
    setOpen(false);
    onSwitch(id);
  };

  // 栏里的头像和图标只有图，悬停时在右边显示名字（头像区会滚动，用 CSS 伪元素会被裁掉）
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  const showTip = (e: ReactMouseEvent) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-tip]');
    if (!el) { setTip(null); return; }
    const r = el.getBoundingClientRect();
    setTip({ text: el.dataset.tip!, top: r.top + r.height / 2, left: r.right + 8 });
  };

  const nameOfId = (id: string) => agents.find((a) => a.id === id)?.name ?? groups.find((g) => g.id === id)?.name ?? '';
  const avatarOf = (id: string, size: number) => {
    const g = groups.find((x) => x.id === id);
    return g ? <GroupAvatar group={g} agents={agents} size={Math.round(size * 0.78)} /> : <AgentAvatar agent={agents.find((a) => a.id === id)} size={size} />;
  };
  const railItem = (id: string) => (
    <button key={id} className={`rail-agent ${id === currentId ? 'on' : ''}`} data-tip={`${nameOfId(id)}${groups.some((g) => g.id === id) ? ' · 群' : ''}`} aria-label={nameOfId(id)} onClick={() => onSwitch(id)}>
      {avatarOf(id, 34)}
    </button>
  );
  const navItem = (v: RailView, extra?: ReactNode, tipText?: string) => (
    <button key={v} className={`rail-nav ${view === v ? 'active' : ''}`} data-tip={tipText ?? names[v]} aria-label={names[v]} onClick={() => onView(v)}>
      <NavIcon name={v} />
      {extra}
    </button>
  );

  // 全部列表的内容：置顶、Agent、群聊，按名字搜
  const kw = q.trim().toLowerCase();
  const hit = (s: string) => !kw || s.toLowerCase().includes(kw);
  const listAgents = agents.filter((a) => !pins.includes(a.id) && hit(`${a.name}${a.role ?? ''}`));
  const listGroups = groups.filter((g) => !pins.includes(g.id) && hit(g.name));
  const listPins = pins.filter((id) => hit(nameOfId(id)));
  const first = listPins[0] ?? listGroups[0]?.id ?? listAgents[0]?.id;
  const row = (id: string) => {
    const a = agents.find((x) => x.id === id);
    const g = groups.find((x) => x.id === id);
    const sub = g
      ? g.members.flatMap((m) => agents.find((x) => x.id === m)?.name ?? []).join('、')
      : a ? `${a.sessions ? `${a.sessions} 个对话` : '还没有对话'}${a.schedules ? ` · ${a.schedules} 个提醒和任务` : ''}` : '';
    const isPinned = pinned.includes(id);
    return (
      <div key={id} className={`agent-item ${id === currentId ? 'on' : ''}`}>
        <button className="agent-pick" role="menuitem" onClick={() => pick(id)}>
          {avatarOf(id, 26)}
          <span className="agent-item-text">
            <span className="agent-item-name">{nameOfId(id)}{a?.role && <span className="role-tag">{a.role}</span>}</span>
            <span className="muted small">{sub}</span>
          </span>
          {id === currentId && check}
        </button>
        <button className={`agent-edit agent-pin ${isPinned ? 'pinned' : ''}`} title={isPinned ? '取消置顶' : '置顶到左栏'} aria-label={`${isPinned ? '取消置顶' : '置顶'}「${nameOfId(id)}」`} onClick={() => togglePin(id)}>{pinIcon}</button>
        {a && (
          <button className="agent-edit" title={`编辑「${a.name}」`} aria-label={`编辑「${a.name}」`} onClick={() => { onEdit(a); setOpen(false); }}>{editIcon}</button>
        )}
      </div>
    );
  };

  return (
    <nav className="rail" onMouseOver={showTip} onMouseLeave={() => setTip(null)} onMouseDown={() => setTip(null)}>
      <div className="drag rail-drag" />
      <div className="rail-agents" onScroll={() => setTip(null)}>
        {pins.map(railItem)}
        {pins.length > 0 && rest.length > 0 && <i className="rail-sep" />}
        {rest.map(railItem)}
      </div>
      <button ref={allBtn} className={`rail-all ${open ? 'on' : ''}`} data-tip={`全部 Agent 和群  ${mod('J')}`} aria-label="全部 Agent 和群" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><rect x="4" y="4" width="4.5" height="4.5" rx="1.2" /><rect x="11.5" y="4" width="4.5" height="4.5" rx="1.2" /><rect x="4" y="11.5" width="4.5" height="4.5" rx="1.2" /><rect x="11.5" y="11.5" width="4.5" height="4.5" rx="1.2" /></svg>
      </button>
      <hr className="rail-hr" />
      {navItem('board', boardDue > 0 && <span className="rail-badge">{boardDue > 99 ? '99+' : boardDue}</span>,
        boardDue ? `会话看板 · ${boardDue} 个待处理` : names.board)}
      {(['chat', 'memory', 'todos', 'reminders', 'servers', 'extensions'] as const).map((v) =>
        v === 'todos' && todoDue > 0
          ? navItem(v, <span className="rail-badge">{todoDue > 99 ? '99+' : todoDue}</span>, `${names.todos} · 今天要做 ${todoDue} 条`)
          : navItem(v))}
      <div className="rail-spacer" />
      {navItem('journal')}
      {navItem('usage')}
      {navItem('settings', <span className={`rail-dot ${settingsBad ? 'bad' : ''}`} />, `${names.settings} · ${settingsTip}`)}
      {open && (
        <div className="agent-pop rail-pop" role="menu" ref={popRef}>
          <label className="rail-search">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
            <input autoFocus value={q} placeholder="找 Agent 或群…" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && first) pick(first); }} />
          </label>
          <div className="rail-pop-list">
            {listPins.length > 0 && <div className="mp-section">置顶 · 一直放在左栏</div>}
            {listPins.map(row)}
            {listGroups.length > 0 && <div className="mp-section">群聊 · 团队分工协作或 @ 点名</div>}
            {listGroups.map((g) => row(g.id))}
            {listAgents.length > 0 && <div className="mp-section">Agent · 各有各的人格、记忆和对话</div>}
            {listAgents.map((a) => row(a.id))}
            {!first && <div className="rail-empty muted">没有叫「{q.trim()}」的 Agent 或群</div>}
          </div>
          <div className="agent-new-row">
            <button className="agent-new" onClick={() => { onNew(); setOpen(false); }}>
              <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
              新建 Agent
            </button>
            <button className="agent-import" title="把几个 Agent 拉进一个群，@ 谁谁就接活" onClick={() => { onNewGroup(); setOpen(false); }}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden><circle cx="6" cy="6" r="2.4" /><circle cx="11.2" cy="7" r="1.9" /><path d="M1.8 13.2c.6-2.2 2.2-3.4 4.2-3.4s3.6 1.2 4.2 3.4M10.6 10.1c1.8-.2 3.1.8 3.6 2.6" /></svg>
              新建群
            </button>
            <button className="agent-import" title="从别人或另一台电脑导出的角色卡（.kaze 文件）导入" onClick={() => { onImport(); setOpen(false); }}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M8 2.5v7.5M4.75 7 8 10.25 11.25 7M3 12.5h10" /></svg>
              导入角色卡
            </button>
          </div>
        </div>
      )}
      {tip && <div className="rail-tip" style={{ top: tip.top, left: tip.left }}>{tip.text}</div>}
    </nav>
  );
}
