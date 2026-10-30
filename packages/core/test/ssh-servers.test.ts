import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { beforeAll, describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Servers, type ServerInfo } from '../src/ssh/servers.ts';
import { authOptions, checkKeyFile, explainSshError, type Ssh } from '../src/ssh/ssh.ts';
import { serverRoutes } from '../src/ssh/routes.ts';

const WIN = process.platform === 'win32';
const hasKeygen = (() => {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return (e as { code?: unknown }).code !== 'ENOENT';
  }
})();

beforeAll(() => {
  // 存密码要用的钥匙（平时由桌面端从系统钥匙串里取出来传进来）
  process.env.KAZE_CONFIG_KEY = 'ab'.repeat(32);
});

function setup() {
  const store = new Store(':memory:');
  const servers = new Servers(store.db, mkdtempSync(join(tmpdir(), 'kaze-ssh-')));
  const add = (over: Partial<Parameters<Servers['add']>[0]> = {}) =>
    servers.add({ name: 'web', alias: null, host: '203.0.113.10', user: 'deploy', port: 22, env: 'test', perm: 'ask', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x', ...over });
  return { store, servers, add };
}

/** 一个看起来像私钥的文件（不用真的能登录：检查格式的 ssh-keygen 认不出来的测试另外写） */
function keyFile(name = 'id_test') {
  const dir = mkdtempSync(join(tmpdir(), 'kaze-key-'));
  const p = join(dir, name);
  if (hasKeygen) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', p], { stdio: 'ignore' });
  else writeFileSync(p, '-----BEGIN OPENSSH PRIVATE KEY-----\n-----END OPENSSH PRIVATE KEY-----\n', { mode: 0o600 });
  return p;
}

describe('服务器：登录方式', () => {
  it('默认用电脑的密钥；换成指定的密钥文件、密钥密码；换成密码时密钥的设置清掉', () => {
    const { servers, add } = setup();
    const s = add();
    expect(s).toMatchObject({ hasPassword: false, keyFile: null, hasKeyPass: false });

    const k = servers.update(s.id, { login: { kind: 'key', keyFile: '/keys/a.pem', keyPass: '口令' } });
    expect(k).toMatchObject({ hasPassword: false, keyFile: '/keys/a.pem', hasKeyPass: true });
    expect(servers.keyPass(s.id)).toBe('口令');

    // 同一个密钥文件、没传密钥密码：沿用原来的
    servers.update(s.id, { login: { kind: 'key', keyFile: '/keys/a.pem' } });
    expect(servers.keyPass(s.id)).toBe('口令');
    // 换了密钥文件：原来的密钥密码不跟过去
    expect(servers.update(s.id, { login: { kind: 'key', keyFile: '/keys/b.pem' } })).toMatchObject({ keyFile: '/keys/b.pem', hasKeyPass: false });

    const p = servers.update(s.id, { login: { kind: 'password', password: 'pw1' } });
    expect(p).toMatchObject({ hasPassword: true, keyFile: null, hasKeyPass: false });
    expect(servers.password(s.id)).toBe('pw1');
    // 密码没传：沿用原来的
    servers.update(s.id, { name: 'web-2', login: { kind: 'password' } });
    expect(servers.password(s.id)).toBe('pw1');

    expect(servers.update(s.id, { login: { kind: 'key', keyFile: null } })).toMatchObject({ hasPassword: false, keyFile: null, hasKeyPass: false });
    expect(servers.password(s.id)).toBeNull();
    // 改成密码登录却没有密码
    expect(() => servers.update(s.id, { login: { kind: 'password' } })).toThrow('填一下密码');
  });

  it('改地址：换指纹、改 known_hosts；还原回原样', () => {
    const { servers, add } = setup();
    const s = add({ login: { kind: 'password', password: 'pw' } });
    const before = servers.snapshot(s.id)!;
    servers.update(s.id, { name: 'web-new', address: { host: '198.51.100.7', user: 'root', port: 2222, hostKey: 'ssh-ed25519 BBBB', fingerprint: 'SHA256:y' }, login: { kind: 'key', keyFile: '/k' } });
    expect(servers.get(s.id)).toMatchObject({ name: 'web-new', host: '198.51.100.7', user: 'root', port: 2222, fingerprint: 'SHA256:y', keyFile: '/k', hasPassword: false });
    expect(statSync(servers.knownHosts).size).toBeGreaterThan(0);
    servers.restore(before);
    expect(servers.get(s.id)).toMatchObject({ name: 'web', host: '203.0.113.10', user: 'deploy', port: 22, fingerprint: 'SHA256:x', keyFile: null, hasPassword: true });
    expect(servers.password(s.id)).toBe('pw');
  });

  it('连接参数：指定密钥文件时只用它、只用密钥登录，密钥密码经过 askpass；路径里的 % 写两个', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-ssh-'));
    const def = authOptions(dir, { password: null, keyFile: null, keyPass: null });
    expect(def.args).toEqual(['-o', 'BatchMode=yes']);

    const key = authOptions(dir, { password: null, keyFile: '/keys/a%b.pem', keyPass: null });
    expect(key.args).toEqual(['-i', '/keys/a%%b.pem', '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey', '-o', 'BatchMode=yes']);
    expect(key.env.KAZE_SSH_PASSWORD).toBeUndefined();

    const locked = authOptions(dir, { password: null, keyFile: '/keys/a.pem', keyPass: '口令' });
    expect(locked.args).toContain('PreferredAuthentications=publickey');
    expect(locked.args).toContain('BatchMode=no');
    expect(locked.env).toMatchObject({ KAZE_SSH_PASSWORD: '口令', SSH_ASKPASS_REQUIRE: 'force' });

    const pw = authOptions(dir, { password: 'pw', keyFile: null, keyPass: null });
    expect(pw.args).toContain('PreferredAuthentications=publickey,keyboard-interactive,password');
    expect(pw.env.KAZE_SSH_PASSWORD).toBe('pw');
  });
});

describe('服务器：选的密钥文件', () => {
  it('展开 ~；公钥、.ppk、不存在、不是完整路径的都说清楚', async () => {
    const home = await checkKeyFile('~').catch((e: Error) => e.message);
    expect(home).toMatch(/不是文件/);
    expect(home).toContain(homedir());
    await expect(checkKeyFile('id_rsa')).rejects.toThrow('完整的位置');
    await expect(checkKeyFile(join(tmpdir(), 'kaze-no-such-key'))).rejects.toThrow('找不到密钥文件');
    const k = keyFile();
    writeFileSync(`${k}.pub`, 'ssh-ed25519 AAAA test\n');
    writeFileSync(`${k}.ppk`, 'PuTTY-User-Key-File-3: ssh-ed25519\n');
    await expect(checkKeyFile(`${k}.pub`)).rejects.toThrow('公钥');
    await expect(checkKeyFile(`${k}.ppk`)).rejects.toThrow('PuTTY');
  });

  it.skipIf(WIN)('权限太宽的改成只有自己能读', async () => {
    const k = keyFile();
    chmodSync(k, 0o644);
    expect(await checkKeyFile(k)).toBe(k);
    expect(statSync(k).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!hasKeygen)('不是密钥的文件不收', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'kaze-key-')), 'notes.txt');
    writeFileSync(p, 'hello\n', { mode: 0o600 });
    await expect(checkKeyFile(p)).rejects.toThrow('不是 SSH 私钥');
  });
});

