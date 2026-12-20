import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Workspace } from '../src/workspace/workspace.ts';
import { gitTools } from '../src/workspace/git-tools.ts';
import { localGit } from './git-fixture.ts';
import { Approvals, type ApprovalRequest } from '../src/agent/approvals.ts';

function project() {
  const env = localGit();
  const { git, root, remote } = env;
  const confirm = vi.fn(async (_req: ApprovalRequest) => true);
  const run = async (name: string, args = {}, request = '推送到 ' + remote, folder = root) => {
    const tools = gitTools({ workspace: new Workspace(folder), request: () => request, confirm });
    const result = await tools.find((t) => t.name === 'git_' + name)!.execute('call', args);
    return { text: JSON.stringify(result.content), ...result.details };
  };
  return { ...env, confirm, run, init() { git('init', '-b', 'main'); } };
}

describe('受限 Git 工作流', () => {
  it('先检查再初始化和绑定远端，只提交指定文件，原暂存区保留', async () => {
    const { git, run, remote, confirm } = project();
    expect((await run('status')).text).toContain('尚未初始化');
    expect(confirm).not.toHaveBeenCalled();
    expect((await run('init')).failed).toBeFalsy();
    expect((await run('remote', { url: remote })).failed).toBeFalsy();
    git('add', 'two.txt');
    expect((await run('commit', { message: 'first', paths: ['one.txt'] })).text).toContain('已提交');
    expect((await run('push')).pushed).toBe(true);
    expect(git('diff', '--cached', '--name-only')).toBe('two.txt');
    expect(git('--git-dir', remote, 'ls-tree', '--name-only', 'main')).toBe('one.txt');
    expect(git('rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/main');
    expect(confirm.mock.calls.every(([req]) => req.kind === 'command' && req.once === 'git')).toBe(true);
  });
  it('已有仓库只推送提交，不改变其他远端或覆盖分支', async () => {
    const { git, run, remote, tmp } = project();
    await run('publish', { url: remote, paths: ['one.txt'], message: 'first' });
    const other = join(tmp, 'other.git');
    const conflict = await run('publish', { url: other, paths: ['two.txt'], message: 'other' }, '推送到 ' + other);
    expect(conflict.failed).toBe(true);
    expect(git('remote', 'get-url', 'origin')).toBe(remote);
    expect(git('rev-list', '--count', 'HEAD')).toBe('1');
    expect((await run('push', { branch: 'feature' })).failed).toBe(true);
    expect((await run('push', { branch: 'feature' }, '推送到 feature 分支')).pushed).toBe(true);
    expect(git('rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/main');
    expect(git('--git-dir', remote, 'rev-parse', 'feature')).toBe(git('rev-parse', 'HEAD'));
  });
  it('远端有新提交可快进拉取，分叉后既不强推也不自动合并', async () => {
    const { run, remote, tmp, git } = project();
    await run('publish', { url: remote, paths: ['one.txt'], message: 'first' });
    const peer = join(tmp, 'peer');
    git('clone', remote, peer);
    git('-C', peer, 'commit', '--allow-empty', '-m', 'second');
    git('-C', peer, 'push');
    expect((await run('pull')).text).toContain('已快进同步');
    expect(git('rev-parse', 'HEAD')).toBe(git('-C', peer, 'rev-parse', 'HEAD'));
    git('-C', peer, 'commit', '--allow-empty', '-m', 'third');
    git('-C', peer, 'push');
    git('commit', '--allow-empty', '-m', 'local');
    const local = git('rev-parse', 'HEAD');
    expect((await run('push')).kind).toBe('diverged');
    expect((await run('pull')).kind).toBe('diverged');
    expect(git('rev-parse', 'HEAD')).toBe(local);
    expect(git('--git-dir', remote, 'rev-parse', 'HEAD')).toBe(git('-C', peer, 'rev-parse', 'HEAD'));
  });
  it('初始化前拒绝凭据地址、地址猜测、密钥文件及跨目录提交', async () => {
    const { run, remote, confirm, root } = project();
    for (const args of [{ url: 'https://token@example.invalid/a' }, { url: 'https://other.invalid/repo' },
      { paths: ['../test'] }, { paths: ['.env'] }, { branch: '--force' }, { remote: '-f' }]) {
      const r = await run('publish', { url: remote, paths: ['one.txt'], message: 'test', ...args });
      expect(r.failed).toBe(true);
      expect(r.text).not.toContain('token');
    }
    expect(existsSync(join(root, '.git'))).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });
  it('不得进入上层仓库，推送时再次核对地址', async () => {
    const { git, run, root, tmp, remote, confirm } = project();
    const sub = join(root, 'sub');
    mkdirSync(sub);
    await run('publish', { url: remote, paths: ['one.txt'], message: 'first' });
    expect((await run('status', {}, '', sub)).failed).toBe(true);
    confirm.mockImplementationOnce(async () => { git('remote', 'set-url', 'origin', tmp); return true; });
    expect((await run('push')).text).toContain('地址已变化');
    git('remote', 'set-url', 'origin', remote);
    git('remote', 'set-url', '--add', '--push', 'origin', tmp);
    git('remote', 'set-url', '--add', '--push', 'origin', remote);
    expect((await run('push')).failed).toBe(true);
  });
  it('拒绝推送会报告保留的本地提交，远端没有提交', async () => {
    const { run, confirm, remote, git } = project();
    confirm.mockImplementation(async (req) => req.kind === 'command' && !req.command.startsWith('git push'));
    const result = await run('publish', { url: remote, paths: ['one.txt'], message: 'first' });
    expect(result.failed).toBe(true);
    expect(result.text).toContain('已提交');
    expect(git('--git-dir', remote, 'branch')).toBe('');
  });
  it('工具单次审批不能复用会话的命令前缀授权', async () => {
    const approvals = new Approvals();
    const command = { kind: 'command', command: 'git push', cwd: '.', prefix: 'git push', reason: 'test' } as const;
    await approvals.request('s', command, (e) => approvals.answer(e.id, true, true));
    expect(approvals.isRemembered('s', command)).toBe(true);
    expect(approvals.isRemembered('s', { ...command, once: 'git' })).toBe(false);
    expect(approvals.isRemembered('s', { ...command, once: 'review' })).toBe(false);
  });
});

it('不能把验收网站当成 Git 远端，也不在多个地址中猜选', async () => {
  const { run, confirm, root } = project();
  const repo = 'https://git.invalid/team/project.git';
  const site = 'https://preview.invalid';
  const publish = (request: string) => run('publish', { paths: ['one.txt'], message: 'first', url: site }, request);
  expect((await publish('把代码推送到 ' + repo + '，然后打开 ' + site + ' 验收')).failed).toBe(true);
  expect((await publish('推送代码到 ' + repo + ' 或 ' + site)).failed).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(existsSync(join(root, '.git'))).toBe(false);
});
