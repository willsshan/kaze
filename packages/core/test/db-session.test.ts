// 连着数据库的对话：只用这一个库、database 可以不填、对话单独设的权限；提示词。不用连真的数据库
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import { Databases } from '../src/databases/databases.ts';
import { DbClients } from '../src/databases/client.ts';
import { databaseTools } from '../src/databases/tools.ts';
import type { ServerPerm } from '../src/ssh/servers.ts';

function setup(opts: { only?: boolean; perm?: ServerPerm; second?: boolean } = {}) {
  const store = new Store(':memory:');
  const databases = new Databases(store.db);
  // 连不上的地址：这些测试都在连数据库之前就有结果
  const add = (name: string) => databases.add({ kind: 'mysql', host: '127.0.0.1', port: 1, user: 'root', database: 'shop', via: null, name, env: 'prod', perm: 'ask', tls: null, version: '8.4.0' });
  const d = add('订单库');
  const other = opts.second ? add('用户库') : undefined;
  const session = store.createSession('kaze', '新对话', null, null, null, opts.only ? d.id : null);
  const tools = Object.fromEntries(databaseTools({
    sessionId: session.id, databases, clients: new DbClients(databases),
    ...(opts.only ? { only: d.id } : {}),
    ...(opts.perm ? { perm: () => opts.perm! } : {}),
    confirm: async () => true, remembered: () => false, unattended: () => false,
  }).map((x) => [x.name, x]));
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = await tools[name].execute('call-1', { reason: '测试', ...args } as never);
    return { text: (r.content[0] as { text: string }).text, activity: (r.details as { activity?: Record<string, unknown> } | null)?.activity };
  };
  return { store, databases, d, other, session, run };
}

describe('连着数据库的对话', () => {
  it('对话记下连着哪个库和单独设的权限；删对话时操作记录留着、不再指向它', () => {
    const { store, databases, d, session } = setup({ only: true });
    expect(store.getSession(session.id)).toMatchObject({ db: d.id, dbPerm: null, server: null, workspace: null });
    store.setSessionDbPerm(session.id, 'read');
    expect(store.getSession(session.id)?.dbPerm).toBe('read');
    databases.log({ databaseId: d.id, sessionId: session.id, kind: 'read', sql: 'SELECT 1', status: 'done', approved: '只看，自动执行', rows: 1, durationMs: 1 });
    store.deleteSession(session.id);
    expect(databases.logs(d.id)).toMatchObject([{ sql: 'SELECT 1', sessionId: null }]);
  });

  it('database 不填就用连着的库；填了别的库不行；库被删了说清楚', async () => {
    const { databases, d, run } = setup({ only: true, second: true, perm: 'read' });
    const r = await run('db_query', { sql: "UPDATE orders SET status = 'paid' WHERE id = 3" });
    expect(r.activity).toMatchObject({ status: 'blocked', blocked: 'readonly', database: '订单库' });
    expect(r.text).toContain('在输入框下面把这个对话的权限换成「每步问我」');
    expect((await run('db_query', { database: '订单库', sql: 'DELETE FROM t WHERE id = 1' })).activity).toMatchObject({ status: 'blocked', database: '订单库' });
    expect((await run('db_schema', { database: '用户库' })).text).toMatch(/只连着数据库「订单库」，不能查「用户库」/);
    databases.remove(d.id);
    expect((await run('db_schema', {})).text).toContain('已经从 Kaze 里删掉了');
  });

  it('普通对话：只有一个库时可以不填，有好几个要填；权限跟着数据库', async () => {
    const one = setup({ perm: 'read' });
    const r = await one.run('db_query', { sql: 'DELETE FROM t WHERE id = 1' });
    expect(r.activity).toMatchObject({ status: 'blocked', database: '订单库' });
    expect(r.text).toContain('在「服务器 → 数据库」里把它改成「每步问我」');
    const two = setup({ second: true });
    expect((await two.run('db_schema', {})).text).toMatch(/要填 database.*「订单库」、「用户库」/);
  });

  it('提示词：连着的库写清楚是哪个、电脑用不了；库删了照实说', () => {
    const db = { name: '订单库', kind: 'mysql' as const, version: '8.4.0', env: 'prod' as const, perm: 'ask' as const, database: 'shop' };
    const bound = buildSystemPrompt({ vaultConnected: false, webSearch: false, databases: [db], dbBound: 'ok' });
    expect(bound).toContain('这个对话连着数据库「订单库」（MySQL 8.4.0，生产（线上在用），每步问我，默认库 shop）');
    expect(bound).toContain('database 可以不填');
    expect(bound).not.toContain('## 用户的电脑');
    const plain = buildSystemPrompt({ vaultConnected: false, webSearch: false, databases: [db] });
    expect(plain).toContain('- 「订单库」MySQL 8.4.0');
    const gone = buildSystemPrompt({ vaultConnected: false, webSearch: false, databases: [], dbBound: 'missing' });
    expect(gone).toContain('原本连着一个数据库，但它已经从 Kaze 里删掉了');
  });
});
