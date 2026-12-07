import { useCallback, useEffect, useRef, useState } from 'react';
import { CopyButton, RenameInput, formatBytes } from './bits.tsx';
import { api, type ApprovalEvent, type Server, type ServerEnv, type ServerLog, type ServerLogin, type ServerPerm, type ServerScan, type SessionServer, type SshTarget } from './api.ts';
import { Diff } from './pages.tsx';
import { DatabasesPane, DbIcon } from './databases.tsx';

// 连服务器：「服务器」页（添加、编辑、用途和权限、操作记录；另一栏是数据库，见 databases.tsx）、输入框下面的权限选择、服务器上操作的确认弹窗。

export const ENV: Record<ServerEnv, { label: string; hint: string }> = {
  prod: { label: '生产', hint: '线上在用，出了错会影响真实用户' },
  test: { label: '测试', hint: '坏了也没关系' },
};

export const PERM: Record<ServerPerm, { label: string; hint: string }> = {
  read: { label: '只看', hint: '只能看状态、日志、磁盘、进程、配置。会改东西的命令直接拦下，不会发到服务器上' },
  ask: { label: '每步问我', hint: '查看类的命令直接跑；会改东西的命令每条都先问你，说清楚做什么、影响什么、能不能撤销' },
  auto: { label: '替我审批', hint: '不危险的命令 Kaze 替你批准；危险的照样问你，红线照样要输入服务器名。只有测试服务器能选' },
};
const PERMS: ServerPerm[] = ['read', 'ask', 'auto'];

export const address = (s: { user: string; host: string; port: number }) => `${s.user ? `${s.user}@` : ''}${s.host}${s.port !== 22 ? `:${s.port}` : ''}`;

/** 列表里显示的登录方式：用默认密钥的不写 */
const loginLabel = (s: Server) => (s.hasPassword ? ' · 密码登录' : s.keyFile ? ` · 密钥 ${s.keyFile.split(/[\\/]/).pop()}` : '');

export function ServerIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="2.5" width="12" height="4.5" rx="1.2" /><rect x="2" y="9" width="12" height="4.5" rx="1.2" /><path d="M4.6 4.75h.01M4.6 11.25h.01M7.2 4.75h4M7.2 11.25h4" />
    </svg>
  );
}

export function EnvBadge({ env }: { env: ServerEnv }) {
  return <span className={`env-badge ${env}`} title={ENV[env].hint}>{ENV[env].label}</span>;
}

function PermIcon({ perm }: { perm: ServerPerm }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {perm === 'read'
        ? <><path d="M1.75 8s2.3-4.25 6.25-4.25S14.25 8 14.25 8 11.95 12.25 8 12.25 1.75 8 1.75 8Z" /><circle cx="8" cy="8" r="1.9" /></>
        : <><path d="M8 1.75 13 3.6v4.1c0 3.1-2.1 5.6-5 6.55-2.9-.95-5-3.45-5-6.55V3.6Z" />{perm === 'ask' ? <path d="M6.6 6.4a1.45 1.45 0 1 1 2 1.35c-.4.17-.6.5-.6.9v.2M8 10.9v.05" /> : <path d="m5.8 8.1 1.5 1.5 2.9-3.1" />}</>}
    </svg>
  );
}

/** 三档权限的分段按钮；生产服务器（生产库）的「替我审批」点不了。hints：数据库用自己的说明 */
export function PermSeg({ env, perm, onChange, small, hints = PERM }: { env: ServerEnv; perm: ServerPerm; onChange: (p: ServerPerm) => void; small?: boolean; hints?: Record<ServerPerm, { label: string; hint: string }> }) {
  return (
    <div className={`seg-ctl ${small ? 'small' : ''}`} role="radiogroup" aria-label="权限">
      {PERMS.map((p) => (
        <button key={p} role="radio" aria-checked={perm === p} className={perm === p ? 'on' : ''} disabled={p === 'auto' && env === 'prod'}
          title={p === 'auto' && env === 'prod' ? '生产环境没有这一档' : hints[p].hint} onClick={() => onChange(p)}>
          {hints[p].label}
        </button>
      ))}
    </div>
  );
}

// ---------- 「服务器」页 ----------

const TAB_KEY = 'kaze.serversTab';

