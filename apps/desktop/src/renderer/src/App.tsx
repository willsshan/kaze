import { useCallback, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, formatCost, formatTokens, setCurrency, type ApprovalEvent, type DisplayMessage, type ModelInfo, type NotesInfo, type Session, type SessionDetail, type Thinking } from './api.ts';
import { ModelPicker } from './picker.tsx';
import { Diff, Journal, Settings, Usage } from './pages.tsx';
import { Memory } from './memory.tsx';
import { Extensions } from './extensions.tsx';
import { Onboarding } from './onboarding.tsx';
import { Reminders } from './reminders.tsx';
import { greeting, KazeMark, NavIcon, SUGGESTIONS } from './brand.tsx';
import { SearchPanel, paintHighlights, type SearchTarget } from './search.tsx';
import { NoteDialog } from './note.tsx';
import { mod, modDown } from './platform.ts';

type View = 'chat' | 'memory' | 'reminders' | 'extensions' | 'journal' | 'usage' | 'settings';
const VIEW_NAMES: Record<View, string> = { chat: '对话', memory: '记忆', reminders: '提醒', extensions: '技能与工具', journal: '改动记录', usage: '用量', settings: '设置' };

/** 任意一家服务商有 Key 就算连上了 */
const anyKey = () => api.providers().then((r) => r.providers.some((p) => p.hasKey)).catch(() => true);

