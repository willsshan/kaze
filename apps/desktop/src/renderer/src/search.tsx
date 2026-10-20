import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type ChatSearchResult, type Segment } from './api.ts';

// 跨会话搜索：⌘K 或侧栏的搜索框打开。按会话分组列出命中的提问和回答，
// 点一条就打开那个对话、滚到那一条，并在对话里上下翻看其他命中。

export type SearchTarget = {
  sessionId: string;
  /** 要跳到的消息序号；只命中了标题时为 null */
  seq: number | null;
  /** 这个会话里所有命中的消息序号 */
  seqs: number[];
  /** 对话里要高亮的词 */
  highlight: string[];
  query: string;
  /** 同一条再点一次也要重新定位 */
  nonce: number;
};

type Role = 'all' | 'user' | 'assistant';
const ROLES: { value: Role; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'user', label: '我的提问' },
  { value: 'assistant', label: 'Agent 的回答' },
];
const RANGES: { days: number; label: string }[] = [
  { days: 0, label: '不限时间' },
  { days: 7, label: '最近 7 天' },
  { days: 30, label: '最近 30 天' },
];

type Item = { sessionId: string; seq: number | null; key: string };

export function SearchPanel({ open, onClose, onOpen, ownerName = () => 'Kaze' }: {
  open: boolean; onClose: () => void; onOpen: (t: SearchTarget) => void;
  /** 回答是谁说的：Agent 的名字；群聊里的发言自带「名字（职位）：」，这里显示群名 */
  ownerName?: (owner: string) => string;
}) {
  const [q, setQ] = useState('');
  const [role, setRole] = useState<Role>('all');
  const [days, setDays] = useState(0);
  const [res, setRes] = useState<ChatSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const nonce = useRef(0);

  // 打开时聚焦并选中上次的搜索词，方便直接改
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); });
  }, [open]);

  // 边打字边搜，停顿 120ms 再发，旧请求作废
  useEffect(() => {
    if (!open) return;
    const query = q.trim();
    if (!query) { setRes(null); setLoading(false); setError(null); return; }
    const ctrl = new AbortController();
    setLoading(true);
    const t = setTimeout(() => {
      api.search(query, { role: role === 'all' ? undefined : role, days }, ctrl.signal)
        .then((r) => { setRes(r); setActive(0); setError(null); })
        .catch((e: Error) => { if (e.name !== 'AbortError') setError(e.message); })
        .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    }, 120);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q, role, days, open]);

  const items = useMemo<Item[]>(() => (res?.sessions ?? []).flatMap((s): Item[] =>
    s.hits.length
      ? s.hits.map((h) => ({ sessionId: s.id, seq: h.seq, key: `${s.id}:${h.seq}` }))
      : [{ sessionId: s.id, seq: null, key: `${s.id}:title` }]), [res]);

  useEffect(() => {
    listRef.current?.querySelector('.srch-hit.active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;

  const go = (item: Item | undefined) => {
    if (!item || !res) return;
    const s = res.sessions.find((x) => x.id === item.sessionId)!;
    onOpen({ sessionId: s.id, seq: item.seq, seqs: s.seqs, highlight: res.highlight, query: res.query, nonce: ++nonce.current });
    onClose();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(items.length - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); go(items[active]); }
  };

  let index = 0;
  const query = q.trim();
  return (
    <div className="overlay srch-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="srch" role="dialog" aria-modal="true" aria-label="搜索所有对话" onKeyDown={onKey}>
        <div className="srch-input">
          <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
          <input ref={inputRef} value={q} placeholder="搜索所有对话里的提问和回答…" spellCheck={false} onChange={(e) => setQ(e.target.value)} />
          {loading && <span className="srch-spin" />}
          <kbd>esc</kbd>
        </div>
        <div className="srch-filters">
          <div className="seg-ctl small">
            {ROLES.map((r) => <button key={r.value} className={role === r.value ? 'on' : ''} onClick={() => setRole(r.value)}>{r.label}</button>)}
          </div>
          <div className="seg-ctl small">
            {RANGES.map((r) => <button key={r.days} className={days === r.days ? 'on' : ''} onClick={() => setDays(r.days)}>{r.label}</button>)}
          </div>
        </div>

        <div className="srch-results" ref={listRef}>
          {!query && (
            <div className="srch-empty">
              <strong>在所有对话里找一句话</strong>
              <span>比如搜「周报模板」，能找到你哪天问过、Kaze 怎么答的，点一下直接跳到那一条。</span>
              <span className="muted small">多个词用空格分开；中文不用打空格</span>
            </div>
          )}
          {query && error && <div className="error">{error}</div>}
          {query && res && !res.sessions.length && !loading && (
            <div className="srch-empty"><strong>没找到「{query}」</strong><span>换个更短的说法试试，或者放宽上面的筛选。</span></div>
          )}
          {query && res && res.sessions.length > 0 && !res.precise && (
            <div className="srch-note">没有一模一样的说法，下面是意思相近的结果</div>
          )}
          {query && res?.sessions.map((s) => (
            <section key={s.id} className="srch-group">
              <button className="srch-session" tabIndex={-1} onClick={() => go(items.find((i) => i.sessionId === s.id))}>
                <span className="srch-title"><Marked segs={s.titleSnippet} /></span>
                <span className="srch-meta">{when(s.updatedAt)}{s.total > 0 && ` · ${s.total} 处`}</span>
              </button>
              {s.hits.length ? s.hits.map((h) => {
                const i = index++;
                return (
                  <button key={h.seq} className={`srch-hit ${i === active ? 'active' : ''}`} tabIndex={-1} onMouseMove={() => setActive(i)} onClick={() => go(items[i])}>
                    <span className={`srch-role ${h.role}`}>{h.role === 'user' ? '你' : ownerName(s.owner)}</span>
                    <span className="srch-snippet"><Marked segs={h.snippet} /></span>
                  </button>
                );
              }) : (() => {
                const i = index++;
                return (
                  <button className={`srch-hit ${i === active ? 'active' : ''}`} tabIndex={-1} onMouseMove={() => setActive(i)} onClick={() => go(items[i])}>
                    <span className="srch-role title">标题</span>
                    <span className="srch-snippet muted">对话标题里有这个词</span>
                  </button>
                );
              })()}
              {s.total > s.hits.length && <div className="srch-more">还有 {s.total - s.hits.length} 处，打开后可以用 ↑↓ 逐个查看</div>}
            </section>
          ))}
        </div>

        <div className="srch-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择　<kbd>↵</kbd> 打开</span>
          {res && query && res.total > 0 && <span>{res.total} 条消息，来自 {res.sessions.length} 个对话</span>}
        </div>
      </div>
    </div>
  );
}

function Marked({ segs }: { segs: Segment[] }) {
  return <>{segs.map((s, i) => (s.hit ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}</>;
}

/** 今天 14:05 / 昨天 / 10月3日 / 2025年10月3日 */
export function when(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = (day(now) - day(d)) / 86_400_000;
  if (diff === 0) return `今天 ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  if (diff === 1) return '昨天';
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * 对话里的高亮：用浏览器的 CSS Custom Highlight，不用改 Markdown 渲染出来的结构。
 * 返回每个元素里命中的个数，方便调用方确认。
 */
export function paintHighlights(root: HTMLElement | null, words: string[], current: HTMLElement | null) {
  const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const H = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!registry || !H) return;
  registry.delete('kz-find');
  registry.delete('kz-find-current');
  if (!root || !words.length) return;
  const all: Range[] = [];
  const cur: Range[] = [];
  const list = [...new Set(words.map((w) => w.toLowerCase()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('.find-scope') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.textContent ?? '').toLowerCase();
    const taken: [number, number][] = [];
    for (const w of list) {
      for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + w.length)) {
        if (taken.some(([a, b]) => i < b && i + w.length > a)) continue;
        taken.push([i, i + w.length]);
        const r = new Range();
        r.setStart(n, i);
        r.setEnd(n, i + w.length);
        (current?.contains(n) ? cur : all).push(r);
      }
    }
  }
  registry.set('kz-find', new H(...all));
  registry.set('kz-find-current', new H(...cur));
}
