// 「服务器」相关的接口：列出、从电脑的 SSH 配置里找、第一次连接取指纹、添加、编辑（用途、权限、地址、登录方式）、删除、操作记录。
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { checkKeyFile, inspectKey, resolveAlias, scanHostKey, sshConfigHosts, type HostKeyScan, type Ssh, type SshTarget } from './ssh.ts';
import { SERVER_ENVS, SERVER_PERMS, ServerError, type ServerEnv, type ServerInfo, type ServerLogin, type ServerPerm, type Servers } from './servers.ts';

/** 取了指纹、等用户核对的连接：十分钟内有效 */
type Scan = { target: SshTarget; scan: HostKeyScan; at: number };
const SCAN_TTL = 10 * 60_000;

export function serverRoutes(app: Hono, deps: { servers: Servers; ssh: Ssh; onChanged: () => void }) {
  const { servers, ssh } = deps;
  const scans = new Map<string, Scan>();
  const fail = (e: unknown) => (e instanceof ServerError ? e.message : `出错了：${(e as Error).message}`);
  const checkUser = (user: string) => {
    if (!/^[\w.-]+$/.test(user) || user.startsWith('-')) throw new ServerError('用户名不对，比如 root、ubuntu');
    return user;
  };
  /** 用户填的登录方式：检查密钥文件，换成完整路径 */
  const checkLogin = async (l: ServerLogin | undefined): Promise<ServerLogin | undefined> => {
    if (!l) return undefined;
    if (l.kind === 'password') return { kind: 'password', ...(typeof l.password === 'string' ? { password: l.password } : {}) };
    if (l.kind !== 'key') throw new ServerError('登录方式不对');
    return { kind: 'key', keyFile: l.keyFile ? await checkKeyFile(l.keyFile) : null, ...(l.keyPass !== undefined ? { keyPass: l.keyPass } : {}) };
  };
  /** 试着登录一次；指定的密钥设了密码、又没填，说清楚 */
  const tryLogin = async (s: ServerInfo): Promise<string | null> => {
    const err = await ssh.test(s);
    if (err && s.keyFile && !s.hasKeyPass && (await inspectKey(s.keyFile)) === 'encrypted') return '这个密钥设了密码，填上密钥密码再试。';
    return err;
  };

  app.get('/servers', (c) => c.json(servers.list().map((s) => ({ ...s, busy: !!servers.holder(s.id) }))));

  // 电脑 SSH 配置里写了、还没加进 Kaze 的服务器
  app.get('/servers/ssh-hosts', async (c) => {
    const added = new Set(servers.list().map((s) => s.alias).filter(Boolean));
    return c.json((await sshConfigHosts()).filter((h) => !added.has(h.alias)));
  });

  // 第一次连接：只交换身份、不登录，取回指纹给用户核对
  app.post('/servers/scan', async (c) => {
    const b = await c.req.json<{ alias?: string; host?: string; user?: string; port?: number }>();
    try {
      let target: SshTarget | null;
      if (b.alias) {
        target = await resolveAlias(b.alias);
        if (!target) throw new ServerError(`电脑的 SSH 配置里没有「${b.alias}」`);
      } else {
        const host = (b.host ?? '').trim();
        const user = (b.user ?? '').trim();
        const port = Number(b.port ?? 22);
        if (!/^[\w.:-]+$/.test(host) || host.startsWith('-')) throw new ServerError('地址只能是域名或 IP，比如 203.0.113.10 或 example.com');
        checkUser(user);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ServerError('端口是 1 到 65535 之间的数字，一般是 22');
        target = { alias: null, host, user, port };
      }
      const scan = await scanHostKey(target);
      const id = randomUUID();
      for (const [k, v] of scans) if (Date.now() - v.at > SCAN_TTL) scans.delete(k);
      scans.set(id, { target, scan, at: Date.now() });
      return c.json({ scanId: id, target, keyType: scan.keyType, fingerprint: scan.fingerprint, known: scan.known });
    } catch (e) {
      return c.json({ error: fail(e) }, 400);
    }
  });

  // 用户核对过指纹：存下来，试着登录一次，登录不上就不加
  app.post('/servers', async (c) => {
    const b = await c.req.json<{ scanId: string; name: string; env: ServerEnv; perm: ServerPerm; login?: ServerLogin; password?: string }>();
    const pending = scans.get(b.scanId);
    if (!pending || Date.now() - pending.at > SCAN_TTL) return c.json({ error: '核对指纹已经过了十分钟，请重新连接一次' }, 400);
    if (!SERVER_ENVS.includes(b.env) || !SERVER_PERMS.includes(b.perm)) return c.json({ error: 'bad env or perm' }, 400);
    try {
      const login = (await checkLogin(b.login)) ?? (b.password ? { kind: 'password' as const, password: b.password } : undefined);
      const s = servers.add({ ...pending.target, name: b.name, env: b.env, perm: b.perm, login, hostKey: pending.scan.hostKey, fingerprint: pending.scan.fingerprint });
      const err = await tryLogin(s);
      if (err) {
        servers.remove(s.id);
        return c.json({ error: err }, 400);
      }
      scans.delete(b.scanId);
      deps.onChanged();
      return c.json(servers.get(s.id));
    } catch (e) {
      return c.json({ error: fail(e) }, 400);
    }
  });

  /**
   * 编辑。名字、用途、权限直接改；换了连接方式（用户名、登录方式，或者 scanId：重新核对过的地址和指纹）
   * 要先试着登录一次，登录不上就还原，什么都不改
   */
  app.patch('/servers/:id', async (c) => {
    const id = c.req.param('id');
    const b = await c.req.json<{ name?: string; env?: ServerEnv; perm?: ServerPerm; user?: string; scanId?: string; login?: ServerLogin }>();
    if (b.env !== undefined && !SERVER_ENVS.includes(b.env)) return c.json({ error: 'bad env' }, 400);
    if (b.perm !== undefined && !SERVER_PERMS.includes(b.perm)) return c.json({ error: 'bad perm' }, 400);
    const old = servers.get(id);
    if (!old) return c.json({ error: 'not found' }, 404);
    const reconnect = b.scanId !== undefined || b.user !== undefined || b.login !== undefined;
    if (reconnect && servers.holder(id)) return c.json({ error: '有对话正在操作这台服务器，等它做完（或者停止）再改连接方式' }, 409);
    try {
      let address;
      if (b.scanId !== undefined) {
        const pending = scans.get(b.scanId);
        if (!pending || Date.now() - pending.at > SCAN_TTL) throw new ServerError('核对指纹已经过了十分钟，请重新核对一次');
        if (pending.target.alias !== old.alias) throw new ServerError('核对的不是这台服务器');
        address = { ...pending.target, hostKey: pending.scan.hostKey, fingerprint: pending.scan.fingerprint };
      }
      if (b.user !== undefined && old.alias) throw new ServerError('这台服务器的用户名写在电脑的 SSH 配置里，到那里改');
      const user = b.user !== undefined && !address ? checkUser(b.user.trim()) : undefined;
      const login = await checkLogin(b.login);
      const before = servers.snapshot(id)!;
      const s = servers.update(id, { name: b.name, env: b.env, perm: b.perm, user, address, login });
      if (reconnect) {
        const err = await tryLogin(s);
        if (err) {
          servers.restore(before);
          return c.json({ error: err }, 400);
        }
        if (b.scanId) scans.delete(b.scanId);
      }
      deps.onChanged();
      return c.json(s);
    } catch (e) {
      return c.json({ error: fail(e) }, 400);
    }
  });

  app.delete('/servers/:id', (c) => {
    const id = c.req.param('id');
    if (!servers.get(id)) return c.json({ error: 'not found' }, 404);
    if (servers.holder(id)) return c.json({ error: '有对话正在操作这台服务器，先停止再删除' }, 409);
    servers.remove(id);
    deps.onChanged();
    return c.json({ ok: true });
  });

  app.post('/servers/:id/test', async (c) => {
    const s = servers.get(c.req.param('id'));
    if (!s) return c.json({ error: 'not found' }, 404);
    try {
      const err = await ssh.test(s);
      return c.json(err ? { ok: false, error: err } : { ok: true });
    } catch (e) {
      return c.json({ ok: false, error: fail(e) });
    }
  });

  // 操作记录：新的在前，before 往前翻页
  app.get('/servers/:id/log', (c) => {
    const before = Number(c.req.query('before') ?? 0);
    return c.json(servers.logs(c.req.param('id'), 100, before > 0 ? before : undefined));
  });
  app.get('/server-log/:id', (c) => {
    const out = servers.logOutput(Number(c.req.param('id')));
    return out === null ? c.json({ error: 'not found' }, 404) : c.json({ output: out });
  });
}