/** 「服务器」页：上面两栏，服务器和数据库 */
export function ServersPage({ onNewDbChat, onDbChanged, ...props }: { onNewChat: (serverId: string) => void; onNewDbChat: (dbId: string) => void; onOpenSession: (id: string) => void; onChanged: () => void; onDbChanged: () => void }) {
  const [tab, setTab] = useState<'servers' | 'databases'>(() => {
    try {
      return localStorage.getItem(TAB_KEY) === 'databases' ? 'databases' : 'servers';
    } catch {
      return 'servers';
    }
  });
  const pick = (t: 'servers' | 'databases') => {
    setTab(t);
    try { localStorage.setItem(TAB_KEY, t); } catch { /* 记不住就算了 */ }
  };
  const [servers, setServers] = useState<Server[]>([]);
  const [adding, setAdding] = useState(false);
  return (
    <div className="page servers-page">
      <div className="drag page-drag" />
      <h1>{tab === 'servers' ? '服务器' : '数据库与中间件'}</h1>
      <div className="tabs servers-tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'servers'} className={`tab ${tab === 'servers' ? 'active' : ''}`} onClick={() => pick('servers')}><ServerIcon size={13} /> 服务器</button>
        <button role="tab" aria-selected={tab === 'databases'} className={`tab ${tab === 'databases' ? 'active' : ''}`} onClick={() => pick('databases')}><DbIcon size={13} /> 数据库与中间件</button>
      </div>
      <div hidden={tab !== 'servers'}><ServersPane {...props} onList={setServers} /></div>
      {tab === 'databases' && <DatabasesPane servers={servers} onAddServer={() => setAdding(true)} onNewChat={onNewDbChat} onChanged={onDbChanged} onOpenSession={props.onOpenSession} />}
      {adding && <AddServerDialog onClose={() => setAdding(false)} onAdded={() => { setAdding(false); props.onChanged(); void api.servers().then(setServers).catch(() => {}); }} />}
    </div>
  );
}

