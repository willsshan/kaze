import { describe, expect, it } from 'vitest';
import type { ChatEvent } from '@kaze/core';
import { documentOutputs, endTurnStream, updateTurnContent, type Turn } from '../src/renderer/src/live.ts';

describe('实时对话过程', () => {
  it('按顺序展示文字和工具，重试只丢弃当前模型步骤', () => {
    const start: Turn = { role: 'assistant', text: '', streaming: true };
    const events: Parameters<typeof updateTurnContent>[1][] = [
      { type: 'assistant_step' },
      { type: 'thinking', text: '核对' },
      { type: 'delta', text: '先看入口。' },
      { type: 'tool', id: 'a', name: 'read_file', label: '读取 app.ts', path: 'app.ts:4', state: 'start' },
      { type: 'tool', id: 'b', name: 'grep', label: '搜索引用', state: 'start' },
      { type: 'tool', id: 'b', name: 'grep', label: '', state: 'end', status: 'failed', detail: '搜索失败' },
      { type: 'tool', id: 'a', name: 'read_file', label: '', state: 'end', status: 'done', detail: '第 4–10 行' },
      { type: 'assistant_step' },
      { type: 'thinking', text: '残缺片段' },
      { type: 'delta', text: '这段要重试' },
      { type: 'retry', reason: '连接中断', attempt: 1, max: 2, resetStep: true },
      { type: 'assistant_step' },
      { type: 'delta', text: '已完成。' },
    ] satisfies ChatEvent[];
    const turn = events.reduce(updateTurnContent, start);
    expect(turn.parts).toMatchObject([
      { kind: 'thinking', text: '核对' }, { kind: 'text', text: '先看入口。' },
      { kind: 'tool', id: 'a', status: 'done', detail: '第 4–10 行' },
      { kind: 'tool', id: 'b', status: 'failed', detail: '搜索失败' },
      { kind: 'text', text: '已完成。' },
    ]);
    expect(turn.text).toBe('先看入口。\n\n已完成。');
  });

  it('停止回复时保留命令输出并结束运行状态', () => {
    const turn = updateTurnContent({ role: 'assistant', text: '', streaming: true }, {
      type: 'tool', id: 'test', label: '运行测试', name: 'run_command', state: 'start',
      activity: { kind: 'command', id: 'test', command: 'npm test', status: 'running', exitCode: null, output: '' },
    });
    const stopped = endTurnStream(updateTurnContent(turn, { type: 'output', id: 'test', text: 'test output' }));
    expect(stopped.parts).toMatchObject([{ kind: 'tool', status: 'stopped' }]);
    expect(stopped.activity).toMatchObject([{ kind: 'command', status: 'stopped', output: 'test output' }]);
  });
});

it('文档交付入口来自成功的本机改动，排除远端、撤销和删除，同一路径只出现一次', () => {
  const file = { kind: 'file' as const, isNew: false, path: 'D:\\Download\\未命名 2.md', added: 8, removed: 4 };
  const output = documentOutputs([
    { ...file, id: 'a', changeId: 1 },
    { ...file, id: 'b', path: 'd:/Download/未命名 2.md', changeId: 2 },
    { ...file, id: 'c', path: 'private.md', changeId: 3, server: 'host' },
    { ...file, id: 'd', path: 'removed.md', changeId: 4 },
    { ...file, id: 'e', path: 'reverted.md', changeId: 5 },
    { ...file, id: 'f', path: 'helper.js', changeId: 6 },
    { kind: 'patch', id: 'g', files: [
      { path: 'removed.md', changeId: 7, action: 'delete', added: 0, removed: 5 },
      { path: 'draft.md', changeId: 8, action: 'add', added: 5, removed: 0 },
    ] },
  ], new Map([[5, { reverted: true }]]));
  expect(output).toEqual(['d:/Download/未命名 2.md', 'draft.md']);
});
