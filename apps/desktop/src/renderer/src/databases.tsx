import { useCallback, useEffect, useState } from 'react';
import type { KafkaSasl } from '@kaze/core';
import { CopyButton, RenameInput } from './bits.tsx';
import { api, type Activity, type ApprovalEvent, type Database, type DbKind, type DbLog, type DbTargetInput, type Server, type ServerEnv, type ServerPerm, type SessionDatabase } from './api.ts';
import { ENV, EnvBadge, Masked, PermPicker, PermSeg, ServerIcon, address } from './servers.tsx';

// 数据库：「服务器」页的「数据库」一栏（添加、编辑、用途和权限、操作记录）、连着数据库的对话里的权限选择、对话里执行过的 SQL、改数据之前的确认弹窗。

export const DB_KIND: Record<DbKind, { label: string; port: number }> = {
  mysql: { label: 'MySQL', port: 3306 },
  postgres: { label: 'PostgreSQL', port: 5432 },
  redis: { label: 'Redis', port: 6379 },
  kafka: { label: 'Kafka', port: 9092 },
};

export const DB_PERM: Record<ServerPerm, { label: string; hint: string }> = {
  read: { label: '只看', hint: '只能查。会改数据的 SQL 直接拦下，不会发到数据库上' },
  ask: { label: '每步问我', hint: '查询直接执行；改数据之前先试跑，告诉你会改几行、改到的是哪几行，你同意了才执行' },
  auto: { label: '替我审批', hint: '不是红线的改动 Kaze 替你批准；红线照样要你输入数据库名。只有测试库能选' },
};

const isService = (kind: DbKind) => kind === 'redis' || kind === 'kafka';
const servicePermissions: typeof DB_PERM = {
  read: { label: '只看', hint: '允许查询，写操作会被拦截' },
  ask: { label: '写入需确认', hint: '写入前会显示操作内容，确认后执行' },
  auto: { label: '替我审批', hint: '普通写操作自动执行，删除 Kafka 主题仍需确认。仅测试环境可选' },
};
const permissions = (kind: DbKind) => isService(kind) ? servicePermissions : DB_PERM;

export const dbAddress = (d: { user: string; host: string; port: number; database: string | null }) => `${d.user ? `${d.user}@` : ''}${d.host}:${d.port}${d.database ? `/${d.database}` : ''}`;

export function DbIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <ellipse cx="8" cy="3.6" rx="5.5" ry="1.85" /><path d="M2.5 3.6v8.8c0 1 2.46 1.85 5.5 1.85s5.5-.83 5.5-1.85V3.6" /><path d="M2.5 8c0 1 2.46 1.85 5.5 1.85S13.5 9 13.5 8" />
    </svg>
  );
}

// ---------- 「数据库」一栏 ----------

