// 用户加进 Kaze 的服务器：地址、用途（生产 / 测试）、权限、核对过的身份指纹、密码（加密存），
// 以及每台服务器的操作记录（每条命令、结果、谁同意的）。
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from '../sqlite.ts';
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
  /** 添加时核对过的身份指纹（SHA256:…） */
  fingerprint: string;
  addedAt: number; lastUsedAt: number | null;
};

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

export class ServerError extends Error {}

/** 记录里留的输出最多这么长（已经打过码） */
const LOG_OUTPUT = 200_000;

const toServer = (r: Record<string, never>): ServerInfo => ({
  id: r.id, name: r.name, alias: r.alias ?? null, host: r.host, user: r.user, port: r.port,
  env: r.env, perm: r.perm, hasPassword: !!r.password, fingerprint: r.fingerprint,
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

  list(): ServerInfo[] {
    return (this.db.prepare('SELECT * FROM servers ORDER BY added_at').all() as Record<string, never>[]).map(toServer);
  }

  get(id: string): ServerInfo | undefined {
    const r = this.db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as Record<string, never> | undefined;
    return r && toServer(r);
  }

  private checkName(name: string, except?: string): string {
    const n = name.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) throw new ServerError('名字不能为空');
    if (this.list().some((s) => s.id !== except && s.name === n)) throw new ServerError(`已经有一台叫「${n}」的服务器了`);
    return n;
  }

  /** hostKey：核对过的那一行公钥（「类型 公钥」） */
  add(s: { name: string; alias: string | null; host: string; user: string; port: number; env: ServerEnv; perm: ServerPerm; password?: string | null; hostKey: string; fingerprint: string }): ServerInfo {
    const name = this.checkName(s.name);
    const id = randomUUID();
    const sealed = s.password ? sealSecret(s.password) : null;
    if (s.password && !sealed) throw new ServerError('系统钥匙串现在用不了，没法安全地保存密码。可以改用密钥登录');
    this.db.prepare(`INSERT INTO servers (id, name, alias, host, user, port, env, perm, password, host_key, fingerprint, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, name, s.alias, s.host, s.user, s.port, s.env, clampPerm(s.env, s.perm), sealed, s.hostKey, s.fingerprint, Date.now());
    this.writeKnownHosts();
    return this.get(id)!;
  }

  update(id: string, patch: { name?: string; env?: ServerEnv; perm?: ServerPerm; password?: string | null }): ServerInfo {
    const s = this.get(id);
    if (!s) throw new ServerError('没有这台服务器');
    const env = patch.env ?? s.env;
    const name = patch.name !== undefined ? this.checkName(patch.name, id) : s.name;
    this.db.prepare('UPDATE servers SET name = ?, env = ?, perm = ? WHERE id = ?').run(name, env, clampPerm(env, patch.perm ?? s.perm), id);
    if (patch.password !== undefined) {
      const sealed = patch.password ? sealSecret(patch.password) : null;
      if (patch.password && !sealed) throw new ServerError('系统钥匙串现在用不了，没法安全地保存密码。可以改用密钥登录');
      this.db.prepare('UPDATE servers SET password = ? WHERE id = ?').run(sealed, id);
    }
    return this.get(id)!;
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
