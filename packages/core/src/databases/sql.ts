// 数据库上的 SQL 分几类：只看（直接执行，而且放在只读事务里跑，判断错了数据库也会拒绝写入）、
// 会改数据（按权限问用户，问之前先试跑数出影响多少行）、红线（任何权限下都要用户输入数据库名）、
// 不执行（读写数据库服务器上的文件、自己管事务、改会话设置）。判断全靠这里的规则，不靠模型自觉：
// 先按 MySQL / PostgreSQL 各自的写法切成词（字符串、注释、带引号的名字都认得），一次只认一条语句。
import type { DbKind } from './databases.ts';

type Tok = { t: 'word' | 'ident' | 'str' | 'num' | 'op'; v: string; up: string; depth: number; at: number; end: number };

export type SqlClass =
  | { kind: 'read' }
  /**
   * 会改数据。op：给人看的「UPDATE orders」；dml：INSERT / UPDATE / DELETE 这类能试跑的；
   * tables：语句里提到的表（MySQL 试跑前看是不是 InnoDB）；preview：改之前看会改到哪几行的 SELECT；
   * noTxn：PostgreSQL 里不能放进事务的（VACUUM、CONCURRENTLY…）
   */
  | { kind: 'write'; op: string; dml: boolean; tables: string[]; preview: string | null; noTxn?: boolean; returning?: boolean }
  | { kind: 'redline'; why: string; op: string; dml: boolean; tables: string[]; preview: string | null; noTxn?: boolean; returning?: boolean }
  /** 不执行：why 是给模型的一句话 */
  | { kind: 'blocked'; why: string };

// ---------- 切词 ----------

export class SqlSyntaxError extends Error {}

