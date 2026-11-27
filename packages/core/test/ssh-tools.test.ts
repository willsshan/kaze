import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Approvals, type ApprovalRequest } from '../src/agent/approvals.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Servers, type ServerEnv, type ServerPerm } from '../src/ssh/servers.ts';
import type { Ssh } from '../src/ssh/ssh.ts';
import { serverTools } from '../src/ssh/tools.ts';
import { mentionsPath, uniqueName } from '../src/ssh/local.ts';
import { Workspace } from '../src/workspace/workspace.ts';
import { ServerError } from '../src/ssh/servers.ts';

/** 假的 ssh：记下执行了什么，返回给定的输出；文件存在内存里，dirs 是服务器上已有的文件夹 */
function fakeSsh(output = 'ok\n', free = 1e12) {
  const ran: string[] = [];
  const files = new Map<string, string>();
  const dirs = new Set(['/data']);
  const uploads: { local: string; path: string; sudo: boolean }[] = [];
  const ssh = {
    probeUpload: async (_s: unknown, path: string, name: string) => {
      const p = dirs.has(path.replace(/\/$/, '')) ? `${path.replace(/\/$/, '')}/${name}` : path;
      return { path: p, existing: dirs.has(p) ? 'dir' : files.has(p) ? files.get(p)!.length : null, free, writable: !p.startsWith('/etc/') };
    },
    upload: async (_s: unknown, local: string, path: string, o: { sudo: boolean; onProgress?: (n: number) => void }) => {
      const content = readFileSync(local, 'utf-8');
      o.onProgress?.(content.length);
      uploads.push({ local, path, sudo: o.sudo });
      const had = files.has(path);
      files.set(path, content);
      return { status: 'done', backup: had ? `/home/deploy/.kaze-backup/x/${path.split('/').pop()}` : null, durationMs: 12 };
    },
    download: async (_s: unknown, path: string, local: string, o: { onProgress?: (n: number, size: number | null) => void }) => {
      const content = files.get(path);
      if (content === undefined) throw new ServerError(`服务器上没有这个文件：${path}`);
      o.onProgress?.(content.length, content.length);
      writeFileSync(local, content);
      return { status: 'done', size: content.length, durationMs: 7 };
    },
    exec: async (_s: unknown, command: string) => { ran.push(command); return { exitCode: /nginx -t/.test(command) && files.get('/etc/nginx/nginx.conf')?.includes('broken') ? 1 : 0, output, status: 'done', durationMs: 5 }; },
    readFile: async (_s: unknown, path: string) => files.get(path) ?? null,
    writeFile: async (_s: unknown, path: string, content: string | null) => {
      const had = files.has(path);
      if (content === null) files.delete(path);
      else files.set(path, content);
      return { backup: had ? `/home/deploy/.kaze-backup/x/${path.split('/').pop()}` : null };
    },
  } as unknown as Ssh;
  return { ssh, ran, files, dirs, uploads };
}

