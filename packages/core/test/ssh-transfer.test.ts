import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// 假的 ssh：不连任何地方，把要在服务器上执行的命令（最后一个参数）在本机跑，标准输入照样接过去。
// 「服务器」的主目录是临时文件夹，备份不会写进真的主目录
const { bin, home } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaze-fakessh-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  return { bin, home };
});
vi.mock('../src/shell-env.ts', () => ({ shellPath: () => `${bin}:${process.env.PATH}` }));

import { Store } from '../src/store.ts';
import { Servers } from '../src/ssh/servers.ts';
import { Ssh } from '../src/ssh/ssh.ts';

writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nfor a in "$@"; do last="$a"; done\nHOME='${home}' exec /bin/sh -c "$last"\n`);
chmodSync(join(bin, 'ssh'), 0o755);

function setup() {
  const store = new Store(':memory:');
  const servers = new Servers(store.db, mkdtempSync(join(tmpdir(), 'kaze-ssh-')));
  const srv = servers.add({ name: 'web', alias: null, host: '203.0.113.10', user: 'deploy', port: 22, env: 'test', perm: 'ask', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x' });
  const remote = mkdtempSync(join(tmpdir(), 'kaze-remote-'));
  const local = join(mkdtempSync(join(tmpdir(), 'kaze-local-')), 'app-dump 2026.sql');
  return { ssh: new Ssh(servers), srv, remote, local };
}

describe.skipIf(process.platform === 'win32')('在电脑和服务器之间传文件（假的 ssh 在本机跑）', () => {
  it('看目标：文件夹里放原来的文件名，有没有同名文件、能不能写', async () => {
    const { ssh, srv, remote } = setup();
    const at = await ssh.probeUpload(srv, remote, 'a b.sql');
    expect(at).toMatchObject({ path: `${remote}/a b.sql`, existing: null, writable: true });
    expect(at.free).toBeGreaterThan(0);
    writeFileSync(join(remote, 'a b.sql'), 'hello');
    expect(await ssh.probeUpload(srv, `${remote}/a b.sql`, 'x')).toMatchObject({ existing: 5 });
    mkdirSync(join(remote, 'sub'));
    expect(await ssh.probeUpload(srv, `${remote}/sub/`, 'x.sql')).toMatchObject({ path: `${remote}/sub/x.sql`, existing: null });
    // 还没有的文件夹：看上层能不能写
    expect(await ssh.probeUpload(srv, `${remote}/new/deep/x.sql`, 'x')).toMatchObject({ path: `${remote}/new/deep/x.sql`, existing: null, writable: true });
  });

  it('原样传上去（二进制、几 MB），建好文件夹，不留临时文件；替换时先备份', async () => {
    const { ssh, srv, remote, local } = setup();
    const data = randomBytes(3 * 1024 * 1024 + 17);
    writeFileSync(local, data);
    const seen: number[] = [];
    const target = join(remote, 'import', 'app-dump 2026.sql');
    const r = await ssh.upload(srv, local, target, { sudo: false, onProgress: (n) => seen.push(n) });
    expect(r).toMatchObject({ status: 'done', backup: null });
    expect(readFileSync(target).equals(data)).toBe(true);
    expect(seen.at(-1)).toBe(data.length);
    expect(readdirSync(join(remote, 'import'))).toEqual(['app-dump 2026.sql']);

    writeFileSync(local, 'new content');
    const r2 = await ssh.upload(srv, local, target, { sudo: false });
    expect(r2.backup).toContain(join(home, '.kaze-backup'));
    expect(readFileSync(r2.backup!).equals(data)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('new content');
  });

  it('停止：删掉传了一半的文件，原来的文件不动', async () => {
    const { ssh, srv, remote, local } = setup();
    writeFileSync(local, randomBytes(64 * 1024 * 1024));
    const target = join(remote, 'big.sql');
    writeFileSync(target, 'keep me');
    const backups = () => (existsSync(join(home, '.kaze-backup')) ? readdirSync(join(home, '.kaze-backup')).length : 0);
    const before = backups();
    const ac = new AbortController();
    const r = await ssh.upload(srv, local, target, { sudo: false, signal: ac.signal, onProgress: (n) => { if (n > 1024 * 1024) ac.abort(); } });
    expect(r.status).toBe('stopped');
    // 服务器那边结束命令是另外连一次、不等它：给一点时间
    await new Promise((res) => setTimeout(res, 1500));
    expect(readFileSync(target, 'utf-8')).toBe('keep me');
    expect(readdirSync(remote).filter((n) => n.includes('kaze-upload'))).toEqual([]);
    expect(backups()).toBe(before);
  });

  it('下载：二进制原样下来，服务器上的文件不动，电脑上不留临时文件', async () => {
    const { ssh, srv, remote, local } = setup();
    const data = randomBytes(2 * 1024 * 1024 + 5);
    writeFileSync(join(remote, 'dump.sql'), data);
    const seen: [number, number | null][] = [];
    const r = await ssh.download(srv, join(remote, 'dump.sql'), local, { sudo: false, onProgress: (n, size) => seen.push([n, size]) });
    expect(r).toMatchObject({ status: 'done', size: data.length });
    expect(readFileSync(local).equals(data)).toBe(true);
    expect(seen.at(-1)).toEqual([data.length, data.length]);
    expect(readdirSync(join(local, '..'))).toEqual(['app-dump 2026.sql']);
    expect(readFileSync(join(remote, 'dump.sql')).equals(data)).toBe(true);
  });

  it('下载：没有的文件、文件夹、电脑上放不下都说清楚，不留文件', async () => {
    const { ssh, srv, remote, local } = setup();
    await expect(ssh.download(srv, join(remote, 'nope.sql'), local, { sudo: false })).rejects.toThrow(/没有这个文件/);
    await expect(ssh.download(srv, remote, local, { sudo: false })).rejects.toThrow(/文件夹/);
    writeFileSync(join(remote, 'big.sql'), randomBytes(1024 * 1024));
    await expect(ssh.download(srv, join(remote, 'big.sql'), local, { sudo: false, room: 1000 })).rejects.toThrow(/放不下/);
    expect(readdirSync(join(local, '..'))).toEqual([]);
  });

  it('下载：停止就删掉下了一半的文件', async () => {
    const { ssh, srv, remote, local } = setup();
    writeFileSync(join(remote, 'big.sql'), randomBytes(64 * 1024 * 1024));
    const ac = new AbortController();
    const r = await ssh.download(srv, join(remote, 'big.sql'), local, { sudo: false, signal: ac.signal, onProgress: (n) => { if (n > 1024 * 1024) ac.abort(); } });
    expect(r.status).toBe('stopped');
    expect(readdirSync(join(local, '..'))).toEqual([]);
  });
});
