import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BoardRequest, BoardSession } from '@kaze/core';
import { api, type Agent, type Database, type Group, type Server } from './api.ts';
import { AgentAvatar } from './agents.tsx';
import { GroupAvatar } from './groups.tsx';
import { QuestionCard } from './coding.tsx';
import { SessionApproval } from './session-approval.tsx';
import { folderName } from './workspace.tsx';
import { clearRequest, useBoardSignal, useLive, type Turn } from './live.ts';
import { mod, modDown } from './platform.ts';
import './session-board.css';

const paths = {
  board: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM9 3v18m6-18v18',
  list: 'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11',
  jump: 'M6 18 18 6M7 6h11v11',
  time: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9ZM12 7v5l3 2',
  recent: 'M3 11a9 9 0 1 1 2.1 7M3 5v6h6m3-4v5l3 2',
  run: 'M12 3a9 9 0 0 1 0 18M8 20l-2-1.4M3.9 16l-.7-2.3m0-3.4L4 8m2-2.6L8 4',
  done: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9ZM8 12l3 3 5-6',
  search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0ZM16 16l5 5',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  db: 'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0Zm0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
  server: 'M3 4h18v6H3zM3 14h18v6H3zM7 7h.5M7 17h.5',
  person: 'M15 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM3 20a8 6 0 0 1 16 0M18 5a4 4 0 0 1 0 7m2 3 2 4',
  filter: 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm6 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  star: 'M12 3l2.9 5.8 6.4 1-4.7 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.7-4.5 6.4-1Z',
  down: 'M6 9l6 6 6-6',
  up: 'M6 15l6-6 6 6',
  sort: 'M4 6h10M4 11h7M4 16h4M17 5v15m-4-4 4 4 4-4',
  close: 'M6 6l12 12M6 18 18 6',
  file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4',
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3v-3l-1-2V6a2 2 0 0 1 2-2ZM8 10h8m-8 4h4',
  shield: 'M12 2q4 3 8 3v6q0 7-8 11-8-4-8-11V5q4 0 8-3ZM9 12l2 2 4-5',
};
type IconName = keyof typeof paths;
function Icon({ name, size = 16, fill = false }: { name: IconName; size?: number; fill?: boolean }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[name]} /></svg>;
}

const names = { approve: '待审批', reply: '待回复', running: '进行中', done: '已完成', stopped: '已停止', failed: '失败', incomplete: '未完成', relay: '待接力' };
const lanes = { wait: '待我处理', running: '进行中', done: '已完成', other: '已停止或未完成' };
type Lane = keyof typeof lanes;
const laneIcons = { wait: 'time', running: 'run', done: 'done', other: 'close' } as const;
function lane(s: BoardSession): Lane {
  if (s.requests.length || s.status === 'relay') return 'wait';
  return s.status === 'running' || s.status === 'done' ? s.status : 'other';
}
function age(at: number) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return minutes + ' 分钟前';
  if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前';
  return new Date(at).toLocaleDateString('zh-CN');
}
function requestText(req: BoardRequest['event']) {
  if (req.type === 'question') return req.questions.map(q => q.question).join(' · ');
  switch (req.kind) {
    case 'command': return '请求执行命令 · ' + (req.reason || req.prefix);
    case 'server_command': return '请求在 ' + req.serverName + ' 执行命令 · ' + (req.effect || req.reason || req.prefix);
    case 'server_file': return '请求' + (req.upload ? '上传到' : '修改') + ' ' + req.serverName + ' · ' + req.path;
    case 'db_sql': return req.databaseName + ' · ' + req.op + (req.affected == null ? '' : '，预计影响 ' + req.affected + ' 行');
    case 'edit_note':
    case 'file_write': return (req.isNew ? '请求新建 ' : '请求修改 ') + req.path;
    case 'fetch_url': return '请求访问 ' + req.host;
    case 'browser_action': return req.host + ' · ' + req.action;
    case 'computer_action': return '请求操作电脑 · ' + req.action;
    case 'mcp_tool': return '请求使用 ' + req.server + ' · ' + req.tool;
  }
}