export function App() {
  const [view, setView] = useState<View>('chat');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [hasKey, setHasKey] = useState(true);
  const [notes, setNotes] = useState<NotesInfo | null>(null);
  const [, setCurrencyTick] = useState(0);
  const [coreError, setCoreError] = useState<string | null>(null);
  /** null：还在判断；true：显示首次引导 */
  const [onboarding, setOnboarding] = useState<boolean | null>(null);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await api.sessions();
      setSessions(list);
      setCoreError(null);
      return list;
    } catch (e) {
      setCoreError(String(e));
      return [];
    }
  }, []);

  const refreshNotes = useCallback(async () => {
    try {
      setNotes(await api.notes());
    } catch {
      // 状态栏会显示后台未连接
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    const c = await api.settings();
    setCurrency(c.currency);
    setCurrencyTick((t) => t + 1);
  }, []);

  // 没走过引导、而且 Key 或笔记文件夹还缺一样时显示引导；老用户两样都有就直接标记为已完成
  useEffect(() => {
    void (async () => {
      try {
        const [c, key, n] = await Promise.all([api.settings(), anyKey(), api.notes()]);
        const need = !c.onboarded && !(key && n.path);
        if (!c.onboarded && !need) void api.updateSettings({ onboarded: true });
        setOnboarding(need);
      } catch {
        setOnboarding(false);
      }
    })();
  }, []);

  useEffect(() => {
    void anyKey().then(setHasKey);
    void refreshSessions().then((list) => setCurrent((c) => c ?? list[0]?.id ?? null));
    void refreshNotes();
    void refreshSettings();
  }, [refreshSessions, refreshNotes, refreshSettings]);

  // 快速唤起里点了「在主窗口继续」
  const [autoSend, setAutoSend] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => window.kaze.onOpenSession((id, text) => {
    void refreshSessions();
    if (text) setAutoSend({ id, text });
    setCurrent(id);
    setView('chat');
  }), [refreshSessions]);

  // 点了提醒的系统通知
  useEffect(() => window.kaze.onOpenView((v) => { if (v in VIEW_NAMES) setView(v as View); }), []);

  // 全局搜索：⌘K 打开，点结果跳到对应对话的那一条
  const [searching, setSearching] = useState(false);
  const [focus, setFocus] = useState<SearchTarget | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modDown(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearching((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const openHit = (t: SearchTarget) => {
    setFocus(t);
    setCurrent(t.sessionId);
    setView('chat');
  };

  const newChat = async () => {
    const s = await api.createSession();
    await refreshSessions();
    setCurrent(s.id);
    setView('chat');
  };

  if (onboarding === null) return <div className="app" />;
  if (onboarding) {
    return (
      <Onboarding
        onDone={() => {
          setOnboarding(false);
          void anyKey().then(setHasKey);
          void refreshNotes();
          void refreshSessions();
        }}
      />
    );
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="drag" />
        <div className="agent">
          <KazeMark size={34} />
          <div>
            <div className="agent-name">Kaze <span className="agent-kanji">風</span></div>
            <div className="muted small">懂你的私人助理</div>
          </div>
        </div>
        <button className="new-chat" onClick={() => void newChat()}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
          新对话
        </button>
        <button className="side-search" onClick={() => setSearching(true)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
          <span>搜索对话</span>
          <kbd>{mod('K')}</kbd>
        </button>
        <nav>
          {(Object.keys(VIEW_NAMES) as View[]).map((v) => (
            <button key={v} className={`nav ${view === v ? 'active' : ''}`} onClick={() => setView(v)}>
              <NavIcon name={v} />
              {VIEW_NAMES[v]}
            </button>
          ))}
        </nav>
        <div className="section-label">最近对话</div>
        <div className="sessions">
          {sessions.map((s) => (
            <button
              key={s.id}
              className={`session ${s.id === current && view === 'chat' ? 'active' : ''}`}
              onClick={() => { setCurrent(s.id); setView('chat'); }}
            >
              {s.title}
            </button>
          ))}
        </div>
        <div className="status">
          <span className={`dot ${coreError ? 'bad' : ''}`} />
          {coreError ? '后台未连接' : notes?.path ? `后台运行中 · 已索引 ${notes.notes} 篇笔记` : '后台运行中'}
        </div>
      </aside>
      <main className="main">
        {/* 切到其他页面时对话保持挂载，正在生成的回复和待确认的弹窗不会丢 */}
        <div className="view" hidden={view !== 'chat'}>
            {!hasKey && (
              <div className="banner">还没有连接模型服务，Kaze 现在没法回答。<button className="link" onClick={() => setView('settings')}>去设置</button></div>
            )}
            {hasKey && notes && !notes.path && (
              <div className="banner">还没有连接笔记文件夹，Kaze 现在读不到你的笔记。<button className="link" onClick={() => setView('settings')}>去连接</button></div>
            )}
            {current ? (
              <Chat
                key={current}
                sessionId={current}
                autoSend={autoSend?.id === current ? autoSend.text : undefined}
                onAutoSent={() => setAutoSend(null)}
                onTurnDone={() => { void refreshSessions(); void refreshNotes(); }}
                focus={focus?.sessionId === current ? focus : null}
                onFocusDone={() => setFocus(null)}
              />
            ) : (
              <Empty onNew={() => void newChat()} />
            )}
        </div>
        {view === 'memory' && <Memory onOpenJournal={() => setView('journal')} onGoSettings={() => setView('settings')} />}
        {view === 'reminders' && <Reminders onOpenSession={(id) => { void refreshSessions(); setCurrent(id); setView('chat'); }} />}
        {view === 'extensions' && <Extensions />}
        {view === 'journal' && <Journal onOpenSession={(id) => { setCurrent(id); setView('chat'); }} onChanged={() => void refreshNotes()} />}
        {view === 'usage' && <Usage />}
        {view === 'settings' && (
          <Settings
            notes={notes}
            onNotesChanged={refreshNotes}
            onSettingsChanged={refreshSettings}
            onKeySaved={async () => {
              setHasKey(true);
              await refreshSessions();
              await refreshNotes();
            }}
          />
        )}
      </main>
      <SearchPanel open={searching} onClose={() => setSearching(false)} onOpen={openHit} />
    </div>
  );
}

function Empty({ onNew }: { onNew: () => void }) {
  return (
    <div className="empty">
      <Welcome />
      <button className="btn-primary" onClick={onNew}>开始新对话</button>
    </div>
  );
}

/** 新对话的欢迎页：头像、按时间打招呼、几个可以直接点的开场白 */
function Welcome({ onPick }: { onPick?: (text: string) => void }) {
  return (
    <div className="welcome">
      <div className="welcome-mark"><KazeMark size={76} /></div>
      <h2 className="welcome-title">{greeting()}，今天想聊点什么？</h2>
      <p className="welcome-sub">我记得你告诉过我的事，也能翻你的笔记。说「记住……」我就会记下来。</p>
      {onPick && (
        <div className="suggestions">
          {SUGGESTIONS.map((s, i) => (
            <button key={s} className="suggestion" style={{ animationDelay: `${200 + i * 60}ms` }} onClick={() => onPick(s)}>{s}</button>
          ))}
        </div>
      )}
    </div>
  );
}

type Turn = DisplayMessage & { streaming?: boolean; compacting?: boolean };

function Chat({ sessionId, autoSend, onAutoSent, onTurnDone, focus, onFocusDone }: {
  sessionId: string; autoSend?: string; onAutoSent?: () => void; onTurnDone: () => void;
  focus?: SearchTarget | null; onFocusDone?: () => void;
}) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approval, setApproval] = useState<ApprovalEvent | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<() => void>(() => {});
  const endRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  /** 从搜索结果跳过来：命中的几条在列表里的位置，当前看的是第几条 */
  const [find, setFind] = useState<{ rows: number[]; at: number; words: string[]; query: string } | null>(null);
  const [flash, setFlash] = useState<{ row: number; n: number } | null>(null);
  const [noting, setNoting] = useState(false);

  const load = useCallback(async () => {
    const [d, m] = await Promise.all([api.session(sessionId), api.messages(sessionId)]);
    setDetail(d);
    setTurns(m);
    setLoaded(true);
  }, [sessionId]);

  useEffect(() => {
    void load();
    void api.models().then((r) => setModels(r.models));
  }, [load]);

  const changeModel = async (model: string, thinking: Thinking) => {
    setDetail((d) => (d ? { ...d, model, thinking } : d));
    try {
      await api.setSessionModel(sessionId, model, thinking);
    } catch (e) {
      setError(String(e));
      void load();
    }
  };
  // 换到别的对话时停掉这里还没完成的回复
  useEffect(() => () => abortRef.current(), []);
  useEffect(() => {
    // 新版 Chromium 的 scrollIntoView 会返回 Promise，不能直接作为副作用的返回值
    void endRef.current?.scrollIntoView({ block: 'end' });
  }, [turns]);

  // 搜索结果跳过来：把命中的消息序号换成列表里的气泡（连续几条助手消息合成了一个气泡），滚过去并闪一下
  const rowOf = (seq: number) => turns.findLastIndex((t) => t.seq != null && t.seq <= seq);
  const goRow = (row: number, smooth: boolean) => {
    void rowRefs.current[row]?.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'instant' });
    setFlash((f) => ({ row, n: (f?.n ?? 0) + 1 }));
  };
  useEffect(() => {
    if (!focus || !loaded) return;
    onFocusDone?.();
    if (focus.seq == null) { setFind(null); return; }
    const rows = [...new Set(focus.seqs.map(rowOf).filter((r) => r >= 0))].sort((a, b) => a - b);
    const row = rowOf(focus.seq);
    if (row < 0) return;
    setFind({ rows, at: Math.max(0, rows.indexOf(row)), words: focus.highlight, query: focus.query });
    goRow(row, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce, loaded]);
  const step = (d: number) => {
    if (!find) return;
    const at = (find.at + d + find.rows.length) % find.rows.length;
    setFind({ ...find, at });
    goRow(find.rows[at], true);
  };
  // 高亮命中的词；当前这一条颜色更深
  useEffect(() => {
    paintHighlights(listRef.current, find?.words ?? [], find ? rowRefs.current[find.rows[find.at]] ?? null : null);
  }, [find, turns]);
  useEffect(() => () => paintHighlights(null, [], null), []);
  useEffect(() => {
    if (!find) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay')) setFind(null);
      if (modDown(e) && e.key.toLowerCase() === 'g') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // 从快速唤起转过来的问题：加载完就自动发出
  useEffect(() => {
    if (!autoSend || !loaded || busy) return;
    onAutoSent?.();
    void send(autoSend);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSend, loaded]);

  const send = async (preset?: string) => {
    const text = (preset ?? input).trim();
    if (!text || busy) return;
    if (!preset) setInput('');
    setError(null);
    setBusy(true);
    setTurns((t) => [...t, { role: 'user', text }, { role: 'assistant', text: '', thinking: '', streaming: true, tools: [] }]);
    const patchLast = (f: (t: Turn) => Turn) => setTurns((ts) => [...ts.slice(0, -1), f(ts.at(-1)!)]);
    const { done, abort } = api.chat(sessionId, text, (e) => {
      if (e.type === 'delta') patchLast((t) => ({ ...t, text: t.text + e.text }));
      else if (e.type === 'thinking') patchLast((t) => ({ ...t, thinking: (t.thinking ?? '') + e.text }));
      // 工具调用前后是两段话，中间空一行，和重新打开时的显示一致
      else if (e.type === 'tool' && e.state === 'start')
        patchLast((t) => ({ ...t, text: t.text && !t.text.endsWith('\n\n') ? `${t.text}\n\n` : t.text, tools: [...(t.tools ?? []), e.label] }));
      else if (e.type === 'approval') setApproval(e);
      else if (e.type === 'compact') patchLast((t) => ({ ...t, compacting: e.state === 'start' }));
      else if (e.type === 'usage')
        patchLast((t) => {
          const u = t.usage ?? { input: 0, cacheRead: 0, output: 0, costUsd: 0 };
          return { ...t, usage: { input: u.input + e.input, cacheRead: u.cacheRead + e.cacheRead, output: u.output + e.output, costUsd: u.costUsd + e.costUsd } };
        });
      else if (e.type === 'error') setError(e.message);
    });
    abortRef.current = abort;
    try {
      await done;
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError(String(e));
    } finally {
      setBusy(false);
      setApproval(null);
      patchLast((t) => ({ ...t, streaming: false }));
      void api.session(sessionId).then(setDetail);
      onTurnDone();
    }
  };

  const answer = async (approve: boolean, remember: boolean) => {
    if (!approval) return;
    setApproval(null);
    try {
      await api.answerApproval(approval.id, approve, remember);
    } catch (e) {
      setError(String(e));
    }
  };

  const tokens = detail?.usage.tokens ?? 0;
  return (
    <div className="chat">
      <header className="chat-header drag">
        <div className="chat-title">{detail?.title ?? ''}</div>
        <div className="chips">
          <button
            className="chip-btn"
            disabled={busy || !turns.some((t) => t.role === 'user')}
            title="把这次对话整理成一篇笔记，存进笔记库"
            onClick={() => setNoting(true)}
          >
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 2.75h7.5L16 6.25v11H5Z" /><path d="M12.5 2.75v3.5H16M7.75 10h5.5M7.75 13h3.5" /></svg>
            整理成笔记
          </button>
          <span className="chip">本会话 {formatTokens(tokens)} token · {formatCost(detail?.usage.costUsd ?? 0)}</span>
        </div>
      </header>
      {find && (
        <div className="findbar">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
          <span className="findbar-q">{find.query}</span>
          <span className="findbar-n">第 {find.at + 1} / {find.rows.length} 处</span>
          <button title={`上一处（${mod('G', true)}）`} disabled={find.rows.length < 2} onClick={() => step(-1)}><svg width="12" height="12" viewBox="0 0 12 12"><path d="M3 7.5 6 4.5l3 3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
          <button title={`下一处（${mod('G')}）`} disabled={find.rows.length < 2} onClick={() => step(1)}><svg width="12" height="12" viewBox="0 0 12 12"><path d="M3 4.5 6 7.5l3-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
          <button title="关闭（esc）" onClick={() => setFind(null)}><svg width="11" height="11" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></button>
        </div>
      )}
      <div className={`messages ${find ? 'finding' : ''}`} ref={listRef}>
        {loaded && !turns.length && <Welcome onPick={(t) => { setInput(t); inputRef.current?.focus(); }} />}
        {turns.map((t, i) =>
          t.role === 'notice' ? (
            <div key={i} className="notice-line"><span>{t.text}</span></div>
          ) : t.role === 'user' ? (
            <div key={i} ref={(el) => { rowRefs.current[i] = el; }} className={`user-row ${flash?.row === i ? `flash f${flash.n % 2}` : ''}`}><div className="bubble find-scope">{t.text}</div></div>
          ) : (
            <div key={i} ref={(el) => { rowRefs.current[i] = el; }} className={`agent-row ${flash?.row === i ? `flash f${flash.n % 2}` : ''}`}>
            <KazeMark size={26} className={t.streaming ? 'live' : ''} />
            <div className="agent-turn">
              {t.compacting && <div className="compacting">对话比较长了，正在把前面的内容整理成摘要…</div>}
              {!!t.thinking && <ThinkingBlock text={t.thinking} live={!!t.streaming && !t.text} />}
              {!!t.tools?.length && <ToolTrail tools={t.tools} />}
              <div className="answer find-scope">
                {t.text ? (
                  <Markdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a> }}>
                    {t.text}
                  </Markdown>
                ) : t.streaming ? <span className="typing"><i /><i /><i /></span> : ''}
              </div>
              {t.usage && !t.streaming && (
                <div className="meta">
                  {formatTokens(t.usage.input + t.usage.cacheRead + t.usage.output)} token
                  {' · '}缓存命中 {Math.round((t.usage.cacheRead / Math.max(1, t.usage.input + t.usage.cacheRead)) * 100)}%
                  {' · '}{formatCost(t.usage.costUsd)}
                </div>
              )}
            </div>
            </div>
          ),
        )}
        {error && <div className="error">出错了：{error}</div>}
        <div ref={endRef} />
      </div>
      <div className="composer-wrap">
        <div className="composer">
          <textarea
            ref={inputRef}
            value={input}
            placeholder="和 Kaze 说点什么…"
            rows={2}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="composer-bar">
            {detail && (
              <ModelPicker models={models} model={detail.model} thinking={detail.thinking} disabled={busy} onChange={(m, t) => void changeModel(m, t)} />
            )}
            <span className="spacer" />
            {busy ? (
              <button className="send stop" title="停止" onClick={() => abortRef.current()}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><rect x="2" y="2" width="8" height="8" rx="2" fill="currentColor" /></svg></button>
            ) : (
              <button className="send" title="发送（Enter）" disabled={!input.trim()} onClick={() => void send()}><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden><path d="M8 13V3.5M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
            )}
          </div>
        </div>
      </div>
      {approval && <ApprovalDialog req={approval} onAnswer={(a, r) => void answer(a, r)} />}
      {noting && <NoteDialog sessionId={sessionId} onClose={() => setNoting(false)} onSaved={onTurnDone} />}
    </div>
  );
}

