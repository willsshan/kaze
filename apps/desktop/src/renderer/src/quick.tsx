import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatMarkdown } from './markdown.tsx';
import { api, type ApprovalEvent, type ParsedSchedule } from './api.ts';
import { AgentAvatar } from './agents.tsx';
import { ENTER, mod, modDown } from './platform.ts';

/** 主窗口里当前选的 Agent（同一个应用共用本机存储）；找不到时 Core 当作 Kaze */
const currentAgent = () => { try { return localStorage.getItem('kaze.agent') ?? 'kaze'; } catch { return 'kaze'; } };

// 快速唤起：任何应用里按 ⌥ 空格弹出。回车直接问 Kaze，⌘1 记一笔，⌘↩ 到主窗口里问。
// 输入里带时间（「明天三点提醒我…」）时，第一项变成「设为提醒」。
type Action = 'remind' | 'ask' | 'note' | 'main';
const ACTIONS: { id: Action; title: string; hint: string; key: string }[] = [
  { id: 'ask', title: '问 Kaze', hint: '就在这里回答', key: '↩' },
  { id: 'note', title: '记一笔', hint: '写进今天日记的「速记」', key: mod('1') },
  { id: 'main', title: '在主窗口里问', hint: '打开完整的对话窗口', key: mod(ENTER) },
];

type State =
  | { kind: 'idle' }
  | { kind: 'asking' | 'answered'; question: string; sessionId: string; text: string; tools: string[]; error?: string }
  | { kind: 'noted'; path: string }
  | { kind: 'scheduled'; text: string }
  | { kind: 'error'; message: string };

