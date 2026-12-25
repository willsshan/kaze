import { describe, expect, it, onTestFinished } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Delivery, checkKind } from '../src/agent/delivery.ts';
import { Workspace } from '../src/workspace/workspace.ts';
import { call, fixture } from './runtime-fixture.ts';

const write = (path: string, content: string) => call('write_file', { path, content });
const command = (cmd: string) => call('run_command', { command: cmd, reason: '验证' });
const put = (text = 'ok') => write('src.js', text);
const hooks = (cmd = 'node verify.mjs') => JSON.stringify({ preStop: [{ command: cmd }] });
const pkg = (scripts: Record<string, string> = { test: 'node verify.mjs' }) => JSON.stringify({ scripts });
function project(kind: 'npm' | 'hook' | 'none' = 'hook') {
  const root = mkdtempSync(join(tmpdir(), 'kaze-delivery-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = (path: string) => join(root, path);
  const save = (path: string, value: string) => writeFileSync(file(path), value);
  mkdirSync(file('.kaze'));
  if (kind === 'hook') save('.kaze/hooks.json', hooks());
  if (kind === 'npm') save('package.json', pkg());
  save(
    'verify.mjs',
    [
      "import {appendFileSync,readFileSync} from 'node:fs';",
      "appendFileSync('checks.log','check\\n');",
      "if(readFileSync('src.js','utf8')!=='ok'){console.error('expected ok');process.exit(1)}",
    ].join('\n'),
  );
  const f = fixture(undefined, root);
  f.approval.mockResolvedValue(true);
  const checks = () => (existsSync(file('checks.log')) ? readFileSync(file('checks.log'), 'utf8').trim().split('\n').length : 0);
  const history = () => f.runtime.displayMessages(f.session.id).at(-1)!;
  const states = () => f.events.flatMap((e) => (e.type === 'verification' ? [e.state] : []));
  return { ...f, root, file, save, checks, history, states };
}

describe('D · 按需计划和交付证据', () => {
  it('简单咨询和只读任务不创建交付计划，不启动检查', async () => {
    const f = project();
    await f.chat('Docker 日志命令怎么写？');
    await f.chat('只读分析项目代码，不要修改文件', call('read_file', { path: 'verify.mjs' }));
    expect(f.requests).toHaveLength(3);
    expect(f.events.some((e) => e.type === 'activity' && e.activity.kind === 'todo')).toBe(false);
    expect(f.states()).toEqual([]);
    expect(f.checks()).toBe(0);
  });
  it('复杂请求开始即给出计划，写入、复验后同步到历史，规划本身不调用模型', async () => {
    const f = project();
    f.route.mockResolvedValueOnce('develop');
    await f.chat('修改项目代码并执行测试', put());
    expect(f.requests).toHaveLength(2);
    expect(f.events[0]).toMatchObject({
      type: 'activity',
      activity: { kind: 'todo', items: [{ status: 'in_progress' }, { status: 'pending' }] },
    });
    expect(f.states()).toEqual(['checking', 'passed']);
    f.runtime.invalidate();
    expect(f.history().activity).toContainEqual(
      expect.objectContaining({
        kind: 'todo',
        items: [expect.objectContaining({ status: 'completed' }), expect.objectContaining({ status: 'completed' })],
      }),
    );
    expect(f.history().verification?.text).toContain('node verify.mjs');
  });
  it('第二个实现文件触发进度计划，无检查配置不会显示通过', async () => {
    const f = project('none');
    await f.chat('新建 src.js', put(), write('index.js', 'abc'));
    expect(f.states()).toEqual(['skipped']);
    expect(f.history().activity?.find((a) => a.kind === 'todo')).toMatchObject({
      items: [{ content: expect.stringContaining('2 个') }, { status: 'pending' }],
    });
  });
  it('修改任务无实际写入时不因模型收尾而显示完成', async () => {
    const f = project();
    f.route.mockResolvedValueOnce('develop');
    await f.chat('修复项目代码并运行测试');
    expect(f.history().verification).toMatchObject({ state: 'skipped', text: expect.stringContaining('未记录到') });
    expect(f.checks()).toBe(0);
  });
  it('模型显式步骤取代通用进度，测试成功时仍报告未完成步骤', async () => {
    const f = project();
    f.replies.push([call('todo_write', { todos: [{ content: '更新说明', status: 'pending' }] })], [put()]);
    await f.chat('修改项目代码并补充说明');
    expect(f.checks()).toBe(1);
    expect(f.history().verification).toMatchObject({ state: 'skipped', text: expect.stringContaining('1 步未完成') });
    expect(f.history().activity?.filter((a) => a.kind === 'todo')).toMatchObject([{ items: [{ content: '更新说明' }] }]);
  });
  it('用户要求不执行测试时仍可写入，拦住模型主动调用的测试', async () => {
    const f = project();
    f.replies.push([put()], [command('npm test')]);
    await f.chat('修改项目代码，不要运行测试');
    expect(readFileSync(f.file('src.js'), 'utf8')).toBe('ok');
    expect(f.checks()).toBe(0);
    expect(f.approval).toHaveBeenCalledOnce();
    expect(f.history().verification).toMatchObject({ state: 'skipped', text: expect.stringContaining('按要求') });
  });
  it('任务切换后不借用旧任务的文件变更触发检查', async () => {
    const f = project();
    f.beforeReply.mockImplementationOnce(() => {
      f.runtime.steer(f.session.id, 'Docker 日志命令怎么写？', 'queue');
    });
    await f.chat('修改项目代码', put());
    expect(f.history().verification).toBeUndefined();
    expect(f.checks()).toBe(0);
  });
});

describe('D · 检查选择与自动修复', () => {
  it('没有 hooks 时从根目录 npm 脚本选取测试，走审批，修改后复验', async () => {
    const f = project('npm');
    f.replies.push([put('wrong')], [], [put()]);
    await f.chat('修复 src.js 并执行测试');
    expect(f.states()).toEqual(['checking', 'repairing', 'checking', 'passed']);
    expect(f.checks()).toBe(2);
    expect(f.approval).toHaveBeenCalledTimes(4);
    expect(f.history().verification?.text).toContain('npm test');
  });
  it('仅承认最后一次写入后成功的检查，不重复执行已通过的测试', async () => {
    const f = project('npm');
    f.save('src.js', 'ok');
    f.replies.push([command('node verify.mjs')], [put('bad')], [put(), write('new.js', 'ok')], [command('node verify.mjs')]);
    await f.chat('修改项目代码并运行测试');
    expect(f.checks()).toBe(2);
    expect(f.states()).toEqual(['passed']);
    expect(f.history().verification?.text).toContain('node verify.mjs');
  });
  it('先通过再改动，旧结果不能代替本轮复验', async () => {
    const f = project('none');
    f.save('src.js', 'ok');
    f.replies.push([command('node verify.mjs')], [put('bad')]);
    await f.chat('修改项目代码并运行测试');
    expect(f.history().verification).toMatchObject({ state: 'skipped', text: expect.stringContaining('未验证测试') });
  });
  it('构建和测试都要求时，缺少构建证据则部分完成', async () => {
    const f = project();
    await f.chat('修复 src.js 并执行测试再构建', put());
    expect(f.history().verification).toMatchObject({ state: 'skipped', text: expect.stringContaining('未验证构建') });
    expect(f.checks()).toBe(1);
  });
  it('拒绝检查后不再重试，也不会自动修复', async () => {
    const f = project();
    f.approval.mockResolvedValueOnce(true).mockResolvedValue(false);
    await f.chat('修改项目代码并运行测试', put());
    expect(f.states()).toEqual(['checking', 'skipped']);
    expect(f.checks()).toBe(0);
    expect(f.requests).toHaveLength(2);
  });
  it('明确要求失败就停止时只跑一次', async () => {
    const f = project();
    await f.chat('修改 src.js 并运行测试，失败就停止', put('bad'));
    expect(f.states()).toEqual(['checking', 'failed']);
    expect(f.checks()).toBe(1);
  });
  it('修复没有实际写入时停止，不能以相同内容重复触发检查', async () => {
    const f = project();
    f.replies.push([put('bad')], [], [put('bad')]);
    await f.chat('修复 src.js');
    expect(f.checks()).toBe(1);
    expect(f.states()).toEqual(['checking', 'repairing', 'failed']);
    expect(f.history().verification?.text).toContain('未产生改动');
  });
  it('修复仅允许本轮实现文件，不能改检查脚本和新增无关文件', async () => {
    const f = project();
    f.replies.push([put('bad')], [], [write('verify.mjs', ''), write('other.js', ''), put()]);
    await f.chat('修改项目代码并测试');
    expect(f.checks()).toBe(2);
    expect(existsSync(f.file('other.js'))).toBe(false);
    expect(f.requests[2].tools).not.toContain('run_command');
    expect(f.requests[2].tools).not.toContain('tool_search');
    expect(f.history().verification?.state).toBe('passed');
  });
  it('本轮新增的自动检查不执行', async () => {
    const f = project('none');
    await f.chat('修改项目代码并运行测试', put(), write('.kaze/hooks.json', hooks()));
    expect(f.checks()).toBe(0);
    expect(f.history().verification).toMatchObject({ state: 'skipped', text: expect.stringContaining('配置发生变化') });
  });
  it('优先项目 hook，缺失时才选择包管理器已声明的脚本', () => {
    const f = project();
    const ws = new Workspace(f.root);
    f.save('package.json', pkg());
    const a = new Delivery('修改项目代码');
    a.capture(ws);
    a.mutate(['a.ts']);
    expect(a.checks(ws).checks).toEqual([{ command: 'node verify.mjs' }]);
    f.save('.kaze/hooks.json', '{}');
    f.save('pnpm-lock.yaml', '');
    f.save('package.json', pkg({ typecheck: 'tsc --noEmit', build: 'node build.mjs' }));
    const b = new Delivery('修改项目代码');
    b.capture(ws);
    b.mutate(['a.ts']);
    expect(b.checks(ws).checks).toEqual([{ command: 'pnpm run typecheck' }]);
    expect(checkKind('npm test || true')).toBeUndefined();
    expect(checkKind('npm run typecheck -- --help')).toBeUndefined();
  });
});

describe('D · 交付检查边界', () => {
  it('逐一核对明确的文件，检查通过也不能覆盖漏改的目标', async () => {
    const f = project();
    await f.chat('参考 docs.md，修改 src.js 和 util.ts，并运行测试', put());
    expect(f.history().verification?.state).toBe('skipped');
    expect(f.history().verification?.text).toContain('util.ts');
    expect(f.history().verification?.text).not.toContain('docs.md');
    expect(f.history().activity?.find((a) => a.kind === 'todo')).toMatchObject({
      items: [{ status: 'completed' }, { content: '修改 util.ts', status: 'pending' }, { status: 'pending' }],
    });
  });
  it('手工已运行同一条根目录检查，不重复执行 preStop', async () => {
    const f = project();
    f.replies.push([put()], [command('node verify.mjs')]);
    await f.chat('修改 src.js 并测试');
    expect(f.states()).toEqual(['passed']);
    expect(f.checks()).toBe(1);
  });
  it('确认窗口打开期间包脚本发生变化，则批准也不会运行新的脚本', async () => {
    const f = project('npm');
    f.approval.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      f.save('package.json', pkg({ test: 'node verify.mjs new' }));
      return true;
    });
    f.route.mockResolvedValueOnce('develop');
    await f.chat('修改项目代码并执行测试', put());
    expect(f.states()).toEqual(['checking', 'skipped']);
    expect(f.checks()).toBe(0);
    expect(f.history().verification?.text).toContain('配置发生变化');
  });
  it('依赖不可用时立即报告，不能让模型反复改代码', async () => {
    const f = project();
    f.save('verify.mjs', "console.error('command not found: example');process.exit(1)");
    await f.chat('修改 src.js 并测试', put());
    expect(f.states()).toEqual(['checking', 'failed']);
    expect(f.history().verification?.text).toContain('依赖不可用');
    expect(f.requests).toHaveLength(2);
  });
  it('修复时即使检查文件在初次改动范围内也不能改写', () => {
    const f = project();
    f.save('.kaze/hooks.json', hooks('node scripts/gate.mjs'));
    const d = new Delivery('修复代码并测试');
    d.capture(new Workspace(f.root));
    d.mutate(['src.js', 'src.test.ts', 'scripts/gate.mjs', 'package.json', '.kaze/hooks.json']);
    d.repairing = true;
    expect(d.protect('src.js')).toBeNull();
    for (const path of ['src.test.ts', 'scripts/gate.mjs', 'package.json', '.kaze/hooks.json', 'unrelated.js'])
      expect(d.protect(path)).toBeTruthy();
  });
  it('用户拒绝后显示未执行，不伪造失败的测试命令', async () => {
    const f = project();
    f.approval.mockResolvedValueOnce(true).mockResolvedValue(false);
    f.replies.push([put()], [command('node verify.mjs')]);
    await f.chat('修改项目代码并测试');
    expect(f.history().verification?.state).toBe('skipped');
    expect(f.checks()).toBe(0);
  });
});

it('只准改文件时不声明命令工具，不自动跑项目检查', async () => {
  const f = project();
  const first = await f.chat('修改 src.js，不要执行任何命令', put(), command('node verify.mjs'));
  expect(first.tools).toContain('write_file');
  expect(first.tools).not.toContain('run_command');
  expect(f.checks()).toBe(0);
  expect(f.history().verification?.state).toBe('skipped');
});
