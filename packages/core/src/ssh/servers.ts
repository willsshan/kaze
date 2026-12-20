// 用户加进 Kaze 的服务器：地址、用途（生产 / 测试）、权限、核对过的身份指纹、怎么登录（密码、密钥密码加密存），
// 以及每台服务器的操作记录（每条命令、结果、谁同意的）。
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tx, type DB } from '../sqlite.ts';
import { openSecret, sealSecret } from '../config.ts';

/** 生产：线上在用；测试：坏了也没关系 */
export type ServerEnv = 'prod' | 'test';
/** read 只看；ask 每步问我；auto 替我审批（只有测试服务器能用） */
export type ServerPerm = 'read' | 'ask' | 'auto';
export const SERVER_ENVS: ServerEnv[] = ['prod', 'test'];
export const SERVER_PERMS: ServerPerm[] = ['read', 'ask', 'auto'];

export type ServerInfo = {
  id: string; name: string;
  /** 电脑 SSH 配置（~/.ssh/config）里的 Host 名，连接时用它，跳板机、钥匙等设置都跟着配置走；手动填地址的是 null */
  alias: string | null;
  host: string; user: string; port: number;
  env: ServerEnv; perm: ServerPerm;
  hasPassword: boolean;
  /** 用这个密钥文件登录（完整路径）；null 是用这台电脑默认的密钥（~/.ssh 里的、SSH 配置里写的） */
  keyFile: string | null;
  /** 密钥文件设了密码，存着 */
  hasKeyPass: boolean;
  /** 添加时核对过的身份指纹（SHA256:…） */
  fingerprint: string;
  addedAt: number; lastUsedAt: number | null;
};

/** 怎么登录：密钥（keyFile 为 null 用电脑默认的）或密码。密码、密钥密码不传就是不改 */
export type ServerLogin =
  | { kind: 'key'; keyFile: string | null; keyPass?: string | null }
  | { kind: 'password'; password?: string };

export type ServerLogKind = 'read' | 'write' | 'redline' | 'file';
export type ServerLogEntry = {
  id: number; serverId: string; sessionId: string | null; createdAt: number;
  kind: ServerLogKind; command: string;
  /** done 完成；failed 失败；blocked 拦下（没发到服务器上）；denied 用户没同意；stopped / timeout */
  status: string; exitCode: number | null; durationMs: number | null;
  /** 谁同意的：只看（自动）/ 你 / 替你批准：理由 / 拦下的原因 */
  approved: string;
};

export const SERVERS_MIGRATION = `
  CREATE TABLE servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, alias TEXT, host TEXT NOT NULL, user TEXT NOT NULL, port INTEGER NOT NULL,
    env TEXT NOT NULL, perm TEXT NOT NULL, password TEXT, host_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
    added_at INTEGER NOT NULL, last_used_at INTEGER);
  CREATE TABLE server_log (
    id INTEGER PRIMARY KEY, server_id TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL, kind TEXT NOT NULL,
    command TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER, duration_ms INTEGER, approved TEXT NOT NULL, output TEXT NOT NULL DEFAULT '');
  CREATE INDEX server_log_server ON server_log(server_id, id);
  ALTER TABLE sessions ADD COLUMN server TEXT;
  ALTER TABLE sessions ADD COLUMN server_perm TEXT;`;

/** 指定密钥文件登录：文件的位置、密钥的密码（加密存） */
export const SERVER_KEY_MIGRATION = `
  ALTER TABLE servers ADD COLUMN key_file TEXT;
  ALTER TABLE servers ADD COLUMN key_pass TEXT;`;

export class ServerError extends Error {}

/** 记录里留的输出最多这么长（已经打过码） */
const LOG_OUTPUT = 200_000;

const toServer = (r: Record<string, never>): ServerInfo => ({
  id: r.id, name: r.name, alias: r.alias ?? null, host: r.host, user: r.user, port: r.port,
  env: r.env, perm: r.perm, hasPassword: !!r.password, keyFile: r.key_file ?? null, hasKeyPass: !!r.key_pass, fingerprint: r.fingerprint,
  addedAt: r.added_at, lastUsedAt: r.last_used_at ?? null,
});

/** 生产服务器没有「替我审批」，最多「每步问我」 */
export const clampPerm = (env: ServerEnv, perm: ServerPerm): ServerPerm => (env === 'prod' && perm === 'auto' ? 'ask' : perm);

export class Servers {
  /** 正在改哪台服务器：服务器 → 对话。同一台服务器同一时间只让一个对话改 */
  private readonly locks = new Map<string, string>();