export function DatabasesPane({ servers, onAddServer, onNewChat, onChanged, onOpenSession }: {
  servers: Server[]; onAddServer: () => void; onNewChat: (dbId: string) => void; onChanged: () => void; onOpenSession: (id: string) => void;
}) {
  const [list, setList] = useState<Database[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Database | 'new' | null>(null);
  const [logOf, setLogOf] = useState<Database | null>(null);
  const [testing, setTesting] = useState<Record<string, string>>({});
  const [renaming, setRenaming] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setList(await api.databases());
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [onChanged]);
  useEffect(() => { void reload(); }, [reload]);

  const update = async (d: Database, patch: { env?: ServerEnv; perm?: ServerPerm; name?: string }) => {
    setError(null);
    setList((l) => l?.map((x) => (x.id === d.id ? { ...x, ...patch, perm: (patch.env ?? x.env) === 'prod' && (patch.perm ?? x.perm) === 'auto' ? 'ask' : patch.perm ?? x.perm } : x)) ?? l);
    try {
      await api.updateDatabase(d.id, patch);
    } catch (e) {
      setError((e as Error).message);
    }
    void reload();
  };
  const remove = async (d: Database) => {
    if (!confirm(`删除 Kaze 中的连接「${d.name}」及其操作记录？`)) return;
    try {
      await api.deleteDatabase(d.id);
    } catch (e) {
      setError((e as Error).message);
    }
    void reload();
  };
  const test = async (d: Database) => {
    setTesting((t) => ({ ...t, [d.id]: '正在连接…' }));
    try {
      const r = await api.testSavedDatabase(d.id);
      setTesting((t) => ({ ...t, [d.id]: r.ok ? '连接正常' : r.error ?? '连不上' }));
      if (r.ok) void reload();
    } catch (e) {
      setTesting((t) => ({ ...t, [d.id]: (e as Error).message }));
    }
  };

  return (
    <>
      <div className="page-title-row">
        <div>
          <p className="muted">连接 MySQL、PostgreSQL、Redis 或 Kafka。可开启专用会话，也可在对话中用 @ 选中已保存的连接。</p>
        </div>
        <button className="btn-primary" onClick={() => setEditing('new')}>＋ 添加连接</button>
      </div>
      {error && <p className="error">{error}</p>}
      {list && !list.length && (
        <div className="box servers-empty">
          <DbIcon size={28} />
          <div>
            <b>还没有连接</b>
            <p className="muted small">选择连接类型并填写地址与凭据，也可以粘贴连接地址。</p>
          </div>
          <button className="btn-outline" onClick={() => setEditing('new')}>添加第一个</button>
        </div>
      )}
      {!!list?.length && (
        <div className="box server-list">
          {list.map((d) => (
            <div key={d.id} className="server-row">
              <div className="server-main">
                <div className="server-name">
                  <DbIcon />
                  {renaming === d.id
                    ? <RenameInput value={d.name} className="server-rename" onDone={(t) => { setRenaming(null); if (t && t !== d.name) void update(d, { name: t }); }} />
                    : <button className="link-plain" title="点一下改名" onClick={() => setRenaming(d.id)}>{d.name}</button>}
                  <EnvBadge env={d.env} />
                  <span className="db-kind muted small">{DB_KIND[d.kind].label}{d.version ? ` ${d.version}` : ''}</span>
                </div>
                <div className="server-addr mono">{dbAddress(d)}{d.hasPassword ? '' : ' · 没有密码'}{d.tls ? ' · 加密连接' : ''}</div>
                {d.via && (
                  <div className={`db-via small ${d.viaName ? 'muted' : 'error'}`}>
                    <ServerIcon size={12} /> {d.viaName ? `经过服务器「${d.viaName}」连` : '经过的服务器已经删掉了，点「编辑」换一台或者改成直接连'}
                  </div>
                )}
                {testing[d.id] && <div className={`small ${testing[d.id] === '连接正常' ? 'ok-text' : testing[d.id] === '正在连接…' ? 'muted' : 'error'}`}>{testing[d.id]}</div>}
              </div>
              <div className="server-ctl">
                <div className="server-ctl-row">
                  <span className="muted small">用途</span>
                  <div className="seg-ctl small">
                    {(['prod', 'test'] as ServerEnv[]).map((e) => <button key={e} className={d.env === e ? 'on' : ''} title={ENV[e].hint} onClick={() => void update(d, { env: e })}>{ENV[e].label}</button>)}
                  </div>
                </div>
                <div className="server-ctl-row">
                  <span className="muted small">权限</span>
                  <PermSeg small env={d.env} perm={d.perm} hints={permissions(d.kind)} onChange={(p) => void update(d, { perm: p })} />
                </div>
              </div>
              <div className="server-perm-hint muted small">{permissions(d.kind)[d.perm].hint}</div>
              <div className="server-actions">
                <button className="chip-btn" onClick={() => onNewChat(d.id)}>开一个对话</button>
                <button className="link" onClick={() => setEditing(d)}>编辑</button>
                <button className="link" onClick={() => setLogOf(d)}>操作记录</button>
                <button className="link" onClick={() => void test(d)}>测试连接</button>
                <button className="link danger" onClick={() => void remove(d)}>删除</button>
              </div>
            </div>
          ))}
        </div>
      )}
      <h2>连接权限和记录</h2>
      <div className="box rules">
        <div className="rule"><b>SQL</b><span>查询在只读事务里执行，修改数据前先试跑。删表、无条件更新或删除等高风险操作需要输入连接名确认。</span></div>
        <div className="rule"><b>Redis 和 Kafka</b><span>按连接权限执行写入。删除 Kafka 主题需要输入连接名确认。</span></div>
        <div className="rule"><b>密码和记录</b><span>连接密码在本机加密保存。每条操作、结果和审批都可以在对应连接的操作记录里查看。</span></div>
      </div>
      {editing && (
        <DatabaseDialog db={editing === 'new' ? null : editing} servers={servers} onAddServer={onAddServer} onClose={() => setEditing(null)}
          onSaved={() => { if (editing !== 'new') setTesting((t) => ({ ...t, [editing.id]: '' })); setEditing(null); void reload(); }} />
      )}
      {logOf && <DbLogDialog db={logOf} onClose={() => setLogOf(null)} onOpenSession={(id) => { setLogOf(null); onOpenSession(id); }} />}
    </>
  );
}