function lex(sql: string, kind: DbKind): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  let depth = 0;
  /** MySQL 的 /*! … *\/ 里面的内容会被执行，当成正常的 SQL 切 */
  let execComment = 0;
  const n = sql.length;
  const push = (t: Tok['t'], v: string, at: number) => out.push({ t, v, up: t === 'word' ? v.toUpperCase() : v, depth, at, end: i });
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    // 注释
    if (c === '-' && d === '-' && (kind === 'postgres' || i + 2 >= n || /[\s]/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '#' && kind === 'mysql') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && d === '*') {
      if (kind === 'mysql' && sql[i + 2] === '!') {
        i += 3;
        while (i < n && /\d/.test(sql[i])) i++;
        execComment++;
        continue;
      }
      // PostgreSQL 的注释可以套着写
      let level = 0;
      while (i < n) {
        if (sql[i] === '/' && sql[i + 1] === '*') { level++; i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') { level--; i += 2; if (level === 0 || kind === 'mysql') break; continue; }
        i++;
      }
      if (level > 0 && kind === 'postgres') throw new SqlSyntaxError('注释没有结束（少了 */）');
      continue;
    }
    if (c === '*' && d === '/' && execComment > 0) { execComment--; i += 2; continue; }
    // 字符串
    const start = i;
    const quoted = (q: string, backslash: boolean) => {
      i++;
      while (i < n) {
        if (backslash && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === q) {
          if (sql[i + 1] === q) { i += 2; continue; }
          i++;
          return;
        }
        i++;
      }
      throw new SqlSyntaxError(`${q === '`' || (q === '"' && kind === 'postgres') ? '名字' : '字符串'}的引号没有配对`);
    };
    if (c === "'") { quoted("'", kind === 'mysql'); push('str', sql.slice(start, i), start); continue; }
    if (kind === 'postgres' && (c === 'E' || c === 'e') && d === "'") { i++; quoted("'", true); push('str', sql.slice(start, i), start); continue; }
    if (c === '"') { quoted('"', kind === 'mysql'); push(kind === 'mysql' ? 'str' : 'ident', sql.slice(start, i), start); continue; }
    if (c === '`' && kind === 'mysql') { quoted('`', false); push('ident', sql.slice(start, i), start); continue; }
    if (c === '$' && kind === 'postgres') {
      const m = /^\$([A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/.exec(sql.slice(i));
      if (m) {
        const close = sql.indexOf(m[0], i + m[0].length);
        if (close < 0) throw new SqlSyntaxError(`${m[0]} 开头的字符串没有结束`);
        i = close + m[0].length;
        push('str', sql.slice(start, i), start);
        continue;
      }
    }
    // 词、数字
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      while (i < n && /[\w$\u0080-￿]/.test(sql[i])) i++;
      push('word', sql.slice(start, i), start);
      continue;
    }
    if (/\d/.test(c) || (c === '.' && /\d/.test(d ?? ''))) {
      while (i < n && /[\w.]/.test(sql[i])) i++;
      push('num', sql.slice(start, i), start);
      continue;
    }
    if (c === '(') { i++; push('op', c, start); depth++; continue; }
    if (c === ')') { depth--; i++; push('op', c, start); continue; }
    // 两个字符的运算符
    const two = c + (d ?? '');
    if (['<>', '!=', '>=', '<=', '::', '||', '->', '=>'].includes(two)) { i += 2; push('op', two, start); continue; }
    i++;
    push('op', c, start);
  }
  return out;
}

/** 按顶层的分号切成一条条语句（空的不算） */
function statements(toks: Tok[]): Tok[][] {
  const out: Tok[][] = [];
  let cur: Tok[] = [];
  for (const t of toks) {
    if (t.t === 'op' && t.v === ';' && t.depth === 0) {
      if (cur.length) out.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

// ---------- 分类 ----------

const READ_START = new Set(['SELECT', 'WITH', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC', 'TABLE', 'VALUES']);
/** 在只看的语句里出现就不算只看 */
const WRITE_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'UPSERT', 'TRUNCATE', 'DROP', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'CALL', 'COPY']);
const TXN = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'END', 'ABORT', 'XA', 'PREPARE', 'DEALLOCATE', 'EXECUTE']);

/** 只看的语句里调用了这些函数：读写数据库服务器上的文件、连别的数据库 */
const FILE_FUNCS = new Set(['PG_READ_FILE', 'PG_READ_BINARY_FILE', 'PG_LS_DIR', 'PG_STAT_FILE', 'LO_IMPORT', 'LO_EXPORT', 'LOAD_FILE', 'DBLINK', 'DBLINK_EXEC', 'DBLINK_CONNECT', 'PG_LS_LOGDIR', 'PG_LS_WALDIR', 'PG_LS_TMPDIR']);
/** 会断开别人的连接、改服务器设置的函数：红线 */
const ADMIN_FUNCS: Record<string, string> = {
  PG_TERMINATE_BACKEND: '会断开别人的数据库连接', PG_CANCEL_BACKEND: '会打断别人正在跑的查询', PG_RELOAD_CONF: '会让数据库重新读配置',
  PG_ROTATE_LOGFILE: '会切换数据库的日志文件', PG_SWITCH_WAL: '会切换数据库的 WAL 日志', PG_CREATE_RESTORE_POINT: '会在数据库里建还原点',
  PG_PROMOTE: '会把备库提升成主库', SET_CONFIG: '会改数据库设置', LO_UNLINK: '会删掉数据库里的大对象',
};
const LOCK_FUNCS = new Set(['GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'PG_ADVISORY_LOCK', 'PG_ADVISORY_XACT_LOCK', 'PG_TRY_ADVISORY_LOCK', 'PG_ADVISORY_UNLOCK', 'PG_ADVISORY_UNLOCK_ALL']);

/** 动了就是红线的语句，后面跟着原因 */
const REDLINE_START: Record<string, string> = {
  DROP: '会删掉整个对象（表、库、索引…），删了数据就没了',
  TRUNCATE: '会清空整张表，没法撤销',
  ALTER: '会改表结构或数据库设置，大表上可能锁表很久，MySQL 里没法撤销',
  RENAME: '会改表名，用到这张表的程序会出错',
  GRANT: '会改账号权限', REVOKE: '会改账号权限',
  FLUSH: '会刷新数据库的缓存、日志或权限', RESET: '会重置数据库的状态', PURGE: '会删掉数据库的日志',
  KILL: '会断开别人的数据库连接', SHUTDOWN: '会关掉数据库', RESTART: '会重启数据库',
  INSTALL: '会给数据库装插件', UNINSTALL: '会卸载数据库插件',
  CALL: '会调用存储过程，Kaze 看不出它里面会改什么', DO: '会执行一段代码，Kaze 看不出它会改什么',
  IMPORT: '会往数据库里导入文件',
  SECURITY: '会改安全设置', REASSIGN: '会把对象转给别的账号', REFRESH: '会重新生成物化视图', DISCARD: '会清掉会话状态',
};

/** CREATE 后面跟这些：红线 */
const CREATE_REDLINE: Record<string, string> = {
  USER: '会新建数据库账号', ROLE: '会新建数据库账号', DATABASE: '会新建一个库', SCHEMA: '会新建一个库',
  FUNCTION: '会往数据库里放一段代码', PROCEDURE: '会往数据库里放一段代码', TRIGGER: '会加触发器，以后改这张表都会自动执行它',
  EXTENSION: '会给数据库装扩展', EVENT: '会加定时执行的任务', RULE: '会改写这张表上的操作', SERVER: '会连接外部数据库', LANGUAGE: '会给数据库装语言',
  POLICY: '会改行级权限', PUBLICATION: '会改数据同步设置', SUBSCRIPTION: '会改数据同步设置', TABLESPACE: '会改数据存放的位置',
};

/** 名字（可能带库名、加引号）：取原样 */
function qualifiedName(toks: Tok[], i: number): { name: string; next: number } | null {
  const part = (t?: Tok) => t && (t.t === 'ident' || (t.t === 'word' && !CLAUSE.has(t.up)));
  if (!part(toks[i])) return null;
  let name = toks[i].v;
  let j = i + 1;
  while (toks[j]?.v === '.' && part(toks[j + 1])) {
    name += `.${toks[j + 1].v}`;
    j += 2;
  }
  return { name, next: j };
}

const CLAUSE = new Set(['SET', 'WHERE', 'FROM', 'USING', 'ORDER', 'LIMIT', 'RETURNING', 'VALUES', 'SELECT', 'ON', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'AS', 'ONLY', 'DEFAULT', 'WITH', 'GROUP', 'HAVING', 'UNION', 'PARTITION']);

/** 语句里提到的表：FROM、JOIN、INTO、UPDATE、USING 后面的名字 */
function tablesOf(toks: Tok[]): string[] {
  const out = new Set<string>();
  toks.forEach((t, i) => {
    if (t.t !== 'word' || !['FROM', 'JOIN', 'INTO', 'UPDATE', 'USING', 'TABLE'].includes(t.up)) return;
    let j = i + 1;
    while (toks[j]?.t === 'word' && ['ONLY', 'LOW_PRIORITY', 'IGNORE', 'QUICK', 'DELAYED', 'HIGH_PRIORITY', 'LATERAL'].includes(toks[j].up)) j++;
    const q = qualifiedName(toks, j);
    // FROM 后面跟括号的是函数（generate_series(…)），INTO 后面的括号是列名
    if (q && (toks[q.next]?.v !== '(' || t.up === 'INTO' || t.up === 'TABLE')) out.add(q.name);
  });
  return [...out];
}

/** 顶层第一个这个词的位置 */
const topIndex = (toks: Tok[], word: string, from = 0) => {
  const d = toks[0]?.depth ?? 0;
  for (let i = from; i < toks.length; i++) if (toks[i].depth === d && toks[i].t === 'word' && toks[i].up === word) return i;
  return -1;
};

/** 条件是不是永远成立：TRUE、1、1=1、'a'='a'、x=x、1<>2、任何一段 OR 成立都算 */
function triviallyTrue(cond: Tok[]): boolean {
  if (!cond.length) return true;
  // 按顶层的 OR 拆开
  const base = cond[0].depth;
  const parts: Tok[][] = [[]];
  for (const t of cond) {
    if (t.depth === base && t.t === 'word' && t.up === 'OR') parts.push([]);
    else if (t.depth === base && t.v === '||' ) parts.push([]);
    else parts[parts.length - 1].push(t);
  }
  return parts.some((p) => {
    // 去掉外面包着的括号
    while (p.length >= 2 && p[0].v === '(' && p[p.length - 1].v === ')' && p[p.length - 1].depth === p[0].depth) {
      const inner = p.slice(1, -1);
      if (inner.some((t) => t.depth <= p[0].depth)) break;
      p = inner;
    }
    if (p.length && p[0].depth !== base && p.every((t) => t.depth > base)) return triviallyTrue(p);
    const s = p.map((t) => t.up).join(' ');
    if (/^(TRUE|NOT FALSE|NOT 0|NOT NULL IS NULL)$/.test(s)) return true;
    if (p.length === 1 && p[0].t === 'num' && Number(p[0].v) !== 0) return true;
    if (p.length === 1 && p[0].t === 'str' && /^'[1-9]/.test(p[0].v)) return true;
    if (p.length === 3 && ['=', '>=', '<=', '<=>'].includes(p[1].v) && p[0].up === p[2].up && p[0].t !== 'op') return true;
    if (p.length === 3 && ['<>', '!='].includes(p[1].v) && p[0].t !== 'op' && p[0].t !== 'word' && p[2].t !== 'word' && p[0].t !== 'ident' && p[2].t !== 'ident' && p[0].up !== p[2].up) return true;
    if (p.length === 4 && p[0].t !== 'word' && p[0].t !== 'ident' && p[1].up === 'IS' && p[2].up === 'NOT' && p[3].up === 'NULL') return true;
    if (p.length === 3 && p[1].up === 'LIKE' && /^'%+'$/.test(p[2].v)) return true;
    return false;
  });
}

/** UPDATE / DELETE：改之前看看会改到哪些行的 SELECT（只认单表的写法，认不出就不给） */
function previewOf(sql: string, toks: Tok[], verb: 'UPDATE' | 'DELETE'): string | null {
  const where = topIndex(toks, 'WHERE');
  const ret = topIndex(toks, 'RETURNING');
  const last = ret >= 0 ? ret - 1 : toks.length - 1;
  let i = 1;
  while (toks[i]?.t === 'word' && ['LOW_PRIORITY', 'QUICK', 'IGNORE', 'ONLY'].includes(toks[i].up)) i++;
  if (verb === 'DELETE') {
    if (toks[i]?.up !== 'FROM') return null;
    i++;
    if (toks[i]?.up === 'ONLY') i++;
  }
  const q = qualifiedName(toks, i);
  if (!q) return null;
  let j = q.next;
  // 别名
  if (toks[j]?.up === 'AS') j++;
  const alias = toks[j] && (toks[j].t === 'ident' || (toks[j].t === 'word' && !CLAUSE.has(toks[j].up))) ? toks[j].v : null;
  if (alias) j++;
  const next = toks[j];
  if (verb === 'UPDATE') {
    if (next?.up !== 'SET') return null;
    // UPDATE … SET … FROM（PostgreSQL 多表）认不出
    if (topIndex(toks, 'FROM', j) >= 0) return null;
  } else if (next && !['WHERE', 'ORDER', 'LIMIT', 'RETURNING'].includes(next.up)) return null;
  // 改之前的样子：同样的条件、排序、条数（UPDATE 跳过 SET 那一段）
  const from = where >= 0 ? where : Math.min(...['ORDER', 'LIMIT'].map((w) => topIndex(toks, w, j)).filter((x) => x >= 0), Infinity);
  const cond = Number.isFinite(from) && from <= last ? sql.slice(toks[from].at, toks[last].end) : '';
  return `SELECT * FROM ${q.name}${alias ? ` ${alias}` : ''}${cond ? ` ${cond}` : ''}`;
}

/** 给人看的「UPDATE orders」 */
const opLabel = (verb: string, tables: string[]) => (tables[0] ? `${verb} ${tables[0]}` : verb);

/**
 * 判断一条 SQL。多条（分号隔开）不执行；注释、字符串里的东西不算。
 * 拿不准的一律不算只看。
 */
export function classifySql(sql: string, kind: DbKind): SqlClass {
  let toks: Tok[];
  try {
    toks = lex(sql, kind);
  } catch (e) {
    return { kind: 'blocked', why: `这条 SQL 写得不完整：${(e as Error).message}。改好再执行` };
  }
  const stmts = statements(toks);
  if (!stmts.length) return { kind: 'blocked', why: 'SQL 是空的' };
  if (stmts.length > 1) return { kind: 'blocked', why: `一次只执行一条 SQL，这里有 ${stmts.length} 条。分开一条一条执行；要插很多行，写成一条 INSERT … VALUES (…), (…)` };
  return classify(sql, stmts[0], kind);
}

function classify(sql: string, toks: Tok[], kind: DbKind): SqlClass {
  // (SELECT …) UNION … 这种开头是括号
  let k = 0;
  while (toks[k]?.v === '(') k++;
  const first = toks[k];
  if (!first || first.t !== 'word') return { kind: 'write', op: '执行 SQL', dml: false, tables: [], preview: null };
  const verb = first.up;
  const words = toks.filter((t) => t.t === 'word');
  const has = (w: string) => words.some((t) => t.up === w);
  const tables = tablesOf(toks);
  const funcs = toks.filter((t, i) => t.t === 'word' && toks[i + 1]?.v === '(').map((t) => t.up);

  if (TXN.has(verb) || (verb === 'SET' && toks[k + 1]?.up === 'TRANSACTION')) {
    return { kind: 'blocked', why: 'Kaze 自己管事务：每条 SQL 单独执行，只看的放在只读事务里，改数据的试跑后经过确认再提交。不要自己写 BEGIN / COMMIT / ROLLBACK' };
  }
  if (verb === 'SET' || verb === 'USE') {
    return { kind: 'blocked', why: '每条 SQL 是单独执行的，SET / USE 这类设置不会留到下一条。要查别的库，在表名前写库名（比如 shop.orders）' };
  }
  if (verb === 'LOCK' || verb === 'UNLOCK' || verb === 'HANDLER' || verb === 'LISTEN' || verb === 'NOTIFY' || verb === 'UNLISTEN') {
    return { kind: 'blocked', why: `Kaze 不执行 ${verb}：每条 SQL 单独执行，锁和监听留不到下一条` };
  }
  if (verb === 'COPY' || verb === 'LOAD' || has('OUTFILE') || has('DUMPFILE')) {
    return { kind: 'blocked', why: '这条会在数据库服务器上读写文件（或者执行程序），Kaze 不用这类写法。查数据用 SELECT，结果会直接显示' };
  }
  const file = funcs.find((f) => FILE_FUNCS.has(f));
  if (file) return { kind: 'blocked', why: `${file.toLowerCase()} 会读写数据库服务器上的文件或者连别的数据库，Kaze 不用它` };

  if (READ_START.has(verb)) {
    // EXPLAIN ANALYZE 真的会执行后面那条：按后面那条算
    if (verb === 'EXPLAIN') {
      const analyze = toks.findIndex((t) => t.t === 'word' && t.up === 'ANALYZE');
      if (analyze >= 0) {
        const inner = toks.findIndex((t, i) => i > analyze && t.depth === first.depth && t.t === 'word' && !['ANALYZE', 'VERBOSE', 'FORMAT', 'TREE', 'JSON', 'TEXT', 'BUFFERS', 'COSTS', 'TIMING', 'SETTINGS', 'WAL', 'SUMMARY', 'TRUE', 'FALSE', 'ON', 'OFF', 'FOR', 'CONNECTION'].includes(t.up));
        if (inner >= 0) {
          const c = classify(sql, toks.slice(inner), kind);
          if (c.kind !== 'read') return c;
        }
      }
    }
    const admin = funcs.find((f) => ADMIN_FUNCS[f]);
    if (admin) return { kind: 'redline', why: ADMIN_FUNCS[admin], op: admin.toLowerCase(), dml: false, tables: [], preview: null };
    const write = words.find((t, i) => {
      if (!WRITE_WORDS.has(t.up)) return false;
      const prev = words[i - 1]?.up;
      // FOR UPDATE、ON UPDATE、KEY UPDATE 不是改数据（FOR UPDATE 下面单独算）
      if (t.up === 'UPDATE' && (prev === 'FOR' || prev === 'ON' || prev === 'KEY' || prev === 'NO')) return false;
      // REPLACE(…)、INSERT(…)、TRUNCATE(…) 是 MySQL 的字符串、数字函数
      if (['REPLACE', 'INSERT', 'TRUNCATE'].includes(t.up) && toks[toks.indexOf(t) + 1]?.v === '(') return false;
      return true;
    });
    if (write) {
      // WITH … 里面带 INSERT / UPDATE / DELETE：按改数据算，没法单表试跑
      return { kind: 'write', op: opLabel(write.up, tablesOf(toks.slice(toks.indexOf(write)))), dml: ['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE'].includes(write.up), tables, preview: null, returning: true };
    }
    if (funcs.some((f) => LOCK_FUNCS.has(f)) || /\bFOR (UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)\b|\bLOCK IN SHARE MODE\b/.test(words.map((t) => t.up).join(' '))) {
      return { kind: 'blocked', why: '这条会加锁。Kaze 每条 SQL 单独执行、执行完就结束，锁没有用。去掉 FOR UPDATE / 加锁函数再查' };
    }
    // SELECT … INTO 新表（PostgreSQL）；INTO @变量（MySQL）没关系
    const into = toks.findIndex((t) => t.t === 'word' && t.up === 'INTO');
    if (into >= 0 && !(kind === 'mysql' && toks[into + 1]?.v === '@')) {
      return { kind: 'write', op: 'SELECT INTO', dml: false, tables, preview: null };
    }
    return { kind: 'read' };
  }

  if (verb === 'INSERT' || verb === 'REPLACE' || verb === 'MERGE' || verb === 'UPSERT') {
    return { kind: 'write', op: opLabel(verb, tables), dml: true, tables, preview: null, returning: has('RETURNING') };
  }
  if (verb === 'UPDATE' || verb === 'DELETE') {
    const where = topIndex(toks, 'WHERE');
    const preview = previewOf(sql, toks.slice(k), verb);
    const base = { op: opLabel(verb, tables), dml: true, tables, preview, returning: has('RETURNING') };
    if (where < 0) return { kind: 'redline', why: `没有 WHERE 条件，会${verb === 'DELETE' ? '删掉' : '改掉'}整张表的每一行`, ...base };
    const stop = ['ORDER', 'LIMIT', 'RETURNING'].map((w) => topIndex(toks, w, where)).filter((x) => x > 0);
    const cond = toks.slice(where + 1, stop.length ? Math.min(...stop) : toks.length);
    if (triviallyTrue(cond)) return { kind: 'redline', why: `WHERE 条件永远成立，等于${verb === 'DELETE' ? '删掉' : '改掉'}整张表`, ...base };
    return { kind: 'write', ...base };
  }
  if (verb === 'CREATE') {
    const words2 = toks.slice(k + 1, k + 5).filter((t) => t.t === 'word').map((t) => t.up);
    const what = words2.find((w) => CREATE_REDLINE[w] || ['TABLE', 'INDEX', 'VIEW', 'SEQUENCE', 'TYPE', 'DOMAIN'].includes(w)) ?? words2[0] ?? '';
    const concurrently = has('CONCURRENTLY');
    if (CREATE_REDLINE[what]) return { kind: 'redline', why: CREATE_REDLINE[what], op: `CREATE ${what}`, dml: false, tables, preview: null, noTxn: what === 'DATABASE' };
    return { kind: 'write', op: `CREATE ${what}`.trim(), dml: false, tables, preview: null, noTxn: concurrently };
  }
  if (REDLINE_START[verb]) {
    const noTxn = has('CONCURRENTLY') || (verb === 'DROP' && toks[k + 1]?.up === 'DATABASE') || (verb === 'ALTER' && toks[k + 1]?.up === 'SYSTEM');
    return { kind: 'redline', why: REDLINE_START[verb], op: opLabel(verb, tables), dml: false, tables, preview: null, noTxn };
  }
  if (verb === 'VACUUM' || verb === 'ANALYZE' || verb === 'REINDEX' || verb === 'CLUSTER' || verb === 'OPTIMIZE' || verb === 'REPAIR' || verb === 'CHECK' || verb === 'CHECKSUM' || verb === 'COMMENT') {
    return { kind: 'write', op: opLabel(verb, tables), dml: false, tables, preview: null, noTxn: verb === 'VACUUM' || (verb === 'REINDEX' && has('CONCURRENTLY')) };
  }
  // 认不出来的：不算只看
  return { kind: 'write', op: verb, dml: false, tables, preview: null };
}

// ---------- 结果 ----------

/** 名字像密码、密钥的列：内容整个打码 */
export const SECRET_COLUMN = /pass(word|wd)?|pwd|secret|token|api_?key|private_?key|salt|credential|otp_|totp|mfa_|2fa|auth_?key|access_?key|session_?key|signature/i;
