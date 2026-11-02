import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskGrant } from '@kaze/core';
import { api, type Agent, type ParsedSchedule, type ScheduleView } from './api.ts';
import { AgentAvatar } from './agents.tsx';
import { Toggle } from './extensions.tsx';
import { dayLabel, time } from './pages.tsx';

// 「提醒」页：一句话新建；下面是提醒和定时任务两组列表。
const EXAMPLES = ['明天下午三点提醒我给王老师回邮件', '每个工作日早上 9 点提醒我看日程', '每天早上 8 点帮我总结昨天的日记'];

/** 所有 Agent 的提醒和任务都列在这里；新建的归当前 Agent */
export function Reminders({ agents, agentId, onOpenSession }: { agents: Agent[]; agentId: string; onOpenSession: (id: string) => void }) {
  const agentOf = (id: string) => agents.find((a) => a.id === id) ?? agents.find((a) => a.isDefault);
  const current = agentOf(agentId);
  const [list, setList] = useState<ScheduleView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<boolean | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setList(await api.schedules());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void reload();
    void window.kaze.loginItem().then(setLogin);
    // 到点触发后列表里的「下次时间」会变，定时刷新一下
    const t = setInterval(() => void reload(), 30_000);
    return () => clearInterval(t);
  }, [reload]);

  const act = async (f: () => Promise<unknown>) => {
    setError(null);
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    }
    await reload();
  };

  if (!list) return <div className="page"><div className="drag page-drag" />{error && <p className="error">{error}</p>}</div>;
  const reminders = list.filter((s) => s.kind === 'remind');
  const tasks = list.filter((s) => s.kind === 'task');

  const card = (s: ScheduleView, i: number) => {
    const done = !s.enabled && s.repeat.type === 'once' && !s.nextRun;
    return (
      <div key={s.id} className={`sched ${s.enabled ? '' : 'off'} ${fresh === s.id ? 'flash' : ''}`} style={{ animationDelay: `${i * 30}ms` }}>
        <div className={`sched-icon ${s.kind}`}><SchedIcon kind={s.kind} /></div>
        <div className="sched-main">
          <div className="sched-title">
            {s.title}
            {agents.length > 1 && <span className="sched-agent" title={`属于「${agentOf(s.agentId)?.name}」`}><AgentAvatar agent={agentOf(s.agentId)} size={16} />{agentOf(s.agentId)?.name}</span>}
          </div>
          <div className="sched-when">
            <span className="sched-repeat">{s.repeatText}</span>
            {done ? <span className="muted">· {s.kind === 'task' ? '已完成' : '已提醒'}</span> : s.enabled && s.nextText && s.repeat.type !== 'once' && <span className="muted">· 下次 {s.nextText}</span>}
            {!s.enabled && !done && <span className="muted">· 已暂停</span>}
          </div>
          {s.kind === 'task' && (
            <>
              <div className="sched-prompt">{s.prompt}</div>
              {s.lastRun && (
                <div className={`sched-last ${s.lastStatus === 'error' ? 'bad' : ''}`}>
                  <span className="muted small">上次 {dayLabel(s.lastRun)} {time(s.lastRun)}{s.lastStatus === 'error' ? ' · 没有完成' : ''}</span>
                  {s.lastResult && <p>{s.lastResult}</p>}
                </div>
              )}
              <Grants grants={s.grants} onSet={(key, state) => void act(() => api.setScheduleGrant(s.id, key, state))} />
              <div className="sched-actions">
                <button className="link small" disabled={running === s.id} onClick={() => { setRunning(s.id); void act(() => api.runSchedule(s.id)).finally(() => setRunning(null)); }}>
                  {running === s.id ? `${agentOf(s.agentId)?.name ?? 'Kaze'} 正在做…` : '现在试一下'}
                </button>
                {s.sessionId && <button className="link small" onClick={() => onOpenSession(s.sessionId!)}>查看每次的记录</button>}
              </div>
            </>
          )}
        </div>
        {!done && <Toggle on={s.enabled} label={s.enabled ? '暂停' : '恢复'} onChange={(v) => void act(() => api.setScheduleEnabled(s.id, v))} />}
        <button className="sched-del" title="删除" onClick={() => { if (confirm(`删除「${s.title}」？`)) void act(() => api.deleteSchedule(s.id)); }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" /></svg>
        </button>
      </div>
    );
  };

  return (
    <div className="page reminders">
      <div className="drag page-drag" />
      <h1>提醒</h1>
      <p className="muted">到点提醒你，或者让 Kaze 按时帮你做事。在对话里直接说「明天下午三点提醒我……」也可以。</p>

      <Composer agentId={agentId} agentName={agents.length > 1 ? current?.name : undefined} onCreated={(id) => { setFresh(id); void reload(); }} />

      <div className="login-row">
        <div>
          <strong>开机时自动启动 Kaze</strong>
          <span className="muted small">Kaze 没开着的时候提醒弹不出来。打开后开机会悄悄在后台启动，不弹窗口。</span>
        </div>
        <button className="link small" onClick={() => void window.kaze.testNotify()}>发一条测试通知</button>
        {login !== null && <Toggle on={login} label="开机时自动启动" onChange={(v) => void window.kaze.loginItem(v).then(setLogin)} />}
      </div>
      {error && <p className="error">{error}</p>}

      <h2>提醒<span className="tab-count">{reminders.length}</span></h2>
      {reminders.length ? <div className="sched-list">{reminders.map(card)}</div> : <p className="muted small sched-empty">还没有提醒。到点只发一条系统通知，不花钱。</p>}

      <h2>定时任务<span className="tab-count">{tasks.length}</span></h2>
      {tasks.length ? <div className="sched-list">{tasks.map(card)}</div> : <p className="muted small sched-empty">还没有定时任务。比如「每天早上 8 点帮我总结昨天的日记」，Kaze 会按时去做，把结论发通知给你；每次运行按正常对话计费。</p>}
    </div>
  );
}

