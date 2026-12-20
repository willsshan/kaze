// Kaze 用的数据库工具：看表结构（db_schema）、执行 SQL（db_query）。
// 每条 SQL 先过 sql.ts 的规则：只看的直接执行（放在只读事务里）；会改数据的按这个数据库的权限拦下、替你批准或问你，
// 问之前先试跑，告诉用户会改几行、改到的是哪几行；红线要用户输入数据库名。
// 所有操作记进这个数据库的操作记录；结果里像密码、密钥的内容先打码再给模型看。
import { Type, type Static, type TSchema } from 'typebox';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ApprovalRequest } from '../agent/approvals.ts';
import { MASK, maskSecrets } from '../ssh/policy.ts';
import type { Activity } from '../workspace/tools.ts';
import { DbQueryError, type Conn, type DbClients, type Rows } from './client.ts';
import type { ServerPerm } from '../ssh/servers.ts';
import { DB_LABEL, DatabaseError, isSqlDb, type Databases, type DbInfo, type DbLogKind } from './databases.ts';
import { classifySql, SECRET_COLUMN } from './sql.ts';

export type DbToolContext = {
  sessionId: string;
  databases: Databases;
  clients: DbClients;
  /** 连着数据库的对话：只能用这一个（数据库 id），database 可以不填 */
  only?: string;
  scopedDatabase?: (tool: string, name?: string) => DbInfo | undefined;
  /** 这个对话对这个数据库的权限（连着它的对话可以单独改）；不给就按数据库的设置 */
  perm?: (d: DbInfo) => ServerPerm;
  /** 请用户确认；定时任务里没人在场时按任务的授权单 */
  confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  /** 用户在这个对话里勾过「不再询问」 */
  remembered: (req: ApprovalRequest) => boolean;
  /** 定时任务在跑、用户不在场 */
  unattended: () => boolean;
};

const DEFAULT_ROWS = 100;
const MAX_ROWS = 500;
const DEFAULT_TIMEOUT = 30;
const MAX_TIMEOUT = 300;
/** 生产库上一次改这么多行以上，按红线处理 */
const BIG_CHANGE = 1_000;
/** 给模型看的：每格最多这么长，整个结果最多这么长 */
const CELL_CHARS = 300;
const RESULT_CHARS = 40_000;
/** 界面上显示几行、每格多长 */
const UI_ROWS = 100;
const UI_CELL = 1_000;

const text = (t: string, details: unknown = null): AgentToolResult<unknown> => ({ content: [{ type: 'text', text: t }], details });

function tool<P extends TSchema>(def: {
  name: string; label: string; description: string; parameters: P;
  execute: (params: Static<P>, signal: AbortSignal | undefined, id: string) => Promise<AgentToolResult<unknown>>;
}): AgentTool<P> {
  return { ...def, executionMode: 'sequential', execute: (id, params, signal) => def.execute(params as Static<P>, signal, id) };
}

const DENIED = '用户没有同意，这条 SQL 没有执行。停下来告诉用户你本来打算做什么，不要换别的写法绕过去。';
const READ_ONLY = (name: string, bound: boolean) =>
  `Kaze 已经拦下，这条 SQL 没有执行：数据库「${name}」现在是「只看」，只能执行查询。` +
  `停下来告诉用户你想改什么、为什么；用户可以${bound ? '在输入框下面把这个对话的权限换成' : '在「服务器 → 数据库」里把它改成'}「每步问我」。不要换别的写法绕过去。`;

// ---------- 结果 ----------

/** 打码：名字像密码、密钥的列整列打码；其余每格里像密钥、Token 的内容打码 */
export function maskRows(r: Rows): { rows: Rows; count: number } {
  let count = 0;
  const secretCols = r.columns.map((c) => SECRET_COLUMN.test(c));
  const rows = r.rows.map((row) => row.map((v, i) => {
    if (v === null || v === '') return v;
    if (secretCols[i]) {
      count++;
      return MASK;
    }
    const m = maskSecrets(v);
    count += m.count;
    return m.text;
  }));
  return { rows: { ...r, rows }, count };
}