type Props = {
  active: boolean; agents: Agent[]; groups: Group[]; servers: Server[]; databases: Database[];
  onCount: (n: number) => void; onOpen: (id: string) => Promise<void>;
};
function project(s: BoardSession, props: Props) {
  const folder = s.worktreeParent || s.workspace;
  const connection = s.server ? props.servers.find(x => x.id === s.server) : s.db ? props.databases.find(x => x.id === s.db) : null;
  const kind: IconName = s.server ? 'server' : s.db ? 'db' : folder ? 'folder' : 'chat';
  const name = connection?.name ?? (s.server ? '已删除的服务器' : s.db ? '已删除的数据库' : folder ? folderName(folder) : '普通对话');
  const key = kind + ':' + (s.server || s.db || folder || '');
  return { kind, key, name, env: connection?.env, path: folder };
}
function describe(s: BoardSession, turns: Turn[]) {
  const busy = lane(s) === 'wait' || s.status === 'running';
  const last = busy ? turns.findLast(t => t.role === 'assistant' && t.streaming) : undefined;
  const prompt = s.prompt || (busy && turns.findLast(t => t.role === 'user')?.text);
  const task = last?.activity?.findLast(a => a.kind === 'todo');
  const plan = busy && turns.findLast(t => t.plan?.status === 'running')?.plan;
  const steps = task?.kind === 'todo' ? task.items.map(t => ({ label: t.content, done: t.status === 'completed', active: t.status === 'in_progress' }))
    : plan ? plan.steps.map(t => ({ label: t.title, done: t.status === 'passed', active: ['running', 'reviewing', 'rework'].includes(t.status) })) : [];
  const tool = last?.parts?.findLast(p => p.kind === 'tool' && p.status === 'running');
  const request = s.requests.find(r => r.event.type === 'approval') ?? s.requests[0];
  const text = request ? requestText(request.event)
    : s.status === 'relay' ? '群聊已达到接力上限，请回到原会话决定是否继续。'
    : s.status === 'running' ? last?.retrying || (tool?.kind === 'tool' && tool.label) || steps.find(t => t.active)?.label || last?.verification?.text || last?.stepTitle || last?.text.slice(-180) || '正在处理请求…'
    : s.summary || prompt || names[s.status];
  return { prompt, text, steps, request };
}

function Card({ s, props, starred, onDetail, onOpen }: {
  s: BoardSession; props: Props; starred: boolean; onDetail: () => void; onOpen: () => void;
}) {
  const { turns } = useLive(s.id);
  const { text, steps, request } = describe(s, turns);
  const group = props.groups.find(g => g.id === s.agentId);
  const agent = props.agents.find(a => a.id === s.agentId);
  const src = project(s, props);
  const env = request && 'env' in request.event ? request.event.env : src.env;
  const at = request?.at ?? s.updatedAt;
  const title = (!s.title || s.title === '新对话' || s.title === '新话题') && s.prompt ? s.prompt.split('\n')[0].slice(0, 60) : s.title;
  const completed = steps.filter(t => t.done).length;
  return <article className={'sb-card sb-' + s.status}>
    <div className="sb-meta">
      <span className="sb-source" title={src.path || src.name}><Icon name={src.kind} size={14} /><span>{src.name}</span>
        {env && <b className={'sb-env ' + env}>{env === 'prod' ? '生产' : '测试'}</b>}
      </span>
      <time title={new Date(at).toLocaleString()}>{starred && '★ '}{age(at)}</time>
      <button className="sb-jump" aria-label={'打开原会话 · ' + title} onClick={onOpen}>原会话<Icon name="jump" size={14} /></button>
    </div>
    <div className="sb-body">
      <h3><button className="sb-open" onClick={onDetail} title={title}>{title || '新对话'}</button></h3>
      <p>{text}</p>
    </div>
    <div className="sb-foot">
      <span className="sb-owner">{group ? <GroupAvatar group={group} agents={props.agents} size={22} /> : <AgentAvatar agent={agent} size={23} />}
        <span>{group?.name || agent?.name || 'Kaze'}</span>
      </span>
      {request ? <span className="sb-action"><Icon name={request.event.type === 'approval' ? 'shield' : 'chat'} size={14} />
        {request.event.type === 'approval' ? '查看审批' : '去回复'}{s.requests.length > 1 && ' · ' + s.requests.length}</span>
        : s.status === 'running' ? <span className="sb-progress">{steps.length ? <><progress value={completed} max={steps.length} />已完成 {completed}/{steps.length} 步</> : <><Icon name="run" size={14} />处理中</>}</span>
        : s.status === 'done' ? <span className="sb-file"><Icon name={s.changedFiles ? 'file' : 'done'} size={14} />
          <span>{s.changedFiles > 1 ? s.changedFiles + ' 个文件' : s.lastFile ? folderName(s.lastFile) : '查看结果'}</span></span>
        : <span className="sb-status">{names[s.status]}</span>}
    </div>
  </article>;
}

