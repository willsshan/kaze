// 「服务器 → 数据库」相关的接口：列出、试连、添加、编辑（名字、用途、权限、连接方式、密码）、删除、操作记录。
// 添加和改连接方式之前都先试连一次，连不上就不存。
import type { Hono } from 'hono';
import { SERVER_ENVS, SERVER_PERMS, type ServerEnv, type ServerPerm, type Servers } from '../ssh/servers.ts';
import type { DbClients } from './client.ts';
import { DB_KINDS, DB_PORT, KAFKA_SASL, DatabaseError, isSqlDb, type Databases, type DbTarget, type KafkaSasl } from './databases.ts';

type TargetBody = { kind?: string; host?: string; port?: number | string; user?: string; database?: string | null; via?: string | null; tls?: boolean; sasl?: KafkaSasl | null };

export function databaseRoutes(app: Hono, deps: { databases: Databases; clients: DbClients; servers: Servers; onChanged: () => void }) {
  const { databases, clients, servers } = deps;
  const fail = (e: unknown) => (e instanceof DatabaseError ? e.message : `出错了：${(e as Error).message}`);

  /** 用户填的连接方式：检查一遍，换成要存的样子 */
  const checkTarget = (b: TargetBody): DbTarget => {
    if (!DB_KINDS.includes(b.kind as never)) throw new DatabaseError('选一下连接类型');
    const kind = b.kind as DbTarget['kind'];
    const host = (b.host ?? '').trim();
    if (!host || !/^[\w.:%[\]-]+$/.test(host) || host.startsWith('-')) throw new DatabaseError('地址只能是域名或 IP，比如 127.0.0.1 或 db.example.com');
    const port = b.port === undefined || b.port === '' ? DB_PORT[kind] : Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DatabaseError(`端口应在 1 到 65535 之间，默认端口为 ${DB_PORT[kind]}`);
    const user = (b.user ?? '').trim();
    if (((isSqlDb(kind) || (kind === 'kafka' && b.sasl)) && !user) || user.length > 128 || /[\0-\x1f]/.test(user)) throw new DatabaseError('填写有效的用户名');
    const database = kind === 'kafka' ? null : (b.database ?? '').trim() || null;
    if (database && (database.length > 128 || /[\0-\x1f]/.test(database))) throw new DatabaseError('库名不对');
    if (kind === 'redis' && database !== null && (!/^\d+$/.test(database) || Number(database) > 2147483647)) throw new DatabaseError('Redis 库编号应为非负整数');
    const via = b.via || null;
    if (via && !servers.get(via)) throw new DatabaseError('选的那台服务器不在了，重新选一下');
    if (kind === 'kafka' && via) throw new DatabaseError('Kafka 需要本机能访问各 Broker 通告的地址，请使用直连');
    if (kind === 'kafka' && b.sasl && !KAFKA_SASL.includes(b.sasl)) throw new DatabaseError('请选择支持的 Kafka SASL 机制');
    return { kind, host, port, user, database, via, ...(isSqlDb(kind) ? {} : { tls: b.tls === true }), sasl: kind === 'kafka' ? b.sasl ?? null : null };
  };
  const checkEnvPerm = (env?: string, perm?: string) => {
    if (env !== undefined && !SERVER_ENVS.includes(env as ServerEnv)) throw new DatabaseError('用途不对');
    if (perm !== undefined && !SERVER_PERMS.includes(perm as ServerPerm)) throw new DatabaseError('权限不对');
  };
  const view = () => databases.list().map((d) => ({ ...d, viaName: d.via ? (servers.get(d.via)?.name ?? null) : null }));

  app.get('/databases', (c) => c.json(view()));

  // 试连：添加前、编辑时点「测试连接」。id：编辑时没填密码就用存着的
  app.post('/databases/test', async (c) => {
    const b = await c.req.json<TargetBody & { password?: string; id?: string }>();
    try {
      const t = checkTarget(b);
      const password = b.password !== undefined ? b.password : b.id ? databases.password(b.id) : '';
      if (password === null) throw new DatabaseError('存的密码解不开了（系统钥匙串换过），重新填一下密码');
      return c.json({ ok: true, ...(await clients.probe(t, password)) });
    } catch (e) {
      return c.json({ ok: false, error: fail(e) });
    }
  });

  app.post('/databases', async (c) => {
    const b = await c.req.json<TargetBody & { name?: string; env?: ServerEnv; perm?: ServerPerm; password?: string }>();
    try {
      checkEnvPerm(b.env ?? 'prod', b.perm ?? 'read');
      const t = checkTarget(b);
      const probe = await clients.probe(t, b.password ?? '');
      const d = databases.add({ ...t, name: b.name ?? '', env: b.env ?? 'prod', perm: b.perm ?? 'read', password: b.password, tls: probe.tls, version: probe.version });
      deps.onChanged();
      return c.json(d);
    } catch (e) {
      return c.json({ error: fail(e) }, 400);
    }
  });

  /** 名字、用途、权限直接改；换了连接方式或密码，先试连一次，连不上什么都不改 */
  app.patch('/databases/:id', async (c) => {
    const id = c.req.param('id');
    const old = databases.get(id);
    if (!old) return c.json({ error: 'not found' }, 404);
    const b = await c.req.json<{ name?: string; env?: ServerEnv; perm?: ServerPerm; target?: TargetBody; password?: string }>();
    try {
      checkEnvPerm(b.env, b.perm);
      const target = b.target ? checkTarget(b.target) : undefined;
      if (target && target.kind !== old.kind && (!isSqlDb(target.kind) || !isSqlDb(old.kind))) {
        throw new DatabaseError('请为 Redis 或 Kafka 单独添加连接');
      }
      let probe: Awaited<ReturnType<DbClients['probe']>> | undefined;
      if (target || b.password !== undefined) {
        const password = b.password !== undefined ? b.password : databases.password(id);
        if (password === null) throw new DatabaseError('存的密码解不开了（系统钥匙串换过），重新填一下密码');
        probe = await clients.probe(target ?? old, password);
      }
      const d = databases.update(id, { name: b.name, env: b.env, perm: b.perm, target, password: b.password, ...(probe ? { tls: probe.tls, version: probe.version } : {}) });
      deps.onChanged();
      return c.json(d);
    } catch (e) {
      return c.json({ error: fail(e) }, 400);
    }
  });

  app.delete('/databases/:id', (c) => {
    const id = c.req.param('id');
    if (!databases.get(id)) return c.json({ error: 'not found' }, 404);
    databases.remove(id);
    deps.onChanged();
    return c.json({ ok: true });
  });

  app.post('/databases/:id/test', async (c) => {
    const d = databases.get(c.req.param('id'));
    if (!d) return c.json({ error: 'not found' }, 404);
    try {
      const password = databases.password(d.id);
      if (password === null) throw new DatabaseError('存的密码解不开了（系统钥匙串换过），点「编辑」重新填一下密码');
      const probe = await clients.probe(d, password);
      databases.probed(d.id, probe.tls, probe.version);
      return c.json({ ok: true, ...probe });
    } catch (e) {
      return c.json({ ok: false, error: fail(e) });
    }
  });

  // 操作记录：新的在前，before 往前翻页
  app.get('/databases/:id/log', (c) => {
    const before = Number(c.req.query('before') ?? 0);
    return c.json(databases.logs(c.req.param('id'), 100, before > 0 ? before : undefined));
  });
  app.get('/database-log/:id', (c) => {
    const out = databases.logOutput(Number(c.req.param('id')));
    return out === null ? c.json({ error: 'not found' }, 404) : c.json({ output: out });
  });
}