// ---------- 添加、编辑 ----------

type Draft = { kind: DbKind; host: string; port: string; user: string; password: string; clearPassword?: boolean; database: string; via: string; tls: boolean; sasl: KafkaSasl | '' };
const defaultUsers: Record<DbKind, string> = { mysql: 'root', postgres: 'postgres', redis: '', kafka: '' };
const saslLabels: Record<KafkaSasl, string> = { plain: 'PLAIN', 'scram-sha-256': 'SCRAM-SHA-256', 'scram-sha-512': 'SCRAM-SHA-512' };

/** 粘贴的连接地址：mysql://用户:密码@地址:端口/库、postgres://…、jdbc:mysql://… */
export function parseDbUrl(text: string): Partial<Draft> | null {
  const t = text.trim().replace(/^jdbc:/i, '');
  if (!/^[a-z+]+:\/\//i.test(t)) return null;
  try {
    const u = new URL(t);
    const p = u.protocol.replace(/:$/, '').toLowerCase();
    const kind: DbKind | null = /^(mysql|mariadb)/.test(p) ? 'mysql' : /^postgres/.test(p) ? 'postgres' : /^rediss?$/.test(p) ? 'redis' : p === 'kafka' ? 'kafka' : null;
    if (!kind) return null;
    return {
      kind, host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || String(DB_KIND[kind].port),
      ...(kind === 'redis' ? { tls: p === 'rediss', user: '' } : kind === 'kafka' && u.username ? { sasl: 'plain' as const } : {}),
      ...(u.username ? { user: decodeURIComponent(u.username) } : {}), ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
      database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    };
  } catch {
    return null;
  }
}

/** 添加（db 是 null）或编辑数据库；onSaved 带回存好的数据库 */
export function DatabaseDialog({ db, servers, onClose, onSaved, onAddServer }: { db: Database | null; servers: Server[]; onClose: () => void; onSaved: (d: { id: string }) => void; onAddServer: () => void }) {
  const [d, setD] = useState<Draft>(db
    ? { kind: db.kind, host: db.host, port: String(db.port), user: db.user, password: '', database: db.database ?? '', via: db.via ?? '', tls: !!db.tls, sasl: db.sasl ?? '' }
    : { kind: 'mysql', host: '127.0.0.1', port: '3306', user: 'root', password: '', database: '', via: '', tls: false, sasl: '' });
  const [url, setUrl] = useState('');
  const [name, setName] = useState(db?.name ?? '');
  const [env, setEnv] = useState<ServerEnv>(db?.env ?? 'prod');
  const [perm, setPerm] = useState<ServerPerm>(db?.perm ?? 'read');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const set = (p: Partial<Draft>) => { setD((x) => ({ ...x, ...p })); setOk(null); };
  const setKind = (kind: DbKind) => {
    if (kind === d.kind) return;
    set({ kind, port: String(DB_KIND[kind].port), user: defaultUsers[kind], password: '', database: '', via: kind === 'kafka' ? '' : d.via, tls: false, sasl: '' });
  };
  const paste = (text: string) => {
    setUrl(text);
    const p = parseDbUrl(text);
    if (p) {
      set({ user: defaultUsers[p.kind ?? d.kind], password: '', via: '', tls: false, sasl: '', ...p });
      if (!name.trim() && p.database) setName(p.database);
    }
  };
  const target = (): DbTargetInput => ({
    kind: d.kind, host: d.host.trim(), port: d.port.trim() || DB_KIND[d.kind].port, user: d.user.trim(),
    database: d.kind === 'kafka' ? null : d.database.trim() || null, via: d.kind === 'kafka' ? null : d.via || null,
    ...(isService(d.kind) ? { tls: d.tls } : {}), ...(d.kind === 'kafka' ? { sasl: d.sasl || null } : {}),
  });
  const changed = !db || d.kind !== db.kind || d.host.trim() !== db.host || Number(d.port) !== db.port || d.user.trim() !== db.user || (d.database.trim() || null) !== db.database ||
    (d.via || null) !== db.via || (isService(d.kind) && d.tls !== !!db.tls) || (d.sasl || null) !== (db.sasl ?? null);
  const via = servers.find((s) => s.id === d.via);
  const password = d.clearPassword || (db?.sasl && !d.sasl) ? '' : d.password || undefined;

  const test = async () => {
    setError(null);
    setOk(null);
    setBusy('正在连接…');
    try {
      const r = await api.testDatabase({ ...target(), password, ...(db ? { id: db.id } : {}) });
      if (r.ok) setOk(`连接正常 · ${DB_KIND[d.kind].label} ${r.version ?? ''}${r.tls ? ' · 加密连接' : ''}`);
      else setError(r.error ?? '连不上');
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  };
  const save = async () => {
    setError(null);
    setBusy(changed || password !== undefined ? '正在连接试一下…' : '正在保存…');
    try {
      const n = name.trim() || d.database.trim() || d.host.trim();
      const p = env === 'prod' && perm === 'auto' ? 'ask' : perm;
      onSaved(db
        ? await api.updateDatabase(db.id, { ...(n !== db.name ? { name: n } : {}), env, perm: p, ...(changed ? { target: target() } : {}), password })
        : await api.addDatabase({ ...target(), name: n, env, perm: p, password }));
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  };
  const canSave = d.host.trim() && (isService(d.kind) && !d.sasl || d.user.trim());

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="dialog add-server add-db" role="dialog" aria-modal="true" aria-labelledby="db-dialog-title">
        <div className="dialog-head">
          <div className="dialog-icon tool"><DbIcon size={18} /></div>
          <div>
            <div className="dialog-title" id="db-dialog-title">{db ? `编辑 ${DB_KIND[db.kind].label} 连接` : '添加连接'}</div>
            <div className="muted small">{db ? '改了地址、账号或密码的，保存时会先连一下，连不上就不改' : '添加时会先连一下，连得上才加'}</div>
          </div>
        </div>

        <div className="field">
          <span>种类</span>
          <div className="seg-ctl" role="radiogroup" aria-label="种类">
            {(Object.keys(DB_KIND) as DbKind[]).map((k) => <button key={k} role="radio" aria-checked={d.kind === k} disabled={!!db} className={d.kind === k ? 'on' : ''} onClick={() => setKind(k)}>{DB_KIND[k].label}</button>)}
          </div>
          {d.kind === 'mysql' && <div className="muted small">MariaDB、TiDB 这类兼容 MySQL 的选 MySQL</div>}
        </div>
        {!db && (
          <label className="field">
            <span>粘贴连接地址 <span className="muted small">可以不填，粘贴了会自动填好下面</span></span>
            <input className="mono" spellCheck={false} placeholder={`${d.kind}://127.0.0.1:${DB_KIND[d.kind].port}`} value={url} onChange={(e) => paste(e.target.value)} />
            {url.trim() && !parseDbUrl(url) && <div className="muted small">认不出这条地址，在下面手动填</div>}
          </label>
        )}
        {d.kind !== 'kafka' && <div className="field">
          <span>怎么连</span>
          <select aria-label="怎么连" value={d.via} onChange={(e) => set({ via: e.target.value })}>
            <option value="">直接连接</option>
            {servers.map((s) => <option key={s.id} value={s.id}>经过服务器「{s.name}」（{address(s)}）</option>)}
            {d.via && !via && <option value={d.via}>（经过的服务器已经删掉了）</option>}
          </select>
          <div className="muted small">
            {d.via ? <>填写从服务器「{via?.name ?? '?'}」访问的地址。服务和 SSH 在同一台机器上时，通常填 127.0.0.1。</>
              : servers.length ? '服务只在内网可达时，可以选一台服务器转发。'
              : <>服务只在内网可达时，可以先<button className="link" onClick={onAddServer}>添加一台服务器</button>，再通过它连接。</>}
          </div>
        </div>}
        <div className="manual-grid">
          <label className="field"><span>{d.kind === 'kafka' ? 'Bootstrap Broker' : '地址'}</span><input className="mono" spellCheck={false} placeholder="127.0.0.1 或 db.example.com" value={d.host} onChange={(e) => set({ host: e.target.value })} /></label>
          <label className="field"><span>端口</span><input className="mono" inputMode="numeric" value={d.port} onChange={(e) => set({ port: e.target.value.replace(/\D/g, '') })} /></label>
          {d.kind !== 'kafka' && <label className="field"><span>{d.kind === 'redis' ? '库编号' : '库名'}</span><input className="mono" spellCheck={false} placeholder={d.kind === 'redis' ? '0' : d.kind === 'postgres' ? 'postgres' : '可以不填'} value={d.database} onChange={(e) => set({ database: e.target.value })} /></label>}
        </div>
        {d.kind === 'kafka' && <label className="field"><span>SASL 认证</span><select value={d.sasl} onChange={(e) => set({ sasl: e.target.value as Draft['sasl'], ...(!e.target.value ? { user: '', password: '' } : {}) })}>
          <option value="">无</option>
          {Object.entries(saslLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>}
        {isService(d.kind) && <label className="check"><input type="checkbox" checked={d.tls} onChange={(e) => set({ tls: e.target.checked })} />启用 TLS</label>}
        {(d.kind !== 'kafka' || d.sasl) && <div className="manual-grid db-login">
          <label className="field"><span>用户名</span><input className="mono" spellCheck={false} autoComplete="off" value={d.user} onChange={(e) => set({ user: e.target.value })} /></label>
          <label className="field"><span>密码</span><input type="password" autoComplete="off" placeholder={db?.hasPassword ? '已保存，不改就留空' : '没有密码就留空'} value={d.password} disabled={d.clearPassword} onChange={(e) => set({ password: e.target.value })} /></label>
        </div>}
        {d.kind === 'redis' && db?.hasPassword && <label className="check"><input type="checkbox" checked={!!d.clearPassword} onChange={(e) => set({ clearPassword: e.target.checked, password: '' })} />清除已保存的密码</label>}
        {d.kind === 'kafka' && <div className="muted small">本机需要能访问所有 Broker 通告的地址。</div>}

        <label className="field"><span>名字 <span className="muted small">对话里用这个名字指它</span></span><input value={name} maxLength={40} placeholder={d.database || d.host || '比如：订单库'} onChange={(e) => setName(e.target.value)} /></label>
        <div className="field">
          <span>用途</span>
          <div className="seg-ctl">
            {(['prod', 'test'] as ServerEnv[]).map((e) => <button key={e} className={env === e ? 'on' : ''} onClick={() => { setEnv(e); if (e === 'prod' && perm === 'auto') setPerm('read'); }}>{ENV[e].label}（{ENV[e].hint}）</button>)}
          </div>
        </div>
        <div className="field">
          <span>权限</span>
          <PermSeg env={env} perm={perm} hints={permissions(d.kind)} onChange={setPerm} />
          <div className="muted small">{permissions(d.kind)[perm].hint}</div>
        </div>

        {error && <div className="error">{error}</div>}
        {ok && <div className="ok-text small">{ok}</div>}
        <div className="dialog-foot">
          <span className="muted small">{busy ?? ''}</span>
          <div className="dialog-actions">
            <button className="btn-outline" disabled={!!busy} onClick={onClose}>取消</button>
            <button className="btn-outline" disabled={!!busy || !canSave} onClick={() => void test()}>测试连接</button>
            <button className="btn-primary" disabled={!!busy || !canSave} onClick={() => void save()}>{db ? '保存' : '添加'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 操作记录 ----------

const LOG_STATUS: Record<string, string> = { done: '完成', failed: '失败', blocked: '拦下', denied: '没同意', skipped: '没执行', stopped: '已停止', timeout: '超时' };
const when = (t: number) => new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function DbLogDialog({ db, onClose, onOpenSession }: { db: Database; onClose: () => void; onOpenSession: (id: string) => void }) {
  const [rows, setRows] = useState<DbLog[] | null>(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [output, setOutput] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.databaseLog(db.id).then((r) => { setRows(r); setMore(r.length >= 100); }).catch((e: Error) => setError(e.message));
  }, [db.id]);
  const toggle = (r: DbLog) => {
    setOpen(open === r.id ? null : r.id);
    if (output[r.id] === undefined) void api.databaseLogOutput(r.id).then((o) => setOutput((m) => ({ ...m, [r.id]: o.output }))).catch(() => {});
  };
  const older = async () => {
    const last = rows?.at(-1);
    if (!last) return;
    const r = await api.databaseLog(db.id, last.id);
    setRows((x) => [...(x ?? []), ...r]);
    setMore(r.length >= 100);
  };
  const who = (a: string, status: string) => (status === 'blocked' || status === 'denied' ? 'no' : a.startsWith('你') ? 'you' : a.startsWith('替你') ? 'auto' : '');
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog server-log" role="dialog" aria-modal="true" aria-labelledby="db-log-title">
        <div className="dialog-head">
          <div className="dialog-icon tool"><DbIcon size={18} /></div>
          <div>
            <div className="dialog-title" id="db-log-title">{db.name} 的操作记录 <EnvBadge env={db.env} /></div>
            <div className="muted small">执行过和拦截的操作都在这里。点一行看结果。</div>
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        {rows && !rows.length && <div className="muted">这个连接还没有操作记录。</div>}
        {!!rows?.length && (
          <div className="log-table">
            {rows.map((r) => (
              <div key={r.id} className={`log-row ${open === r.id ? 'open' : ''}`}>
                <button className="log-head" aria-expanded={open === r.id} onClick={() => toggle(r)}>
                  <span className="log-time">{when(r.createdAt)}</span>
                  <code className="log-cmd">{r.sql.replace(/\s+/g, ' ').trim()}</code>
                  <span className={`log-status ${r.status}`}>{LOG_STATUS[r.status] ?? r.status}{r.status === 'done' && r.rows != null ? ` · ${r.rows} 行` : ''}</span>
                  <span className={`log-who ${who(r.approved, r.status)}`}>{r.approved}</span>
                </button>
                {open === r.id && (
                  <div className="log-body">
                    {(r.sessionId || r.durationMs != null) && (
                      <div className="small muted">
                        {r.sessionId && <>来自对话 <button className="link" onClick={() => onOpenSession(r.sessionId!)}>{r.sessionTitle ?? '（已删除）'}</button></>}
                        {r.sessionId && r.durationMs != null && ' · '}
                        {r.durationMs != null && `用时 ${(r.durationMs / 1000).toFixed(1)} 秒`}
                      </div>
                    )}
                    <pre className="cmd-input">{r.sql}</pre>
                    <pre className="cmd-out"><Masked text={output[r.id] ?? '加载中…'} />{output[r.id] === '' && <span className="muted">（没有结果）</span>}</pre>
                  </div>
                )}
              </div>
            ))}
            {more && <button className="link log-more" onClick={() => void older()}>更早的记录</button>}
          </div>
        )}
        <div className="dialog-foot">
          <span className="muted small">记录只存在你自己的电脑上，结果里的密码已经打码</span>
          <div className="dialog-actions"><button className="btn-primary" onClick={onClose}>完成</button></div>
        </div>
      </div>
    </div>
  );
}

// ---------- 结果表格 ----------

type Table = { columns: string[]; rows: (string | null)[][]; total: number; truncated: boolean };

const tsv = (t: Table) => [t.columns, ...t.rows.map((r) => r.map((v) => v ?? ''))].map((r) => r.map((v) => v.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');

export function ResultTable({ t, caption }: { t: Table; caption?: string }) {
  return (
    <div className="sql-result">
      <div className="cmd-label">
        <span>{caption ?? (t.truncated ? `只显示前 ${t.rows.length} 行` : `共 ${t.total} 行`)}</span>
        {t.rows.length > 0 && <CopyButton text={tsv(t)} label="复制表格" />}
      </div>
      <div className="sql-table-wrap">
        <table className="sql-table">
          <thead><tr>{t.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
          <tbody>
            {t.rows.map((r, i) => (
              <tr key={i}>{r.map((v, j) => <td key={j} title={v ?? 'NULL'}>{v === null ? <span className="sql-null">NULL</span> : <Masked text={v} />}</td>)}</tr>
            ))}
          </tbody>
        </table>
        {!t.rows.length && <div className="muted small sql-empty">没有查到行</div>}
      </div>
    </div>
  );
}

// ---------- 对话里：权限选择、执行过的 SQL ----------

/** 连着数据库的对话：输入框下面的权限选择 */
export function DbPermPicker({ db, disabled, onChange }: { db: Extract<SessionDatabase, { name: string }>; disabled?: boolean; onChange: (p: ServerPerm) => void }) {
  return <PermPicker name={db.name} env={db.env} perm={db.perm} base={db.dbPerm} hints={permissions(db.kind)} disabled={disabled} onChange={onChange}
    words={{ base: '连接默认', prodOff: '生产环境没有这一档', foot: '只对这个对话生效。默认权限在「服务器 → 数据库与中间件」里修改' }} />;
}

const SQL_STATUS: Record<Extract<Activity, { kind: 'sql' }>['status'], string> = {
  done: '完成', failed: '失败', timeout: '超时，已停止', stopped: '已停止', denied: '你没有同意，没有执行', blocked: '已拦下，没有执行', skipped: '一行都不改，没有执行',
};

const seconds = (ms?: number) => (ms == null ? '' : ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`);

export function SqlBlock({ a, onAllowWrite }: { a: Extract<Activity, { kind: 'sql' }>; onAllowWrite?: () => void }) {
  const [open, setOpen] = useState(false);
  const first = a.sql.replace(/\s+/g, ' ').trim();
  const done = a.status === 'done';
  const commandName = a.service ? DB_KIND[a.service].label : 'SQL';
  const status = done
    ? a.readOnly && !a.service ? `${a.total ?? 0}${a.truncated ? '+' : ''} 行` : a.affected != null ? `改了 ${a.affected} 行` : '完成'
    : SQL_STATUS[a.status];
  const verb = a.status === 'blocked' ? '拦下了' : a.status === 'denied' || a.status === 'skipped' ? '没有执行' : a.readOnly ? '查了' : '执行了';
  return (
    <div className={`cmd sql ${a.status === 'skipped' ? 'denied' : a.status} ${open ? 'open' : ''}`}>
      <button className="cmd-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg className="cmd-caret" width="9" height="9" viewBox="0 0 10 10" aria-hidden><path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className="cmd-server" title={`${commandName} · ${a.database}（${ENV[a.env].label}）`}><DbIcon size={12} />{a.database}</span>
        <span className="cmd-verb">{verb}</span>
        <code className="cmd-text">{first}</code>
        <span className={`cmd-status ${a.status === 'skipped' ? 'denied' : a.status}`}>
          {status}
          {a.durationMs != null && a.status !== 'denied' && a.status !== 'blocked' && <span className="cmd-time"> · {seconds(a.durationMs)}</span>}
        </span>
        {a.auto && <span className="cmd-auto" title={`Kaze 替你批准了：${a.auto}`}>已替你批准</span>}
        {a.readOnly && <span className="cmd-ro" title={a.service ? '读取操作' : '在只读事务里执行'}>只看</span>}
      </button>
      {(a.status === 'blocked' || a.status === 'skipped') && a.note && (
        <div className="cmd-blocked">
          <span>{a.note}</span>
          {a.blocked === 'readonly' && onAllowWrite && <button className="link" onClick={onAllowWrite}>这个对话改成「每步问我」</button>}
        </div>
      )}
      {open && (
        <div className="cmd-body">
          <div className="cmd-section">
            <div className="cmd-label">
              <span>{commandName}<span className="muted">　在 <code>{a.database}</code> 上</span></span>
              <CopyButton text={a.sql} label="复制操作" />
            </div>
            <pre className="cmd-input">{a.sql}</pre>
            {a.auto && <div className="cmd-auto-why">没有问你，Kaze 替你批准了：{a.auto}</div>}
          </div>
          {(a.columns?.length || a.error || (a.note && a.status !== 'blocked' && a.status !== 'skipped')) && (
            <div className="cmd-section">
              {a.columns?.length ? <ResultTable t={{ columns: a.columns, rows: a.rows ?? [], total: a.total ?? 0, truncated: !!a.truncated }} caption={a.readOnly ? undefined : 'RETURNING 返回的行'} /> : null}
              {a.error && <div className="cmd-note error-text">{a.error}</div>}
              {a.note && a.status !== 'blocked' && a.status !== 'skipped' && (a.service ? <pre className="cmd-out">{a.note}</pre> : <div className="cmd-note">{a.note}</div>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- 确认弹窗 ----------

type DbReq = Extract<ApprovalEvent, { kind: 'db_sql' }>;

/**
 * 改数据之前：SQL、试跑出来会改几行、会改到的是哪几行（改之前的样子）、做什么、影响什么、为什么。
 * 红线要一字不差地输入数据库名，「执行」才会亮。
 */
export function DbApproval({ req, who = 'Kaze', error, onAnswer }: {
  req: DbReq; who?: string; error?: string | null;
  onAnswer: (approve: boolean, remember: boolean, confirm?: string) => void;
}) {
  const [remember, setRemember] = useState(false);
  const [typed, setTyped] = useState('');
  const red = !!req.redline;
  const service = isService(req.dbKind);
  const ok = !red || typed.trim() === req.databaseName;
  return (
    <div className="overlay">
      <div className={`dialog server-approval db-approval ${red ? 'red' : ''}`} role="dialog" aria-modal="true" aria-labelledby="db-approval-title">
        <div className="dialog-head">
          <div className={`dialog-icon ${red ? 'red-icon' : 'cmd-icon'}`}><DbIcon size={18} /></div>
          <div>
            <div className="dialog-title" id="db-approval-title">{red ? '这是一条红线操作' : service ? `${who} 想在 ${DB_KIND[req.dbKind].label} 上执行写操作` : `${who} 想改数据库里的数据`}</div>
            <div className="muted small"><DbIcon size={12} /> 在 <b>{req.databaseName}</b> 上 <EnvBadge env={req.env} /> <span className="muted">{DB_KIND[req.dbKind].label}</span></div>
          </div>
        </div>
        {red && (
          <div className="approval-why danger-why">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M8 1.75 14.5 13.5h-13Z" /><path d="M8 6.5v3M8 11.6v.05" /></svg>
            <span>{req.redline}{req.env === 'prod' ? '，而且这是生产库' : ''}</span>
          </div>
        )}
        {service && <div className="muted small">操作预览，敏感值会打码</div>}
        <pre className="args cmd-preview">{req.sql}</pre>
        <dl className="facts">
          {!service && <>
            <dt>会改几行</dt>
            <dd>{req.affected != null ? <><b>{req.affected.toLocaleString('en-US')} 行</b><span className="muted">（试跑过，已经撤回，还没真的改）</span></> : <span className="muted">{req.dryRun ?? '没有试跑'}</span>}</dd>
            <dt>做什么</dt><dd>{req.effect || <span className="muted">{who} 没有说明</span>}</dd>
            <dt>会影响什么</dt><dd>{req.impact || <span className="muted">{who} 没有说明</span>}</dd>
          </>}
          <dt>为什么</dt><dd>{req.reason || <span className="muted">没有说明</span>}</dd>
        </dl>
        {req.sample && req.sample.columns.length > 0 && (
          <ResultTable t={req.sample} caption={`会改到的行（改之前的样子${req.affected != null && req.affected > req.sample.rows.length ? `，前 ${req.sample.rows.length} 行` : ''}）`} />
        )}
        {!service && <div className="muted small">上面的说明是 {who} 自己写的，以 SQL 本身为准。</div>}
        {red ? (
          <label className="field">
            <span>确定要执行，请输入连接名 <code>{req.databaseName}</code></span>
            <input autoFocus className="mono" autoComplete="off" spellCheck={false} placeholder={req.databaseName} value={typed} onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && ok) onAnswer(true, false, typed); }} />
          </label>
        ) : !service && (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内「{req.op}」都不再询问（照样先试跑；红线照样要你确认）
          </label>
        )}
        {error && <div className="error">{error}</div>}
        <div className="dialog-foot">
          <span className="muted small">{req.affected != null ? '正式执行时行数和试跑对不上，Kaze 不会提交' : '执行了就没法在 Kaze 里撤回，看清楚再允许'}</span>
          <div className="dialog-actions">
            <button className="btn-outline" autoFocus={!red} onClick={() => onAnswer(false, false)}>{red ? '让 Kaze 换个办法' : '不要执行'}</button>
            <button className={red ? 'btn-danger' : 'btn-primary'} disabled={!ok} onClick={() => onAnswer(true, remember, red ? typed : undefined)}>执行</button>
          </div>
        </div>
      </div>
    </div>
  );
}