export function Quick() {
  const [input, setInput] = useState('');
  const [sel, setSel] = useState(0);
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [approval, setApproval] = useState<ApprovalEvent | null>(null);
  const [parsed, setParsed] = useState<{ text: string; p: ParsedSchedule } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<() => void>(() => {});
  const stateRef = useRef(state);
  stateRef.current = state;

  // 每次弹出：上一次已经结束的内容清掉，光标回到输入框
  useEffect(() => window.kaze.onQuickShown(() => {
    if (stateRef.current.kind !== 'asking') {
      setState({ kind: 'idle' });
      setInput('');
      setSel(0);
    }
    setTimeout(() => inputRef.current?.focus(), 30);
  }), []);

  // 窗口高度跟着内容走
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => void window.kaze.resizeQuick(el.offsetHeight + 40));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hide = () => void window.kaze.hideQuick();

  // 停顿一下就识别时间；识别出来的结果只对当时的那句话有效
  useEffect(() => {
    const text = input.trim();
    if (!text || !/提醒|叫我|明天|后天|今天|今晚|早上|上午|中午|下午|晚上|点|分钟后|小时后|周[一二三四五六日天]|星期|每天|每周|每月|工作日|号|\d[:：]\d/.test(text)) return;
    const t = setTimeout(() => {
      void api.parseSchedule(text).then((r) => {
        if (r.parsed) {
          setParsed({ text, p: r.parsed });
          setSel(0);
        }
      }).catch(() => {});
    }, 450);
    return () => clearTimeout(t);
  }, [input]);
  const plan = parsed && parsed.text === input.trim() ? parsed.p : null;
  const actions = plan
    ? [{ id: 'remind' as const, title: `设为${plan.kind === 'task' ? '定时任务' : '提醒'}：${plan.preview}`, hint: plan.kind === 'task' ? `到点由 Kaze 自动去做：${plan.prompt}` : `「${plan.title}」到点发通知，不调用模型`, key: '↩' }, ...ACTIONS.map((a) => (a.id === 'ask' ? { ...a, key: '' } : a))]
    : ACTIONS;

  const remind = async () => {
    if (!plan) return;
    try {
      await api.addSchedule({ kind: plan.kind, title: plan.title, prompt: plan.prompt, repeat: plan.repeat });
      setInput('');
      setParsed(null);
      setState({ kind: 'scheduled', text: `已设好${plan.kind === 'task' ? '定时任务' : '提醒'}：${plan.preview}「${plan.title}」` });
      setTimeout(() => { if (stateRef.current.kind === 'scheduled') hide(); }, 1400);
    } catch (e) {
      setState({ kind: 'error', message: (e as Error).message });
    }
  };

  const ask = async (text: string) => {
    setApproval(null);
    try {
      // 已经有回答时接着问，就接在同一个对话里
      const prev = stateRef.current;
      const sessionId = prev.kind === 'answered' ? prev.sessionId : (await api.createSession(currentAgent())).id;
      const s = { id: sessionId };
      setState({ kind: 'asking', question: text, sessionId, text: '', tools: [] });
      setInput('');
      const patch = (f: (st: Extract<State, { kind: 'asking' | 'answered' }>) => Partial<Extract<State, { kind: 'asking' | 'answered' }>>) =>
        setState((st) => (st.kind === 'asking' || st.kind === 'answered' ? { ...st, ...f(st) } : st));
      const { done, abort } = api.chat(s.id, text, (e) => {
        if (e.type === 'delta') patch((st) => ({ text: st.text + e.text }));
        else if (e.type === 'correction') patch(() => ({ text: e.text }));
        else if (e.type === 'tool' && e.state === 'start') patch((st) => ({ tools: [...st.tools, e.label], text: st.text && !st.text.endsWith('\n\n') ? `${st.text}\n\n` : st.text }));
        else if (e.type === 'approval') setApproval(e);
        else if (e.type === 'error') patch(() => ({ error: e.message }));
      });
      abortRef.current = abort;
      await done.catch((err: Error) => { if (err.name !== 'AbortError') patch(() => ({ error: String(err) })); });
      setApproval(null);
      patch(() => ({ kind: 'answered' }));
    } catch (e) {
      setState({ kind: 'error', message: (e as Error).message });
    }
  };

  const note = async (text: string) => {
    try {
      const r = await api.quickNote(text);
      setInput('');
      setState({ kind: 'noted', path: r.path });
      setTimeout(() => { if (stateRef.current.kind === 'noted') hide(); }, 1200);
    } catch (e) {
      setState({ kind: 'error', message: (e as Error).message });
    }
  };

  const toMain = async (text: string) => {
    try {
      // 交给主窗口去发，回复在主窗口里流式显示
      const s = await api.createSession(currentAgent());
      await window.kaze.openInMain(s.id, text);
      setInput('');
    } catch (e) {
      setState({ kind: 'error', message: (e as Error).message });
    }
  };

  const run = (a: Action) => {
    const text = input.trim();
    if (!text) return;
    if (a === 'remind') void remind();
    else if (a === 'ask') void ask(text);
    else if (a === 'note') void note(text);
    else void toMain(text);
  };

  const busy = state.kind === 'asking';
  const showActions = !!input.trim() && !busy;

  return (
    <div className="quick-wrap">
      <div className="quick" ref={cardRef}>
        <div className="quick-input">
          <AgentAvatar agent={null} size={30} className={busy ? 'live' : ''} state={busy ? 'think' : 'idle'} />
          <input
            ref={inputRef}
            value={input}
            autoFocus
            placeholder={state.kind === 'answered' ? '接着问，或者换个问题…' : '问点什么，或者记一笔…'}
            onChange={(e) => { setInput(e.target.value); setSel(0); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') { e.preventDefault(); if (busy) abortRef.current(); else hide(); }
              else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => (s + 1) % actions.length); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => (s + actions.length - 1) % actions.length); }
              else if (e.key === '1' && modDown(e)) { e.preventDefault(); run('note'); }
              else if (e.key === 'Enter' && modDown(e)) {
                e.preventDefault();
                if (!input.trim() && (state.kind === 'answered' || state.kind === 'asking')) void window.kaze.openInMain(state.sessionId);
                else run('main');
              } else if (e.key === 'Enter') { e.preventDefault(); if (!busy) run(actions[Math.min(sel, actions.length - 1)].id); }
            }}
          />
          <span className="quick-badge">Kaze</span>
        </div>

        {showActions && (
          <div className="quick-actions">
            {actions.map((a, i) => (
              <button key={a.id} className={`quick-action ${i === sel ? 'on' : ''}`} onMouseMove={() => { if (sel !== i) setSel(i); }} onClick={() => run(a.id)}>
                <ActionIcon id={a.id} />
                <span className="quick-action-text"><strong>{a.title}</strong><span>{a.hint}</span></span>
                {a.key && <kbd>{a.key}</kbd>}
              </button>
            ))}
          </div>
        )}

        {(state.kind === 'asking' || state.kind === 'answered') && !showActions && (
          <div className="quick-answer">
            <div className="quick-q">{state.question}</div>
            {!!state.tools.length && <div className="muted small">{state.tools.at(-1)}{state.tools.length > 1 ? ` 等 ${state.tools.length} 步` : ''}</div>}
            {approval && (
              <div className="quick-approval">
                <span>{approval.kind === 'mcp_tool' ? `Kaze 想使用「${approval.server}」的 ${approval.tool}` : approval.kind === 'computer_action' ? `Kaze 想在电脑上操作：${approval.detail.split('\n')[0]?.slice(0, 80) ?? approval.action}` : approval.kind === 'command' ?`Kaze 想执行 ${approval.command}` : approval.kind === 'fetch_url' ? `Kaze 想打开 ${approval.host} 上的网页（${approval.why}）` : approval.kind === 'server_command' ? `Kaze 想在服务器 ${approval.serverName} 上执行 ${approval.command}` : approval.kind === 'db_sql' ? `Kaze 想改数据库 ${approval.databaseName} 里的数据（${approval.op}${approval.affected != null ? `，${approval.affected} 行` : ''}）` : approval.kind === 'server_file' && approval.upload ? `Kaze 想把 ${approval.upload.from} 传到服务器 ${approval.serverName} 上的 ${approval.path}` : `Kaze 想修改 ${approval.kind === 'server_file' ? `服务器 ${approval.serverName} 上的 ` : ''}${approval.path}`}</span>
                <button className="btn-outline" onClick={() => { void api.answerApproval(approval.id, false, false); setApproval(null); }}>不要</button>
                {/* 服务器上的红线操作要输入服务器名、改数据要看会改到哪几行，小窗里不能确认 */}
                {((approval.kind === 'server_command' || approval.kind === 'server_file') && approval.redline) || approval.kind === 'db_sql'
                  ? <span className="muted small">{approval.kind === 'db_sql' ? '要看会改到哪几行' : '红线操作'}，请到主窗口确认</span>
                  : <button className="btn-primary" onClick={() => { void api.answerApproval(approval.id, true, false); setApproval(null); }}>允许</button>}
              </div>
            )}
            <div className="answer">
              {state.text
                ? <ChatMarkdown streaming={busy}>{state.text}</ChatMarkdown>
                : busy && <span className="typing"><i /><i /><i /></span>}
            </div>
            {state.error && <div className="error">{state.error}</div>}
          </div>
        )}

        {state.kind === 'noted' && <div className="quick-done">✓ 已记到今天的日记<span className="muted">{state.path}</span></div>}
        {state.kind === 'scheduled' && <div className="quick-done">✓ {state.text}</div>}
        {state.kind === 'error' && <div className="quick-done error">{state.message}</div>}

        <div className="quick-foot">
          <span>{busy ? 'Kaze 正在回答…' : state.kind === 'answered' ? `${mod(ENTER)} 到主窗口接着聊` : plan && showActions ? `Kaze 识别为：${plan.kind === 'task' ? '定时任务' : '提醒'}` : `↑↓ 选择 · ${ENTER} 执行`}</span>
          <span>{busy ? 'esc 停止' : 'esc 关闭'}</span>
        </div>
      </div>
    </div>
  );
}

function ActionIcon({ id }: { id: Action }) {
  const p = {
    remind: <path d="M10 3.5a4.5 4.5 0 0 0-4.5 4.5v2.7L4 13.5h12l-1.5-2.8V8A4.5 4.5 0 0 0 10 3.5ZM8.3 16a1.8 1.8 0 0 0 3.4 0" />,
    ask: <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5Z" />,
    note: <><path d="M5 3.5h7l3 3V16a.5.5 0 0 1-.5.5h-9A.5.5 0 0 1 5 16Z" /><path d="M8 9h5M8 12h3" /></>,
    main: <><rect x="3" y="4" width="14" height="12" rx="2" /><path d="M3 7.5h14" /></>,
  }[id];
  return <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{p}</svg>;
}
