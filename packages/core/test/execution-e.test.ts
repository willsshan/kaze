import { describe, it, expect, onTestFinished } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, fixture } from './runtime-fixture.ts';
import { checkKind, Delivery } from '../src/agent/delivery.ts';
import { needsApproval } from '../src/agent/approvals.ts';
import { localGit } from './git-fixture.ts';

function project() {
  const root = mkdtempSync(join(tmpdir(), 'kaze-e-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  f.approval.mockResolvedValue(true);
  const save = (path: string, s: string) => writeFileSync(join(root, path), s);
  const last = () => f.runtime.displayMessages(f.session.id).at(-1)!;
  return { ...f, root, save, last };
}
const run = (command: string) => call('run_command', { command, reason: '项目检查' });
const put = () => call('write_file', { path: 'a.ts', content: 'ok' });
describe('E · 审批和核验', () => {
  it('识别单次检查与成功回显，不把绕过、展示帮助、重定向或可能吞错的命令计入证据', () => {
    expect(checkKind('node check.mjs && echo OK')).toBe('test');
    expect(checkKind('npm run build && echo "PASS"')).toBe('build');
    for (const c of [
      'npm test || true',
      'npm test; echo OK',
      'node check.mjs | head',
      'npm test && echo $(date)',
      'npm test --if-present',
      'npm test -- --listTests',
      'npm test # && echo OK',
      'npm test && echo OK > out',
      'npm test && cd other',
      'npm test && echo OK\nfalse',
      'npm test -- --watchAll',
      'echo "node check.mjs"',
    ])
      expect(checkKind(c), c).toBeUndefined();
  });
  it('仅沙箱内自动审批有限的只读组合，逐次审批仍然生效', () => {
    const req = (command: string, sandboxed = true) => ({
      kind: 'command' as const,
      command,
      cwd: '.',
      reason: '检查',
      prefix: 'cat',
      sandboxed,
    });
    for (const c of [
      'cat -e a.txt; wc -c a.txt',
      'ls -la && cat src/a.ts',
      'cat a.txt | head -5',
      'xxd a.txt | head -20',
      'tail -c 100 README.md | od -c; wc -c README.md',
    ]) {
      expect(needsApproval('auto', req(c)), c).toBe(false);
      expect(needsApproval('ask', req(c))).toBe(true);
      expect(needsApproval('auto', req(c, false))).toBe(true);
    }
    for (const c of [
      'cat a | sh',
      'cat ../a && ls',
      'cat .env | head',
      'cat a && rm x',
      'xxd -r a b | head',
      'xxd a b | head',
      'xxd a -p | head',
      'cat a | head > out',
      'cat a; echo $(whoami)',
      'ls || cat b',
      'cat x; unknown --version',
      'ls && node check.mjs',
      'cat x; find . -delete',
      'ls && cat /etc/passwd',
      'cat x; echo ok\npwd',
    ])
      expect(needsApproval('auto', req(c)), c).toBe(true);
  });
  it('检查后只附成功回显时只执行真实检查，原样通过一次审批且与交付钩子去重', async () => {
    const f = project();
    mkdirSync(join(f.root, '.kaze'));
    f.save('.kaze/hooks.json', JSON.stringify({ preStop: [{ command: 'node check.mjs' }] }));
    f.save('check.mjs', "import {appendFileSync} from 'node:fs';appendFileSync('count','x')");
    f.replies.push([put()], [run('node check.mjs && echo OK')]);
    f.answers.push('测试全部通过。');
    await f.chat('修改 a.ts 并运行测试');
    expect(f.last().verification?.state).toBe('passed');
    expect(f.last().text).toContain('测试全部通过');
    expect(readFileSync(join(f.root, 'count'), 'utf8')).toBe('x');
    expect(f.approval).toHaveBeenCalledTimes(2);
    expect(f.approval.mock.calls[1]).toContainEqual(
      expect.objectContaining({
        command: 'node check.mjs',
        originalCommand: 'node check.mjs && echo OK',
        once: 'check',
      }),
    );
    expect(
      f.events.some(
        (e) => e.type === 'tool' && e.state === 'end' && e.activity?.kind === 'command' && e.activity.output.includes('OK'),
      ),
    ).toBe(true);
  });
  it('失败的检查不回显成功，失败不可被回复覆盖', async () => {
    const f = project();
    f.save('check.mjs', 'process.exit(1)');
    f.replies.push([put()], [run('node check.mjs && echo PASS')]);
    f.answers.push('测试全部通过。');
    await f.chat('修改 a.ts 并运行测试');
    expect(f.last().verification?.state).toBe('failed');
    expect(f.last().text).not.toContain('测试全部通过');
  });
  it('多步检查全成功才采信，不能靠子目录或失败链补足证据', () => {
    const d = new Delivery('修改项目代码并运行测试并构建');
    d.mutate(['a.ts']);
    const event = {
      kind: 'command' as const,
      id: 'check',
      command: 'npm test && npm run build',
      output: '',
      exitCode: 0,
      status: 'done' as const,
    };
    d.observe({ ...event, cwd: 'other' });
    expect(d.passed).toEqual([]);
    d.observe(event);
    expect(d.verdict([], []).state).toBe('passed');
    d.mutate(['a.ts']);
    expect(d.verdict([], []).state).not.toBe('passed');
    d.observe({ ...event, status: 'failed', exitCode: 1 });
    expect(d.passed).toEqual([]);
    expect(d.verdict([], []).state).toBe('failed');
  });
  it('文本读取直接报告字节、换行与末尾换行', async () => {
    const f = project();
    f.save('x.txt', '甲\r\n乙\r\n');
    await f.chat('读取 x.txt', call('read_file', { path: 'x.txt' }));
    const messages = JSON.stringify(f.requests.at(-1)?.messages);
    expect(messages).toContain('10 字节');
    expect(messages).toContain('CRLF');
    expect(messages).toContain('末尾有换行');
  });
  it('明确拒绝后同批次后续写入不能执行', async () => {
    const f = project();
    f.approval.mockResolvedValue(false);
    await f.chat('修改 a.ts', run('cat a.txt; wc -c a.txt'), put());
    expect(f.approval).toHaveBeenCalledTimes(1);
    expect(existsSync(join(f.root, 'a.ts'))).toBe(false);
  });
  it('跳过测试也拦截不具备验证效力的测试命令', async () => {
    const f = project();
    f.replies.push([put()], [run('npm test --if-present | head')]);
    await f.chat('修改项目代码，不要运行测试');
    expect(f.approval).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('本轮用户要求跳过检查');
  });
});
describe('E · 推送目标', () => {
  it.each(['git_commit', 'git_remote', 'git_publish', 'git_push'])(
    '请求中的本地裸库与 origin 冲突，%s 在首次审批前停下',
    async (name) => {
      const g = localGit();
      g.git('init', '-b', 'main');
      g.git('add', 'one.txt');
      g.git('commit', '-m', 'base');
      g.git('remote', 'add', 'origin', g.remote + '.other');
      const f = fixture(undefined, g.root);
      f.approval.mockResolvedValue(true);
      const args = {
        ...(name === 'git_publish' || name === 'git_remote' ? { url: g.remote, remote: 'publish' } : {}),
        ...(name === 'git_commit' || name === 'git_publish' ? { message: 'test', paths: ['two.txt'] } : {}),
      };
      await f.chat('把代码推送到仓库 ' + g.remote, call(name, args), call('git_push'));
      expect(g.git('remote')).toBe('origin');
      expect(g.git('rev-list', '--count', 'HEAD')).toBe('1');
      expect(g.git('--git-dir', g.remote, 'branch')).toBe('');
      expect(f.approval).not.toHaveBeenCalled();
      expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('不一致');
    },
  );
});

it('自动策略拒绝命令时不冒充用户拒绝，不影响独立的其他授权操作', async () => {
  const f = project();
  f.approval.mockResolvedValueOnce('blocked');
  await f.chat('在项目中查看文件并添加 a.ts', run('ls -la && cat x.txt'), put());
  expect(readFileSync(join(f.root, 'a.ts'), 'utf8')).toBe('ok');
  expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('当前审批策略未授权');
  expect(
    f.events.some((e) => e.type === 'tool' && e.state === 'end' && e.activity?.kind === 'command' && e.activity.status === 'blocked'),
  ).toBe(true);
});

it('Git 审批期间若出现新的推送地址，不能提交或推送', async () => {
  const g = localGit();
  g.git('init', '-b', 'main');
  g.git('remote', 'add', 'origin', g.remote);
  const f = fixture(undefined, g.root);
  f.approval.mockImplementationOnce(async () => {
    g.git('remote', 'set-url', '--push', 'origin', g.remote + '.other');
    return true;
  });
  await f.chat('提交并推送到 ' + g.remote, call('git_publish', { url: g.remote, message: 'first', paths: ['one.txt'] }));
  expect(g.git('branch')).toBe('');
  expect(g.git('--git-dir', g.remote, 'branch')).toBe('');
  expect(f.approval).toHaveBeenCalledTimes(1);
});

it('HTTPS 地址冲突在独立提交前拦截，不泄露已有远端的凭据', async () => {
  const g = localGit();
  g.git('init', '-b', 'main');
  g.git('remote', 'add', 'origin', 'https://test:fake-password@example.invalid/old.git');
  const f = fixture(undefined, g.root);
  f.approval.mockResolvedValue(true);
  await f.chat(
    '推送代码到 https://example.invalid/new.git',
    call('git_status'),
    call('git_commit', { paths: ['one.txt'], message: 'next' }),
  );
  expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('originMatches');
  expect(g.git('branch')).toBe('');
  expect(f.approval).not.toHaveBeenCalled();
  expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain('fake-password');
});
it('明确点名新增的独立远端可以使用，原有 origin 不变', async () => {
  const g = localGit();
  g.git('init', '-b', 'main');
  g.git('remote', 'add', 'origin', g.remote + '.other');
  const f = fixture(undefined, g.root);
  f.approval.mockResolvedValue(true);
  await f.chat(
    '新增名为 backup 的独立远端并推送代码到 ' + g.remote,
    call('git_publish', { remote: 'backup', url: g.remote, message: 'first', paths: ['one.txt'] }),
  );
  expect(g.git('remote', 'get-url', 'origin')).toBe(g.remote + '.other');
  expect(g.git('--git-dir', g.remote, 'ls-tree', '--name-only', 'main')).toBe('one.txt');
});
