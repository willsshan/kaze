import { createClient } from 'redis';
import { Kafka, logLevel, type SASLOptions } from 'kafkajs';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import type { Ssh } from '../ssh/ssh.ts';
import type { Servers } from '../ssh/servers.ts';
import { DatabaseError, type DbTarget } from './databases.ts';

type RedisClient = ReturnType<typeof createClient>;
const REQUEST_TIMEOUT = 10_000;

export async function withRedis<T>(
  target: DbTarget, password: string, deps: { servers?: Servers; ssh?: Ssh }, work: (client: RedisClient) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const stop = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT), ...(signal ? [signal] : [])]);
  stop.throwIfAborted();
  const server = target.via ? deps.servers?.get(target.via) : undefined;
  if (target.via && (!server || !deps.ssh)) throw new DatabaseError('经过的服务器已删除，请编辑连接');
  const host = target.host.replace(/^\[|\]$/g, '');
  const tunnel = server && deps.ssh ? await deps.ssh.forward(server, host, target.port) : undefined;
  const endpoint = { host: tunnel ? '127.0.0.1' : host, port: tunnel?.port ?? target.port, connectTimeout: REQUEST_TIMEOUT, reconnectStrategy: false as const };
  const client = createClient({
    socket: target.tls ? { ...endpoint, tls: true, servername: isIP(host) ? undefined : host, checkServerIdentity: (_hostname, certificate) => checkServerIdentity(host, certificate) } : endpoint,
    username: target.user || undefined, password: password || undefined, database: Number(target.database ?? 0),
    disableOfflineQueue: true,
  });
  client.on('error', () => {}); // 错误由发起连接或命令的 Promise 报告。
  const destroy = () => { if (client.isOpen) client.destroy(); };
  stop.addEventListener('abort', destroy, { once: true });
  try {
    stop.throwIfAborted();
    await client.connect();
    return await work(client);
  } catch (error) {
    if (stop.aborted) throw stop.reason;
    throw new DatabaseError(tunnel?.error() || (error as Error).message);
  } finally {
    stop.removeEventListener('abort', destroy);
    destroy();
    tunnel?.close();
  }
}

export function kafkaConnection(target: DbTarget, password: string): Kafka {
  if (target.via) throw new DatabaseError('Kafka 需要本机能访问各 Broker 通告的地址，请使用直连');
  if (target.sasl && (!target.user || !password)) throw new DatabaseError('使用 SASL 时需要填写用户名和密码');
  if (password && !target.sasl) throw new DatabaseError('填写 Kafka 密码时请选择 SASL 机制');
  const sasl = target.sasl ? { mechanism: target.sasl, username: target.user, password } as SASLOptions : undefined;
  const host = target.host.replace(/^\[|\]$/g, '');
  const broker = host.includes(':') ? `[${host}]:${target.port}` : `${host}:${target.port}`;
  return new Kafka({
    clientId: 'kaze', brokers: [broker], ssl: target.tls === true, sasl, logLevel: logLevel.NOTHING,
    connectionTimeout: 5_000, requestTimeout: REQUEST_TIMEOUT, retry: { retries: 3, initialRetryTime: 250, maxRetryTime: 1_000 },
  });
}

export async function kafkaSample(kafka: Kafka, topic: string, limit: number, signal?: AbortSignal) {
  const consumer = kafka.consumer({
    groupId: `kaze-preview-${randomUUID()}`, allowAutoTopicCreation: false,
    sessionTimeout: 6_000, rebalanceTimeout: 6_000, heartbeatInterval: 1_000,
    maxBytesPerPartition: 256 * 1024, maxBytes: 1024 * 1024, maxWaitTimeInMs: 500,
  });
  const messages: { partition: number; offset: string; timestamp: string; key: string | null; value: string | null }[] = [];
  const sampleSignal = AbortSignal.any([AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]);
  const decode = (value: Buffer | null) => value === null ? null : value.toString('utf8', 0, 2048) + (value.length > 2048 ? '…' : '');
  sampleSignal.throwIfAborted();
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  void done.catch(() => {}); // consumer.run 期间也可能收到 CRASH。
  const unlisten = consumer.on(consumer.events.CRASH, ({ payload }) => fail(payload.error));
  const onStop = () => signal?.aborted ? fail(signal.reason) : finish();
  sampleSignal.addEventListener('abort', onStop, { once: true });
  try {
    await consumer.connect();
    signal?.throwIfAborted();
    await consumer.subscribe({ topic, fromBeginning: true });
    await consumer.run({
      autoCommit: false,
      eachMessage: async ({ partition, message }) => {
        if (messages.length >= limit || sampleSignal.aborted) return;
        messages.push({ partition, offset: message.offset, timestamp: message.timestamp, key: decode(message.key), value: decode(message.value) });
        if (messages.length === limit) finish();
      },
    });
    await done;
    return { messages, timedOut: sampleSignal.aborted };
  } finally {
    sampleSignal.removeEventListener('abort', onStop);
    unlisten();
    await consumer.disconnect();
  }
}