  /** dir：Kaze 的 ssh 目录，放核对过的身份指纹（known_hosts）和输密码用的小脚本 */
  constructor(private readonly db: DB, readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.writeKnownHosts();
  }

  directory(): Pick<ServerInfo, 'id' | 'name'>[] {
    return this.db.prepare('SELECT id, name FROM servers ORDER BY added_at').all() as Pick<ServerInfo, 'id' | 'name'>[];
  }

  list(): ServerInfo[] {
    return (this.db.prepare('SELECT * FROM servers ORDER BY added_at').all() as Record<string, never>[]).map(toServer);
  }

  get(id: string): ServerInfo | undefined {
    const r = this.row(id);
    return r && toServer(r);
  }

  /** 按名字找（模型用名字指定服务器），也认 id */
  find(nameOrId: string): ServerInfo | undefined {
    const n = nameOrId.trim();
    return this.list().find((s) => s.name === n) ?? this.get(n) ?? this.list().find((s) => s.name.toLowerCase() === n.toLowerCase());
  }

  private checkName(name: string, except?: string): string {
    const n = name.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) throw new ServerError('名字不能为空');
    if (this.list().some((s) => s.id !== except && s.name === n)) throw new ServerError(`已经有一台叫「${n}」的服务器了`);
    return n;
  }

  /** hostKey：核对过的那一行公钥（「类型 公钥」）；login 不传就是用电脑默认的密钥 */
  add(s: { name: string; alias: string | null; host: string; user: string; port: number; env: ServerEnv; perm: ServerPerm; login?: ServerLogin; hostKey: string; fingerprint: string }): ServerInfo {
    const name = this.checkName(s.name);
    const auth = this.sealLogin(s.login ?? { kind: 'key', keyFile: null }, null);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO servers (id, name, alias, host, user, port, env, perm, password, key_file, key_pass, host_key, fingerprint, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, name, s.alias, s.host, s.user, s.port, s.env, clampPerm(s.env, s.perm), auth.password, auth.keyFile, auth.keyPass, s.hostKey, s.fingerprint, Date.now());
    this.writeKnownHosts();
    return this.get(id)!;
  }

  /**
   * 改服务器。address：重新核对过的地址和身份指纹（换了地址、端口，或者服务器重装过）；
   * user：只换用户名（手动填地址的才能换）；login：换登录方式。
   */
  update(id: string, patch: {
    name?: string; env?: ServerEnv; perm?: ServerPerm; user?: string; login?: ServerLogin;
    address?: { host: string; user: string; port: number; hostKey: string; fingerprint: string };
  }): ServerInfo {
    const row = this.row(id);
    if (!row) throw new ServerError('没有这台服务器');
    const s = toServer(row);
    // 先把要检查的都检查完，再一起写进去
    const name = patch.name !== undefined ? this.checkName(patch.name, id) : s.name;
    const env = patch.env ?? s.env;
    const auth = patch.login && this.sealLogin(patch.login, row);
    const a = patch.address;
    tx(this.db, () => {
      this.db.prepare('UPDATE servers SET name = ?, env = ?, perm = ?, user = ? WHERE id = ?').run(name, env, clampPerm(env, patch.perm ?? s.perm), a?.user ?? patch.user ?? s.user, id);
      if (a) this.db.prepare('UPDATE servers SET host = ?, port = ?, host_key = ?, fingerprint = ? WHERE id = ?').run(a.host, a.port, a.hostKey, a.fingerprint, id);
      if (auth) this.db.prepare('UPDATE servers SET password = ?, key_file = ?, key_pass = ? WHERE id = ?').run(auth.password, auth.keyFile, auth.keyPass, id);
    });
    if (a) this.writeKnownHosts();
    return this.get(id)!;
  }

  /** 登录方式换成要存的样子：密码、密钥密码加密；没传的密码沿用原来的（old 是原来那一行） */
  private sealLogin(login: ServerLogin, old: Record<string, never> | null): { password: string | null; keyFile: string | null; keyPass: string | null } {
    const seal = (v: string, what: string) => {
      const sealed = sealSecret(v);
      if (!sealed) throw new ServerError(`系统钥匙串现在用不了，没法安全地保存${what}`);
      return sealed;
    };
    if (login.kind === 'password') {
      const password = login.password ? seal(login.password, '密码。可以改用密钥登录') : login.password === undefined ? (old?.password ?? null) : null;
      if (!password) throw new ServerError('填一下密码');
      return { password, keyFile: null, keyPass: null };
    }
    const keyFile = login.keyFile || null;
    if (!keyFile) return { password: null, keyFile: null, keyPass: null };
    // 密钥密码没传：还是原来那个密钥文件就沿用原来的密码
    const keyPass = login.keyPass ? seal(login.keyPass, '密钥的密码') : login.keyPass === undefined && old?.key_file === keyFile ? (old.key_pass ?? null) : null;
    return { password: null, keyFile, keyPass };
  }

  private row(id: string): Record<string, never> | undefined {
    return this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as Record<string, never> | undefined;
  }

  /** 改连接方式前先存一份原样，试着登录不上就用它还原 */
  snapshot(id: string): Record<string, unknown> | undefined {
    return this.row(id);
  }

  restore(row: Record<string, unknown>) {
    const cols = ['name', 'host', 'user', 'port', 'env', 'perm', 'password', 'key_file', 'key_pass', 'host_key', 'fingerprint'];
    this.db.prepare(`UPDATE servers SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c] as never), row.id as never);
    this.writeKnownHosts();
  }

  /** 删掉服务器：记录一起删，绑定它的对话还在，只是不能再操作 */
  remove(id: string) {
    this.db.prepare('DELETE FROM server_log WHERE server_id = ?').run(id);
    this.db.prepare('DELETE FROM servers WHERE id = ?').run(id);
    this.writeKnownHosts();
  }

  password(id: string): string | null {
    const r = this.db.prepare('SELECT password FROM servers WHERE id = ?').get(id) as { password: string | null } | undefined;
    return r?.password ? openSecret(r.password) : null;
  }

  keyPass(id: string): string | null {
    const r = this.db.prepare('SELECT key_pass FROM servers WHERE id = ?').get(id) as { key_pass: string | null } | undefined;
    return r?.key_pass ? openSecret(r.key_pass) : null;
  }

  touch(id: string) {
    this.db.prepare('UPDATE servers SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
  }

  /** 核对过的身份指纹，ssh 只认这里的（每台用自己的别名 kaze-<id>，换了 IP、端口也不影响） */
  get knownHosts(): string {
    return join(this.dir, 'known_hosts');
  }

  private writeKnownHosts() {
    const rows = this.db.prepare('SELECT id, port, host_key FROM servers').all() as { id: string; port: number; host_key: string }[];
    // 端口不是 22 时有的 ssh 版本按「[别名]:端口」查，两种写法都记上
    writeFileSync(this.knownHosts, rows.map((r) => `kaze-${r.id},[kaze-${r.id}]:${r.port} ${r.host_key}\n`).join(''), { mode: 0o600 });
  }

  // ---------- 同一时间只让一个对话改 ----------

  /** 占住这台服务器；已经被别的对话占着就返回那个对话的 id */
  lock(serverId: string, sessionId: string): string | null {
    const holder = this.locks.get(serverId);
    if (holder && holder !== sessionId) return holder;
    this.locks.set(serverId, sessionId);
    return null;
  }

  /** 这个对话的一轮结束了，放开它占着的服务器 */
  release(sessionId: string) {
    for (const [k, v] of this.locks) if (v === sessionId) this.locks.delete(k);
  }

  holder(serverId: string): string | null {
    return this.locks.get(serverId) ?? null;
  }

  // ---------- 操作记录 ----------

  log(e: Omit<ServerLogEntry, 'id' | 'createdAt'> & { output?: string }): number {
    const r = this.db.prepare(`INSERT INTO server_log (server_id, session_id, created_at, kind, command, status, exit_code, duration_ms, approved, output)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.serverId, e.sessionId, Date.now(), e.kind, e.command, e.status, e.exitCode, e.durationMs, e.approved, (e.output ?? '').slice(-LOG_OUTPUT));
    return Number(r.lastInsertRowid);
  }

  logs(serverId: string, limit = 100, before?: number): (ServerLogEntry & { sessionTitle: string | null })[] {
    const rows = this.db.prepare(`SELECT l.*, s.title AS session_title FROM server_log l LEFT JOIN sessions s ON s.id = l.session_id
      WHERE l.server_id = ? ${before ? 'AND l.id < ?' : ''} ORDER BY l.id DESC LIMIT ?`)
      .all(...(before ? [serverId, before, limit] : [serverId, limit])) as Record<string, never>[];
    return rows.map((r) => ({
      id: r.id, serverId: r.server_id, sessionId: r.session_id ?? null, createdAt: r.created_at, kind: r.kind, command: r.command,
      status: r.status, exitCode: r.exit_code ?? null, durationMs: r.duration_ms ?? null, approved: r.approved, sessionTitle: r.session_title ?? null,
    }));
  }

  logOutput(id: number): string | null {
    return (this.db.prepare('SELECT output FROM server_log WHERE id = ?').get(id) as { output: string } | undefined)?.output ?? null;
  }
}
