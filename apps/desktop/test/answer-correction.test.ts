import { expect, it } from 'vitest';
import { updateTurnContent } from '../src/renderer/src/live.ts';

it('核验更正只替换最后一步的正文，保留工具记录、思考和之前的说明', () => {
  let turn = updateTurnContent({ role: 'assistant', text: '', streaming: true }, { type: 'delta', text: '先执行验证。' });
  turn = updateTurnContent(turn, { type: 'tool', id: '1', name: 'run_command', label: '验证', state: 'start' });
  turn = updateTurnContent(turn, { type: 'assistant_step' });
  turn = updateTurnContent(turn, { type: 'thinking', text: '核实' });
  turn = updateTurnContent(turn, { type: 'delta', text: '全部测试通过' });
  const next = updateTurnContent(turn, { type: 'correction', text: '没有测试记录' });
  expect(next.streaming).toBe(true);
  expect(next.parts?.map((p) => p.kind)).toEqual(['text', 'tool', 'thinking', 'text']);
  expect(next.text).toBe('先执行验证。\n\n没有测试记录');
});
