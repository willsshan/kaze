import { describe, expect, it } from 'vitest';
import { buildTools, checkTodos, describeTool } from '../src/agent/tools.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';

describe('步骤清单（todo_write）', () => {
  const todo = buildTools({ sessionId: 's', vault: () => null, index: () => null, webSearchKey: () => undefined } as never).find((t) => t.name === 'todo_write')!;

  it('没连笔记文件夹也能用，提示词里有一句说明', () => {
    expect(todo).toBeDefined();
    expect(buildSystemPrompt({ vaultConnected: false, webSearch: false })).toContain('todo_write');
  });

  it('返回进度，界面上按这次调用的 id 显示清单', async () => {
    const r = await todo.execute('call-1', { todos: [
      { content: '读 parse.ts', status: 'completed' },
      { content: ' 改空字符串的处理 ', status: 'in_progress' },
      { content: '跑测试', status: 'pending' },
    ] });
    expect((r.content[0] as { text: string }).text).toBe('已更新计划：1 步没开始，1 步在做，1 步做完了。');
    expect(r.details).toEqual({ activity: { kind: 'todo', id: 'call-1', items: [
      { content: '读 parse.ts', status: 'completed' },
      { content: '改空字符串的处理', status: 'in_progress' },
      { content: '跑测试', status: 'pending' },
    ] } });
  });

  it('同时只能有一步在做，不能有空的或重复的步骤', () => {
    expect(() => checkTodos([{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'in_progress' }])).toThrow(/只能有一步/);
    expect(() => checkTodos([{ content: '  ', status: 'pending' }])).toThrow(/不能是空的/);
    expect(() => checkTodos([{ content: 'a', status: 'pending' }, { content: 'a ', status: 'completed' }])).toThrow(/重复/);
    expect(checkTodos([])).toEqual([]);
  });

  it('界面上的一句话写进度', () => {
    expect(describeTool('todo_write', { todos: [{ status: 'completed' }, { status: 'pending' }] })).toBe('更新计划（做完 1/2）');
  });
});
