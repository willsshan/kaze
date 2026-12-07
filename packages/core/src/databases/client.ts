// 连数据库、执行 SQL。MySQL 用 mysql2，PostgreSQL 用 pg（都是纯 JS，不用编译）。
// 只看的 SQL 放在只读事务里跑，跑完撤回：规则判断错了，数据库也会拒绝写入。
// 改数据的先试跑（事务里执行、数出影响几行、撤回），用户同意后再正式执行，行数和试跑对不上就不提交。
// 结果只取前面几行，不会把整张大表读进内存；超时或点停止，另开一个连接让数据库停掉这条查询。
import mysql from 'mysql2';
import pg from 'pg';
import Cursor from 'pg-cursor';
import type { Servers } from '../ssh/servers.ts';
import type { Ssh } from '../ssh/ssh.ts';
import { DatabaseError, isSqlDb, type Databases, type DbInfo, type DbKind, type DbTarget } from './databases.ts';
import { kafkaConnection, withRedis } from './service-client.ts';

/** 查出来的行：值都换成文字（null 还是 null）。total：一共查出几行；truncated：超过上限，只留了前面的 */
export type Rows = { columns: string[]; rows: (string | null)[][]; total: number; truncated: boolean };

export type RunOpts = { timeoutMs: number; maxRows: number; signal?: AbortSignal; params?: unknown[] };
export type WriteOpts = RunOpts & {
  /** false：试跑，执行完撤回 */
  commit: boolean;
  /** 正式执行时：试跑时影响的行数，对不上就不提交 */
  expect?: number | null;
  /** 执行前先查一下会改到哪几行 */
  preview?: string | null;
  /** 语句带 RETURNING，会返回行 */
  returning?: boolean;
  /** 不能放进事务的（VACUUM、CONCURRENTLY、MySQL 的表结构改动） */
  noTxn?: boolean;
};
export type WriteResult = { affected: number | null; rows?: Rows; sample?: Rows; mismatch?: boolean };

/** 试跑时最多看几行会改到的 */
const SAMPLE_ROWS = 5;
/** 改数据时等锁最多等多久，等不到就算失败（不在生产库上一直排队） */
const LOCK_WAIT_MS = 5_000;
const CONNECT_TIMEOUT = 15_000;
const IDLE_MS = 2 * 60_000;