type Action = { id: string; label: string; at: number };
function BoardDetail({ s, agents, starred, onStar, onClose, onOpen, onHandled }: {
  s: BoardSession; agents: Agent[]; starred: boolean; onStar: () => void; onClose: () => void;
  onOpen: () => void; onHandled: (action: Action) => void;
}) {
  const { turns } = useLive(s.id);
  const { prompt, text, steps, request } = describe(s, turns);
  const [chosen, setChosen] = useState(request?.event.id);
  const selected = s.requests.find(r => r.event.id === chosen);
  const dialog = useRef<HTMLDialogElement>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const submit = async (action: string, send: () => Promise<unknown>) => {
    if (!selected || sending) return;
    setSending(true);
    setError('');
    try {
      await send();
      clearRequest(s.id, selected.event);
      onHandled({ id: s.id, label: action, at: Date.now() });
    } catch (err) {
      setError((err as Error).message);
    } finally { setSending(false); }
  };
  const req = selected?.event;
  const who = agents.find(a => a.id === selected?.agentId)?.name ?? 'Kaze';
  return <dialog className={'sb-detail sb-' + lane(s)} ref={dialog} aria-label={s.title}
    onCancel={e => { e.preventDefault(); if (!sending) onClose(); }}
    onClick={e => { if (!sending && e.target === dialog.current && e.clientX < dialog.current.getBoundingClientRect().left) onClose(); }}>
    <div className="sb-heading">
      <span className="sb-status">{names[s.status]}</span>
      <button className="sb-jump" disabled={sending} onClick={onOpen}>打开原会话 <Icon name="jump" /></button>
      <button onClick={onStar} aria-label={starred ? '取消收藏' : '收藏会话'} title={starred ? '取消收藏' : '收藏会话'}><Icon name="star" size={19} fill={starred} /></button>
      <button disabled={sending} onClick={onClose} aria-label="关闭"><Icon name="close" size={19} /></button>
    </div>
    <div className="sb-inside">
      <h2>{s.title || '新对话'}</h2>
      <div className="muted small">{s.worktreeBranch && s.worktreeBranch + ' · '}{new Date(selected?.at ?? s.updatedAt).toLocaleString()}</div>
      {prompt && <><h4>你的要求</h4><div className="sb-prompt">{prompt}</div></>}
      {s.requests.length > 0 && (s.requests.length > 1 || !selected) && <div className="sb-requests">
        {s.requests.map((r, i) => <button key={r.event.id} className="btn-outline" aria-pressed={r === selected} disabled={sending}
          onClick={() => { setChosen(r.event.id); setError(''); }}>{i + 1} · {requestText(r.event)}</button>)}
      </div>}
      {error && <p role="alert">{error}</p>}
      {req ? <div key={req.id} className="sb-request" inert={sending}>
        {req.type === 'approval' ? <SessionApproval req={req} who={who} error={null} folder={s.workspace ? folderName(s.worktreeParent || s.workspace) : null}
          onAnswer={(approve, remember, confirm) => void submit(approve ? '已批准' : '已拒绝', () => api.answerApproval(req.id, approve, remember, confirm))} />
          : <QuestionCard req={req} who={who} onAnswer={answers => void submit(answers ? '已回复' : '已跳过', () => api.answerQuestion(req.id, answers))} />}
      </div> : chosen ? <p role="status">这条请求已结束，请查看最新进度。</p> : <>
        <h4>{s.status === 'done' ? '完成摘要' : '当前进展'}</h4>
        <p>{text}</p>
        {steps.map((step, i) => <div key={i} className="sb-step"><Icon name={step.done ? 'done' : step.active ? 'run' : 'time'} />{step.label}</div>)}
        {s.lastFile && <><h4>会话改动 · {s.changedFiles} 个文件</h4><p>最近修改了 {s.lastFile}</p></>}
      </>}
    </div>
    <div className="sb-bottom"><button className="btn-outline" disabled={sending} onClick={onClose}>{sending ? '提交中…' : req ? '稍后处理' : '返回看板'}</button></div>
  </dialog>;
}

