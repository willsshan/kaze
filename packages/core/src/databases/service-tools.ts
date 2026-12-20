import { Type, type Static, type TSchema } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { MASK, maskSecrets } from '../ssh/policy.ts';
import type { Activity } from '../workspace/tools.ts';
import { DatabaseError, DB_LABEL, type DbInfo } from './databases.ts';
import { kafkaConnection, kafkaSample } from './service-client.ts';
import { SECRET_COLUMN } from './sql.ts';
import type { DbToolContext } from './tools.ts';

const connection = Type.Optional(Type.String({ description: '保存的连接名。专用会话可省略' }));
const reason = Type.String({ minLength: 1, maxLength: 1000, description: '操作原因，确认时显示' });
const name = Type.String({ minLength: 1, maxLength: 512 });
const page = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));

function serviceTool<P extends TSchema>(
  name: string, label: string, description: string, parameters: P, execute: AgentTool<P>['execute'],
): AgentTool<P> {
  return { name, label, description, parameters, execute, executionMode: 'sequential' };
}

function safeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') return safeValue(parsed);
    } catch { /* 普通字符串。 */ }
    return maskSecrets(value).text.slice(0, 2048);
  }
  if (Array.isArray(value)) return value.slice(0, 200).map(safeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 200).map(([field, content]) => [
      maskSecrets(field).text, SECRET_COLUMN.test(field) ? MASK : safeValue(content),
    ]));
  }
  return value;
}

function previewValue(value: string) {
  const display = JSON.stringify(safeValue(value));
  if (value.length > 2048 || display.length > 2048) return display.slice(0, 2048) + '…（预览已截断）';
  return display;
}

const redisRead = Type.Object({
  connection, action: Type.Union([Type.Literal('scan'), Type.Literal('get'), Type.Literal('ttl'), Type.Literal('info')]),
  key: Type.Optional(name), match: Type.Optional(name), cursor: Type.Optional(Type.String({ pattern: '^\\d{1,20}$' })), limit: page,
});
const redisWrite = Type.Object({
  connection, action: Type.Union([Type.Literal('set'), Type.Literal('delete'), Type.Literal('expire')]),
  key: name, value: Type.Optional(Type.String({ maxLength: 65_536 })), ttl_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })), reason,
});
const kafkaRead = Type.Object({
  connection, action: Type.Union([Type.Literal('topics'), Type.Literal('describe'), Type.Literal('groups'), Type.Literal('lag'), Type.Literal('sample')]),
  topic: Type.Optional(Type.String({ minLength: 1, maxLength: 249 })), group: Type.Optional(name), limit: page,
});
const kafkaWrite = Type.Object({
  connection, action: Type.Union([Type.Literal('publish'), Type.Literal('create_topic'), Type.Literal('delete_topic')]),
  topic: Type.String({ pattern: '^[a-zA-Z0-9._-]{1,249}$' }),
  key: Type.Optional(Type.String({ maxLength: 4096 })), value: Type.Optional(Type.String({ maxLength: 65_536 })),
  partitions: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), replicas: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })), reason,
});

