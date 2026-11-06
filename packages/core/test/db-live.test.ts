// 连真的数据库测：设了 KAZE_TEST_MYSQL / KAZE_TEST_PG（比如 mysql://root:密码@127.0.0.1:3306/shop）才跑。
// 库里要有 users（id, name, password_hash, api_token）和 orders（1500 行，status 是 paid / pending）两张表，
// MySQL 另外有一张 MyISAM 的 legacy 表。没设就跳过。
import { afterAll, describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Approvals, taskGrant, type ApprovalRequest } from '../src/agent/approvals.ts';
import { Databases, type DbKind } from '../src/databases/databases.ts';
import { DbClients } from '../src/databases/client.ts';
import { databaseTools } from '../src/databases/tools.ts';
import type { ServerEnv, ServerPerm } from '../src/ssh/servers.ts';

process.env.KAZE_CONFIG_KEY = 'ab'.repeat(32);

function parse(url: string) {
  const u = new URL(url);
  const kind: DbKind = u.protocol.startsWith('mysql') ? 'mysql' : 'postgres';
  return { kind, host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) || null };
}

const clientsToClose: DbClients[] = [];
afterAll(() => { for (const c of clientsToClose) c.closeAll(); });

function setup(url: string, opts: { env?: ServerEnv; perm?: ServerPerm; answer?: boolean; unattended?: boolean } = {}) {
  const store = new Store(':memory:');
  const databases = new Databases(store.db);
  const clients = new DbClients(databases);
  clientsToClose.push(clients);
  const t = parse(url);
  const d = databases.add({ ...t, via: null, name: '订单库', env: opts.env ?? 'prod', perm: opts.perm ?? 'ask', tls: null, version: null });
  const session = store.createSession('kaze', '新对话');
  const approvals = new Approvals();
  const asked: Extract<ApprovalRequest, { kind: 'db_sql' }>[] = [];
  const tools = Object.fromEntries(databaseTools({
    sessionId: session.id, databases, clients,
    confirm: async (req) => {
      if (approvals.isRemembered(session.id, req)) return true;
      asked.push(req as never);
      return opts.answer ?? true;
    },
    remembered: (req) => approvals.isRemembered(session.id, req),
    unattended: () => !!opts.unattended,
  }).map((x) => [x.name, x]));
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = await tools[name].execute('call-1', { database: '订单库', reason: '测试', ...args } as never);
    return { text: (r.content[0] as { text: string }).text, activity: (r.details as { activity?: Record<string, unknown> } | null)?.activity };
  };
  const scalar = async (sql: string) => {
    const r = await clients.use(databases.get(d.id)!, (c) => c.read(sql, { timeoutMs: 5_000, maxRows: 1 }));
    return r.rows[0]?.[0];
  };
  return { d, databases, clients, run, asked, scalar, kind: t.kind };
}

