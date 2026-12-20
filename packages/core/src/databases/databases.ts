// 用户加进 Kaze 的数据库（MySQL、PostgreSQL）：地址、账号（密码加密存）、用途（生产 / 测试）、权限，
// 要不要经过「服务器」页里的某台服务器连（数据库只在服务器上连得到时），以及每个数据库的操作记录。
// 用途和权限沿用服务器的那一套：生产没有「替我审批」。
import { randomUUID } from 'node:crypto';
import { tx, type DB } from '../sqlite.ts';
import { openSecret, sealSecret } from '../config.ts';
import { clampPerm, type ServerEnv, type ServerPerm } from '../ssh/servers.ts';

export type DbKind = 'mysql' | 'postgres' | 'redis' | 'kafka';
export type KafkaSasl = 'plain' | 'scram-sha-256' | 'scram-sha-512';
export const KAFKA_SASL: KafkaSasl[] = ['plain', 'scram-sha-256', 'scram-sha-512'];
export const DB_KINDS: DbKind[] = ['mysql', 'postgres', 'redis', 'kafka'];
export const DB_PORT: Record<DbKind, number> = { mysql: 3306, postgres: 5432, redis: 6379, kafka: 9092 };
export const DB_LABEL: Record<DbKind, string> = { mysql: 'MySQL', postgres: 'PostgreSQL', redis: 'Redis', kafka: 'Kafka' };
export const isSqlDb = (kind: DbKind) => kind === 'mysql' || kind === 'postgres';

export type DbInfo = {
  id: string; name: string; kind: DbKind;
  /** 数据库的地址和端口；经过服务器连的，是从那台服务器上看的地址（常常是 127.0.0.1） */
  host: string; port: number; user: string;
  /** 默认的库。PostgreSQL 一定有（没填就是 postgres）；MySQL 可以不填，查的时候在表名前写库名 */
  database: string | null;
  /** 经过哪台服务器连（服务器 id）；直接连的是 null */
  via: string | null;
  env: ServerEnv; perm: ServerPerm;
  hasPassword: boolean;
  /** 上次连上时：是不是加密连接，数据库的版本 */
  tls: boolean | null; version: string | null;
  sasl?: KafkaSasl | null;
  addedAt: number; lastUsedAt: number | null;
};

/** 连接用的那几样：测试、添加、改连接方式时都用它 */
export type DbTarget = { kind: DbKind; host: string; port: number; user: string; database: string | null; via: string | null; tls?: boolean | null; sasl?: KafkaSasl | null };

export type DbLogKind = 'read' | 'write' | 'redline';
export type DbLogEntry = {
  id: number; databaseId: string; sessionId: string | null; createdAt: number;
  kind: DbLogKind; sql: string;
  /** done 完成；failed 失败；blocked 拦下；denied 用户没同意；skipped 试跑一行都不改，没执行；stopped / timeout */
  status: string;
  /** 查出几行，或者改了几行 */
  rows: number | null; durationMs: number | null;
  /** 谁同意的：只看（自动）/ 你 / 替你批准 / 拦下的原因 */
  approved: string;
};

export const DATABASES_MIGRATION = `
  CREATE TABLE databases (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL,
    db_name TEXT, via TEXT, env TEXT NOT NULL, perm TEXT NOT NULL, password TEXT, tls INTEGER, version TEXT,
    added_at INTEGER NOT NULL, last_used_at INTEGER);
  CREATE TABLE database_log (
    id INTEGER PRIMARY KEY, database_id TEXT NOT NULL, session_id TEXT, created_at INTEGER NOT NULL, kind TEXT NOT NULL,
    sql TEXT NOT NULL, status TEXT NOT NULL, rows INTEGER, duration_ms INTEGER, approved TEXT NOT NULL, output TEXT NOT NULL DEFAULT '');
  CREATE INDEX database_log_db ON database_log(database_id, id);`;

export class DatabaseError extends Error {}

/** 记录里留的输出最多这么长（已经打过码） */
const LOG_OUTPUT = 100_000;

const toDb = (r: Record<string, never>): DbInfo => ({
  id: r.id, name: r.name, kind: r.kind, host: r.host, port: r.port, user: r.user, database: r.db_name ?? null, via: r.via ?? null,
  env: r.env, perm: r.perm, hasPassword: !!r.password, tls: r.tls == null ? null : !!r.tls, version: r.version ?? null, sasl: r.sasl ?? null,
  addedAt: r.added_at, lastUsedAt: r.last_used_at ?? null,
});

const sealed = (v: string) => {
  const s = sealSecret(v);
  if (!s) throw new DatabaseError('系统钥匙串现在用不了，没法安全地保存数据库密码');
  return s;
};

export class Databases {
  /** onChange：数据库改了、删了（断开缓存着的连接） */
  onChange: (id: string) => void = () => {};

  constructor(private readonly db: DB) {}

  directory(): Pick<DbInfo, 'id' | 'name' | 'kind'>[] {
    return this.db.prepare('SELECT id, name, kind FROM databases ORDER BY added_at').all() as Pick<DbInfo, 'id' | 'name' | 'kind'>[];
  }

  list(): DbInfo[] {
    return (this.db.prepare('SELECT * FROM databases ORDER BY added_at').all() as Record<string, never>[]).map(toDb);
  }

  get(id: string): DbInfo | undefined {
    const r = this.row(id);
    return r && toDb(r);
  }

  /** 按名字找（模型用名字指定数据库），也认 id */
  find(nameOrId: string): DbInfo | undefined {
    const n = nameOrId.trim();
    return this.list().find((d) => d.name === n) ?? this.get(n) ?? this.list().find((d) => d.name.toLowerCase() === n.toLowerCase());
  }