const clip = (v: string, n: number) => (v.length > n ? `${v.slice(0, n)}…（共 ${v.length} 字）` : v);

/** 给模型看的表格：第一行是列名，| 隔开 */
export function formatRows(r: Rows, maxRows: number): string {
  if (!r.columns.length) return '（没有返回行）';
  const fmt = (v: string | null) => (v === null ? 'NULL' : v === '' ? "''" : clip(v, CELL_CHARS).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '\\n'));
  const lines = [r.columns.map((c) => fmt(c)).join(' | ')];
  let size = lines[0].length;
  let shown = 0;
  for (const row of r.rows) {
    const line = row.map(fmt).join(' | ');
    if (size + line.length > RESULT_CHARS) break;
    lines.push(line);
    size += line.length + 1;
    shown++;
  }
  const head = r.truncated
    ? `超过 ${maxRows} 行，只给你看前 ${shown} 行。要总数用 COUNT(*)，要看后面的用 LIMIT / OFFSET 分页。`
    : shown < r.rows.length ? `共 ${r.total} 行，内容太长，只给你看前 ${shown} 行。` : `共 ${r.total} 行。`;
  return `${head}\n${lines.join('\n')}`;
}

/** 界面上显示的那部分 */
const forUi = (r: Rows) => ({
  columns: r.columns,
  rows: r.rows.slice(0, UI_ROWS).map((row) => row.map((v) => (v === null ? null : clip(v, UI_CELL)))),
  total: r.total, truncated: r.truncated || r.rows.length > UI_ROWS,
});

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`;

// ---------- 表结构 ----------

type Q = (sql: string, params?: unknown[]) => Promise<(string | null)[][]>;

/** MySQL：表名可能写成 库.表、带反引号 */
const splitName = (t: string) => {
  const parts = t.split('.').map((p) => p.trim().replace(/^[`"]|[`"]$/g, ''));
  return parts.length > 1 ? { schema: parts[0], table: parts.slice(1).join('.') } : { schema: null, table: parts[0] };
};
const rowsNote = (n: string | null) => (n == null ? '' : `约 ${Number(n).toLocaleString('en-US')} 行`);

async function listTables(d: DbInfo, q: Q, schema: string | null): Promise<string> {
  if (d.kind === 'mysql') {
    const db = schema ?? d.database;
    if (!db) {
      const dbs = (await q('SHOW DATABASES')).map((r) => r[0]!).filter((n) => !['information_schema', 'mysql', 'performance_schema', 'sys'].includes(n));
      return `这个连接没有默认的库，有这些库：${dbs.join('、') || '（没有）'}。\n看某个库里的表，用 schema 参数；写 SQL 时表名前带库名，比如 ${dbs[0] ?? 'shop'}.orders。`;
    }
    const rows = await q('SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME LIMIT 2000', [db]);
    if (!rows.length) return `库 ${db} 里没有表（或者没有这个库、没有权限看）。`;
    return `库 ${db} 里有 ${rows.length} 张表：\n${rows.map(([n, type, cnt, comment]) => `- ${n}${type === 'VIEW' ? '（视图）' : ''}${cnt != null && type !== 'VIEW' ? ` ${rowsNote(cnt)}` : ''}${comment ? ` — ${comment}` : ''}`).join('\n')}`;
  }
  const rows = await q(`SELECT n.nspname, c.relname, c.relkind, CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, obj_description(c.oid, 'pg_class')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
      AND ($1::text IS NULL OR n.nspname = $1) ORDER BY 1, 2 LIMIT 2000`, [schema]);
  if (!rows.length) return schema ? `schema ${schema} 里没有表（或者没有权限看）。` : `库 ${d.database ?? 'postgres'} 里没有表（或者没有权限看）。`;
  const kind: Record<string, string> = { v: '（视图）', m: '（物化视图）', f: '（外部表）', p: '（分区表）' };
  const multi = new Set(rows.map((r) => r[0])).size > 1 || rows[0][0] !== 'public';
  return `库 ${d.database ?? 'postgres'} 里有 ${rows.length} 张表：\n${rows.map(([s, n, k, cnt, comment]) => `- ${multi ? `${s}.` : ''}${n}${kind[k!] ?? ''}${cnt != null && k !== 'v' ? ` ${rowsNote(cnt)}` : ''}${comment ? ` — ${comment}` : ''}`).join('\n')}`;
}