export function serviceTools(ctx: DbToolContext, kinds: ReadonlySet<DbInfo['kind']>): AgentTool<any>[] {
  function resolveTarget(kind: 'redis' | 'kafka', requested?: string) {
    if (ctx.scopedDatabase) {
      const db = ctx.scopedDatabase(kind + '_read', requested);
      if (!db || db.kind !== kind) throw new DatabaseError('指定连接不在本轮范围内或已变更，请重新指定。');
      return db;
    }
    const explicit = requested?.trim();
    const target = ctx.only ? ctx.databases.get(ctx.only)
      : explicit ? ctx.databases.find(explicit)
      : (() => { const matches = ctx.databases.list().filter((d) => d.kind === kind); return matches.length === 1 ? matches[0] : undefined; })();
    if (!target || target.kind !== kind || (ctx.only && explicit && ctx.databases.find(explicit)?.id !== target.id)) {
      throw new DatabaseError(ctx.only ? `请使用当前会话绑定的 ${DB_LABEL[kind]} 连接` : `请指定一条已保存的 ${DB_LABEL[kind]} 连接`);
    }
    return target;
  }

  const answer = (output: string, activity?: Activity) => ({
    content: [{ type: 'text' as const, text: output }], details: activity ? { activity } : null,
  });

  async function run(
    kind: 'redis' | 'kafka', id: string, connectionName: string | undefined, operation: string, signal: AbortSignal | undefined,
    work: (d: DbInfo, password: string) => Promise<unknown>,
    write?: { reason: string; redline?: string; preview?: string },
  ) {
    let d: DbInfo;
    try { d = resolveTarget(kind, connectionName); }
    catch (error) { return answer((error as Error).message); }
    const started = Date.now();
    const record = (status: 'done' | 'failed' | 'timeout' | 'stopped' | 'blocked' | 'denied', approved: string, output: string) => {
      const durationMs = Date.now() - started;
      ctx.databases.log({ databaseId: d.id, sessionId: ctx.sessionId, kind: write?.redline ? 'redline' : write ? 'write' : 'read',
        sql: operation, status, approved, durationMs, rows: null, output });
      return answer(output, {
        kind: 'sql', service: kind, id, database: d.name, env: d.env, sql: operation, status, durationMs, readOnly: !write,
        ...(status === 'blocked' ? { blocked: 'readonly' as const, note: output } : status === 'done' ? { note: output } : { error: output }),
      });
    };
    if (write && (ctx.perm?.(d) ?? d.perm) === 'read') return record('blocked', '只看', '连接设为「只看」，写入未执行。');
    let approved = '只看';
    try {
      const password = ctx.databases.password(d.id);
      if (password === null) throw new DatabaseError('已保存的密码无法解密，请重新填写');
      if (write) {
        const auto = d.env === 'test' && (ctx.perm?.(d) ?? d.perm) === 'auto' && !write.redline && !ctx.unattended();
        const allowed = auto || await ctx.confirm({ kind: 'db_sql', database: d.id, databaseName: d.name, env: d.env, dbKind: kind,
          sql: write.preview ?? operation, op: operation, reason: write.reason, affected: null, redline: write.redline }, signal);
        if (!allowed) return record('denied', '未获确认', '用户未确认，写入未执行。');
        approved = auto ? '替你批准（测试连接）' : '用户确认';
        const current = ctx.databases.get(d.id);
        if (!current || (ctx.perm?.(current) ?? current.perm) === 'read' ||
          ['name', 'kind', 'host', 'port', 'user', 'database', 'via', 'tls', 'sasl', 'env'].some((key) => d[key as keyof DbInfo] !== current[key as keyof DbInfo]) ||
          ctx.databases.password(d.id) !== password) {
          throw new DatabaseError('等待确认期间连接或权限已变更，请重试');
        }
      }
      signal?.throwIfAborted();
      const response = await work(d, password);
      ctx.databases.touch(d.id);
      const output = JSON.stringify(safeValue(response), null, 2);
      return record('done', approved, output.length > 16_000 ? output.slice(0, 16_000) + '\n…（结果已截断）' : output);
    } catch (error) {
      const message = (error as Error).message;
      const sanitized = maskSecrets(message).text;
      const status = signal?.aborted ? 'stopped' : (error as Error).name === 'TimeoutError' || /timed out|timeout/i.test(message) ? 'timeout' : 'failed';
      return record(status, approved, sanitized);
    }
  }

  const tools: AgentTool<any>[] = [];
  if (kinds.has('redis')) tools.push(
    serviceTool('redis_read', '读取 Redis', '按游标扫描键、读取键值与类型、查 TTL 或查看实例统计。scan 返回下一页 cursor，0 表示扫描结束。', redisRead,
      (id, p: Static<typeof redisRead>, signal) => {
        const limit = p.limit ?? 30;
        if ((p.action === 'get' || p.action === 'ttl') && !p.key) return Promise.resolve(answer('请指定 Redis 键名。'));
        const op = maskSecrets(`${p.action.toUpperCase()} ${p.key ?? p.match ?? ''}`.trim()).text;
        return run('redis', id, p.connection, op, signal, (d, password) => ctx.clients.redis(d, password, async (client) => {
          if (p.action === 'info') return Object.fromEntries((await client.info()).split(/\r?\n/).flatMap((line) => {
            const colon = line.indexOf(':');
            const field = line.slice(0, colon);
            return /^(redis_version|redis_mode|uptime_in_seconds|connected_clients|used_memory_human|total_commands_processed|keyspace_hits|keyspace_misses|db\d+)$/.test(field) ? [[field, line.slice(colon + 1)]] : [];
          }));
          if (p.action === 'scan') {
            const result = await client.scan(p.cursor ?? '0', { MATCH: p.match || '*', COUNT: limit });
            return result;
          }
          const key = p.key!;
          const ttl = await client.ttl(key);
          if (p.action === 'ttl') return { key, ttl_seconds: ttl };
          const type = await client.type(key);
          if (SECRET_COLUMN.test(key)) return { key, type, ttl_seconds: ttl, value: MASK };
          let value: unknown;
          let cursor: string | undefined;
          let truncated = false;
          switch (type) {
            case 'string':
              value = await client.getRange(key, 0, 2047);
              truncated = await client.strLen(key) > 2048;
              break;
            case 'list':
              value = await client.lRange(key, 0, limit - 1);
              truncated = await client.lLen(key) > limit;
              break;
            case 'hash': {
              const found = await client.hScan(key, p.cursor ?? '0', { COUNT: limit });
              cursor = found.cursor;
              value = Object.fromEntries(found.entries.map((entry) => [entry.field, entry.value]));
              truncated = found.entries.length > 200;
              break;
            }
            case 'set': {
              const found = await client.sScan(key, p.cursor ?? '0', { COUNT: limit });
              cursor = found.cursor;
              value = found.members;
              truncated = found.members.length > 200;
              break;
            }
            case 'zset':
              value = await client.zRangeWithScores(key, 0, limit - 1);
              truncated = await client.zCard(key) > limit;
              break;
            case 'stream': value = await client.xRange(key, '-', '+', { COUNT: limit }); break;
            case 'none': value = null; break;
            default: value = { note: '该键类型仅展示元信息' };
          }
          return { key, type, ttl_seconds: ttl, ...(cursor === undefined ? {} : { cursor }), truncated, value };
        }, signal));
      }),
    serviceTool('redis_write', '修改 Redis', '设置一个字符串键、修改一个键的 TTL、删除确切的一个键。写入需确认。', redisWrite,
      (id, p: Static<typeof redisWrite>, signal) => {
        if (p.action === 'set' && p.value === undefined) return Promise.resolve(answer('SET 需要提供 value。'));
        if (p.action === 'expire' && p.ttl_seconds === undefined) return Promise.resolve(answer('EXPIRE 需要提供 ttl_seconds。'));
        const op = maskSecrets(`${p.action === 'delete' ? 'UNLINK' : p.action.toUpperCase()} ${JSON.stringify(p.key)}`).text;
        const value = p.action === 'set' ? `\n值 ${SECRET_COLUMN.test(p.key) ? MASK : previewValue(p.value!)}` : '';
        const ttl = p.action === 'delete' ? '' : p.ttl_seconds ? `\nTTL ${p.ttl_seconds} 秒` : '\n保留现有 TTL';
        return run('redis', id, p.connection, op, signal, (d, password) => ctx.clients.redis(d, password, async (client) => {
          if (p.action === 'delete') return { removed: await client.unlink(p.key) };
          if (p.action === 'expire') return { updated: await client.expire(p.key, p.ttl_seconds!) };
          if (p.ttl_seconds) return { result: await client.set(p.key, p.value!, { expiration: { type: 'EX', value: p.ttl_seconds } }) };
          return { result: await client.set(p.key, p.value!, { expiration: 'KEEPTTL' }) };
        }, signal), { reason: p.reason, preview: op + value + ttl });
      }),
  );
  if (kinds.has('kafka')) tools.push(
    serviceTool('kafka_read', '读取 Kafka', '列出主题或消费组，查看主题分区与偏移量、查询指定消费组的积压，或从主题保留的最早消息开始采样。采样使用临时消费组且不提交偏移量。', kafkaRead,
      (id, p: Static<typeof kafkaRead>, signal) => {
        const limit = p.limit ?? 20;
        if (['describe', 'lag', 'sample'].includes(p.action) && !p.topic) return Promise.resolve(answer('请指定 Kafka 主题。'));
        if (p.action === 'lag' && !p.group) return Promise.resolve(answer('请指定 Kafka 消费组。'));
        const op = maskSecrets([`Kafka ${p.action}`, p.topic, p.group].filter(Boolean).join(' ')).text;
        return run('kafka', id, p.connection, op, signal, async (d, password) => {
          const kafka = kafkaConnection(d, password);
          if (p.action === 'sample') return kafkaSample(kafka, p.topic!, Math.min(limit, 30), signal);
          const admin = kafka.admin();
          try {
            await admin.connect();
            signal?.throwIfAborted();
            if (p.action === 'topics') {
              const topics = await admin.listTopics();
              return { total: topics.length, topics: topics.slice(0, limit) };
            }
            if (p.action === 'groups') {
              const { groups } = await admin.listGroups();
              return { total: groups.length, groups: groups.slice(0, limit) };
            }
            const offsets = await admin.fetchTopicOffsets(p.topic!);
            if (p.action === 'describe') {
              const { topics } = await admin.fetchTopicMetadata({ topics: [p.topic!] });
              return { topics, offsets };
            }
            const offsetsByGroup = await admin.fetchOffsets({ groupId: p.group!, topics: [p.topic!] });
            const committed = new Map(offsetsByGroup[0]?.partitions.map(({ partition, offset }) => [partition, offset]));
            return offsets.map(({ partition, high, low }) => {
              const offset = committed.get(partition) ?? '-1';
              const lag = BigInt(high) - BigInt(offset);
              return { partition, low, high, committed: offset, lag: offset === '-1' ? null : (lag > 0n ? lag : 0n).toString() };
            });
          } finally {
            await admin.disconnect();
          }
        });
      }),
    serviceTool('kafka_write', '修改 Kafka', '发送一条消息、创建或删除一个主题。写操作需确认，删除主题需输入连接名。', kafkaWrite,
      (id, p: Static<typeof kafkaWrite>, signal) => {
        if (p.action === 'publish' && p.value === undefined) return Promise.resolve(answer('发布消息需要填写 value。'));
        const op = `Kafka ${p.action} ${p.topic}`;
        const preview = p.action === 'publish'
          ? `${op}\nKey ${p.key === undefined ? '无' : previewValue(p.key)}\n消息 ${previewValue(p.value!)}`
          : p.action === 'create_topic' ? `${op}\n分区 ${p.partitions ?? 1}，副本 ${p.replicas ?? '集群默认'}` : op;
        return run('kafka', id, p.connection, op, signal, async (d, password) => {
          const kafka = kafkaConnection(d, password);
          if (p.action === 'publish') {
            const producer = kafka.producer({ allowAutoTopicCreation: false, retry: { retries: 0 } });
            try {
              await producer.connect();
              signal?.throwIfAborted();
              return await producer.send({ topic: p.topic, acks: -1, messages: [{ key: p.key, value: p.value! }] });
            } finally {
              await producer.disconnect();
            }
          }
          const admin = kafka.admin({ retry: { retries: 0 } });
          try {
            await admin.connect();
            signal?.throwIfAborted();
            if (p.action === 'create_topic') {
              return { created: await admin.createTopics({ topics: [{ topic: p.topic, numPartitions: p.partitions ?? 1, replicationFactor: p.replicas ?? -1 }] }) };
            }
            await admin.deleteTopics({ topics: [p.topic] });
            return { deleted: p.topic };
          } finally {
            await admin.disconnect();
          }
        }, { reason: p.reason, preview, redline: p.action === 'delete_topic' ? '删除主题会删除该主题的消息数据' : undefined });
      }),
  );
  return tools;
}