for (const [label, url] of [['MySQL', process.env.KAZE_TEST_MYSQL], ['PostgreSQL', process.env.KAZE_TEST_PG]] as const) {
  describe.skipIf(!url)(`真的数据库：${label}`, () => {
    it('连上时记下版本；查询直接执行，结果打码、有上限', async () => {
      const env = setup(url!);
      const r = await env.run('db_query', { sql: 'SELECT id, name, password_hash, api_token FROM users ORDER BY id' });
      expect(r.text).toContain('共 2 行');
      expect(r.text).toContain('张三');
      expect(r.text).not.toContain('$2b$12$');
      expect(r.text).not.toContain('tok_123456');
      expect(r.activity).toMatchObject({ kind: 'sql', status: 'done', readOnly: true, columns: ['id', 'name', 'password_hash', 'api_token'] });
      expect(env.databases.get(env.d.id)!.version).toMatch(/^\d+/);
      expect(env.asked).toHaveLength(0);

      const many = await env.run('db_query', { sql: 'SELECT id FROM orders ORDER BY id', max_rows: 10 });
      expect(many.text).toMatch(/超过 10 行，只给你看前 10 行/);
      expect((many.activity as { rows: unknown[] }).rows).toHaveLength(10);
    });

    it('表结构：列出表、看一张表', async () => {
      const env = setup(url!);
      const list = await env.run('db_schema', {});
      expect(list.text).toMatch(/orders/);
      expect(list.text).toMatch(/users/);
      const one = await env.run('db_schema', { tables: ['orders'] });
      expect(one.text).toMatch(/status/);
      expect(one.text).toMatch(/idx_status/);
      expect(one.text).toMatch(/users/);
      const missing = await env.run('db_schema', { tables: ['nope'] });
      expect(missing.text).toMatch(/没找到表 nope/);
    });

    it('改数据：先试跑数行数、给出会改到的行，同意后才执行', async () => {
      const env = setup(url!);
      const before = await env.scalar("SELECT COUNT(*) FROM orders WHERE status = 'paid'");
      const r = await env.run('db_query', { sql: "UPDATE orders SET status = 'refunded' WHERE id IN (1, 2, 3)", effect: '退款', impact: '三个订单' });
      expect(env.asked).toHaveLength(1);
      expect(env.asked[0]).toMatchObject({ kind: 'db_sql', op: 'UPDATE orders', affected: 3 });
      expect(env.asked[0].sample?.rows).toHaveLength(3);
      expect(r.text).toMatch(/3 行受影响/);
      expect(await env.scalar("SELECT COUNT(*) FROM orders WHERE status = 'refunded'")).toBe('3');
      // 改回去
      await env.run('db_query', { sql: "UPDATE orders SET status = CASE WHEN id % 3 = 0 THEN 'paid' ELSE 'pending' END WHERE id IN (1, 2, 3)" });
      expect(await env.scalar("SELECT COUNT(*) FROM orders WHERE status = 'paid'")).toBe(before);
    });

    it('用户没同意：什么都没改；试跑一行都不改：不问也不执行', async () => {
      const env = setup(url!, { answer: false });
      const r = await env.run('db_query', { sql: 'DELETE FROM orders WHERE id = 10' });
      expect(r.text).toMatch(/用户没有同意/);
      expect(await env.scalar('SELECT COUNT(*) FROM orders WHERE id = 10')).toBe('1');
      const zero = await env.run('db_query', { sql: 'DELETE FROM orders WHERE id = -1' });
      expect(zero.activity).toMatchObject({ status: 'skipped', affected: 0 });
      expect(env.asked).toHaveLength(1);
    });

    it('只看：改数据的拦下，数据库也不让查询偷偷写', async () => {
      const env = setup(url!, { perm: 'read' });
      const r = await env.run('db_query', { sql: 'DELETE FROM orders WHERE id = 10' });
      expect(r.text).toMatch(/只看/);
      expect(r.activity).toMatchObject({ status: 'blocked', blocked: 'readonly' });
      expect(env.asked).toHaveLength(0);
      const logs = env.databases.logs(env.d.id);
      expect(logs[0]).toMatchObject({ status: 'blocked', kind: 'write' });
    });

    it('生产库上一次改 1000 行以上：按红线，要输入数据库名', async () => {
      const env = setup(url!, { answer: false });
      await env.run('db_query', { sql: "UPDATE orders SET amount = amount WHERE status = 'pending'" });
      expect(env.asked[0]).toMatchObject({ affected: 1000, redline: expect.stringMatching(/1,000 行/) });
      // 测试库上不算红线
      const test = setup(url!, { env: 'test', perm: 'auto' });
      const r = await test.run('db_query', { sql: "UPDATE orders SET amount = amount WHERE status = 'pending'" });
      expect(test.asked).toHaveLength(0);
      expect(r.activity).toMatchObject({ status: 'done', auto: expect.any(String) });
    });

    it('没条件的 DELETE 是红线；「不再询问」不对红线生效', async () => {
      const env = setup(url!, { answer: false });
      const r = await env.run('db_query', { sql: 'DELETE FROM orders' });
      expect(env.asked[0]).toMatchObject({ redline: expect.stringMatching(/整张表/), affected: 1500 });
      expect(r.text).toMatch(/用户没有同意/);
      expect(await env.scalar('SELECT COUNT(*) FROM orders')).toBe('1500');
    });

    it('试跑后数据变了：行数对不上就不提交', async () => {
      const env = setup(url!);
      // 用户确认的时候，另一个连接插了一行
      const tools = databaseTools({
        sessionId: 's', databases: env.databases, clients: env.clients,
        confirm: async () => {
          await env.clients.open(env.d, parse(url!).password, null).then(async (c) => {
            await c.write("INSERT INTO orders (user_id, status, amount) VALUES (1, 'temp', 1)", { commit: true, timeoutMs: 5_000, maxRows: 1 });
            c.close();
          });
          return true;
        },
        remembered: () => false, unattended: () => false,
      });
      const q = tools.find((t) => t.name === 'db_query')!;
      const before = await env.scalar("SELECT COUNT(*) FROM orders WHERE status = 'temp'");
      expect(before).toBe('0');
      const r = await q.execute('c', { database: '订单库', reason: 'x', sql: "UPDATE orders SET amount = 2 WHERE status = 'temp' OR id = 5" } as never);
      expect((r.content[0] as { text: string }).text).toMatch(/没有提交/);
      expect(await env.scalar('SELECT amount FROM orders WHERE id = 5')).toBe('7.50');
      await env.clients.open(env.d, parse(url!).password, null).then(async (c) => {
        await c.write("DELETE FROM orders WHERE status = 'temp'", { commit: true, timeoutMs: 5_000, maxRows: 1 });
        c.close();
      });
    });

    it('定时任务：没授权的改数据拦下，授权单按整条 SQL 记', async () => {
      const env = setup(url!, { unattended: true, answer: false });
      const r = await env.run('db_query', { sql: 'DELETE FROM orders WHERE id = 11' });
      expect(r.text).toMatch(/定时任务/);
      const g = taskGrant(env.asked[0]);
      expect(g).toMatchObject({ key: `db_sql:${env.d.id}\nDELETE FROM orders WHERE id = 11`, what: '在数据库上执行', where: '订单库' });
      expect(taskGrant({ ...env.asked[0], redline: '整张表' })).toBeNull();
    });

    it('超时：数据库停掉这条，连接还能接着用', async () => {
      const env = setup(url!);
      const sleep = env.kind === 'mysql' ? 'SELECT SLEEP(5)' : 'SELECT pg_sleep(5)';
      const t0 = Date.now();
      const r = await env.run('db_query', { sql: sleep, timeout_seconds: 1 });
      expect(Date.now() - t0).toBeLessThan(4_500);
      // MySQL 的 SLEEP 被打断时返回 1，不报错；PostgreSQL 报超时
      if (env.kind === 'postgres') expect(r.activity).toMatchObject({ status: 'timeout' });
      const again = await env.run('db_query', { sql: 'SELECT 1 AS ok' });
      expect(again.activity).toMatchObject({ status: 'done' });
    });

    it('停止：用户点停止，数据库那边也停掉', async () => {
      const env = setup(url!);
      const ac = new AbortController();
      const tools = databaseTools({ sessionId: 's', databases: env.databases, clients: env.clients, confirm: async () => true, remembered: () => false, unattended: () => false });
      const q = tools.find((t) => t.name === 'db_query')!;
      setTimeout(() => ac.abort(), 500);
      const t0 = Date.now();
      const sleep = env.kind === 'mysql' ? 'SELECT SLEEP(10)' : 'SELECT pg_sleep(10)';
      const r = await q.execute('c', { database: '订单库', reason: 'x', sql: sleep, timeout_seconds: 60 } as never, ac.signal);
      expect(Date.now() - t0).toBeLessThan(6_000);
      expect((r.details as { activity: { status: string } }).activity.status).toBe('stopped');
    });

    if (label === 'MySQL') {
      it('MySQL：不是 InnoDB 的表不试跑（撤回不了），直接问', async () => {
        const env = setup(url!, { answer: false });
        await env.run('db_query', { sql: 'DELETE FROM legacy WHERE id = 1' });
        expect(env.asked[0]).toMatchObject({ affected: null, dryRun: expect.stringMatching(/MyISAM/) });
        expect(await env.scalar('SELECT COUNT(*) FROM legacy')).toBe('2');
      });
    }
  });
}
