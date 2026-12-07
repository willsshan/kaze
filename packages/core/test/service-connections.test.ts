import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { Approvals } from '../src/agent/approvals.ts';
import { DbClients } from '../src/databases/client.ts';
import { Databases, type DbKind } from '../src/databases/databases.ts';
import { databaseRoutes } from '../src/databases/routes.ts';
import { serviceTools } from '../src/databases/service-tools.ts';
import type { Servers } from '../src/ssh/servers.ts';
import { Store } from '../src/store.ts';

function fixture() {
  const store = new Store(':memory:');
  const databases = new Databases(store.db);
  const clients = new DbClients(databases);
  const app = new Hono();
  const sessionId = store.createSession().id;
  databaseRoutes(app, { databases, clients, servers: { get: () => undefined } as unknown as Servers, onChanged: () => {} });
  const add = async (kind: DbKind, port: number, extra: Record<string, unknown> = {}) => {
    const response = await app.request('/databases', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, host: '127.0.0.1', port, name: kind, perm: 'ask', ...extra }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    return databases.get(result.id)!;
  };
  const confirm = vi.fn(async () => true);
  return {
    store, databases, clients, app, add, confirm,
    tools: (kind: DbKind, only?: string) => Object.fromEntries(serviceTools({
      sessionId, databases, clients, only, confirm, remembered: () => false, unattended: () => false,
    }, new Set([kind])).map((tool) => [tool.name, tool])),
  };
}

describe('Redis 和 Kafka 连接', () => {
  it('挂起审批前校验只读权限，并拒绝专用会话越过绑定连接', async () => {
    const f = fixture();
    try {
      const base = { kind: 'redis' as const, host: '127.0.0.1', port: 6379, user: '', database: '0', via: null, tls: false, version: null, env: 'prod' as const, perm: 'read' as const };
      const target = f.databases.add({ ...base, name: '只看缓存' });
      f.databases.add({ ...base, name: '另一个缓存' });
      const redis = vi.spyOn(f.clients, 'redis');
      const tools = f.tools('redis', target.id);
      const params = { action: 'set', key: 'demo', value: 'sample', reason: '测试' };
      const blocked = await tools.redis_write.execute('r1', params);
      expect(blocked.details).toMatchObject({ activity: { status: 'blocked' } });
      expect(f.databases.logs(target.id)[0]).toMatchObject({ status: 'blocked' });
      const mismatch = await tools.redis_write.execute('r2', { ...params, connection: '另一个缓存' });
      expect(mismatch.content).toMatchObject([{ text: expect.stringContaining('绑定') }]);
      expect(f.confirm).not.toHaveBeenCalled();
      expect(redis).not.toHaveBeenCalled();
    } finally { f.store.db.close(); }
  });

  it('Kafka 删除主题需要输入连接名', async () => {
    const approvals = new Approvals();
    const pending = approvals.request('s', {
      kind: 'db_sql', dbKind: 'kafka', database: 'k', databaseName: '测试消息', env: 'test',
      sql: 'Kafka delete_topic test', op: 'delete_topic', reason: '清理测试数据', affected: null, redline: '删除主题',
    }, (event) => {
      expect(approvals.answer(event.id, true, false, '别的连接')).toBe('mismatch');
      approvals.answer(event.id, true, false, '测试消息');
    });
    await expect(pending).resolves.toBe(true);
  });

  it('编辑 Kafka 连接时，测试请求可以明确移除已有密码', async () => {
    const f = fixture();
    try {
      vi.spyOn(f.databases, 'password').mockReturnValue('previous-password');
      const probe = vi.spyOn(f.clients, 'probe').mockResolvedValue({ tls: false, version: null });
      const target = { kind: 'kafka', host: '127.0.0.1', port: 9092 };
      const request = (password?: string) => f.app.request('/databases/test', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...target, id: 'existing', password }),
      });
      expect(await (await request()).json()).toMatchObject({ ok: true });
      expect(probe).toHaveBeenLastCalledWith(expect.objectContaining(target), 'previous-password');
      expect(await (await request('')).json()).toMatchObject({ ok: true });
      expect(probe).toHaveBeenLastCalledWith(expect.objectContaining(target), '');
    } finally { f.store.db.close(); }
  });

  it.skipIf(!process.env.KAZE_TEST_REDIS_PORT)('实际 Redis 上新增连接、写入、分页、读值和 TTL', async () => {
    const f = fixture();
    try {
      const d = await f.add('redis', Number(process.env.KAZE_TEST_REDIS_PORT), { database: '2' });
      expect(d.version).toBeTruthy();
      const { redis_read, redis_write } = f.tools('redis', d.id);
      const key = `kaze-test:${randomUUID()}`;
      const write = await redis_write.execute('r1', { action: 'set', key, value: '{"access_token":"sensitive test text","ok":true}', ttl_seconds: 45, reason: '集成测试' });
      expect(write.details).toMatchObject({ activity: { status: 'done' } });
      expect(f.confirm).toHaveBeenCalledOnce();
      const scan = await redis_read.execute('r2', { action: 'scan', match: key });
      expect(scan.content).toMatchObject([{ text: expect.stringContaining(key) }]);
      const read = await redis_read.execute('r3', { action: 'get', key });
      expect(read.content).toMatchObject([{ text: expect.stringContaining('"ok": true') }]);
      expect(JSON.stringify(read.content)).not.toContain('sensitive test text');
      const ttl = await redis_read.execute('r4', { action: 'ttl', key });
      expect(ttl.content).toMatchObject([{ text: expect.stringMatching(/ttl_seconds": 4[0-5]/) }]);
      expect((await redis_write.execute('r5', { action: 'delete', key, reason: '清理测试键' })).details).toMatchObject({ activity: { status: 'done' } });
    } finally { f.store.db.close(); }
  });

  it.skipIf(!process.env.KAZE_TEST_KAFKA_PORT)('实际 Kafka 上新增连接、创建主题、发布并采样消息', { timeout: 40_000 }, async () => {
    const f = fixture();
    try {
      const d = await f.add('kafka', Number(process.env.KAZE_TEST_KAFKA_PORT));
      const { kafka_read, kafka_write } = f.tools('kafka', d.id);
      const topic = `kaze-test-${randomUUID()}`;
      const write = (action: string, extra = {}) => kafka_write.execute('k-write', { action, topic, reason: '集成测试', ...extra });
      const read = (action: string, extra = {}) => kafka_read.execute('k-read', { action, topic, ...extra });
      expect((await write('create_topic', { partitions: 2, replicas: 1 })).details).toMatchObject({ activity: { status: 'done' } });
      expect((await write('publish', { key: 'sample', value: 'message' })).details).toMatchObject({ activity: { status: 'done' } });
      expect((await read('topics')).content).toMatchObject([{ text: expect.stringContaining(topic) }]);
      expect((await read('describe')).content).toMatchObject([{ text: expect.stringContaining('"partition": 1') }]);
      const sample = await read('sample', { limit: 1 });
      expect(sample.content).toMatchObject([{ text: expect.stringContaining('"value": "message"') }]);
      expect((await read('groups')).details).toMatchObject({ activity: { status: 'done' } });
      const lag = await read('lag', { group: `kaze-test-${randomUUID()}` });
      expect(lag.content).toMatchObject([{ text: expect.stringContaining('"lag": null') }]);
      expect((await write('delete_topic')).details).toMatchObject({ activity: { status: 'done' } });
      expect(f.databases.logs(d.id)[0]).toMatchObject({ kind: 'redline', status: 'done' });
    } finally { f.store.db.close(); }
  });
});