  private row(id: string): Record<string, never> | undefined {
    return this.db.prepare('SELECT * FROM databases WHERE id = ?').get(id) as Record<string, never> | undefined;
  }

  private checkName(name: string, except?: string): string {
    const n = name.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) throw new DatabaseError('名字不能为空');
    if (this.list().some((d) => d.id !== except && d.name === n)) throw new DatabaseError(`已经有一个叫「${n}」的数据库了`);
    return n;
  }

  /** password：不填就是没有密码 */
  add(d: DbTarget & { name: string; env: ServerEnv; perm: ServerPerm; password?: string; tls: boolean | null; version: string | null }): DbInfo {
    const name = this.checkName(d.name);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO databases (id, name, kind, host, port, user, db_name, via, env, perm, password, tls, version, added_at, sasl)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, name, d.kind, d.host, d.port, d.user, d.database, d.via, d.env, clampPerm(d.env, d.perm), d.password ? sealed(d.password) : null,
        d.tls == null ? null : d.tls ? 1 : 0, d.version, Date.now(), d.sasl ?? null);
    return this.get(id)!;
  }

  /**
   * 改数据库。target：换了连接方式（地址、账号、库、经过的服务器）；password：换密码（不传就是不改，'' 是去掉密码）
   */
  update(id: string, patch: { name?: string; env?: ServerEnv; perm?: ServerPerm; target?: DbTarget; password?: string; tls?: boolean | null; version?: string | null }): DbInfo {
    const d = this.get(id);
    if (!d) throw new DatabaseError('没有这个数据库');
    const name = patch.name !== undefined ? this.checkName(patch.name, id) : d.name;
    const env = patch.env ?? d.env;
    const t = patch.target;
    const password = patch.password === undefined ? undefined : patch.password ? sealed(patch.password) : null;
    tx(this.db, () => {
      this.db.prepare('UPDATE databases SET name = ?, env = ?, perm = ? WHERE id = ?').run(name, env, clampPerm(env, patch.perm ?? d.perm), id);
      if (t) this.db.prepare('UPDATE databases SET kind = ?, host = ?, port = ?, user = ?, db_name = ?, via = ?, sasl = ? WHERE id = ?').run(t.kind, t.host, t.port, t.user, t.database, t.via, t.sasl ?? null, id);
      if (password !== undefined) this.db.prepare('UPDATE databases SET password = ? WHERE id = ?').run(password, id);
      if (patch.tls !== undefined || patch.version !== undefined) this.probed(id, patch.tls ?? d.tls, patch.version ?? d.version);
    });
    this.onChange(id);
    return this.get(id)!;
  }

  /** 连上之后记下：是不是加密连接、数据库版本 */
  probed(id: string, tls: boolean | null, version: string | null) {
    this.db.prepare('UPDATE databases SET tls = ?, version = ? WHERE id = ?').run(tls == null ? null : tls ? 1 : 0, version, id);
  }

  /** 改连接方式前先存一份原样，连不上就用它还原 */
  snapshot(id: string): Record<string, unknown> | undefined {
    return this.row(id);
  }

  restore(row: Record<string, unknown>) {
    const cols = ['name', 'kind', 'host', 'port', 'user', 'db_name', 'via', 'env', 'perm', 'password', 'tls', 'version', 'sasl'];
    this.db.prepare(`UPDATE databases SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => row[c] as never), row.id as never);
    this.onChange(row.id as string);
  }

  /** 删掉数据库：记录一起删。数据库本身不受影响 */
  remove(id: string) {
    this.db.prepare('DELETE FROM database_log WHERE database_id = ?').run(id);
    this.db.prepare('DELETE FROM databases WHERE id = ?').run(id);
    this.onChange(id);
  }

  /** 存的密码；没有密码是 ''，解不开（系统钥匙串换过）是 null */
  password(id: string): string | null {
    const r = this.db.prepare('SELECT password FROM databases WHERE id = ?').get(id) as { password: string | null } | undefined;
    if (!r?.password) return '';
    return openSecret(r.password);
  }

  touch(id: string) {
    this.db.prepare('UPDATE databases SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
  }

  // ---------- 操作记录 ----------

  log(e: Omit<DbLogEntry, 'id' | 'createdAt'> & { output?: string }): number {
    const r = this.db.prepare(`INSERT INTO database_log (database_id, session_id, created_at, kind, sql, status, rows, duration_ms, approved, output)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.databaseId, e.sessionId, Date.now(), e.kind, e.sql, e.status, e.rows, e.durationMs, e.approved, (e.output ?? '').slice(0, LOG_OUTPUT));
    return Number(r.lastInsertRowid);
  }

  logs(databaseId: string, limit = 100, before?: number): (DbLogEntry & { sessionTitle: string | null })[] {
    const rows = this.db.prepare(`SELECT l.*, s.title AS session_title FROM database_log l LEFT JOIN sessions s ON s.id = l.session_id
      WHERE l.database_id = ? ${before ? 'AND l.id < ?' : ''} ORDER BY l.id DESC LIMIT ?`)
      .all(...(before ? [databaseId, before, limit] : [databaseId, limit])) as Record<string, never>[];
    return rows.map((r) => ({
      id: r.id, databaseId: r.database_id, sessionId: r.session_id ?? null, createdAt: r.created_at, kind: r.kind, sql: r.sql,
      status: r.status, rows: r.rows ?? null, durationMs: r.duration_ms ?? null, approved: r.approved, sessionTitle: r.session_title ?? null,
    }));
  }

  logOutput(id: number): string | null {
    return (this.db.prepare('SELECT output FROM database_log WHERE id = ?').get(id) as { output: string } | undefined)?.output ?? null;
  }
}