function setup(opts: { env?: ServerEnv; perm?: ServerPerm; output?: string; answer?: boolean; review?: boolean; refs?: string[]; free?: number } = {}) {
  const store = new Store(':memory:');
  const servers = new Servers(store.db, mkdtempSync(join(tmpdir(), 'kaze-ssh-')));
  const srv = servers.add({ name: 'web-prod', alias: null, host: '203.0.113.10', user: 'deploy', port: 22, env: opts.env ?? 'prod', perm: opts.perm ?? 'ask', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x' });
  const session = store.createSession('kaze', '新对话', null, null, srv.id);
  const { ssh, ran, files, uploads } = fakeSsh(opts.output, opts.free);
  const refs = new Set(opts.refs ?? []);
  // 临时文件夹在 macOS 上经过链接（/var → /private/var），正好检查「下载」文件夹按真实路径比
  const downloads = mkdtempSync(join(tmpdir(), 'kaze-dl-'));
  const updates: unknown[] = [];
  const approvals = new Approvals();
  const asked: ApprovalRequest[] = [];
  const reviewed: string[] = [];
  let perm: ServerPerm = opts.perm ?? 'ask';
  const changes = new Changes(store.db);
  const tools = Object.fromEntries(serverTools({
    sessionId: session.id, serverId: srv.id, servers, ssh, changes,
    perm: () => perm,
    confirm: async (req) => {
      if (approvals.isRemembered(session.id, req)) return true;
      asked.push(req);
      return opts.answer ?? true;
    },
    remembered: (req) => approvals.isRemembered(session.id, req),
    review: async ({ command }) => { reviewed.push(command); return { allow: opts.review ?? false, why: opts.review ? '只是重启测试服务' : '拿不准' }; },
    unattended: () => false,
    local: { ws: new Workspace(homedir(), { computer: true, deny: [join(homedir(), '.ssh')] }), named: (abs) => refs.has(abs), downloads },
  }).map((t) => [t.name, t]));
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = await tools[name].execute('call-1', args as never, undefined, (u) => updates.push(u.details));
    return { text: (r.content[0] as { text: string }).text, activity: (r.details as { activity?: Record<string, unknown> } | null)?.activity };
  };
  return { store, servers, srv, session, run, ran, files, uploads, updates, downloads: realpathSync(downloads), asked, reviewed, changes, setPerm: (p: ServerPerm) => { perm = p; } };
}

describe('通用/项目会话按名字指定多台服务器', () => {
  it('不绑定 serverId 时通过 server 参数路由到指定服务器并遵守各自权限，且 includeLocalRead=false 不重复暴露 local_read_file', async () => {
    const store = new Store(':memory:');
    const servers = new Servers(store.db, mkdtempSync(join(tmpdir(), 'kaze-ssh-multi-')));
    const prod = servers.add({ name: '线上Web', alias: null, host: '10.0.0.1', user: 'deploy', port: 22, env: 'prod', perm: 'read', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:p' });
    const testSrv = servers.add({ name: '测试机A', alias: null, host: '10.0.0.2', user: 'deploy', port: 22, env: 'test', perm: 'ask', hostKey: 'ssh-ed25519 BBBB', fingerprint: 'SHA256:t' });
    const session = store.createSession('kaze', '通用对话');
    const ran: { server: string; command: string }[] = [];
    const ssh = {
      exec: async (s: { name: string }, command: string) => {
        ran.push({ server: s.name, command });
        return { exitCode: 0, output: `from ${s.name}\n`, status: 'done', durationMs: 5 };
      },
      readFile: async (s: { name: string }, path: string) => `content:${s.name}:${path}`,
    } as unknown as Ssh;
    const list = serverTools({
      sessionId: session.id,
      servers,
      ssh,
      changes: new Changes(store.db),
      perm: (s) => s?.perm ?? 'read',
      confirm: async () => true,
      remembered: () => false,
      review: async () => ({ allow: false, why: '' }),
      unattended: () => false,
      local: { ws: new Workspace(homedir(), { computer: true }), named: () => false, downloads: mkdtempSync(join(tmpdir(), 'kaze-dl-')) },
      includeLocalRead: false,
    });
    const map = Object.fromEntries(list.map((t) => [t.name, t]));
    expect(map.local_read_file).toBeUndefined();
    expect(map.server_upload).toBeDefined();

    // 多台服务器时不填 server 参数会提示可用列表
    const missing = await map.server_run.execute('c1', { command: 'uptime', reason: '看负载' } as never);
    expect((missing.content[0] as { text: string }).text).toContain('要填 server');
    expect((missing.content[0] as { text: string }).text).toContain('线上Web');
    expect((missing.content[0] as { text: string }).text).toContain('测试机A');

    // 指定服务器名可以分别路由并各自遵守权限：线上Web 只看会拦写命令，测试机A 允许确认执行
    const okRead = await map.server_run.execute('c2', { server: prod.name, command: 'uptime', reason: '看负载' } as never);
    expect((okRead.content[0] as { text: string }).text).toContain('from 线上Web');
    const blockedWrite = await map.server_run.execute('c3', { server: prod.name, command: 'systemctl restart nginx', reason: '重启', effect: '重启 nginx', impact: '短暂中断', undo: '再次重启' } as never);
    expect((blockedWrite.content[0] as { text: string }).text).toContain('只看');
    const okWrite = await map.server_run.execute('c4', { server: testSrv.name, command: 'systemctl restart nginx', reason: '重启', effect: '重启 nginx', impact: '测试中断', undo: '再次重启' } as never);
    expect((okWrite.content[0] as { text: string }).text).toContain('from 测试机A');
    expect(ran).toEqual([
      { server: '线上Web', command: 'uptime' },
      { server: '测试机A', command: 'systemctl restart nginx' },
    ]);
  });
});

describe('服务器工具：权限', () => {
  it('只看：查看类的直接执行，会改东西的拦下、不发到服务器上', async () => {
    const env = setup({ perm: 'read' });
    const r1 = await env.run('server_run', { command: 'systemctl status nginx', reason: '看看' });
    expect(r1.activity).toMatchObject({ status: 'done', readOnly: true, server: 'web-prod' });
    const r2 = await env.run('server_run', { command: 'sudo systemctl restart nginx', reason: '重启' });
    expect(r2.text).toMatch(/只看/);
    expect(r2.activity).toMatchObject({ status: 'blocked' });
    expect(env.ran).toEqual(['systemctl status nginx']);
    expect(env.asked).toHaveLength(0);
    const logs = env.servers.logs(env.srv.id);
    expect(logs.map((l) => [l.status, l.approved])).toEqual([['blocked', '拦下：这台服务器是「只看」'], ['done', '只看，自动执行']]);
  });

  it('每步问我：会改东西的先问；不同意就不执行', async () => {
    const env = setup({ perm: 'ask', answer: false });
    const r = await env.run('server_run', { command: 'sudo certbot renew', reason: '续签证书', effect: '重新申请证书', impact: '只改证书文件', undo: '不能自动撤销' });
    expect(env.asked[0]).toMatchObject({ kind: 'server_command', serverName: 'web-prod', env: 'prod', effect: '重新申请证书', prefix: 'sudo certbot renew' });
    expect(r.activity).toMatchObject({ status: 'denied' });
    expect(env.ran).toHaveLength(0);
  });

  it('红线：带上原因，要输入服务器名才算同意', async () => {
    const env = setup({ perm: 'ask' });
    await env.run('server_run', { command: 'sudo rm -rf /var/www/old', reason: '清理' });
    expect(env.asked[0]).toMatchObject({ kind: 'server_command', redline: expect.stringMatching(/删除/) });
    const approvals = new Approvals();
    let result: boolean | null = null;
    let id = '';
    void approvals.request('s', env.asked[0], (e) => { id = e.id; }).then((v) => { result = v; });
    expect(approvals.answer(id, true, false, 'web')).toBe('mismatch');
    expect(approvals.answer(id, true, true, ' web-prod ')).toBe(true);
    await Promise.resolve();
    expect(result).toBe(true);
    // 红线不能「不再询问」
    expect(approvals.isRemembered('s', env.asked[0])).toBe(false);
  });

  it('替我审批只在测试服务器：小模型说不危险就不问；红线照样问', async () => {
    const test = setup({ env: 'test', perm: 'auto', review: true });
    const r = await test.run('server_run', { command: 'sudo systemctl restart app', reason: '重启' });
    expect(test.reviewed).toEqual(['sudo systemctl restart app']);
    expect(test.asked).toHaveLength(0);
    expect(r.activity).toMatchObject({ status: 'done', auto: '只是重启测试服务' });
    await test.run('server_run', { command: 'sudo reboot', reason: '重启机器' });
    expect(test.asked[0]).toMatchObject({ redline: expect.any(String) });
    expect(test.reviewed).toHaveLength(1);
    // 生产服务器存成 auto 也会降成每步问我
    const prod = setup({ env: 'prod', perm: 'auto' });
    expect(prod.srv.perm).toBe('ask');
  });

  it('私钥和密码文件哪一档都不读；输出里的密码打码再给模型', async () => {
    const env = setup({ perm: 'ask', output: 'APP=1\nDB_PASSWORD=hunter2hunter2\n' });
    const r1 = await env.run('server_run', { command: 'cat ~/.ssh/id_ed25519', reason: '看看' });
    expect(r1.activity).toMatchObject({ status: 'blocked' });
    const r2 = await env.run('server_read_file', { path: '/etc/shadow' });
    expect(r2.text).toMatch(/系统的密码文件/);
    const r3 = await env.run('server_run', { command: 'cat /srv/app/.env', reason: '看配置' });
    expect(r3.text).not.toContain('hunter2');
    expect(r3.text).toMatch(/打码/);
    expect(r3.activity).toMatchObject({ note: expect.stringMatching(/1 处/) });
    expect(env.servers.logOutput(env.servers.logs(env.srv.id)[0].id)).not.toContain('hunter2');
  });

  it('同一台服务器同一时间只让一个对话改', async () => {
    const env = setup({ perm: 'ask' });
    env.servers.lock(env.srv.id, 'other-session');
    const r = await env.run('server_run', { command: 'sudo systemctl restart nginx', reason: '重启' });
    expect(r.text).toMatch(/另一个对话/);
    expect(env.ran).toHaveLength(0);
    env.servers.release('other-session');
    await env.run('server_run', { command: 'sudo systemctl restart nginx', reason: '重启' });
    expect(env.ran).toHaveLength(1);
  });
});

describe('服务器工具：改文件', () => {
  it('先问、备份、检查，记进改动能撤销', async () => {
    const env = setup({ perm: 'ask' });
    env.files.set('/etc/nginx/nginx.conf', 'server_tokens on;\n');
    const r = await env.run('server_edit_file', { path: '/etc/nginx/nginx.conf', old_text: 'on', new_text: 'off', reason: '隐藏版本号', sudo: true, check_command: 'nginx -t' });
    expect(env.asked[0]).toMatchObject({ kind: 'server_file', path: '/etc/nginx/nginx.conf', check: 'nginx -t' });
    expect(r.activity).toMatchObject({ kind: 'file', server: 'web-prod', backup: expect.stringContaining('.kaze-backup') });
    expect(env.files.get('/etc/nginx/nginx.conf')).toBe('server_tokens off;\n');
    const [c] = env.changes.list(env.session.id);
    expect(c).toMatchObject({ server: env.srv.id, canRevert: true });
    env.changes.remote = { read: async (_id, p) => env.files.get(p) ?? null, write: async (_id, p, v) => { if (v === null) env.files.delete(p); else env.files.set(p, v); } };
    await env.changes.revert(c.id);
    expect(env.files.get('/etc/nginx/nginx.conf')).toBe('server_tokens on;\n');
  });

  it('检查不过自动改回去', async () => {
    const env = setup({ perm: 'ask' });
    env.files.set('/etc/nginx/nginx.conf', 'ok;\n');
    const r = await env.run('server_edit_file', { path: '/etc/nginx/nginx.conf', old_text: 'ok', new_text: 'broken', reason: '试试', check_command: 'nginx -t' });
    expect(r.text).toMatch(/改回/);
    expect(env.files.get('/etc/nginx/nginx.conf')).toBe('ok;\n');
    expect(env.changes.list(env.session.id)).toHaveLength(0);
  });

  it('检查命令只能是检查类的；只看拦下；改 SSH 设置是红线', async () => {
    const env = setup({ perm: 'ask' });
    env.files.set('/etc/ssh/sshd_config', 'PasswordAuthentication yes\n');
    await expect(env.run('server_write_file', { path: '/tmp/a', content: 'x', reason: 'r', check_command: 'rm -rf /tmp/b' })).rejects.toThrow(/检查类/);
    await env.run('server_edit_file', { path: '/etc/ssh/sshd_config', old_text: 'yes', new_text: 'no', reason: '关密码登录' });
    expect(env.asked[0]).toMatchObject({ redline: expect.stringMatching(/SSH/) });
    env.setPerm('read');
    const r = await env.run('server_write_file', { path: '/tmp/a', content: 'x', reason: 'r' });
    expect(r.text).toMatch(/只看/);
  });

  it('打了码的占位符不能写回文件', async () => {
    const env = setup({ perm: 'ask' });
    env.files.set('/srv/app/.env', 'DB_PASSWORD=real\n');
    await expect(env.run('server_write_file', { path: '/srv/app/.env', content: 'DB_PASSWORD=••••••（已打码）\nX=1\n', reason: 'r' })).rejects.toThrow(/占位符/);
  });
});

describe('服务器工具：把电脑上的文件传上去', () => {
  const localFile = (name = 'app-dump.sql', content = 'INSERT INTO t VALUES (1);\n') => {
    const p = join(mkdtempSync(join(tmpdir(), 'kaze-up-')), name);
    writeFileSync(p, content);
    return p;
  };

  it('只能传用户在这个对话里选过的文件', async () => {
    const env = setup();
    const r = await env.run('server_upload', { local_path: localFile(), path: '/data', reason: '导入' });
    expect(r.text).toMatch(/完整路径/);
    expect(env.asked).toHaveLength(0);
    expect(env.uploads).toHaveLength(0);
  });

  it('先问，传到文件夹里用原来的文件名；进度推给界面，记进操作记录', async () => {
    const f = localFile();
    const env = setup({ refs: [f] });
    const r = await env.run('server_upload', { local_path: f, path: '/data', reason: '导入数据库' });
    expect(env.asked[0]).toMatchObject({ kind: 'server_file', path: '/data/app-dump.sql', isNew: true, diff: '', upload: { size: 26 } });
    expect(env.asked[0]).not.toHaveProperty('upload.sudo');
    expect(env.files.get('/data/app-dump.sql')).toBe('INSERT INTO t VALUES (1);\n');
    expect(r.activity).toMatchObject({ kind: 'transfer', direction: 'upload', status: 'done', server: 'web-prod', local: realpathSync(f), remote: '/data/app-dump.sql', size: 26, sent: 26 });
    expect(env.updates).toContainEqual({ activity: expect.objectContaining({ status: 'running', sent: 0 }) });
    expect(env.servers.logs(env.srv.id)[0]).toMatchObject({ kind: 'file', status: 'done', approved: '你' });
  });

  it('服务器上已经有同名文件：不设 overwrite 不传；设了先问、备份再换', async () => {
    const f = localFile();
    const env = setup({ refs: [f] });
    env.files.set('/data/app-dump.sql', 'old');
    const r1 = await env.run('server_upload', { local_path: f, path: '/data/app-dump.sql', reason: '导入' });
    expect(r1.text).toMatch(/overwrite/);
    expect(env.asked).toHaveLength(0);
    const r2 = await env.run('server_upload', { local_path: f, path: '/data/app-dump.sql', reason: '导入', overwrite: true });
    expect(env.asked[0]).toMatchObject({ isNew: false, upload: { replaces: 3 } });
    expect(r2.text).toMatch(/备份在/);
    expect(r2.activity).toMatchObject({ backup: expect.stringContaining('.kaze-backup') });
  });

  it('只看拦下；不同意不传；放不下、目标是文件夹都不传；只有管理员能写的位置用 sudo；改 SSH 设置是红线', async () => {
    const f = localFile();
    const ro = setup({ perm: 'read', refs: [f] });
    const r1 = await ro.run('server_upload', { local_path: f, path: '/data', reason: '导入' });
    expect(r1.activity).toMatchObject({ status: 'blocked', blocked: 'readonly' });
    const no = setup({ answer: false, refs: [f] });
    const r2 = await no.run('server_upload', { local_path: f, path: '/data', reason: '导入' });
    expect(r2.activity).toMatchObject({ status: 'denied' });
    expect(no.uploads).toHaveLength(0);
    const full = setup({ refs: [f], free: 10 });
    await expect(full.run('server_upload', { local_path: f, path: '/data', reason: '导入' })).rejects.toThrow(/放不下/);
    const env = setup({ refs: [f] });
    await expect(env.run('server_upload', { local_path: f, path: '/data/', reason: 'r' })).resolves.toBeTruthy();
    await expect(env.run('server_upload', { local_path: f, path: 'data/x.sql', reason: 'r' })).rejects.toThrow(/完整/);
    await env.run('server_upload', { local_path: f, path: '/etc/ssh/sshd_config', reason: '换配置', overwrite: true });
    expect(env.asked.at(-1)).toMatchObject({ redline: expect.stringMatching(/SSH/), upload: { sudo: true } });
    expect(env.uploads.at(-1)).toMatchObject({ path: '/etc/ssh/sshd_config', sudo: true });
  });

  it('文件夹传不了；私钥的位置不能写', async () => {
    const f = localFile();
    const env = setup({ refs: [f, tmpdir()] });
    await expect(env.run('server_upload', { local_path: tmpdir(), path: '/data', reason: 'r' })).rejects.toThrow(/压缩/);
    const r = await env.run('server_upload', { local_path: f, path: '/root/.ssh/id_rsa', reason: 'r' });
    expect(r.text).toMatch(/不读也不改/);
    expect(env.uploads).toHaveLength(0);
  });
});

describe('服务器对话里用户电脑上的文件', () => {
  it('用户的话里写出了路径才算点过名：完整路径或 ~/ 写法，前后不能是更长路径的一部分', () => {
    const home = '/Users/me';
    const said = ['把 /Users/me/Downloads/app-dump 2026.sql传上去，再看看~/work/app.conf。'];
    expect(mentionsPath(said, '/Users/me/Downloads/app-dump 2026.sql', home)).toBe(true);
    expect(mentionsPath(said, '/Users/me/work/app.conf', home)).toBe(true);
    // 写的文件所在的文件夹也算（下载时放进去）
    expect(mentionsPath(said, '/Users/me/Downloads', home)).toBe(true);
    expect(mentionsPath(said, '/Users/me/Downloads/yx-fir', home)).toBe(false);
    expect(mentionsPath(said, '/Users/me/work/app', home)).toBe(false);
    expect(mentionsPath(['看看 /private/Users/me/a.txt'], '/Users/me/a.txt', home)).toBe(false);
    // 主目录、根目录太宽，不算
    expect(mentionsPath(['在 ~/ 和 / 下面'], '/Users/me', home)).toBe(false);
    expect(mentionsPath(['在 / 下面'], '/', home)).toBe(false);
    // 终端里拖出来的路径空格前面带反斜杠
    expect(mentionsPath(['/Users/me/My\\ Files/a.sql'], '/Users/me/My Files/a.sql', home)).toBe(true);
    expect(mentionsPath(['"/Users/me/a.sql"'], '/Users/me/a.sql', home)).toBe(true);
    // Windows：\ 和 / 都认
    expect(mentionsPath(['看看 C:\\Users\\me\\a.sql'], 'C:\\Users\\me\\a.sql', 'C:\\Users\\me')).toBe(true);
    expect(mentionsPath(['看看 ~/work/a.sql'], 'C:\\Users\\me\\work\\a.sql', 'C:\\Users\\me')).toBe(true);
  });

  it('电脑上已经有同名文件就加 (1)、(2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-uniq-'));
    expect(uniqueName(dir, 'a.sql')).toBe('a.sql');
    writeFileSync(join(dir, 'a.sql'), '');
    writeFileSync(join(dir, 'a (1).sql'), '');
    expect(uniqueName(dir, 'a.sql')).toBe('a (2).sql');
    writeFileSync(join(dir, '.env'), '');
    expect(uniqueName(dir, '.env')).toBe('.env (1)');
  });

  it('读电脑上的文件：只读用户给的', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'kaze-lr-')), 'notes.txt');
    writeFileSync(f, 'line one\nline two\n');
    const no = setup();
    expect((await no.run('local_read_file', { path: f })).text).toMatch(/不是用户在这个对话里给你的/);
    const env = setup({ refs: [f] });
    const r = await env.run('local_read_file', { path: f });
    expect(r.text).toMatch(/1\tline one/);
  });

  it('下载：默认放到「下载」文件夹，不覆盖同名文件；只看也能下；私钥不下', async () => {
    const env = setup({ perm: 'read' });
    env.files.set('/var/log/app.log', 'boom\n');
    const r1 = await env.run('server_download', { path: '/var/log/app.log' });
    expect(r1.activity).toMatchObject({ kind: 'transfer', direction: 'download', status: 'done', remote: '/var/log/app.log', size: 5, local: join(env.downloads, 'app.log') });
    expect(readFileSync(join(env.downloads, 'app.log'), 'utf-8')).toBe('boom\n');
    const r2 = await env.run('server_download', { path: '/var/log/app.log', local_path: join(env.downloads, 'logs/') });
    expect(r2.activity).toMatchObject({ local: join(env.downloads, 'logs', 'app.log') });
    const r3 = await env.run('server_download', { path: '/var/log/app.log' });
    expect(r3.activity).toMatchObject({ local: join(env.downloads, 'app (1).log') });
    expect(r3.text).toMatch(/改叫 app \(1\)\.log/);
    expect(env.servers.logs(env.srv.id)[0]).toMatchObject({ kind: 'read', status: 'done' });
    const r4 = await env.run('server_download', { path: '/root/.ssh/id_ed25519' });
    expect(r4.text).toMatch(/不读也不改/);
    const r5 = await env.run('server_download', { path: '/nope.log' });
    expect(r5.activity).toMatchObject({ status: 'failed', note: expect.stringMatching(/没有这个文件/) });
    expect(env.asked).toHaveLength(0);
  });

  it('下载到别处：只能是用户说过的位置；存密钥的地方不行', async () => {
    const other = mkdtempSync(join(tmpdir(), 'kaze-dest-'));
    const env = setup();
    env.files.set('/data/dump.sql', 'x');
    const r1 = await env.run('server_download', { path: '/data/dump.sql', local_path: other });
    expect(r1.text).toMatch(/没在对话里说过这个位置/);
    expect(readdirSync(other)).toEqual([]);
    const ok = setup({ refs: [other] });
    ok.files.set('/data/dump.sql', 'x');
    const r2 = await ok.run('server_download', { path: '/data/dump.sql', local_path: join(other, 'renamed.sql') });
    expect(r2.activity).toMatchObject({ status: 'done' });
    expect(existsSync(join(other, 'renamed.sql'))).toBe(true);
    const ssh = setup({ refs: [join(homedir(), '.ssh')] });
    ssh.files.set('/data/dump.sql', 'x');
    await expect(ssh.run('server_download', { path: '/data/dump.sql', local_path: '~/.ssh/' })).rejects.toThrow(/密钥/);
  });
});