function Filter({ label, icon, value, options, change }: {
  label: string; icon: IconName; value: string; options: Map<string, string>; change: (value: string) => void;
}) {
  return <label className="sb-select">
    <Icon name={icon} /><span>{options.get(value) || label}</span><Icon name="down" size={13} />
    <select value={value} aria-label={label} onChange={e => change(e.target.value)}>
      <option value="">{label}</option>
      {Array.from(options, ([key, name]) => <option value={key} key={key}>{name}</option>)}
    </select>
  </label>;
}

function savedStars(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem('kaze.board.stars') || '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

export function SessionBoard(props: Props) {
  const { active, onCount, agents, groups, servers, databases } = props;
  const signal = useBoardSignal();
  const [rows, setRows] = useState<BoardSession[] | null>(null);
  const [revision, refresh] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [opened, setOpened] = useState('');
  const [query, setQuery] = useState('');
  const [owner, setOwner] = useState('');
  const [scope, setScope] = useState('');
  const [status, setStatus] = useState('');
  const [list, setList] = useState(false);
  const [stars, setStars] = useState(savedStars);
  const [favorites, setFavorites] = useState(false);
  const [actions, setActions] = useState<Action[]>([]);
  const [history, setHistory] = useState(false);
  const [sort, setSort] = useState<Partial<Record<Lane, boolean>>>({});
  const [limits, setLimits] = useState<Partial<Record<Lane, number>>>({});
  const scroll = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [, setNow] = useState(Date.now);
  const ready = rows !== null;

  // 快速唤起窗口隐藏时，点击通知可直接在看板里审批或回复。
  useEffect(() => window.kaze.onOpenView((view, id) => {
    if (view !== 'board' || !id) return;
    setOpened(id);
    refresh(n => n + 1);
  }), []);

  useEffect(() => {
    let stopped = false;
    let version = '';
    let loading = false;
    const update = async () => {
      if (loading) return;
      loading = true;
      try {
        if (active) {
          const data = await api.board(version);
          if (stopped) return;
          version = data.version;
          if (data.rows) {
            setRows(data.rows);
            onCount(data.rows.filter(s => lane(s) === 'wait').length);
          }
          setError('');
        } else {
          const { count } = await api.boardCount();
          if (!stopped) onCount(count);
        }
      } catch (e) {
        if (!stopped && active) setError('无法更新会话看板 · ' + (e as Error).message);
      } finally { loading = false; }
    };
    void update();
    const t = setInterval(update, active ? 2500 : 15000);
    window.addEventListener('focus', update);
    return () => { stopped = true; clearInterval(t); window.removeEventListener('focus', update); };
  }, [active, signal, revision, onCount]);
  useEffect(() => {
    if (!active) {
      setOpened('');
      setRows(null);
      return;
    }
    const keydown = (e: KeyboardEvent) => {
      if (modDown(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        search.current?.select();
      }
    };
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    window.addEventListener('keydown', keydown);
    return () => { clearInterval(tick); window.removeEventListener('keydown', keydown); };
  }, [active]);
  useLayoutEffect(() => {
    const el = root.current;
    if (el && ready && active) el.scrollTop = scroll.current;
  }, [active, ready]);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(t);
  }, [notice]);

  const owners = useMemo(() => new Map([...agents, ...groups].map(a => [a.id, a.name])), [agents, groups]);
  const projects = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of rows ?? []) {
      const p = project(row, props);
      map.set(p.key, p.name);
    }
    return map;
  }, [rows, servers, databases]);
  if (!active) return null;
  const reset = (next = '') => {
    setQuery(''); setScope(''); setOwner(''); setFavorites(false); setStatus(next); setHistory(false);
  };
  const narrowed = !!(query.trim() || scope || owner || status || favorites);
  const keyword = query.trim().toLocaleLowerCase();
  const matches = (rows ?? []).filter(s => {
    if ((owner && owner !== s.agentId) || (status && status !== s.status) || (favorites && !stars.includes(s.id))) return false;
    const src = project(s, props);
    if (scope && scope !== src.key) return false;
    return !keyword || [s.title, s.prompt, s.summary, src.name, s.workspace, owners.get(s.agentId), s.lastFile,
      ...s.requests.map(r => requestText(r.event))].some(v => v?.toLocaleLowerCase().includes(keyword));
  });
  const buckets = (Object.keys(lanes) as Lane[]).map(key => {
    const old = sort[key] ?? key === 'wait';
    const stamp = (s: BoardSession) => s.requests[0]?.at ?? s.updatedAt;
    const items = matches.filter(s => lane(s) === key).sort((a,b) => (stamp(a) - stamp(b)) * (old ? 1 : -1));
    return { key, old, items };
  }).filter(b => b.items.length || (!narrowed && b.key !== 'other'));
  const approvals = rows?.filter(s => s.status === 'approve').length ?? 0;
  const replies = rows?.filter(s => s.status === 'reply').length ?? 0;
  const relays = rows?.filter(s => s.status === 'relay').length ?? 0;
  const selected = rows?.find(s => s.id === opened);
  const jump = async (id: string) => {
    try { await props.onOpen(id); }
    catch { setOpened(''); setNotice('无法打开原会话，请检查连接或确认会话是否已删除。'); refresh(n => n + 1); }
  };
  const toggleStar = (id: string) => {
    const next = stars.includes(id) ? stars.filter(x => x !== id) : [...stars, id];
    setStars(next);
    try { localStorage.setItem('kaze.board.stars', JSON.stringify(next)); } catch { /* 本次打开期间仍然有效 */ }
  };
  const handled = (action: Action) => {
    setOpened('');
    setActions(prev => [action, ...prev].slice(0, 100));
    setNotice(action.label + ' · ' + (selected?.title || '会话'));
    refresh(n => n + 1);
  };
  return <div className="session-board" ref={root} onScroll={e => { scroll.current = e.currentTarget.scrollTop; }}>
    <div className="sb-wrap">
      <header className="sb-header drag">
        <h1>会话看板</h1>
        <div className="sb-summary">
          {ready ? <>共 {rows.length} 个会话
            {approvals > 0 && <button aria-pressed={status === 'approve'} onClick={() => reset(status === 'approve' ? '' : 'approve')}>{approvals} 个待审批</button>}
            {replies > 0 && <button className="sb-reply" aria-pressed={status === 'reply'} onClick={() => reset(status === 'reply' ? '' : 'reply')}>{replies} 个待回复</button>}
            {relays > 0 && <button aria-pressed={status === 'relay'} onClick={() => reset(status === 'relay' ? '' : 'relay')}>{relays} 个待接力</button>}
            {!approvals && !replies && !relays && <span>暂无待处理事项</span>}
          </> : error ? '暂时无法读取会话' : '正在加载会话…'}
        </div>
      </header>
      <div className="sb-tools">
        <div className="sb-group">
          <Filter icon="person" label="全部助手" value={owner} options={owners} change={setOwner} />
          <Filter icon="folder" label="全部项目" value={scope} options={projects} change={setScope} />
          <Filter icon="filter" label="全部状态" value={status} options={new Map(Object.entries(names))} change={setStatus} />
        </div>
        <div className="sb-group">
          <button aria-label="只看收藏" title="只看收藏" aria-pressed={favorites} onClick={() => { setHistory(false); setFavorites(!favorites); }}><Icon name="star" size={18} fill={favorites} /></button>
          <button aria-label="看板处理记录" title="看板处理记录" aria-pressed={history} onClick={() => setHistory(!history)}><Icon name="recent" size={18} /></button>
          <label className="sb-search"><Icon name="search" /><input ref={search} type="search" aria-label="搜索会话" placeholder="搜索会话" value={query} onChange={e => { setHistory(false); setQuery(e.target.value); }} />{!query && <kbd>{mod('K')}</kbd>}</label>
          <div className="sb-switch">{(['board','list'] as const).map(key => <button key={key} aria-label={key === 'board' ? '看板视图' : '列表视图'}
            aria-pressed={list === (key === 'list')} onClick={() => { setHistory(false); setList(key === 'list'); }}><Icon name={key} /></button>)}</div>
        </div>
      </div>
      {error && <div role="alert">{error} <button className="link" onClick={() => refresh(n => n + 1)}>重试</button></div>}
      {history ? <section className="sb-log">
        <div className="sb-head"><h2>本次打开应用期间的看板处理记录</h2><button className="link" onClick={() => setHistory(false)}>返回看板</button></div>
        {!actions.length && <div className="sb-empty">还没有处理记录</div>}
        {actions.map((a, i) => {
          const s = rows?.find(item => item.id === a.id);
          return <button key={i} disabled={!s} onClick={() => void jump(a.id)}><span>{s ? s.title : '会话不可用'}</span>{a.label} · {age(a.at)}<Icon name="jump" /></button>;
        })}
      </section> : <>
        {narrowed && <div className="sb-notice">{favorites ? '已收藏 · ' : ''}找到 {matches.length} 个会话<button className="link" onClick={() => reset()}>清除筛选 <Icon name="close" size={13} /></button></div>}
        {ready && !buckets.length && <div className="sb-empty">没有符合条件的会话</div>}
        {ready && <div className={'sb-grid' + (list ? ' sb-list' : '') + (buckets.length === 1 ? ' sb-focused' : '')}>
          {buckets.map(({ key, old, items }) => {
            const initial = key === 'done' && !list && !narrowed ? 3 : key === 'other' && !narrowed ? 3 : 30;
            const limit = Math.max(initial, limits[key] ?? 0);
            return <section className={'sb-' + key} key={key}>
              <div className="sb-head"><Icon name={laneIcons[key]} size={20} /><h2>{status ? names[status as BoardSession['status']] : lanes[key]}</h2>
                <span className="sb-status">{items.length}</span>
                {items.length > 1 && <button title="切换时间排序" onClick={() => setSort({ ...sort, [key]: !old })}>
                  {old ? key === 'wait' ? '等待最久' : '最早更新' : '最近更新'}<Icon name="sort" size={15} /></button>}
              </div>
              <div className="sb-cards">
                {!items.length && <div className="sb-empty">暂无{lanes[key]}的会话</div>}
                {items.slice(0,limit).map(s => <Card key={s.id} s={s} props={props} starred={stars.includes(s.id)}
                  onOpen={() => void jump(s.id)} onDetail={() => setOpened(s.id)} />)}
              </div>
              {items.length > initial && <button className="sb-more" onClick={() => setLimits({ ...limits, [key]: items.length > limit ? limit + 30 : initial })}>
                {items.length > limit ? '查看更多（剩余 ' + (items.length - limit) + ' 个）' : '收起'}<Icon name={items.length > limit ? 'down' : 'up'} size={14} /></button>}
            </section>;
          })}
        </div>}
      </>}
      {notice && <div role="status" className="sb-toast">{notice}</div>}
    </div>
    {selected && <BoardDetail key={selected.id} s={selected} agents={agents} starred={stars.includes(selected.id)} onStar={() => toggleStar(selected.id)}
      onClose={() => setOpened('')} onOpen={() => void jump(selected.id)} onHandled={handled} />}
  </div>;
}