async function describeTable(d: DbInfo, q: Q, name: string): Promise<string> {
  if (d.kind === 'mysql') {
    const { schema, table } = splitName(name);
    const s = schema ?? d.database;
    const where = 'TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?';
    const meta = (await q(`SELECT TABLE_SCHEMA, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT, ENGINE FROM information_schema.TABLES WHERE ${where}`, [s, table]))[0];
    if (!meta) return `没找到表 ${name}${s ? '' : '（这个连接没有默认的库，表名前要带库名）'}。`;
    const cols = await q(`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE ${where} ORDER BY ORDINAL_POSITION`, [s, table]);
    const idx = await q(`SELECT INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) FROM information_schema.STATISTICS WHERE ${where} GROUP BY INDEX_NAME, NON_UNIQUE ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME`, [s, table]);
    const fks = await q(`SELECT COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE ${where} AND REFERENCED_TABLE_NAME IS NOT NULL`, [s, table]);
    const [db, type, cnt, comment, engine] = meta;
    const fk = new Map(fks.map(([c, rs, rt, rc]) => [c, `${rs === db ? '' : `${rs}.`}${rt}.${rc}`]));
    return [
      `表 ${db}.${table}${type === 'VIEW' ? '（视图）' : `（${[rowsNote(cnt), engine].filter(Boolean).join('，')}）`}${comment ? `：${comment}` : ''}`,
      '列：',
      ...cols.map(([n, t, nullable, def, key, extra, c]) => `- ${n} ${t}${nullable === 'NO' ? ' 不能为空' : ''}${def != null ? ` 默认 ${def}` : ''}${key === 'PRI' ? ' 主键' : key === 'UNI' ? ' 唯一' : ''}${extra ? ` ${extra}` : ''}${fk.has(n!) ? ` → ${fk.get(n!)}` : ''}${c ? ` — ${c}` : ''}`),
      ...(idx.length ? ['索引：', ...idx.map(([n, nonUnique, c]) => `- ${n}${nonUnique === '0' ? '（唯一）' : ''}：${c}`)] : []),
    ].join('\n');
  }
  const meta = (await q(`SELECT c.oid, n.nspname, c.relname, c.relkind, CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, obj_description(c.oid, 'pg_class')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass($1)`, [name]))[0];
  if (!meta) return `没找到表 ${name}（大小写敏感的名字要加双引号，别的 schema 里的写成 schema.表名）。`;
  const [oid, s, n, kind, cnt, comment] = meta;
  const cols = await q(`SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), col_description(a.attrelid, a.attnum), a.attidentity
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [oid]);
  const idx = await q(`SELECT i.relname, pg_get_indexdef(x.indexrelid), x.indisprimary FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
    WHERE x.indrelid = $1::oid ORDER BY x.indisprimary DESC, i.relname`, [oid]);
  const fks = await q(`SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::oid AND contype = 'f' ORDER BY conname`, [oid]);
  const kinds: Record<string, string> = { v: '视图', m: '物化视图', f: '外部表', p: '分区表' };
  return [
    `表 ${s}.${n}（${[kinds[kind!], rowsNote(cnt)].filter(Boolean).join('，') || '大小未知'}）${comment ? `：${comment}` : ''}`,
    '列：',
    ...cols.map(([c, t, notnull, def, desc, ident]) => `- ${c} ${t}${notnull === 't' ? ' 不能为空' : ''}${ident ? ' 自增（identity）' : def != null ? ` 默认 ${def}` : ''}${desc ? ` — ${desc}` : ''}`),
    ...(idx.length ? ['索引：', ...idx.map(([i, def, pk]) => `- ${i}${pk === 't' ? '（主键）' : ''}：${def}`)] : []),
    ...(fks.length ? ['外键：', ...fks.map(([c, def]) => `- ${c}：${def}`)] : []),
  ].join('\n');
}

// ---------- 工具 ----------

export function databaseTools(ctx: DbToolContext): AgentTool<any>[] {
  const available = () => ctx.databases.list().filter((d) => isSqlDb(d.kind));
  const names = () => available().map((d) => `「${d.name}」`).join('、');
  const find = (name?: string): DbInfo | string => {
    if (ctx.scopedDatabase) return ctx.scopedDatabase('db_query', name) ?? '指定数据库不在本轮范围内或已变更，请重新指定。';
    const want = name?.trim();
    if (ctx.only) {
      const d = ctx.databases.get(ctx.only);
      if (!d) return '这个对话连着的数据库已经从 Kaze 里删掉了，现在不能查。';
      if (!isSqlDb(d.kind)) return '请使用该连接的 Redis 或 Kafka 工具。';
      const other = want ? ctx.databases.find(want) : undefined;
      if (other && other.id !== d.id) return `这个对话只连着数据库「${d.name}」，不能查「${other.name}」。要查别的数据库，请用户开一个普通对话，或者开一个连着那个数据库的对话。`;
      return d;
    }
    if (!want) {
      const all = available();
      return all.length === 1 ? all[0] : `要填 database：用哪个数据库。可以用的：${names() || '（还没有添加数据库）'}`;
    }
    const d = ctx.databases.find(want);
    return d && isSqlDb(d.kind) ? d : `没有叫「${want}」的 SQL 数据库。可以用的：${names() || '（还没有添加数据库）'}`;
  };

  const log = (d: DbInfo, kind: DbLogKind, sql: string, status: string, approved: string, extra: { rows?: number | null; durationMs?: number | null; output?: string } = {}) =>
    ctx.databases.log({ databaseId: d.id, sessionId: ctx.sessionId, kind, sql, status, approved, rows: extra.rows ?? null, durationMs: extra.durationMs ?? null, output: extra.output });

  const failText = (e: unknown) => (e instanceof DbQueryError || e instanceof DatabaseError ? e.message : `出错了：${(e as Error).message}`);
  const failStatus = (e: unknown) => (e instanceof DbQueryError ? e.status : 'failed');

  return [
    tool({
      name: 'db_schema',
      label: '看数据库的表结构',
      description:
        '看数据库里有哪些表，或者某几张表的结构（列、类型、注释、索引、外键）。写 SQL 之前先用它弄清楚表名和列名，不要猜。' +
        '不给 tables：列出表（MySQL 没有默认库时列出有哪些库）；给 tables：看这几张表的结构。',
      parameters: Type.Object({
        database: Type.Optional(Type.String({ description: '数据库的名字（用户在 Kaze 里起的名字）。对话连着数据库、或者只有一个数据库时可以不填' })),
        schema: Type.Optional(Type.String({ description: '只看这个库（MySQL）或 schema（PostgreSQL）里的表' })),
        tables: Type.Optional(Type.Array(Type.String(), { description: '要看结构的表，最多 10 张。可以带库名 / schema，比如 shop.orders', maxItems: 10 })),
      }),
      execute: async ({ database, schema, tables }, signal) => {
        const d = find(database);
        if (typeof d === 'string') return text(d);
        try {
          const out = await ctx.clients.use(d, async (c: Conn) => {
            const q: Q = async (sql, params) => (await c.read(sql, { params, maxRows: 2_000, timeoutMs: 15_000, signal })).rows;
            if (!tables?.length) return listTables(d, q, schema?.trim() || null);
            const parts: string[] = [];
            for (const t of tables.slice(0, 10)) parts.push(await describeTable(d, q, schema && !t.includes('.') ? `${schema}.${t}` : t));
            return parts.join('\n\n');
          });
          ctx.databases.touch(d.id);
          return text(`${DB_LABEL[d.kind]} ${d.version ?? ''}`.trim() + `，数据库「${d.name}」\n${out}`);
        } catch (e) {
          return text(`没看成：${failText(e)}`);
        }
      },
    }),
    tool({
      name: 'db_query',
      label: '在数据库上执行 SQL',
      description:
        `在数据库上执行一条 SQL，返回结果（默认最多 ${DEFAULT_ROWS} 行，max_rows 最多 ${MAX_ROWS}）。一次只能一条，不要写 BEGIN / COMMIT / SET / USE。` +
        '查询（SELECT、SHOW、EXPLAIN）直接执行，放在只读事务里；会改数据的（INSERT、UPDATE、DELETE、改表结构）按数据库的权限可能被拦下或先请用户确认：' +
        'Kaze 会先试跑，告诉用户会改几行，用户同意了才真正执行。会改数据的必须写清楚 effect 和 impact。' +
        '连通性检查只用 SELECT 1。需要核对表结构时才用 db_schema。大表查询带 WHERE 和 LIMIT，数行数用 COUNT(*)。结果里像密码、密钥的列会打码。',
      parameters: Type.Object({
        database: Type.Optional(Type.String({ description: '数据库的名字（用户在 Kaze 里起的名字）。对话连着数据库、或者只有一个数据库时可以不填' })),
        sql: Type.String({ description: '一条 SQL' }),
        reason: Type.String({ description: '为什么要执行，一句话，用户确认时会看到' }),
        effect: Type.Optional(Type.String({ description: '会改数据的必填：这条 SQL 做什么，用大白话说，不懂技术的人也能看懂' })),
        impact: Type.Optional(Type.String({ description: '会改数据的必填：会影响什么（哪些数据会变、会不会影响正在用的程序）、能不能恢复' })),
        max_rows: Type.Optional(Type.Number({ description: `最多返回几行，默认 ${DEFAULT_ROWS}` })),
        timeout_seconds: Type.Optional(Type.Number({ description: `超时秒数，默认 ${DEFAULT_TIMEOUT}，最长 ${MAX_TIMEOUT}` })),
      }),
      execute: async ({ database, sql, reason, effect, impact, max_rows, timeout_seconds }, signal, id) => {
        const d = find(database);
        if (typeof d === 'string') return text(d);
        const cls = classifySql(sql, d.kind);
        const base = { kind: 'sql' as const, id, database: d.name, env: d.env, sql: sql.trim() };
        const maxRows = Math.min(Math.max(Math.round(max_rows ?? DEFAULT_ROWS), 1), MAX_ROWS);
        const timeoutMs = Math.min(Math.max(timeout_seconds ?? DEFAULT_TIMEOUT, 1), MAX_TIMEOUT) * 1000;

        if (cls.kind === 'blocked') {
          log(d, 'read', sql, 'blocked', `拦下：${cls.why}`);
          const activity: Activity = { ...base, status: 'blocked', note: cls.why };
          return text(`Kaze 没有执行：${cls.why}。`, { activity });
        }

        // ---------- 只看 ----------
        if (cls.kind === 'read') {
          const t0 = Date.now();
          try {
            const r = await ctx.clients.use(d, (c) => c.read(sql, { timeoutMs, maxRows, signal }));
            const durationMs = Date.now() - t0;
            const masked = maskRows(r);
            ctx.databases.touch(d.id);
            log(d, 'read', sql, 'done', '只看，自动执行', { rows: r.total, durationMs, output: formatRows(masked.rows, maxRows) });
            const note = masked.count ? `结果里有 ${masked.count} 处像密码或密钥的内容，已经打码，没给 AI 看` : undefined;
            const activity: Activity = { ...base, status: 'done', readOnly: true, durationMs, ...forUi(masked.rows), ...(note ? { note } : {}) };
            return text(`用时 ${seconds(durationMs)}。${formatRows(masked.rows, maxRows)}${masked.count ? `\n\n（有 ${masked.count} 处密码或密钥已经打码，你看不到原文，也不要想办法去看。）` : ''}`, { activity });
          } catch (e) {
            const durationMs = Date.now() - t0;
            if (e instanceof DbQueryError && e.readOnlyViolation) {
              log(d, 'read', sql, 'blocked', '拦下：看起来是查询，其实会改数据');
              const activity: Activity = { ...base, status: 'blocked', note: '看起来是查询，其实会改数据，数据库在只读模式下拒绝了' };
              return text('这条看起来是查询，其实会改数据（调用了会写数据的函数之类），数据库在只读模式下拒绝了，什么都没改。真要改数据，写成明确的 INSERT / UPDATE / DELETE，让用户确认。', { activity });
            }
            const status = failStatus(e);
            log(d, 'read', sql, status, '只看，自动执行', { durationMs, output: failText(e) });
            const activity: Activity = { ...base, status, readOnly: true, durationMs, error: failText(e) };
            return text(`没执行成功：${failText(e)}`, { activity });
          }
        }

        // ---------- 会改数据 ----------
        const kind: DbLogKind = cls.kind === 'redline' ? 'redline' : 'write';
        const perm = ctx.perm?.(d) ?? d.perm;
        if (perm === 'read') {
          log(d, kind, sql, 'blocked', '拦下：这个数据库是「只看」');
          const activity: Activity = { ...base, status: 'blocked', blocked: 'readonly', note: `数据库「${d.name}」${ctx.only ? '在这个对话里' : ''}是「只看」，会改数据的 SQL 不执行` };
          return text(READ_ONLY(d.name, !!ctx.only), { activity });
        }
        // MySQL 的表结构改动会自动提交，没法放进事务
        const noTxn = cls.noTxn || (d.kind === 'mysql' && !cls.dml);
        // 先试跑：事务里执行、数出影响几行、撤回
        let affected: number | null = null;
        let sample: Rows | undefined;
        let dryNote: string | null = null;
        if (cls.dml && !noTxn) {
          try {
            const blocker = await ctx.clients.use(d, (c) => c.dryRunBlocker(cls.tables));
            if (blocker) dryNote = `没有试跑：${blocker}`;
            else {
              const r = await ctx.clients.use(d, (c) => c.write(sql, { commit: false, preview: cls.preview, returning: cls.returning, timeoutMs, maxRows: 5, signal }));
              affected = r.affected;
              sample = r.sample && maskRows(r.sample).rows;
            }
          } catch (e) {
            const status = failStatus(e);
            log(d, kind, sql, status, '试跑出错，没执行', { output: failText(e) });
            const activity: Activity = { ...base, status, error: `试跑就出错了，没有执行：${failText(e)}` };
            return text(`试跑就出错了，什么都没改，也没有问用户：${failText(e)}`, { activity });
          }
          if (affected === 0) {
            log(d, kind, sql, 'skipped', '试跑一行都不改，没执行', { rows: 0 });
            const activity: Activity = { ...base, status: 'skipped', affected: 0, note: '试跑：一行都不会改，所以没有执行，也没有问你' };
            return text('试跑结果：这条一行都不会改到，所以没有执行，也没有问用户。检查一下条件对不对（值、大小写、表名）。', { activity });
          }
        } else dryNote = cls.dml ? '这条不能放进事务里，没法试跑' : '改表结构、维护类的语句没法试跑，执行了就撤不回';
        const big = d.env === 'prod' && affected != null && affected >= BIG_CHANGE;
        const redline = cls.kind === 'redline' ? cls.why : big ? `会改 ${(affected ?? 0).toLocaleString('en-US')} 行，数量很大` : undefined;
        const req: Extract<ApprovalRequest, { kind: 'db_sql' }> = {
          kind: 'db_sql', database: d.id, databaseName: d.name, env: d.env, dbKind: d.kind, sql: sql.trim(), op: cls.op, reason: reason ?? '',
          ...(effect ? { effect } : {}), ...(impact ? { impact } : {}),
          affected, ...(sample?.columns.length ? { sample: forUi(sample) } : {}), ...(dryNote ? { dryRun: dryNote } : {}),
          ...(redline ? { redline } : {}),
        };
        let approved: string;
        let auto: string | undefined;
        if (perm === 'auto' && !redline && !ctx.unattended()) {
          auto = '测试数据库，不是红线';
          approved = `替你批准：${auto}`;
        } else {
          const remembered = ctx.remembered(req);
          if (!(await ctx.confirm(req, signal))) {
            log(d, kind, sql, 'denied', ctx.unattended() ? '定时任务里没人确认，没执行' : '你没有同意', { rows: affected });
            const activity: Activity = { ...base, status: 'denied', affected };
            return text(ctx.unattended() ? '现在是定时任务，用户不在场，会改数据的 SQL 不执行。在结果里说明需要用户做什么（用户可以在「提醒」页允许这一条）。' : DENIED, { activity });
          }
          approved = ctx.unattended() ? '你（定时任务授权过这一条）' : remembered ? '你（这个对话里不再询问）' : redline ? '你（输入了数据库名）' : '你';
        }
        const t0 = Date.now();
        try {
          const r = await ctx.clients.use(d, (c) => c.write(sql, { commit: true, expect: affected, returning: cls.returning, noTxn, timeoutMs, maxRows, signal }));
          const durationMs = Date.now() - t0;
          ctx.databases.touch(d.id);
          if (r.mismatch) {
            log(d, kind, sql, 'failed', approved, { rows: r.affected, durationMs, output: `试跑时影响 ${affected} 行，正式执行时变成 ${r.affected} 行，没有提交，什么都没改。` });
            const activity: Activity = { ...base, status: 'failed', durationMs, error: `试跑时 ${affected} 行，正式执行时变成 ${r.affected} 行（数据在这期间变了），为了安全没有提交，什么都没改` };
            return text(`没有提交，什么都没改：试跑时影响 ${affected} 行，正式执行时变成了 ${r.affected} 行（数据在这期间变了）。告诉用户这个情况；要继续就重新调用，会重新试跑、重新问用户。`, { activity });
          }
          const rows = r.rows && maskRows(r.rows).rows;
          log(d, kind, sql, 'done', approved, { rows: r.affected, durationMs, output: rows ? formatRows(rows, maxRows) : '' });
          const activity: Activity = { ...base, status: 'done', durationMs, affected: r.affected, ...(auto ? { auto } : {}), ...(rows?.columns.length ? forUi(rows) : {}) };
          return text(`已执行${r.affected != null ? `，${r.affected} 行受影响` : ''}，用时 ${seconds(durationMs)}。${rows?.columns.length ? `\n${formatRows(rows, maxRows)}` : ''}`, { activity });
        } catch (e) {
          const durationMs = Date.now() - t0;
          const status = failStatus(e);
          log(d, kind, sql, status, approved, { durationMs, output: failText(e) });
          const activity: Activity = { ...base, status, durationMs, error: failText(e) };
          return text(`没执行成功${noTxn ? '' : '，什么都没改（已经撤回）'}：${failText(e)}`, { activity });
        }
      },
    }),
  ];
}

export function describeDbTool(name: string, args: Record<string, unknown>): string | null {
  const a = (k: string) => String(args?.[k] ?? '');
  const db = a('database') ? `「${a('database')}」` : '数据库';
  if (name === 'db_schema') return Array.isArray(args?.tables) && args.tables.length ? `看${db}里 ${(args.tables as string[]).slice(0, 3).join('、')} 的表结构` : `看${db}里有哪些表`;
  if (name === 'db_query') {
    const sql = a('sql').replace(/\s+/g, ' ').trim();
    return `在${db}上执行 ${sql.length > 60 ? `${sql.slice(0, 60)}…` : sql}`;
  }
  return null;
}
