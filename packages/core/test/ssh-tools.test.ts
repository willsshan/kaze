import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Approvals, type ApprovalRequest } from '../src/agent/approvals.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Servers, type ServerEnv, type ServerPerm } from '../src/ssh/servers.ts';
import type { Ssh } from '../src/ssh/ssh.ts';
import { serverTools } from '../src/ssh/tools.ts';

/** 假的 ssh：记下执行了什么，返回给定的输出；文件存在内存里 */
function fakeSsh(output = 'ok\n') {
  const ran: string[] = [];
  const files = new Map<string, string>();
  const ssh = {
    exec: async (_s: unknown, command: string) => { ran.push(command); return { exitCode: /nginx -t/.test(command) && files.get('/etc/nginx/nginx.conf')?.includes('broken') ? 1 : 0, output, status: 'done', durationMs: 5 }; },
    readFile: async (_s: unknown, path: string) => files.get(path) ?? null,
    writeFile: async (_s: unknown, path: string, content: string | null) => {
      const had = files.has(path);
      if (content === null) files.delete(path);
      else files.set(path, content);
      return { backup: had ? `/home/deploy/.kaze-backup/x/${path.split('/').pop()}` : null };
    },
  } as unknown as Ssh;
  return { ssh, ran, files };
}

function setup(opts: { env?: ServerEnv; perm?: ServerPerm; output?: string; answer?: boolean; review?: boolean } = {}) {
  const store = new Store(':memory:');
  const servers = new Servers(store.db, mkdtempSync(join(tmpdir(), 'kaze-ssh-')));
  const srv = servers.add({ name: 'web-prod', alias: null, host: '203.0.113.10', user: 'deploy', port: 22, env: opts.env ?? 'prod', perm: opts.perm ?? 'ask', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x' });
  const session = store.createSession('kaze', '新对话', null, null, srv.id);
  const { ssh, ran, files } = fakeSsh(opts.output);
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
  }).map((t) => [t.name, t]));
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = await tools[name].execute('call-1', args as never);
    return { text: (r.content[0] as { text: string }).text, activity: (r.details as { activity?: Record<string, unknown> } | null)?.activity };
  };
  return { store, servers, srv, session, run, ran, files, asked, reviewed, changes, setPerm: (p: ServerPerm) => { perm = p; } };
}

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