/** 模型的思考过程：生成时展开显示，结束后折叠 */
function ThinkingBlock({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const show = live || open;
  return (
    <div className="thinking">
      <button className="muted small" onClick={() => setOpen(!open)}>
        {show ? '▾' : '▸'} {live ? '思考中…' : `思考了 ${Array.from(text).length} 字`}
      </button>
      {show && <div className="thinking-text">{text}</div>}
    </div>
  );
}

/** 这一轮 Kaze 用过的工具，默认折叠成一行。 */
function ToolTrail({ tools }: { tools: string[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="tool-trail">
      <button className="muted small" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} {tools.length === 1 ? tools[0] : `${tools[0]} 等 ${tools.length} 步`}
      </button>
      {open && tools.length > 1 && (
        <ul>{tools.map((t, i) => <li key={i} className="muted small">{t}</li>)}</ul>
      )}
    </div>
  );
}

function ApprovalDialog({ req, onAnswer }: { req: ApprovalEvent; onAnswer: (approve: boolean, remember: boolean) => void }) {
  const [remember, setRemember] = useState(false);
  if (req.kind === 'mcp_tool') {
    return (
      <div className="overlay">
        <div className="dialog" role="dialog" aria-modal="true">
          <div className="dialog-head">
            <div className="dialog-icon tool">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8 3.5a1.75 1.75 0 0 1 3.5 0V5H14a1 1 0 0 1 1 1v2.5h-1.25a1.75 1.75 0 0 0 0 3.5H15V15a1 1 0 0 1-1 1h-2.5v-1.25a1.75 1.75 0 0 0-3.5 0V16H5a1 1 0 0 1-1-1v-3h1.25a1.75 1.75 0 0 0 0-3.5H4V6a1 1 0 0 1 1-1h3Z" /></svg>
            </div>
            <div>
              <div className="dialog-title">Kaze 想使用「{req.server}」的工具</div>
              <div className="muted"><code>{req.tool}</code>{req.description && `　${req.description.split('\n')[0].slice(0, 80)}`}</div>
            </div>
          </div>
          <div className="muted small">要传给它的内容：</div>
          <pre className="args">{req.args === '{}' ? '（没有参数）' : req.args}</pre>
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内不再询问这个工具
          </label>
          <div className="dialog-foot">
            <span className="muted small">可以在「技能与工具」里关掉询问</span>
            <div className="dialog-actions">
              <button className="btn-outline" onClick={() => onAnswer(false, false)}>不要用</button>
              <button className="btn-primary" autoFocus onClick={() => onAnswer(true, remember)}>允许</button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon">✎</div>
          <div>
            <div className="dialog-title">{req.isNew ? 'Kaze 想在你的笔记里新建一篇' : 'Kaze 想修改你的笔记'}</div>
            <div className="muted">{req.path}</div>
          </div>
        </div>
        <p>
          <strong>{req.summary}</strong>
          {req.reason && <span className="muted">　原因：{req.reason}</span>}
        </p>
        <Diff text={req.diff} />
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          本次对话内不再询问对这篇笔记的修改
        </label>
        <div className="dialog-foot">
          <span className="muted small">允许后也可以在「改动记录」里撤销</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={() => onAnswer(false, false)}>不要改</button>
            <button className="btn-primary" autoFocus onClick={() => onAnswer(true, remember)}>允许修改</button>
          </div>
        </div>
      </div>
    </div>
  );
}