/** 值换成文字 */
export function cell(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return v.length <= 16 ? `0x${v.toString('hex')}` : `（二进制，${v.length} 字节）`;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** PostgreSQL 的值原样用文字（不转成 JS 的日期、数字：不丢精度、不换时区） */
const RAW_TYPES = { getTypeParser: () => (v: string) => v } as unknown as pg.CustomTypesConfig;

/** 数据库返回的错误：Kaze 的提示加上数据库的原话 */
export class DbQueryError extends Error {
  constructor(message: string, readonly code: string | null, readonly status: 'failed' | 'timeout' | 'stopped' = 'failed', readonly readOnlyViolation = false) {
    super(message);
  }
}

export interface Conn {
  readonly kind: DbKind;
  readonly version: string;
  readonly tls: boolean;
  /** 出过问题（超时没回来、连接断了），用完就关掉，不再复用 */
  broken: boolean;
  read(sql: string, opts: RunOpts): Promise<Rows>;
  write(sql: string, opts: WriteOpts): Promise<WriteResult>;
  /** MySQL：这些表能不能试跑（不是 InnoDB 的表撤回不了）。能就返回 null，不能返回原因 */
  dryRunBlocker(tables: string[]): Promise<string | null>;
  close(): void;
}

type Endpoint = { host: string; port: number; user: string; password: string; database: string | null };

// ---------- 停掉正在跑的查询 ----------

/**
 * 给一次执行加上超时和停止：先让数据库停掉，还不回来就断开连接。
 * read：只看的查询被停掉后就算正常返回了（MySQL 的 SLEEP 被打断会返回 1），也当成停止
 */
async function guarded<T>(c: { broken: boolean; cancel: () => Promise<void>; destroy: () => void }, opts: { timeoutMs: number; signal?: AbortSignal }, run: () => Promise<T>, read = false): Promise<T> {
  let stop: 'timeout' | 'stopped' | null = null;
  let hard: NodeJS.Timeout | undefined;
  const halt = (why: 'timeout' | 'stopped') => {
    if (stop) return;
    stop = why;
    void c.cancel().catch(() => {});
    hard = setTimeout(() => { c.broken = true; c.destroy(); }, 5_000);
  };
  // 数据库自己的超时先到；这里多等两秒兜底
  const timer = setTimeout(() => halt('timeout'), opts.timeoutMs + 2_000);
  const onAbort = () => halt('stopped');
  if (opts.signal?.aborted) throw new DbQueryError('用户停止了', null, 'stopped');
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const stopped = () => new DbQueryError(stop === 'timeout' ? `超过 ${Math.round(opts.timeoutMs / 1000)} 秒没执行完，已经让数据库停掉了` : '用户停止了，已经让数据库停掉这条', null, stop!);
  try {
    const r = await run();
    if (stop && read) throw stopped();
    return r;
  } catch (e) {
    if (e instanceof DbQueryError && e.status !== 'failed') throw e;
    if (stop) throw stopped();
    throw e;
  } finally {
    clearTimeout(timer);
    clearTimeout(hard);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

// ---------- PostgreSQL ----------

const pgErr = (e: unknown): DbQueryError => {
  const x = e as { code?: string; message?: string; position?: string; hint?: string; detail?: string };
  const code = x.code ?? null;
  if (code === '57014') return new DbQueryError(/timeout/i.test(x.message ?? '') ? '执行超时，数据库已经停掉了这条' : '已经让数据库停掉了这条', code, /timeout/i.test(x.message ?? '') ? 'timeout' : 'stopped');
  if (code === '55P03') return new DbQueryError(`等了 ${LOCK_WAIT_MS / 1000} 秒还拿不到锁（别的连接正在改这些行），没有执行。过一会儿再试`, code);
  const extra = [x.detail && `详情：${x.detail}`, x.hint && `提示：${x.hint}`, x.position && `位置：第 ${x.position} 个字符`].filter(Boolean).join('；');
  return new DbQueryError(`${x.message ?? String(e)}${extra ? `（${extra}）` : ''}`, code, 'failed', code === '25006');
};

class PgConn implements Conn {
  readonly kind = 'postgres' as const;
  broken = false;
  version = '';
  constructor(private readonly client: pg.Client, private readonly config: pg.ClientConfig, readonly tls: boolean, private readonly onClose: () => void) {
    client.on('error', () => { this.broken = true; });
  }

  static async open(ep: Endpoint, tls: boolean | null, onClose: () => void): Promise<PgConn> {
    const base: pg.ClientConfig = {
      host: ep.host, port: ep.port, user: ep.user, password: ep.password, database: ep.database || 'postgres',
      connectionTimeoutMillis: CONNECT_TIMEOUT, application_name: 'Kaze', types: RAW_TYPES, keepAlive: true,
    };
    // 先试加密连接（不校验证书，和 libpq 的 sslmode=prefer 一样），数据库不支持再用普通连接
    const tries: boolean[] = tls === null ? [true, false] : [tls];
    let last: unknown;
    for (const ssl of tries) {
      const config = { ...base, ssl: ssl ? { rejectUnauthorized: false } : false };
      const client = new pg.Client(config);
      try {
        await client.connect();
        const c = new PgConn(client, config, ssl, onClose);
        const r = await client.query({ text: 'SHOW server_version', rowMode: 'array' });
        c.version = String(r.rows[0]?.[0] ?? '').split(' ')[0];
        return c;
      } catch (e) {
        last = e;
        void client.end().catch(() => {});
        if (!(ssl && /does not support SSL/i.test((e as Error).message))) break;
      }
    }
    throw last;
  }

  private q(text: string) {
    return this.client.query(text);
  }

  /** 让数据库停掉这个连接上正在跑的查询（另开一个连接，自己的查询自己能停） */
  async cancel() {
    const pid = (this.client as unknown as { processID: number | null }).processID;
    if (!pid) return;
    const other = new pg.Client({ ...this.config, connectionTimeoutMillis: 5_000 });
    try {
      await other.connect();
      await other.query('SELECT pg_cancel_backend($1)', [pid]);
    } finally {
      void other.end().catch(() => {});
    }
  }

  destroy() {
    (this.client as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream?.destroy();
  }

  /** 用游标读：最多读 max 行就停（all：读完为止，只留前 max 行，数总行数） */
  private cursor(text: string, params: unknown[] | undefined, max: number, all = false): Promise<Rows> {
    const cur = this.client.query(new Cursor(text, (params ?? null) as never, { rowMode: 'array', types: RAW_TYPES } as never));
    return new Promise<Rows>((resolve, reject) => {
      const rows: (string | null)[][] = [];
      let total = 0;
      let columns: string[] = [];
      const step = () => {
        cur.read(all ? 500 : max + 1, (err: Error | undefined, got: unknown[][], result: { fields?: { name: string }[] }) => {
          if (err) return reject(err);
          if (result?.fields?.length) columns = result.fields.map((f) => f.name);
          for (const r of got) {
            total++;
            if (rows.length < max) rows.push(r.map(cell));
          }
          const more = all ? got.length > 0 : false;
          if (more) return step();
          const truncated = total > max;
          cur.close(() => resolve({ columns, rows, total, truncated }));
        });
      };
      step();
    });
  }

  read(sql: string, opts: RunOpts): Promise<Rows> {
    return guarded(this, opts, async () => {
      await this.q('BEGIN READ ONLY');
      try {
        await this.q(`SET LOCAL statement_timeout = ${Math.max(1, Math.round(opts.timeoutMs))}`);
        return await this.cursor(sql, opts.params, opts.maxRows);
      } catch (e) {
        throw pgErr(e);
      } finally {
        await this.q('ROLLBACK').catch(() => { this.broken = true; });
      }
    }, true);
  }

  write(sql: string, opts: WriteOpts): Promise<WriteResult> {
    return guarded(this, opts, async () => {
      const t = Math.max(1, Math.round(opts.timeoutMs));
      const run = async (): Promise<{ affected: number | null; rows?: Rows }> => {
        if (opts.returning) {
          const rows = await this.cursor(sql, opts.params, opts.maxRows, true);
          return { affected: rows.total, rows };
        }
        const r = await this.client.query({ text: sql, values: opts.params, rowMode: 'array', queryMode: 'extended' } as pg.QueryArrayConfig);
        return { affected: r.rowCount ?? null };
      };
      if (opts.noTxn) {
        if (!opts.commit) throw new DatabaseError('这条没法试跑');
        await this.q(`SET statement_timeout = ${t}`);
        try {
          return await run();
        } catch (e) {
          throw pgErr(e);
        } finally {
          await this.q('RESET statement_timeout').catch(() => { this.broken = true; });
        }
      }
      await this.q('BEGIN');
      let done = false;
      try {
        await this.q(`SET LOCAL statement_timeout = ${t}`);
        await this.q(`SET LOCAL lock_timeout = ${LOCK_WAIT_MS}`);
        let sample: Rows | undefined;
        if (opts.preview) {
          // 看会改到哪几行；这一步出错不影响后面（退回保存点）
          await this.q('SAVEPOINT kaze_preview');
          sample = await this.cursor(opts.preview, opts.params, SAMPLE_ROWS).catch(() => undefined);
          await this.q(sample ? 'RELEASE SAVEPOINT kaze_preview' : 'ROLLBACK TO SAVEPOINT kaze_preview');
        }
        const r = await run();
        if (opts.expect != null && r.affected !== opts.expect) return { ...r, sample, mismatch: true };
        if (opts.commit) {
          await this.q('COMMIT');
          done = true;
        }
        return { ...r, sample };
      } catch (e) {
        throw pgErr(e);
      } finally {
        if (!done) await this.q('ROLLBACK').catch(() => { this.broken = true; });
      }
    });
  }

  async dryRunBlocker(): Promise<string | null> {
    return null;
  }

  close() {
    void this.client.end().catch(() => {});
    this.onClose();
  }
}

// ---------- MySQL ----------

type MyQueryError = { code?: string; errno?: number; sqlMessage?: string; message?: string };

const myErr = (e: unknown): DbQueryError => {
  const x = e as MyQueryError;
  const code = x.code ?? null;
  if (x.errno === 1317 || x.errno === 3024) return new DbQueryError(x.errno === 3024 ? '执行超时，数据库已经停掉了这条' : '已经让数据库停掉了这条', code, x.errno === 3024 ? 'timeout' : 'stopped');
  if (x.errno === 1205) return new DbQueryError(`等了 ${LOCK_WAIT_MS / 1000} 秒还拿不到锁（别的连接正在改这些行），没有执行。过一会儿再试`, code);
  return new DbQueryError(`${x.sqlMessage ?? x.message ?? String(e)}${code ? `（${code}）` : ''}`, code, 'failed', x.errno === 1792);
};

class MyConn implements Conn {
  readonly kind = 'mysql' as const;
  broken = false;
  version = '';
  /** 会话现在的设置：只读、查询上限、超时（一样就不重复设） */
  private readOnly = false;
  private selectLimit: number | null = null;
  private maxTime: number | null = null;
  private maria = false;
  private readonly threadId: number | null;
  constructor(private readonly conn: mysql.Connection, private readonly config: mysql.ConnectionOptions, readonly tls: boolean, private readonly onClose: () => void) {
    this.threadId = conn.threadId;
    conn.on('error', () => { this.broken = true; });
  }

  static async open(ep: Endpoint, tls: boolean | null, onClose: () => void): Promise<MyConn> {
    const base: mysql.ConnectionOptions = {
      host: ep.host, port: ep.port, user: ep.user, password: ep.password, database: ep.database || undefined,
      connectTimeout: CONNECT_TIMEOUT, charset: 'utf8mb4', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      multipleStatements: false, rowsAsArray: true, connectAttributes: { program_name: 'Kaze' },
    };
    const tries: boolean[] = tls === null ? [true, false] : [tls];
    let last: unknown;
    for (const ssl of tries) {
      const config = { ...base, ...(ssl ? { ssl: { rejectUnauthorized: false } } : {}) };
      const conn = mysql.createConnection(config);
      try {
        await new Promise<void>((resolve, reject) => conn.connect((err) => (err ? reject(err) : resolve())));
        const c = new MyConn(conn, config, ssl, onClose);
        const v = await c.simple('SELECT VERSION()');
        c.version = String((v as unknown[][])[0]?.[0] ?? '');
        c.maria = /mariadb/i.test(c.version);
        return c;
      } catch (e) {
        last = e;
        conn.destroy();
        if (!(ssl && /does not support secure connection|SSL|ssl/i.test((e as Error).message))) break;
      }
    }
    throw last;
  }

  private simple(sql: string, values?: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => this.conn.query({ sql, values, rowsAsArray: true }, (err, res) => (err ? reject(err) : resolve(res))));
  }

  /** 设一个会话变量；数据库不认（比如别家兼容 MySQL 的数据库）就算了 */
  private async setVar(sql: string) {
    await this.simple(sql).catch(() => {});
  }

  async cancel() {
    if (!this.threadId) return;
    const other = mysql.createConnection({ ...this.config, connectTimeout: 5_000 });
    try {
      await new Promise<void>((resolve, reject) => other.connect((err) => (err ? reject(err) : resolve())));
      await new Promise<void>((resolve) => other.query(`KILL QUERY ${Number(this.threadId)}`, () => resolve()));
    } finally {
      other.destroy();
    }
  }

  destroy() {
    this.conn.destroy();
  }

  /** 边收边数：只留前 max 行 */
  private stream(sql: string, params: unknown[] | undefined, max: number): Promise<Rows & { affected: number | null }> {
    return new Promise((resolve, reject) => {
      const rows: (string | null)[][] = [];
      let total = 0;
      let columns: string[] = [];
      let affected: number | null = null;
      const q = this.conn.query({ sql, values: params, rowsAsArray: true });
      // 不返回行的语句（UPDATE…）也会有 fields 事件，只是没有列；这里抛错会把整个连接弄断
      q.on('fields', (f?: { name: string }[]) => { if (f?.length) columns = f.map((x) => x.name); });
      q.on('result', (r: unknown) => {
        if (Array.isArray(r)) {
          total++;
          if (rows.length < max) rows.push(r.map(cell));
        } else affected = (r as { affectedRows?: number }).affectedRows ?? null;
      });
      q.on('error', reject);
      q.on('end', () => resolve({ columns, rows, total, truncated: total > max, affected }));
    });
  }

  read(sql: string, opts: RunOpts): Promise<Rows> {
    return guarded(this, opts, async () => {
      if (!this.readOnly) {
        // 会话也设成只读：哪怕有一条绕过了只读事务（比如改表结构会自动提交），数据库也会拒绝
        await this.simple('SET SESSION TRANSACTION READ ONLY');
        this.readOnly = true;
      }
      const t = Math.max(1, Math.round(opts.timeoutMs));
      if (this.maxTime !== t) {
        await this.setVar(this.maria ? `SET SESSION max_statement_time = ${t / 1000}` : `SET SESSION max_execution_time = ${t}`);
        this.maxTime = t;
      }
      // 没写 LIMIT 的查询，数据库最多返回这么多行
      if (this.selectLimit !== opts.maxRows + 1) {
        await this.simple(`SET SESSION sql_select_limit = ${opts.maxRows + 1}`);
        this.selectLimit = opts.maxRows + 1;
      }
      await this.simple('START TRANSACTION READ ONLY');
      try {
        const r = await this.stream(sql, opts.params, opts.maxRows);
        return { columns: r.columns, rows: r.rows, total: r.total, truncated: r.truncated };
      } catch (e) {
        throw myErr(e);
      } finally {
        await this.simple('ROLLBACK').catch(() => { this.broken = true; });
      }
    }, true);
  }

  write(sql: string, opts: WriteOpts): Promise<WriteResult> {
    return guarded(this, opts, async () => {
      if (this.readOnly) {
        await this.simple('SET SESSION TRANSACTION READ WRITE');
        this.readOnly = false;
      }
      if (this.selectLimit !== null) {
        await this.simple('SET SESSION sql_select_limit = DEFAULT');
        this.selectLimit = null;
      }
      await this.setVar(`SET SESSION innodb_lock_wait_timeout = ${LOCK_WAIT_MS / 1000}`);
      if (opts.noTxn) {
        if (!opts.commit) throw new DatabaseError('这条没法试跑');
        try {
          const r = await this.stream(sql, opts.params, opts.maxRows);
          return { affected: r.affected, ...(r.columns.length ? { rows: r } : {}) };
        } catch (e) {
          throw myErr(e);
        }
      }
      await this.simple('START TRANSACTION');
      let done = false;
      try {
        let sample: Rows | undefined;
        if (opts.preview) {
          const p = await this.stream(opts.preview, opts.params, SAMPLE_ROWS).catch(() => undefined);
          sample = p && { columns: p.columns, rows: p.rows, total: p.total, truncated: p.truncated };
        }
        const r = await this.stream(sql, opts.params, opts.maxRows);
        const out: WriteResult = { affected: r.affected, ...(r.columns.length ? { rows: r } : {}), sample };
        if (opts.expect != null && r.affected !== opts.expect) return { ...out, mismatch: true };
        if (opts.commit) {
          await this.simple('COMMIT');
          done = true;
        }
        return out;
      } catch (e) {
        throw myErr(e);
      } finally {
        if (!done) await this.simple('ROLLBACK').catch(() => { this.broken = true; });
      }
    });
  }

  async dryRunBlocker(tables: string[]): Promise<string | null> {
    if (!tables.length) return '认不出改的是哪张表';
    const names = tables.map((t) => {
      const parts = t.split('.').map((p) => p.replace(/^`|`$/g, '').replace(/``/g, '`'));
      return parts.length > 1 ? { schema: parts[0], table: parts[1] } : { schema: null, table: parts[0] };
    });
    const rows = (await this.simple(
      `SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE ${names.map(() => '(TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?)').join(' OR ')}`,
      names.flatMap((n) => [n.schema, n.table]),
    )) as [string, string | null][];
    for (const n of names) {
      const hit = rows.find((r) => r[0].toLowerCase() === n.table.toLowerCase());
      if (!hit) return `没找到表 ${n.table}（可能是视图，或者表名写错了）`;
      if (hit[1] !== 'InnoDB') return `表 ${n.table} 用的是 ${hit[1] ?? '视图'}，不是 InnoDB，改了撤回不了`;
    }
    return null;
  }

  close() {
    this.conn.end(() => {});
    this.onClose();
  }
}

// ---------- 连接 ----------

/** 连不上时说清楚为什么 */
export function explainConnectError(e: unknown, t: { kind: DbKind; host: string; port: number; database: string | null }, tunnelError?: string | null): string {
  if (tunnelError) return tunnelError;
  const x = e as { code?: string; errno?: number; message?: string };
  const msg = x.message ?? String(e);
  const where = `${t.host}:${t.port}`;
  if (x.code === 'ECONNREFUSED') return `${where} 拒绝连接：地址或端口不对，或者数据库没在运行、没有对外开放`;
  if (x.code === 'ENOTFOUND' || x.code === 'EAI_AGAIN') return `找不到 ${t.host} 这个地址，检查一下有没有写错`;
  if (x.code === 'ETIMEDOUT' || /timeout|timed out/i.test(msg)) return `连 ${where} 超时：检查网络、防火墙；云数据库要在白名单里加上这台电脑的 IP。只在服务器上连得到的，选「经过服务器连」`;
  if (x.code === 'ECONNRESET' || /Connection terminated unexpectedly|closed the connection/i.test(msg)) return `连上 ${where} 后被断开了：可能端口不是数据库的，或者数据库要求的加密方式不支持`;
  if (x.code === '28P01' || x.errno === 1045) return '用户名或密码不对';
  if (x.code === '3D000' || x.errno === 1049) return `没有「${t.database}」这个库`;
  if (x.code === '28000' && /pg_hba/.test(msg)) return '数据库不允许从这里连：它的 pg_hba.conf 没有放行这台电脑（或这个账号）';
  if (x.errno === 1130) return '数据库不允许从这里连：这个账号没有授权从这台电脑的地址登录';
  if (/authentication|auth_gssapi|SCRAM|caching_sha2/i.test(msg)) return `登录失败：${msg}`;
  return `连不上数据库：${msg}`;
}

export class DbClients {
  private readonly idle = new Map<string, { conn: Conn; timer: NodeJS.Timeout }>();

  constructor(private readonly databases: Databases, private readonly servers?: Servers, private readonly ssh?: Ssh) {
    databases.onChange = (id) => this.drop(id);
  }

  /** 打开一个连接。经过服务器的，先在服务器上接好；password 是要用的密码（'' 是没有密码） */
  async open(t: DbTarget, password: string, tls: boolean | null): Promise<Conn> {
    if (!isSqlDb(t.kind)) throw new DatabaseError('此连接类型使用独立的 Redis 或 Kafka 工具');
    let ep: Endpoint = { host: t.host, port: t.port, user: t.user, password, database: t.database };
    let tunnel: Awaited<ReturnType<Ssh['forward']>> | null = null;
    if (t.via) {
      const s = this.servers?.get(t.via);
      if (!s || !this.ssh) throw new DatabaseError('经过的那台服务器已经从 Kaze 里删掉了。编辑这个数据库，换一台服务器或者改成直接连');
      tunnel = await this.ssh.forward(s, t.host, t.port);
      ep = { ...ep, host: '127.0.0.1', port: tunnel.port };
    }
    const onClose = () => tunnel?.close();
    try {
      return t.kind === 'postgres' ? await PgConn.open(ep, tls, onClose) : await MyConn.open(ep, tls, onClose);
    } catch (e) {
      const why = explainConnectError(e, t, tunnel?.error());
      tunnel?.close();
      throw new DatabaseError(why);
    }
  }

  /** 试连一次：添加、编辑时检查能不能连上，顺便拿到版本和加密方式 */
  async probe(t: DbTarget, password: string): Promise<{ version: string | null; tls: boolean }> {
    if (t.kind === 'redis') {
      return this.redis(t, password, async (client) => {
        await client.ping();
        const info = await client.info('server').catch(() => '');
        return { version: /^redis_version:([^\r\n]+)/m.exec(info)?.[1] ?? null, tls: t.tls === true };
      });
    }
    if (t.kind === 'kafka') {
      const admin = kafkaConnection(t, password).admin();
      try {
        await admin.connect();
        await admin.describeCluster();
        return { version: null, tls: t.tls === true };
      } finally {
        await admin.disconnect();
      }
    }
    const c = await this.open(t, password, null);
    c.close();
    return { version: c.version, tls: c.tls };
  }

  redis<T>(t: DbTarget, password: string, work: Parameters<typeof withRedis<T>>[3], signal?: AbortSignal): Promise<T> {
    return withRedis(t, password, { servers: this.servers, ssh: this.ssh }, work, signal);
  }

  /** 用一个连接做事：有空闲的就用空闲的，用完放回去（两分钟没人用就关掉） */
  async use<T>(d: DbInfo, f: (c: Conn) => Promise<T>): Promise<T> {
    const parked = this.idle.get(d.id);
    let conn: Conn;
    if (parked) {
      clearTimeout(parked.timer);
      this.idle.delete(d.id);
      conn = parked.conn;
    } else {
      const password = this.databases.password(d.id);
      if (password === null) throw new DatabaseError('存的密码解不开了（系统钥匙串换过），到「服务器 → 数据库」里点「编辑」重新填一下密码');
      conn = await this.open(d, password, d.tls);
      if (conn.version !== d.version || conn.tls !== d.tls) this.databases.probed(d.id, conn.tls, conn.version);
    }
    try {
      return await f(conn);
    } finally {
      if (conn.broken || this.idle.has(d.id) || !this.databases.get(d.id)) conn.close();
      else this.idle.set(d.id, { conn, timer: setTimeout(() => this.drop(d.id), IDLE_MS).unref() });
    }
  }

  /** 关掉空闲的连接（数据库改了、删了，或者太久没用） */
  drop(id: string) {
    const p = this.idle.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.idle.delete(id);
    p.conn.close();
  }

  closeAll() {
    for (const id of [...this.idle.keys()]) this.drop(id);
  }
}
