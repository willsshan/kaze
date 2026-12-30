import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { realpathSync, mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, fixture, pick, ssh } from './runtime-fixture.ts';
import { decodeWork, encodeWork } from '../src/agent/checkpoint.ts';
import { classifyProjectRequest } from '../src/agent/project-route.ts';
import type { ModelGateway } from '../src/llm/gateway.ts';

function project() {
  const root = mkdtempSync(join(tmpdir(), 'kaze-dispatch-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  f.approval.mockResolvedValue(true);
  const work = () => decodeWork(f.store.getWork(f.session.id), realpathSync(root), f.session.agentId);
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null;
  return { ...f, root, work, read };
}
const write = (path: string) => call('write_file', { path, content: 'done' });
const markup = '<｜｜DSML｜｜ calls>hidden';

describe('项目工具分派和进度', () => {
  it('识别无文件名的交付请求，跨重启用另一种说法恢复，完成后关闭', async () => {
    const f = project();
    const goal = '把刚才聊的留一份在这儿，回头大家都能翻到';
    f.route.mockResolvedValueOnce('resume');
    f.beforeReply.mockImplementationOnce(() => expect(f.work()).toMatchObject({ goal, phase: 'active', mode: 'edit' }));
    const initial = await f.chat(goal);
    expect(initial.tools).toContain('write_file');
    expect(f.work()).toMatchObject({ phase: 'skipped', files: [] });
    f.runtime.invalidate();
    const resumed = await f.chat('pick up wherever we left off', write('result.md'));
    expect(JSON.stringify(resumed.messages.at(-1))).toContain(goal);
    expect(f.read('result.md')).toEqual('done');
    expect(f.approval).toHaveBeenCalledOnce();
    expect(f.work()).toBeUndefined();
    expect(f.route.mock.calls).toEqual([['pick up wherever we left off']]);
  });

  it('无待办时不额外调用分类，伪调用中断仍保存目标，续做无需分类', async () => {
    const f = project();
    f.route.mockRejectedValue(new Error('offline'));
    f.answers.push(markup, markup);
    await f.chat('落一下吧');
    expect(f.work()).toMatchObject({ phase: 'paused', goal: '落一下吧' });
    f.runtime.invalidate();
    const resume = await f.chat('继续', write('a.md'));
    expect(resume.tools).toContain('write_file');
    expect(f.read('a.md')).toBe('done');
    expect(f.route).not.toHaveBeenCalled();
  });

  it('只读任务的中断和恢复都不能提升为写入，搜索也不可绕过', async () => {
    const f = project();
    f.answers.push(markup, markup);
    await f.chat('只读梳理一下项目脉络');
    expect(f.work()).toMatchObject({ mode: 'inspect' });
    f.runtime.invalidate();
    f.replies.push([call('tool_search', { query: 'write_file' })], [write('forbidden.md')]);
    await f.chat('继续');
    for (const request of f.requests) {
      expect(request.tools).toContain('read_file');
      expect(request.tools).not.toContain('write_file');
    }
    expect(f.approval).not.toHaveBeenCalled();
    expect(f.read('forbidden.md')).toBeNull();
  });

  it('真实中断和文件失败可以独立保留进度', async () => {
    const f = project();
    f.answers.push('我先读一下。' + markup);
    await f.chat('落一下吧');
    expect(f.work()?.phase).toBe('paused');
    expect(f.requests).toHaveLength(1);
    expect(JSON.stringify(f.store.loadMessages(f.session.id))).not.toContain('hidden');
    f.replies.push([call('edit_file', { path: 'missing.md', old_text: 'x', new_text: 'y' })], [write('ok.md')]);
    await f.chat('继续');
    expect(f.read('ok.md')).toBe('done');
    expect(f.work()?.phase).toBe('failed');
    await f.chat('继续', write('missing.md'));
    expect(f.work()).toBeUndefined();
  });

  it('只读计划跨重启保留，全部结束后关闭', async () => {
    const f = project();
    const plan = (status: string) => call('todo_write', { todos: [{ content: '核对引用', status }] });
    await f.chat('只读梳理依赖关系', plan('pending'));
    expect(f.work()?.steps).toHaveLength(1);
    f.runtime.invalidate();
    const resumed = await f.chat('继续', plan('completed'));
    expect(JSON.stringify(resumed.messages)).toContain('核对引用');
    expect(resumed.tools).not.toContain('write_file');
    expect(f.work()).toBeUndefined();
  });

  it('规划模式不消费待编辑进度，恢复后仍保留原文件边界', async () => {
    const f = project();
    await f.chat('只改 a.ts 和 b.ts', write('a.ts'));
    const pending = f.work();
    expect(pending?.goal).toBe('只改 a.ts 和 b.ts');
    f.store.setSessionMode(f.session.id, 'plan');
    expect((await f.chat('继续', write('b.ts'))).tools).not.toContain('write_file');
    expect(f.work()).toEqual(pending);
    f.store.setSessionMode(f.session.id, 'chat');
    f.route.mockResolvedValueOnce('resume');
    await f.chat('把没做完的那部分接上', write('outside.ts'), write('b.ts'));
    expect(f.read('outside.ts')).toBeNull();
    expect(f.read('b.ts')).toBe('done');
    expect(f.work()).toBeUndefined();
  });

  it('分类不确定时保留任务且不锁死会话工具，显式取消后彻底清空进度', async () => {
    const f = project();
    f.route.mockResolvedValueOnce(undefined).mockResolvedValueOnce('cancel');
    await f.chat('弄一份给我');
    const pending = f.work();
    expect(pending).toBeTruthy();
    const ambiguous = await f.chat('还有呢');
    expect(ambiguous.tools).toContain('read_file');
    expect(f.work()).toEqual(pending);
    await f.chat('算了，之前那件放弃吧');
    expect(f.work()).toBeUndefined();
  });

  it('新资源任务取代旧目标，续做保持目标隔离', async () => {
    const f = project();
    await f.chat('留个副本');
    expect(f.work()).toBeTruthy();
    await f.chat('看看容器' + pick('A'), ssh());
    expect(f.work()).toBeUndefined();
    const resume = await f.chat('继续', ssh(), ssh('B'));
    expect(resume.tools).toContain('server_run');
    expect(f.hits).toEqual(['A', 'A']);
    expect(f.route).not.toHaveBeenCalled();
  });

  it('排队续做和独立请求一致，恢复进度并完成写入', async () => {
    const f = project();
    f.route.mockResolvedValueOnce('resume');
    f.beforeReply.mockImplementationOnce(() => f.runtime.steer(f.session.id, '上面的接着办', 'queue'));
    f.replies.push([], [write('queued.md')]);
    await f.chat('放进仓库留个记录');
    expect(JSON.stringify(f.requests[1].messages.at(-1))).toContain('放进仓库留个记录');
    expect(f.read('queued.md')).toBe('done');
    expect(f.work()).toBeUndefined();
  });

  it('工具清单随声明更新，未声明的外部扩展工具同批先排队再执行', async () => {
    const f = project();
    const extension = 'mcp__fixture__test';
    f.replies.push([call('tool_search', { query: 'fixture' }), call(extension)], [call(extension)]);
    await f.chat('查工单');
    for (const request of f.requests) {
      expect(request.prompt).toContain('本次已加载的工具有 ' + request.tools.join('、') + '。');
    }
    expect(f.requests[0].prompt).not.toContain(extension);
    expect(f.requests[1].tools).toContain(extension);
    expect(f.hits).toEqual(['mcp']);
  });

  it('分类中停止时不启动执行，不覆盖已有进度', async () => {
    const f = project();
    await f.chat('留一个版本');
    const pending = f.work();
    f.route.mockImplementationOnce(async () => { f.runtime.abort(f.session.id); return 'cancel'; });
    await f.chat('半路停止');
    expect(f.events.at(-1)).toEqual({ type: 'done', stopped: true });
    expect(f.requests).toHaveLength(1);
    expect(f.work()).toEqual(pending);
  });
});

describe('状态与语义输入校验', () => {
  it('只发送当前请求，不允许分类结果携带工具名、路径或非枚举值', async () => {
    const completeSimple = vi.fn(async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '{"intent":"edit","path":"a.ts"}' }] }));
    const gateway = { models: { completeSimple }, apiKey: () => undefined, record: vi.fn() } as unknown as ModelGateway;
    const run = () => classifyProjectRequest(gateway, { provider: 'mock' } as never, 'session', '请求', new AbortController().signal);
    expect(await run()).toBeUndefined();
    expect(completeSimple).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      messages: [{ role: 'user', timestamp: expect.any(Number), content: '{"request":"请求"}' }],
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    completeSimple.mockResolvedValueOnce({ stopReason: 'stop', content: [{ type: 'text', text: '{"intent":"write_file"}' }] });
    expect(await run()).toBeUndefined();
    completeSimple.mockResolvedValueOnce({ stopReason: 'length', content: [{ type: 'text', text: '{"intent":"resume"}' }] });
    expect(await run()).toBeUndefined();
  });
  it('兼容旧进度，拒绝篡改模式、错误身份和带文件写入的只读记录', () => {
    const old = { version: 1 as const, agent: 'kaze', root: '/repo', goal: 'task', files: [], steps: [], phase: 'active' as const };
    expect(decodeWork(encodeWork(old), '/repo', 'kaze')).toEqual(old);
    const item = { ...old, version: 2, mode: 'inspect' };
    expect(decodeWork(JSON.stringify(item), '/repo', 'other')).toBeUndefined();
    expect(decodeWork(JSON.stringify({ ...item, mode: 'admin' }), '/repo', 'kaze')).toBeUndefined();
    expect(decodeWork(JSON.stringify({ ...item, files: [{ path: 'x', before: null, after: null }] }), '/repo', 'kaze')).toBeUndefined();
  });
});
