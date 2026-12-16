import { describe, expect, it } from 'vitest';
import { turnFace } from '../src/renderer/src/chibi.tsx';
import type { Turn } from '../src/renderer/src/live.ts';

describe('晴风角色与真实会话状态', () => {
  it('从思考切到工具和输出，结束后回到待机，失败保留错误表情', () => {
    const turn: Turn = { role: 'assistant', text: '', streaming: true, parts: [{ kind: 'thinking', text: '检查中' }] };
    expect(turnFace(turn)).toBe('think');
    const work: Turn = { ...turn, parts: [{ kind: 'tool', id: 'read', name: 'read_file', label: '读取文件', status: 'running' }] };
    expect(turnFace(work)).toBe('work');
    expect(turnFace({ ...turn, parts: [{ kind: 'text', text: '已完成' }] })).toBe('talk');
    expect(turnFace({ ...turn, streaming: false })).toBe('idle');
    expect(turnFace({ ...work, streaming: false, parts: [{ kind: 'tool', id: 'read', name: 'read_file', label: '读取文件', status: 'failed' }] })).toBe('oops');
    expect(turnFace({ ...turn, verification: { state: 'checking', text: '正在验证' } })).toBe('work');
  });
});