/**
 * 定时任务的授权单：上次被拦下的放最上面，问用户允许不允许；处理过的收成一行行小字，可以随时改。
 * 什么都没有就不占地方
 */
function Grants({ grants, onSet }: { grants: TaskGrant[]; onSet: (key: string, state: 'allowed' | 'denied' | null) => void }) {
  const blocked = grants.filter((g) => g.state === 'blocked');
  const settled = grants.filter((g) => g.state !== 'blocked');
  if (!grants.length) return null;
  const item = (g: TaskGrant) => (
    <span className="grant-item">
      <span className="grant-what">{g.what}</span>
      <code className="grant-target" title={g.target}>{g.target}</code>
      {g.where && <span className="grant-where muted">在 {g.where}</span>}
    </span>
  );
  return (
    <>
      {blocked.length > 0 && (
        <div className="grant-ask">
          <strong>上次有{blocked.length > 1 ? ' ' + blocked.length + ' ' : '一'}步没做，要你决定</strong>
          {blocked.map((g) => (
            <div key={g.key} className="grant-row">
              {item(g)}
              <span className="grant-buttons">
                <button className="btn-outline small" onClick={() => onSet(g.key, 'denied')}>不允许</button>
                <button className="btn-primary small" onClick={() => onSet(g.key, 'allowed')}>允许</button>
              </span>
            </div>
          ))}
          <span className="muted small">允许后，这个任务以后照做不再问你；命令只认这一条原样的。想马上重跑，点下面的「现在试一下」。</span>
        </div>
      )}
      {settled.map((g) => (
        <div key={g.key} className="grant-row settled small">
          <span className={g.state === 'allowed' ? 'grant-ok' : 'grant-no'}>{g.state === 'allowed' ? '已允许' : '不允许'}</span>
          {item(g)}
          {g.state === 'allowed'
            ? <button className="link small" onClick={() => onSet(g.key, null)}>收回</button>
            : <button className="link small" onClick={() => onSet(g.key, 'allowed')}>改成允许</button>}
        </div>
      ))}
    </>
  );
}

/** 一句话新建：停顿一下就让小模型识别时间，识别出来再确认 */
/** agentName：有多个 Agent 时提示新建的归谁 */
function Composer({ agentId, agentName, onCreated }: { agentId: string; agentName?: string; onCreated: (id: string) => void }) {
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<ParsedSchedule | null>(null);
  const [state, setState] = useState<'idle' | 'parsing' | 'none' | 'saving'>('idle');
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    setParsed(null);
    setError(null);
    if (!text.trim()) return setState('idle');
    setState('parsing');
    const my = ++seq.current;
    const t = setTimeout(() => {
      void api.parseSchedule(text).then((r) => {
        if (my !== seq.current) return;
        setParsed(r.parsed);
        setState(r.parsed ? 'idle' : 'none');
      }).catch(() => { if (my === seq.current) setState('none'); });
    }, 650);
    return () => clearTimeout(t);
  }, [text]);

  const save = async () => {
    if (!parsed) return;
    setState('saving');
    try {
      const s = await api.addSchedule({ kind: parsed.kind, title: parsed.title, prompt: parsed.prompt, repeat: parsed.repeat, agent: agentId });
      setText('');
      setParsed(null);
      setState('idle');
      onCreated(s.id);
    } catch (e) {
      setError((e as Error).message);
      setState('idle');
    }
  };

  return (
    <div className="sched-composer">
      <div className="sched-input">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3.5a4.5 4.5 0 0 0-4.5 4.5v2.7L4 13.5h12l-1.5-2.8V8A4.5 4.5 0 0 0 10 3.5ZM8.3 16a1.8 1.8 0 0 0 3.4 0" /></svg>
        <input
          value={text}
          placeholder={`用一句话说，比如：${EXAMPLES[0]}`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && parsed) void save(); }}
        />
        {state === 'parsing' && <span className="typing"><i /><i /><i /></span>}
      </div>
      {parsed && (
        <div className="sched-preview">
          <span className={`sched-tag ${parsed.kind}`}>{parsed.kind === 'task' ? '定时任务' : '提醒'}</span>
          <strong>{parsed.preview}</strong>
          <span className="sched-preview-title">{parsed.title}</span>
          <span className="spacer" />
          <button className="btn-primary" disabled={state === 'saving'} onClick={() => void save()}>设好 ↩</button>
        </div>
      )}
      {parsed?.kind === 'task' && <div className="muted small sched-hint">到点时 {agentName ?? 'Kaze'} 会去做：{parsed.prompt}</div>}
      {state === 'none' && <div className="muted small sched-hint">没认出时间。可以说得具体一点，比如「明天 9 点」「每周五下午 5 点」。</div>}
      {state === 'idle' && !text && (
        <div className="sched-examples">
          {EXAMPLES.map((e) => <button key={e} className="suggestion" onClick={() => setText(e)}>{e}</button>)}
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function SchedIcon({ kind }: { kind: 'remind' | 'task' }) {
  return kind === 'remind' ? (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3.5a4.5 4.5 0 0 0-4.5 4.5v2.7L4 13.5h12l-1.5-2.8V8A4.5 4.5 0 0 0 10 3.5ZM8.3 16a1.8 1.8 0 0 0 3.4 0" /></svg>
  ) : (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10.5" r="6" /><path d="M10 7.5v3l2 1.5M7 2.5h6" /></svg>
  );
}
