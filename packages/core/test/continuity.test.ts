import { describe, it, expect, onTestFinished } from 'vitest';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, fixture, ssh } from './runtime-fixture.ts';
import { decodeWork, encodeWork } from '../src/agent/checkpoint.ts';
import { editScope, outsideScope } from '../src/agent/edit-scope.ts';
import { localGit } from './git-fixture.ts';
import { Store } from '../src/store.ts';

const put = (path: string, content = 'ok') => call('write_file', { path, content });
const read = (path: string) => call('read_file', { path });
const patch = (...paths: string[]) =>
  call('apply_patch', { operations: paths.map((path) => ({ action: 'update', path, content: 'patched' })) });
const testCommand = call('run_command', { command: 'node verify.mjs', reason: '运行测试' });
function project() {
  const root = mkdtempSync(join(tmpdir(), 'kaze-continuity-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  f.approval.mockResolvedValue(true);
  const save = (path: string, text: string) => writeFileSync(join(root, path), text);
  const get = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null);
  const last = () => f.runtime.displayMessages(f.session.id).at(-1)!;
  const work = () => f.store.getWork(f.session.id);
  return { ...f, save, get, last, root, work };
}

describe('24 · 文件改动边界', () => {
  it('目录前缀有分隔符，排除规则优先，普通提及不限制编辑', () => {
    const scope = editScope('只改 src/，不要改 src/private.ts')!;
    expect(outsideScope(scope, 'src/a.ts', '/repo/src/a.ts')).toBe(false);
    expect(outsideScope(scope, 'src2/a.ts', '/repo/src2/a.ts')).toBe(true);
    expect(outsideScope(scope, 'src/private.ts', '/repo/src/private.ts')).toBe(true);
    expect(editScope('参考 a.ts 更新代码')).toBeUndefined();
    expect(editScope('only edit "src/a file.ts" and b.ts')?.only).toEqual(['src/a file.ts', 'b.ts']);
  });
  it('只改指定路径，不给命令、外部工具和改名删除入口', async () => {
    const f = project();
    const r = await f.chat('只改 src/a.ts，不要改 b.ts', put('other/a.ts'), put('src/a.ts'));
    expect(r.tools).toContain('write_file');
    for (const name of ['run_command', 'git_publish', 'delete_file', 'move_file', 'computer_act', 'server_run'])
      expect(r.tools).not.toContain(name);
    expect(f.get('other/a.ts')).toBeNull();
    expect(f.get('src/a.ts')).toBe('ok');
    expect(f.approval).toHaveBeenCalledTimes(1);
  });
  it('批量补丁包含越界文件或删除操作时全部阻止', async () => {
    const f = project();
    f.save('a.ts', 'a');
    f.save('b.ts', 'b');
    await f.chat('只修改 a.ts', patch('a.ts', 'b.ts'), call('apply_patch', { operations: [{ action: 'delete', path: 'a.ts' }] }));
    expect(f.get('a.ts')).toBe('a');
    expect(f.get('b.ts')).toBe('b');
    expect(f.approval).not.toHaveBeenCalled();
  });
  it.each([false, true])('审批期间外部改动，整批写入前复核 patch=%s', async (batch) => {
    const f = project();
    f.save('a.ts', 'a');
    f.save('b.ts', 'b');
    f.approval.mockImplementationOnce(async () => {
      f.save('b.ts', 'external');
      return true;
    });
    await f.chat('修改项目文件', batch ? patch('a.ts', 'b.ts') : put('b.ts'));
    expect(f.get('a.ts')).toBe('a');
    expect(f.get('b.ts')).toBe('external');
    expect(f.approval).toHaveBeenCalledTimes(1);
  });
  it('整文件覆盖不能绕过上次读取的哈希', async () => {
    const f = project();
    f.save('a.ts', 'a');
    await f.chat('读取 a.ts', read('a.ts'));
    f.save('a.ts', 'external');
    await f.chat('修改 a.ts', put('a.ts'));
    expect(f.get('a.ts')).toBe('external');
    expect(f.approval).not.toHaveBeenCalled();
  });
  it('重写长文件要有明确指令且已读取，小范围编辑可单独进行', async () => {
    const f = project();
    const large = Array.from({ length: 100 }, (_, i) => '// ' + i).join('\n');
    f.save('a.ts', large);
    await f.chat('重写 a.ts', put('a.ts'));
    expect(f.get('a.ts')).toBe(large);
    await f.chat('修改 a.ts', read('a.ts'), put('a.ts'));
    expect(f.get('a.ts')).toBe(large);
    await f.chat('修改文件', put('a.ts', large + '\n// ok'));
    expect(f.get('a.ts')).toContain('// ok');
    await f.chat('重写 a.ts', read('a.ts'), put('a.ts'));
    expect(f.get('a.ts')).toBe('ok');
  });
});

describe('25 · 完成声明核对', () => {
  it('去掉无证据的结果，保留普通说明，流式和历史一致且无模型重试', async () => {
    const f = project();
    f.answers.push('保留说明。已修改 a.ts。测试全部通过。构建成功。已推送。');
    await f.chat('修改 a.ts 并运行测试');
    const answer = f.last().text;
    expect(answer).toContain('保留说明。');
    expect(answer).toContain('没有足够');
    for (const part of ['已修改', '测试全部通过', '构建成功', '已推送']) expect(answer).not.toContain(part);
    expect(f.events).toContainEqual({ type: 'correction', text: answer });
    f.runtime.invalidate();
    expect(f.last().text).toBe(answer);
    expect(f.requests).toHaveLength(1);
  });
  it('有改动与成功的前台测试，只纠正没做的构建和其他文件', async () => {
    const f = project();
    f.save('verify.mjs', 'process.exit(0)');
    f.answers.push('已修改 a.ts。已修改 b.ts。测试通过。构建成功。');
    f.replies.push([put('a.ts')], [testCommand]);
    await f.chat('修改 a.ts 并运行测试');
    expect(f.last().text).toContain('已修改 a.ts。测试通过。');
    expect(f.last().text).not.toContain('已修改 b.ts');
    expect(f.last().text).not.toContain('构建成功');
  });
  it('改回原文不会被计为净改动，保留真实的测试结果', async () => {
    const f = project();
    f.save('a.ts', 'old');
    f.save('verify.mjs', 'process.exit(0)');
    f.replies.push([put('a.ts')], [put('a.ts', 'old')], [testCommand]);
    f.answers.push('已修改 a.ts。测试通过。');
    await f.chat('修改 a.ts 并运行测试');
    expect(f.last().verification?.state).toBe('skipped');
    expect(f.last().text).not.toContain('已修改');
    expect(f.last().text).toContain('测试通过。');
  });
  it('检查脚本再次改动文件，结果过期', async () => {
    const f = project();
    f.save('verify.mjs', "import {writeFileSync} from 'node:fs';writeFileSync('a.ts','other')");
    f.replies.push([put('a.ts')], [testCommand]);
    f.answers.push('测试全部通过。');
    await f.chat('修改 a.ts 并运行测试');
    expect(f.last().verification?.text).toContain('文件内容已变化');
    expect(f.last().text).not.toContain('测试全部通过');
  });
  it('否定、假设、代码示例不被改写', async () => {
    const f = project();
    const reply = '测试未通过。如果构建成功，请检查产物。\n~~~\n已推送。\n~~~';
    f.answers.push(reply);
    await f.chat('修改 a.ts');
    expect(f.last().text).toBe(reply);
  });
  it('独立 Git 任务也需要提交和推送成功回执', async () => {
    const f = project();
    f.answers.push('已提交代码。已推送。');
    await f.chat('把代码推送到 origin');
    expect(f.last().text).toContain('Git 提交');
    expect(f.last().text).toContain('Git 推送');
  });
});

describe('26 · 本地进度恢复', () => {
  it('文档尚未写入时可以接着写，拒绝写入会清理进度，明确禁执行不提供工具', async () => {
    const f = project();
    await f.chat('写到一个文档里');
    f.approval.mockResolvedValue(false);
    const resumed = await f.chat('继续', put('draft.md'));
    expect(resumed.tools).toContain('write_file');
    expect(f.approval).toHaveBeenCalledOnce();
    expect(f.get('draft.md')).toBeNull();
    expect(f.work()).toBeNull();
    const afterDeny = await f.chat('继续');
    expect(afterDeny.prompt).toContain('已被用户拒绝');
    await f.chat('怎么写到一个文档里，不要帮我执行');
    expect((await f.chat('继续')).tools).toEqual([]);
  });
  it('压缩并重建运行时后可继续未完成文件，不自动沿用旧连接或旧授权', async () => {
    const f = project();
    await f.chat('修改 a.ts 和 b.ts', put('a.ts', 'private body'));
    expect(f.work()).toContain('a.ts');
    expect(f.work()).not.toContain('private body');
    f.store.setCompaction(f.session.id, f.store.loadMessages(f.session.id).length, '摘要缺少细节');
    f.runtime.invalidate();
    f.approval.mockClear();
    const request = await f.chat('继续', ssh('A'), put('b.ts'));
    expect(JSON.stringify(request.messages)).toContain('已核对改动');
    expect(f.hits).not.toContain('A');
    expect(f.get('a.ts')).toBe('private body');
    expect(f.get('b.ts')).toBe('ok');
    expect(f.approval).toHaveBeenCalledTimes(1);
    expect(f.work()).toBeNull();
  });
  it('中断后显式恢复，文件已被外部改写时必须重读', async () => {
    const f = project();
    f.beforeReply.mockImplementationOnce(() => {}).mockImplementationOnce(() => f.runtime.abort(f.session.id));
    await f.chat('只修改 a.ts 和 b.ts', put('a.ts'));
    expect(f.work()).toContain('paused');
    f.runtime.invalidate();
    f.save('a.ts', 'user');
    const r = await f.chat('继续上次任务', put('a.ts'), put('other.ts'));
    expect(JSON.stringify(r.messages)).toContain('已变化需重新读取');
    expect(f.get('a.ts')).toBe('user');
    expect(f.get('other.ts')).toBeNull();
  });
  it('新咨询、拒绝和回退都不会重放旧任务', async () => {
    const f = project();
    await f.chat('修改 a.ts 和 b.ts', put('a.ts'));
    await f.chat('docker 看日志命令怎么写');
    expect(f.work()).toBeNull();
    f.approval.mockResolvedValue(false);
    await f.chat('修改项目代码', put('b.ts'));
    expect(f.work()).toBeNull();
    f.approval.mockResolvedValue(true);
    await f.chat('修改 c.ts 和 d.ts', put('c.ts'));
    expect(f.work()).toBeTruthy();
    f.store.rewindSession(f.session.id, 0);
    expect(f.work()).toBeNull();
  });
  it('SQLite 重开后校验版本、根目录与 Agent，过滤损坏和敏感记录', () => {
    const f = project();
    const path = join(f.root, 'work.db');
    const store = new Store(path);
    const id = store.createSession('kaze', 'x', f.root).id;
    const value = {
      version: 1 as const,
      goal: '开发模块',
      root: f.root,
      agent: 'kaze',
      files: [],
      steps: [],
      phase: 'active' as const,
    };
    store.setWork(id, encodeWork(value));
    store.db.close();
    const opened = new Store(path);
    const raw = opened.getWork(id);
    opened.db.close();
    expect(decodeWork(raw, f.root, 'kaze')).toEqual(value);
    expect(decodeWork(raw, f.root, 'other')).toBeUndefined();
    expect(decodeWork(raw, 'other', 'kaze')).toBeUndefined();
    expect(decodeWork('{broken', f.root, 'kaze')).toBeUndefined();
    expect(encodeWork({ ...value, goal: '修改代码 token=unsafe' })).toBeNull();
  });
});

it('审批过的 postEdit 格式化写回纳入最终文件证据', async () => {
  const f = project();
  mkdirSync(join(f.root, '.kaze'));
  f.save(
    '.kaze/hooks.json',
    JSON.stringify({ postEdit: [{ glob: '*.ts', command: 'node fmt.mjs' }], preStop: [{ command: 'node verify.mjs' }] }),
  );
  f.save('fmt.mjs', "import {appendFileSync} from 'node:fs';appendFileSync(process.argv[2],' // formatted')");
  f.save('verify.mjs', 'process.exit(0)');
  f.answers.push('已修改 a.ts。测试通过。');
  await f.chat('修改 a.ts 并运行测试', put('a.ts'));
  expect(f.get('a.ts')).toContain('formatted');
  expect(f.last().verification?.state).toBe('passed');
  expect(f.last().text).toBe('已修改 a.ts。测试通过。');
});
it('修复前后的验证声明分别核对，失败的那条不留在对话中', async () => {
  const f = project();
  mkdirSync(join(f.root, '.kaze'));
  f.save('.kaze/hooks.json', JSON.stringify({ preStop: [{ command: 'node verify.mjs' }] }));
  f.save('verify.mjs', "import {readFileSync} from 'node:fs';process.exit(readFileSync('a.ts','utf8')==='ok'?0:1)");
  f.replies.push([put('a.ts', 'wrong')], [], [put('a.ts')]);
  f.answers.push('第一次测试全部通过。', '第二次测试通过。');
  await f.chat('修改 a.ts 并运行测试');
  expect(f.last().verification?.state).toBe('passed');
  expect(f.last().text).not.toContain('第一次测试全部通过');
  expect(f.last().text).toContain('第二次测试通过。');
});
it('真实临时 Git 仓库的提交与推送成功回执可核实', async () => {
  const repo = localGit();
  const f = fixture(undefined, repo.root);
  f.approval.mockResolvedValue(true);
  f.answers.push('已提交代码。已推送。');
  await f.chat(
    '提交 one.txt 并推送到 ' + repo.remote,
    call('git_publish', { url: repo.remote, paths: ['one.txt'], message: 'update' }),
  );
  expect(repo.git('--git-dir=' + repo.remote, 'show', 'HEAD:one.txt')).toBe('1');
  expect(f.runtime.displayMessages(f.session.id).at(-1)?.text).toBe('已提交代码。已推送。');
});
it('明确的计划和进度可恢复，多次继续不会遗忘外部修改', async () => {
  const f = project();
  f.replies.push([call('todo_write', { todos: [{ content: '更新说明', status: 'pending' }] })], [put('a.ts')]);
  await f.chat('修改项目代码并补充说明');
  f.save('a.ts', 'external');
  f.runtime.invalidate();
  const r = await f.chat('继续');
  expect(JSON.stringify(r.messages.at(-1))).toContain('更新说明');
  f.runtime.invalidate();
  await f.chat('继续', put('a.ts'));
  expect(f.get('a.ts')).toBe('external');
  f.runtime.invalidate();
  await f.chat('继续', read('a.ts'), put('a.ts'));
  expect(f.get('a.ts')).toBe('ok');
});

it('异常退出后的任务有恢复提示，其他项目或损坏记录不能开启编辑', async () => {
  const f = project();
  const goal = '修改 a.ts 和 b.ts';
  await f.chat(goal, put('a.ts'));
  const prior = JSON.parse(f.work()!);
  f.store.setWork(f.session.id, JSON.stringify({ ...prior, phase: 'active' }));
  f.runtime.invalidate();
  expect(f.last().role).toBe('notice');
  expect(f.last().text).toContain('中断');
  f.store.setWork(f.session.id, JSON.stringify({ ...prior, root: 'another' }));
  const r = await f.chat('继续上次任务');
  expect(JSON.stringify(r.messages)).not.toContain('已核对改动');
  expect(r.tools).toContain('read_file');
  expect(f.get('b.ts')).toBeNull();
});