describe('服务器：ssh 的报错换成人话', () => {
  it('登录被拒时按登录方式说', () => {
    const denied = 'deploy@203.0.113.10: Permission denied (publickey).';
    expect(explainSshError(denied, { hasPassword: true, keyFile: null })).toMatch(/密码不对/);
    expect(explainSshError(denied, { hasPassword: false, keyFile: '/k.pem' })).toMatch(/authorized_keys/);
    expect(explainSshError(denied, { hasPassword: false, keyFile: null })).toMatch(/默认的密钥/);
    expect(explainSshError(denied)).toMatch(/登录被服务器拒绝/);
  });

  it('密钥文件权限太宽、格式不对', () => {
    expect(explainSshError("Permissions 0644 for '/k.pem' are too open.\nLoad key \"/k.pem\": bad permissions\nx@y: Permission denied (publickey).")).toMatch(/chmod 600/);
    expect(explainSshError('Load key "/k.ppk": invalid format\nx@y: Permission denied (publickey).')).toMatch(/认不出来/);
    expect(explainSshError('WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!')).toMatch(/编辑」重新核对指纹/);
  });
});

describe('服务器：编辑接口', () => {
  function app(loginError: string | null = null) {
    const env = setup();
    const tested: ServerInfo[] = [];
    let changed = 0;
    const ssh = { test: async (s: ServerInfo) => { tested.push(s); return loginError; } } as unknown as Ssh;
    const hono = new Hono();
    serverRoutes(hono, { servers: env.servers, ssh, onChanged: () => { changed++; } });
    const patch = async (id: string, body: unknown) => {
      const r = await hono.request(`/servers/${id}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return { ...env, tested, patch, changed: () => changed };
  }

  it('只改名字、用途、权限：不用试登录', async () => {
    const t = app();
    const s = t.add();
    const r = await t.patch(s.id, { name: 'web-prod', env: 'prod', perm: 'auto' });
    expect(r.body).toMatchObject({ name: 'web-prod', env: 'prod', perm: 'ask' });
    expect(t.tested).toHaveLength(0);
    expect(t.changed()).toBe(1);
  });

  it('换登录方式、用户名：先试登录，成功才留下', async () => {
    const t = app();
    const s = t.add();
    const k = keyFile();
    const r = await t.patch(s.id, { user: 'ubuntu', login: { kind: 'key', keyFile: k } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ user: 'ubuntu', keyFile: k });
    expect(t.tested[0]).toMatchObject({ user: 'ubuntu', keyFile: k });
  });

  it('试登录不上：什么都不改，报登录的错', async () => {
    const t = app('登录被服务器拒绝：服务器不认这个密钥');
    const s = t.add({ login: { kind: 'password', password: 'pw' } });
    const r = await t.patch(s.id, { name: '新名字', user: 'root', login: { kind: 'key', keyFile: keyFile() } });
    expect(r).toMatchObject({ status: 400, body: { error: '登录被服务器拒绝：服务器不认这个密钥' } });
    expect(t.servers.get(s.id)).toMatchObject({ name: 'web', user: 'deploy', hasPassword: true, keyFile: null });
    expect(t.servers.password(s.id)).toBe('pw');
    expect(t.changed()).toBe(0);
  });

  it('有对话正在操作时不能改连接方式；SSH 配置里的服务器不能改用户名', async () => {
    const t = app();
    const s = t.add();
    t.servers.lock(s.id, 'session-1');
    expect((await t.patch(s.id, { login: { kind: 'password', password: 'x' } })).status).toBe(409);
    expect((await t.patch(s.id, { name: '还能改名' })).status).toBe(200);
    t.servers.release('session-1');
    const a = t.add({ name: 'jump', alias: 'jump' });
    expect((await t.patch(a.id, { user: 'root' })).body.error).toMatch(/SSH 配置/);
    expect((await t.patch(s.id, { scanId: 'nope' })).body.error).toMatch(/重新核对/);
  });
});