function ServersPane({ onNewChat, onOpenSession, onChanged, onList }: { onNewChat: (serverId: string) => void; onOpenSession: (id: string) => void; onChanged: () => void; onList: (l: Server[]) => void }) {
  const [list, setList] = useState<Server[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [logOf, setLogOf] = useState<Server | null>(null);
  const [editing, setEditing] = useState<Server | null>(null);
  const [testing, setTesting] = useState<Record<string, string>>({});
  const reload = useCallback(async () => {
    try {
      const l = await api.servers();
      setList(l);
      onList(l);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [onList]);
  useEffect(() => { void reload(); }, [reload]);

  const update = async (s: Server, patch: { env?: ServerEnv; perm?: ServerPerm; name?: string }) => {
    setError(null);
    setList((l) => l?.map((x) => (x.id === s.id ? { ...x, ...patch, perm: (patch.env ?? x.env) === 'prod' && (patch.perm ?? x.perm) === 'auto' ? 'ask' : patch.perm ?? x.perm } : x)) ?? l);
    try {
      await api.updateServer(s.id, patch);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
    void reload();
  };
  const remove = async (s: Server) => {
    if (!confirm(`从 Kaze 里删掉服务器「${s.name}」？\n\n只是 Kaze 不再连它，服务器本身不受影响。它的操作记录会一起删掉；连着它的对话还在，但不能再操作。`)) return;
    try {
      await api.deleteServer(s.id);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
    void reload();
  };
  const test = async (s: Server) => {
    setTesting((t) => ({ ...t, [s.id]: '正在连接…' }));
    try {
      const r = await api.testServer(s.id);
      setTesting((t) => ({ ...t, [s.id]: r.ok ? '连接正常' : r.error ?? '连不上' }));
    } catch (e) {
      setTesting((t) => ({ ...t, [s.id]: (e as Error).message }));
    }
  };
  const [renaming, setRenaming] = useState<string | null>(null);

  return (
    <>
      <div className="page-title-row">
        <div>
          <p className="muted">让 Kaze 帮你看服务器、修服务器，每一步都在你手里。开一个连着服务器的对话，说说遇到了什么问题。</p>
        </div>
        <button className="btn-primary" onClick={() => setAdding(true)}>＋ 添加服务器</button>
      </div>
      {error && <p className="error">{error}</p>}
      {list && !list.length && (
        <div className="box servers-empty">
          <ServerIcon size={28} />
          <div>
            <b>还没有服务器</b>
            <p className="muted small">用密钥（这台电脑默认的，或者指定一个密钥文件）或密码登录；电脑的 SSH 配置里写了的服务器会直接列出来。</p>
          </div>
          <button className="btn-outline" onClick={() => setAdding(true)}>添加第一台</button>
        </div>
      )}
      {!!list?.length && (
        <div className="box server-list">
          {list.map((s) => (
            <div key={s.id} className="server-row">
              <div className="server-main">
                <div className="server-name">
                  <ServerIcon />
                  {renaming === s.id
                    ? <RenameInput value={s.name} className="server-rename" onDone={(t) => { setRenaming(null); if (t && t !== s.name) void update(s, { name: t }); }} />
                    : <button className="link-plain" title="点一下改名" onClick={() => setRenaming(s.id)}>{s.name}</button>}
                  <EnvBadge env={s.env} />
                  {s.busy && <span className="live-dot busy" title="有对话正在操作这台服务器" />}
                </div>
                <div className="server-addr mono" title={s.keyFile ?? undefined}>{s.alias ? `${s.alias} · ` : ''}{address(s)}{loginLabel(s)}</div>
                <div className="server-fp muted small" title="添加时核对过的身份指纹">指纹 {s.fingerprint}</div>
                {testing[s.id] && <div className={`small ${testing[s.id] === '连接正常' ? 'ok-text' : testing[s.id] === '正在连接…' ? 'muted' : 'error'}`}>{testing[s.id]}</div>}
              </div>
              <div className="server-ctl">
                <div className="server-ctl-row">
                  <span className="muted small">用途</span>
                  <div className="seg-ctl small">
                    {(['prod', 'test'] as ServerEnv[]).map((e) => <button key={e} className={s.env === e ? 'on' : ''} title={ENV[e].hint} onClick={() => void update(s, { env: e })}>{ENV[e].label}</button>)}
                  </div>
                </div>
                <div className="server-ctl-row">
                  <span className="muted small">权限</span>
                  <PermSeg small env={s.env} perm={s.perm} onChange={(p) => void update(s, { perm: p })} />
                </div>
              </div>
              <div className="server-perm-hint muted small">{PERM[s.perm].hint}</div>
              <div className="server-actions">
                <button className="chip-btn" onClick={() => onNewChat(s.id)}>开一个对话</button>
                <button className="link" onClick={() => setEditing(s)}>编辑</button>
                <button className="link" onClick={() => setLogOf(s)}>操作记录</button>
                <button className="link" onClick={() => void test(s)}>测试连接</button>
                <button className="link danger" onClick={() => void remove(s)}>删除</button>
              </div>
            </div>
          ))}
        </div>
      )}
      <h2>不管哪一档，这些都一样</h2>
      <div className="box rules">
        <div className="rule"><b>红线操作</b><span>删大量文件、格式化、关机重启、改防火墙和 SSH 设置、改账号、删数据库、下载脚本直接运行：都要你输入服务器名才执行</span></div>
        <div className="rule"><b>密码和密钥</b><span>输出里像密码、密钥、Token 的内容先打码，再给 AI 看；私钥和系统密码文件不读也不改</span></div>
        <div className="rule"><b>改文件</b><span>先给你看改哪几行；改之前在服务器上备份到 ~/.kaze-backup/，改完能一键撤销</span></div>
        <div className="rule"><b>同时操作</b><span>一台服务器同一时间只有一个对话能改它</span></div>
        <div className="rule"><b>记录</b><span>每条命令、完整输出（打过码）、谁同意的，都记在这台服务器的操作记录里，只存在你自己的电脑上</span></div>
        <div className="rule"><b>连接</b><span>只认添加时核对过的身份指纹，指纹变了就不连；关掉钥匙转发和端口转发，AI 没法借这台服务器去碰别的机器</span></div>
      </div>
      {adding && <AddServerDialog onClose={() => setAdding(false)} onAdded={() => { setAdding(false); onChanged(); void reload(); }} />}
      {editing && <EditServerDialog server={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setTesting((t) => ({ ...t, [editing.id]: '' })); onChanged(); void reload(); }} />}
      {logOf && <ServerLogDialog server={logOf} onClose={() => setLogOf(null)} onOpenSession={(id) => { setLogOf(null); onOpenSession(id); }} />}
    </>
  );
}

// ---------- 登录方式 ----------

/** 正在填的登录方式。密码、密钥密码留空：添加时就是没有，编辑时是不改 */
type LoginDraft = { kind: 'key' | 'password'; keyFile: string; keyPass: string; password: string };
const NEW_LOGIN: LoginDraft = { kind: 'key', keyFile: '', keyPass: '', password: '' };

const toLogin = (d: LoginDraft): ServerLogin => (d.kind === 'password'
  ? { kind: 'password', ...(d.password ? { password: d.password } : {}) }
  : { kind: 'key', keyFile: d.keyFile.trim() || null, ...(d.keyPass ? { keyPass: d.keyPass } : {}) });

/** saved：编辑时原来存着的（密码、密钥密码不显示，只提示「已保存」） */
function LoginFields({ value, onChange, saved }: { value: LoginDraft; onChange: (v: LoginDraft) => void; saved?: Server }) {
  const set = (p: Partial<LoginDraft>) => onChange({ ...value, ...p });
  const pick = async () => {
    const f = await window.kaze.pickKeyFile();
    if (f) set({ keyFile: f, keyPass: '' });
  };
  const keyFile = value.keyFile.trim();
  const keptPass = !!saved?.hasKeyPass && saved.keyFile === keyFile;
  // 路径长的时候露出文件名（结尾），而不是开头的一串文件夹
  const keyInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = keyInput.current;
    if (el && document.activeElement !== el) el.scrollLeft = el.scrollWidth;
  }, [value.keyFile, value.kind]);
  return (
    <>
      <div className="field">
        <span>登录方式</span>
        <div className="seg-ctl" role="radiogroup" aria-label="登录方式">
          {(['key', 'password'] as const).map((k) => (
            <button key={k} role="radio" aria-checked={value.kind === k} className={value.kind === k ? 'on' : ''} onClick={() => set({ kind: k })}>{k === 'key' ? '密钥' : '密码'}</button>
          ))}
        </div>
      </div>
      {value.kind === 'key' ? (
        <>
          <div className="field">
            <span>密钥文件</span>
            <div className="key-row">
              <input ref={keyInput} className="mono" aria-label="密钥文件" title={keyFile || undefined} placeholder="不选就用这台电脑默认的密钥" spellCheck={false} value={value.keyFile} onChange={(e) => set({ keyFile: e.target.value })} />
              {keyFile && <button className="link" onClick={() => set({ keyFile: '', keyPass: '' })}>用默认的</button>}
              <button className="btn-outline" onClick={() => void pick()}>选择…</button>
            </div>
            <div className="muted small">{keyFile ? '选私钥（不带 .pub 的那个）。云服务器给的 .pem 文件就是私钥' : '~/.ssh 里的默认密钥、SSH 配置里写的都会试。云服务器给的 .pem 文件点「选择」'}</div>
          </div>
          {keyFile && (
            <label className="field">
              <span>密钥的密码 <span className="muted small">生成密钥时设过密码才要填</span></span>
              <input type="password" autoComplete="off" placeholder={keptPass ? '已保存，不改就留空' : ''} value={value.keyPass} onChange={(e) => set({ keyPass: e.target.value })} />
            </label>
          )}
        </>
      ) : (
        <label className="field">
          <span>密码</span>
          <input type="password" autoComplete="off" placeholder={saved?.hasPassword ? '已保存，不改就留空' : '登录服务器的密码'} value={value.password} onChange={(e) => set({ password: e.target.value })} />
        </label>
      )}
    </>
  );
}

/** 密码登录却没有密码可用 */
const missingPassword = (d: LoginDraft, saved?: Server) => d.kind === 'password' && !d.password && !saved?.hasPassword;

/** 指纹核对：和这台电脑以前记下的比；编辑时还和添加时核对过的比 */
function FingerprintCheck({ scan, current }: { scan: ServerScan; current?: string }) {
  const changed = current !== undefined && scan.fingerprint !== current;
  return (
    <div className="field">
      <span>{current === undefined ? '第一次连接，核对一下这是不是你的服务器' : '核对一下这是不是你的服务器'}</span>
      <div className="fp-box mono">{scan.fingerprint}<CopyButton text={scan.fingerprint} label="复制" /></div>
      {current !== undefined && !changed && <div className="ok-text small">和之前核对过的一样。</div>}
      {changed && <div className="approval-why danger-why">和之前核对过的不一样（之前是 {current}）。换了服务器、重装过系统指纹就会变；都没有的话，可能有人在冒充它，先别继续。</div>}
      {scan.known === 'match' && <div className="ok-text small">和这台电脑以前连接时记下的指纹一致。</div>}
      {scan.known === 'mismatch' && <div className="approval-why danger-why">和这台电脑以前连接这个地址时记下的指纹不一样！如果你没有重装过服务器，可能有人在冒充它，先别继续。</div>}
      {scan.known === 'unknown' && (current === undefined || changed) && <div className="muted small">在云服务器的管理面板（或者问管理员）能看到同一串指纹，对得上再继续。以后指纹变了，Kaze 会拦下并提醒你。</div>}
    </div>
  );
}

// ---------- 添加服务器 ----------

type Manual = { host: string; user: string; port: string };

export function AddServerDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (s: { id: string }) => void }) {
  const [hosts, setHosts] = useState<SshTarget[] | null>(null);
  const [pick, setPick] = useState<string>('');
  const [manual, setManual] = useState<Manual>({ host: '', user: 'root', port: '22' });
  const [scan, setScan] = useState<ServerScan | null>(null);
  const [name, setName] = useState('');
  const [env, setEnv] = useState<ServerEnv>('prod');
  const [perm, setPerm] = useState<ServerPerm>('read');
  const [login, setLogin] = useState<LoginDraft>(NEW_LOGIN);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.sshHosts().then((h) => { setHosts(h); setPick(h[0]?.alias ?? 'manual'); }).catch(() => { setHosts([]); setPick('manual'); });
  }, []);

  const connect = async () => {
    setError(null);
    setBusy('正在连接，取服务器的身份指纹…');
    try {
      const r = pick === 'manual'
        ? await api.scanServer({ host: manual.host.trim(), user: manual.user.trim(), port: Number(manual.port) || 22 })
        : await api.scanServer({ alias: pick });
      setScan(r);
      setName(r.target.alias ?? r.target.host);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  };
  const add = async () => {
    if (!scan) return;
    setError(null);
    setBusy('正在登录试一下…');
    try {
      const s = await api.addServer({ scanId: scan.scanId, name: name.trim(), env, perm: env === 'prod' && perm === 'auto' ? 'ask' : perm, login: toLogin(login) });
      onAdded(s);
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  };
  const canConnect = pick && (pick !== 'manual' || (manual.host.trim() && manual.user.trim() && !missingPassword(login)));

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="dialog add-server" role="dialog" aria-modal="true" aria-labelledby="add-server-title">
        <div className="dialog-head">
          <div className="dialog-icon tool"><ServerIcon size={18} /></div>
          <div>
            <div className="dialog-title" id="add-server-title">添加服务器</div>
            <div className="steps small"><span className="on">① 选服务器</span><span>›</span><span className={scan ? 'on' : ''}>② 核对身份</span><span>›</span><span className={scan ? 'on' : ''}>③ 定权限</span></div>
          </div>
        </div>

        {!scan && (
          <>
            {hosts === null ? <div className="muted">正在读电脑的 SSH 配置…</div> : (
              <div className="pick-list" role="radiogroup">
                {hosts.length > 0 && <div className="muted small">从你电脑的 SSH 配置里找到 {hosts.length} 台：</div>}
                {hosts.map((h) => (
                  <label key={h.alias} className={`pick ${pick === h.alias ? 'on' : ''}`}>
                    <input type="radio" name="host" checked={pick === h.alias} onChange={() => setPick(h.alias!)} />
                    <b>{h.alias}</b><span className="mono muted">{address(h)}</span>
                  </label>
                ))}
                <label className={`pick ${pick === 'manual' ? 'on' : ''}`}>
                  <input type="radio" name="host" checked={pick === 'manual'} onChange={() => setPick('manual')} />
                  <b>手动填地址</b>
                </label>
              </div>
            )}
            {pick === 'manual' && (
              <div className="manual-grid">
                <label className="field"><span>地址</span><input autoFocus className="mono" placeholder="203.0.113.10 或 example.com" value={manual.host} onChange={(e) => setManual({ ...manual, host: e.target.value })} /></label>
                <label className="field"><span>端口</span><input className="mono" inputMode="numeric" value={manual.port} onChange={(e) => setManual({ ...manual, port: e.target.value.replace(/\D/g, '') })} /></label>
                <label className="field"><span>用户名</span><input className="mono" value={manual.user} onChange={(e) => setManual({ ...manual, user: e.target.value })} /></label>
              </div>
            )}
            {pick === 'manual' && <LoginFields value={login} onChange={setLogin} />}
            <div className="muted small">Kaze 不读你的私钥文件，只把位置交给 ssh。密码、密钥的密码加密存在系统钥匙串保护的地方，不会发给 AI。</div>
          </>
        )}

        {scan && (
          <>
            <FingerprintCheck scan={scan} />
            <label className="field"><span>名字</span><input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} /></label>
            <div className="field">
              <span>用途</span>
              <div className="seg-ctl">
                {(['prod', 'test'] as ServerEnv[]).map((e) => <button key={e} className={env === e ? 'on' : ''} onClick={() => { setEnv(e); if (e === 'prod' && perm === 'auto') setPerm('read'); }}>{ENV[e].label}（{ENV[e].hint}）</button>)}
              </div>
            </div>
            <div className="field">
              <span>权限</span>
              <PermSeg env={env} perm={perm} onChange={setPerm} />
              <div className="muted small">{PERM[perm].hint}{env === 'prod' ? '。生产服务器没有「替我审批」，也没有「完全放行」' : ''}</div>
            </div>
            {scan.target.alias && <LoginFields value={login} onChange={setLogin} />}
          </>
        )}

        {error && <div className="error">{error}</div>}
        <div className="dialog-foot">
          <span className="muted small">{busy ?? (scan ? `${address(scan.target)} · ${scan.keyType}` : '')}</span>
          <div className="dialog-actions">
            <button className="btn-outline" disabled={!!busy} onClick={scan ? () => { setScan(null); setError(null); } : onClose}>{scan ? '对不上，返回' : '取消'}</button>
            {scan
              ? <button className="btn-primary" disabled={!!busy || !name.trim() || missingPassword(login)} onClick={() => void add()}>对得上，添加</button>
              : <button className="btn-primary" disabled={!!busy || !canConnect} onClick={() => void connect()}>连接</button>}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 编辑服务器 ----------

/**
 * 改名字、地址、用户名、登录方式。换了地址或端口（或者点了「重新核对」）先取指纹给用户核对；
 * 换了连接方式的，Core 先试着登录，登录不上什么都不改
 */
export function EditServerDialog({ server, onClose, onSaved }: { server: Server; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(server.name);
  const [conn, setConn] = useState<Manual>({ host: server.host, user: server.user, port: String(server.port) });
  const savedKind = server.hasPassword ? 'password' : 'key';
  const [login, setLogin] = useState<LoginDraft>({ ...NEW_LOGIN, kind: savedKind, keyFile: server.keyFile ?? '' });
  const [scan, setScan] = useState<ServerScan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const manual = !server.alias;
  const port = Number(conn.port) || 22;
  const moved = manual && (conn.host.trim() !== server.host || port !== server.port);
  const userChanged = manual && conn.user.trim() !== server.user;
  const loginChanged = login.kind !== savedKind || (login.kind === 'key' ? login.keyFile.trim() !== (server.keyFile ?? '') || !!login.keyPass : !!login.password);

  /** 取指纹给用户核对（换了地址、端口，或者服务器重装过） */
  const rescan = async () => {
    setError(null);
    setBusy('正在连接，取服务器的身份指纹…');
    try {
      setScan(server.alias ? await api.scanServer({ alias: server.alias }) : await api.scanServer({ host: conn.host.trim(), user: conn.user.trim(), port }));
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  };
  const save = async () => {
    if (moved && !scan) return void rescan();
    setError(null);
    setBusy(scan || userChanged || loginChanged ? '正在登录试一下…' : '正在保存…');
    try {
      await api.updateServer(server.id, {
        ...(name.trim() !== server.name ? { name: name.trim() } : {}),
        ...(scan ? { scanId: scan.scanId } : userChanged ? { user: conn.user.trim() } : {}),
        ...(loginChanged ? { login: toLogin(login) } : {}),
      });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  };
  const canSave = name.trim() && (!manual || (conn.host.trim() && conn.user.trim())) && !missingPassword(login, server);

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="dialog add-server" role="dialog" aria-modal="true" aria-labelledby="edit-server-title">
        <div className="dialog-head">
          <div className="dialog-icon tool"><ServerIcon size={18} /></div>
          <div>
            <div className="dialog-title" id="edit-server-title">编辑服务器</div>
            <div className="muted small">{scan ? '地址变了，先核对身份再保存' : '改了地址或登录方式的，保存时会先登录试一下，登录不上就不改'}</div>
          </div>
        </div>

        {!scan && (
          <>
            <label className="field"><span>名字</span><input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} /></label>
            {manual ? (
              <div className="manual-grid">
                <label className="field"><span>地址</span><input className="mono" value={conn.host} onChange={(e) => setConn({ ...conn, host: e.target.value })} /></label>
                <label className="field"><span>端口</span><input className="mono" inputMode="numeric" value={conn.port} onChange={(e) => setConn({ ...conn, port: e.target.value.replace(/\D/g, '') })} /></label>
                <label className="field"><span>用户名</span><input className="mono" value={conn.user} onChange={(e) => setConn({ ...conn, user: e.target.value })} /></label>
              </div>
            ) : (
              <div className="field">
                <span>地址</span>
                <div className="muted small">来自电脑的 SSH 配置「<span className="mono">{server.alias}</span>」：<span className="mono">{address(server)}</span>。地址、端口、用户名、跳板机都在 SSH 配置（~/.ssh/config）里改。</div>
              </div>
            )}
            <LoginFields value={login} onChange={setLogin} saved={server} />
            <div className="field">
              <span>身份指纹</span>
              <div className="fp-row">
                <span className="mono small">{server.fingerprint}</span>
                {!moved && <button className="link" disabled={!!busy} onClick={() => void rescan()}>重新核对</button>}
              </div>
              <div className="muted small">{moved ? '换了地址或端口，保存时要重新核对。' : '服务器重装过、Kaze 提示指纹变了，点「重新核对」。'}</div>
            </div>
          </>
        )}

        {scan && <FingerprintCheck scan={scan} current={server.fingerprint} />}

        {error && <div className="error">{error}</div>}
        <div className="dialog-foot">
          <span className="muted small">{busy ?? (scan ? `${address(scan.target)} · ${scan.keyType}` : '')}</span>
          <div className="dialog-actions">
            <button className="btn-outline" disabled={!!busy} onClick={scan ? () => { setScan(null); setError(null); } : onClose}>{scan ? '对不上，返回' : '取消'}</button>
            <button className="btn-primary" disabled={!!busy || !canSave} onClick={() => void save()}>{scan ? '对得上，保存' : moved ? '下一步' : '保存'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 操作记录 ----------

const STATUS: Record<string, string> = { done: '完成', failed: '失败', blocked: '拦下', denied: '没同意', stopped: '已停止', timeout: '超时' };
const when = (t: number) => new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function ServerLogDialog({ server, onClose, onOpenSession }: { server: Server; onClose: () => void; onOpenSession: (id: string) => void }) {
  const [rows, setRows] = useState<ServerLog[] | null>(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [output, setOutput] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.serverLog(server.id).then((r) => { setRows(r); setMore(r.length >= 100); }).catch((e: Error) => setError(e.message));
  }, [server.id]);
  const toggle = (r: ServerLog) => {
    setOpen(open === r.id ? null : r.id);
    if (output[r.id] === undefined) void api.serverLogOutput(r.id).then((o) => setOutput((m) => ({ ...m, [r.id]: o.output }))).catch(() => {});
  };
  const older = async () => {
    const last = rows?.at(-1);
    if (!last) return;
    const r = await api.serverLog(server.id, last.id);
    setRows((x) => [...(x ?? []), ...r]);
    setMore(r.length >= 100);
  };
  const who = (a: string, status: string) => (status === 'blocked' || status === 'denied' ? 'no' : a.startsWith('你') ? 'you' : a.startsWith('替你') ? 'auto' : '');
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog server-log" role="dialog" aria-modal="true" aria-labelledby="server-log-title">
        <div className="dialog-head">
          <div className="dialog-icon tool"><ServerIcon size={18} /></div>
          <div>
            <div className="dialog-title" id="server-log-title">{server.name} 的操作记录 <EnvBadge env={server.env} /></div>
            <div className="muted small">Kaze 在这台服务器上做过的每一步，被拦下的也记着。点一行看完整输出</div>
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        {rows && !rows.length && <div className="muted">还没有操作过这台服务器。</div>}
        {!!rows?.length && (
          <div className="log-table">
            {rows.map((r) => (
              <div key={r.id} className={`log-row ${open === r.id ? 'open' : ''}`}>
                <button className="log-head" aria-expanded={open === r.id} onClick={() => toggle(r)}>
                  <span className="log-time">{when(r.createdAt)}</span>
                  <code className="log-cmd">{r.command.split('\n')[0]}</code>
                  <span className={`log-status ${r.status}`}>{STATUS[r.status] ?? r.status}{r.status === 'failed' && r.exitCode != null ? ` ${r.exitCode}` : ''}</span>
                  <span className={`log-who ${who(r.approved, r.status)}`}>{r.approved}</span>
                </button>
                {open === r.id && (
                  <div className="log-body">
                    {r.sessionId && <div className="small muted">来自对话 <button className="link" onClick={() => onOpenSession(r.sessionId!)}>{r.sessionTitle ?? '（已删除）'}</button>{r.durationMs != null ? ` · 用时 ${(r.durationMs / 1000).toFixed(1)} 秒` : ''}</div>}
                    <pre className="cmd-input">{r.command}</pre>
                    <pre className="cmd-out"><Masked text={output[r.id] ?? '加载中…'} />{output[r.id] === '' && <span className="muted">{r.command.startsWith('读文件') ? '（读到的文件内容不留记录）' : '（没有输出）'}</span>}</pre>
                  </div>
                )}
              </div>
            ))}
            {more && <button className="link log-more" onClick={() => void older()}>更早的记录</button>}
          </div>
        )}
        <div className="dialog-foot">
          <span className="muted small">记录只存在你自己的电脑上，输出里的密码已经打码</span>
          <div className="dialog-actions"><button className="btn-primary" onClick={onClose}>完成</button></div>
        </div>
      </div>
    </div>
  );
}

/** 输出里打了码的地方高亮一下 */
export function Masked({ text }: { text: string }) {
  const parts = text.split(/(••••••（已打码）)/);
  return <>{parts.map((p, i) => (i % 2 ? <span key={i} className="masked" title="像密码或密钥的内容，已经打码，没给 AI 看">{p}</span> : p))}</>;
}

// ---------- 对话里：权限选择、服务器标签 ----------

export function ServerPermPicker({ server, disabled, onChange }: { server: Extract<SessionServer, { name: string }>; disabled?: boolean; onChange: (p: ServerPerm) => void }) {
  return <PermPicker name={server.name} env={server.env} perm={server.perm} base={server.serverPerm} disabled={disabled} onChange={onChange}
    scope="服务器"
    words={{ base: '服务器默认', prodOff: '生产服务器没有这一档', foot: '只对这个对话生效；服务器的默认权限在「服务器」页改' }} />;
}

/** 输入框下面的权限选择（服务器、数据库共用）：base 是服务器 / 数据库本身的设置，hints 是每一档的说明 */
export function PermPicker({ name, env, perm, base, disabled, onChange, hints = PERM, words, scope }: {
  name: string; env: ServerEnv; perm: ServerPerm; base: ServerPerm; disabled?: boolean; onChange: (p: ServerPerm) => void;
  hints?: Record<ServerPerm, { label: string; hint: string }>; words: { base: string; prodOff: string; foot: string };
  scope?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div className="ap" ref={ref}>
      <button className={`ap-pill srv-${perm}`} disabled={disabled} title={`在 ${name} 上：${hints[perm].label}`} onClick={() => setOpen(!open)}>
        <PermIcon perm={perm} />
        <span>{scope && `${scope} · `}{hints[perm].label}</span>
        <svg className="mp-caret" width="10" height="10" viewBox="0 0 10 10"><path d="M2 6.5 5 3.5 8 6.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <div className="ap-pop" role="dialog" aria-label="权限">
          <div className="mp-section">在 {name} 上 · Kaze 能做什么</div>
          {PERMS.map((p) => {
            const off = p === 'auto' && env === 'prod';
            return (
              <button key={p} className={`ap-item srv-${p} ${p === perm ? 'on' : ''}`} disabled={off} onClick={() => { onChange(p); setOpen(false); }}>
                <span className="ap-icon"><PermIcon perm={p} /></span>
                <span className="ap-text">
                  <span className="ap-name">{hints[p].label}{p === base && <span className="ap-tag">{words.base}</span>}</span>
                  <span className="ap-hint">{off ? words.prodOff : hints[p].hint}</span>
                </span>
                {p === perm && <svg className="mp-check" viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
              </button>
            );
          })}
          <div className="ap-foot muted small">{words.foot}</div>
        </div>
      )}
    </div>
  );
}

// ---------- 确认弹窗 ----------

type ServerReq = Extract<ApprovalEvent, { kind: 'server_command' | 'server_file' }>;

/**
 * 服务器上的操作：命令（做什么、影响什么、能不能撤销、为什么）或改文件（改了哪几行、备份、检查）。
 * 红线要一字不差地输入服务器名，「执行」才会亮。
 */
export function ServerApproval({ req, who = 'Kaze', error, onAnswer }: {
  req: ServerReq; who?: string; error?: string | null;
  onAnswer: (approve: boolean, remember: boolean, confirm?: string) => void;
}) {
  const [remember, setRemember] = useState(false);
  const [typed, setTyped] = useState('');
  const red = !!req.redline;
  const ok = !red || typed.trim() === req.serverName;
  const compound = req.kind === 'server_command' && /[;&|<>`$\n\r]/.test(req.command);
  const upload = req.kind === 'server_file' ? req.upload : undefined;
  return (
    <div className="overlay">
      <div className={`dialog server-approval ${red ? 'red' : ''}`} role="dialog" aria-modal="true" aria-labelledby="srv-approval-title">
        <div className="dialog-head">
          <div className={`dialog-icon ${red ? 'red-icon' : 'cmd-icon'}`}>
            {req.kind === 'server_command'
              ? <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 4.5 3.5 3.5L3 11.5M8.5 12h4.5" /></svg>
              : upload
              ? <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M8 10.5V2.5M4.75 5.5 8 2.25l3.25 3.25" /><path d="M2.75 10v2.25c0 .83.67 1.5 1.5 1.5h7.5c.83 0 1.5-.67 1.5-1.5V10" /></svg>
              : <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>}
          </div>
          <div>
            <div className="dialog-title" id="srv-approval-title">
              {red ? '这是一条红线操作' : req.kind === 'server_command' ? `${who} 想在服务器上执行一条命令` : upload ? (req.isNew ? `${who} 想把电脑上的一个文件传到服务器上` : `${who} 想用电脑上的文件换掉服务器上的一个文件`) : req.isNew ? `${who} 想在服务器上新建一个文件` : `${who} 想改服务器上的一个文件`}
            </div>
            <div className="muted small"><ServerIcon size={12} /> 在 <b>{req.serverName}</b> 上 <EnvBadge env={req.env} /></div>
          </div>
        </div>
        {red && (
          <div className="approval-why danger-why">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M8 1.75 14.5 13.5h-13Z" /><path d="M8 6.5v3M8 11.6v.05" /></svg>
            <span>{req.redline}{req.env === 'prod' ? '，而且这是生产服务器' : ''}</span>
          </div>
        )}
        {req.kind === 'server_command' && !red && req.why && (
          <div className="approval-why">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M8 1.75 13 3.6v4.1c0 3.1-2.1 5.6-5 6.55-2.9-.95-5-3.45-5-6.55V3.6Z" /><path d="M8 5.5v3M8 10.75v.05" /></svg>
            <span>这条要你确认：{req.why}</span>
          </div>
        )}
        {req.kind === 'server_command' ? (
          <>
            <pre className="args cmd-preview"><span className="cmd-prompt">$ </span>{req.command}</pre>
            <dl className="facts">
              <dt>做什么</dt><dd>{req.effect || <span className="muted">{who} 没有说明</span>}</dd>
              <dt>会影响什么</dt><dd>{req.impact || <span className="muted">{who} 没有说明</span>}</dd>
              <dt>能不能撤销</dt><dd>{req.undo || <span className="muted">{who} 没有说明，当成不能撤销</span>}</dd>
              <dt>为什么</dt><dd>{req.reason || <span className="muted">没有说明</span>}</dd>
            </dl>
            <div className="muted small">上面的说明是 {who} 自己写的，以命令本身为准。</div>
          </>
        ) : upload ? (
          <>
            <dl className="facts">
              <dt>电脑上的文件</dt><dd className="mono">{upload.from}<span className="muted">（{formatBytes(upload.size)}）</span></dd>
              <dt>传到服务器上</dt><dd className="mono">{req.path}</dd>
              <dt>为什么</dt><dd>{req.reason || <span className="muted">没有说明</span>}</dd>
            </dl>
            <div className="muted small">
              {upload.replaces != null ? `服务器上已经有这个文件（${formatBytes(upload.replaces)}），会先备份到 ~/.kaze-backup/ 再换掉。` : '服务器上还没有这个文件。'}
              {upload.sudo ? '这个位置只有管理员能写，会用 sudo。' : ''}
              传完会核对和电脑上的一模一样才放上去；中途停止或出错，服务器上什么都不留。
            </div>
          </>
        ) : (
          <>
            {req.reason && <p className="approval-reason">{req.reason}</p>}
            <div className="muted small mono">{req.path}</div>
            <Diff text={req.diff} />
            <div className="muted small">
              {req.isNew ? '这是新文件。' : '改之前会先在服务器上备份到 ~/.kaze-backup/。'}
              {req.check ? <>改完自动执行 <code>{req.check}</code> 检查，不通过就自动改回去。</> : ''}
              允许后也能在对话里撤销。
            </div>
          </>
        )}
        {red ? (
          <label className="field">
            <span>确定要{req.kind === 'server_command' ? '执行' : upload ? '传' : '改'}，请输入服务器名 <code>{req.serverName}</code></span>
            <input autoFocus className="mono" autoComplete="off" spellCheck={false} placeholder={req.serverName} value={typed} onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && ok) onAnswer(true, false, typed); }} />
          </label>
        ) : req.kind === 'server_command' && !compound ? (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内「{req.prefix}」开头的命令都不再询问
          </label>
        ) : req.kind === 'server_command' ? <div className="muted small">这条命令连着好几步，每次都会问你</div> : null}
        {error && <div className="error">{error}</div>}
        <div className="dialog-foot">
          <span className="muted small">{req.kind === 'server_command' ? '命令的效果没法在 Kaze 里撤销，看清楚再允许' : ''}</span>
          <div className="dialog-actions">
            <button className="btn-outline" autoFocus={!red} onClick={() => onAnswer(false, false)}>{red ? '让 Kaze 换个办法' : req.kind === 'server_command' ? '不要执行' : upload ? '不要传' : '不要改'}</button>
            <button className={red ? 'btn-danger' : 'btn-primary'} disabled={!ok} onClick={() => onAnswer(true, remember, red ? typed : undefined)}>{req.kind === 'server_command' ? '执行' : upload ? '开始上传' : '允许修改'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
