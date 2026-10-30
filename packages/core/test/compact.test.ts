import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { compactLimits, contextTokens, estimateMessages, injectSummary, planCut, renderForSummary } from '../src/agent/compact.ts';
import { Store } from '../src/store.ts';

const user = (text: string): AgentMessage => ({ role: 'user', content: text, timestamp: 0 }) as AgentMessage;
const assistant = (text: string, call?: { name: string; arguments: Record<string, unknown> }): AgentMessage => ({
  role: 'assistant',
  content: [...(text ? [{ type: 'text', text }] : []), ...(call ? [{ type: 'toolCall', id: 't', ...call }] : [])],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: 'stop', timestamp: 0,
}) as unknown as AgentMessage;
const toolResult = (text: string): AgentMessage => ({ role: 'toolResult', toolCallId: 't', toolName: 'read_note', content: [{ type: 'text', text }], isError: false, timestamp: 0 }) as unknown as AgentMessage;
const system: AgentMessage = { role: 'system', content: 'sys', timestamp: 0 } as unknown as AgentMessage;

describe('长对话压缩', () => {
  const long = '很长的一段话'.repeat(300);
  const convo = [
    system,
    user('第一轮'), assistant('', { name: 'read_note', arguments: { path: '工作/a.md' } }), toolResult(long), assistant('答一'),
    user('第二轮'), assistant(long),
    user('第三轮'), assistant('答三'),
    user('第四轮'), assistant('答四'),
  ];

  it('切点落在用户消息上，保留最近的几轮', () => {
    const cut = planCut(convo, 50)!;
    expect(convo[cut].role).toBe('user');
    expect(cut).toBe(7); // 第三轮起保留；第二轮的长回答已经超过保留额度
    expect(planCut(convo, 1_000_000)).toBeNull(); // 全都要保留时没东西可压
    expect(planCut([system, user('只有一轮'), assistant('答')], 10)).toBeNull();
  });

  it('给小模型的原文包含工具调用和截断后的结果', () => {
    const text = renderForSummary(convo.slice(1, 7));
    expect(text).toContain('用户：第一轮');
    expect(text).toContain('（助理 读了 工作/a.md）');
    expect(text).toMatch(/（工具结果：很长的一段话.*…）/);
    expect(text).toContain('助理：答一');
  });

  it('什么时候压按模型的上下文窗口算', () => {
    // DeepSeek：100 万的窗口，60 万才压，压完留 15 万原文
    expect(compactLimits({ contextWindow: 1_000_000, maxTokens: 384_000 })).toEqual({ trigger: 600_000, keep: 150_000 });
    // 128K 的模型：六成（7.7 万），比给回答留够余量之后的 9.6 万小
    expect(compactLimits({ contextWindow: 128_000, maxTokens: 16_384 }).trigger).toBe(76_800);
    // 窗口很小：先保证回答和这一轮的工具调用有地方放
    expect(compactLimits({ contextWindow: 64_000, maxTokens: 32_000 }).trigger).toBe(16_000);
  });

  it('估算上下文时算上推理：带工具的请求里，以前的推理也会传回给模型', () => {
    const plain = assistant('答');
    const withThinking = { ...plain, content: [{ type: 'thinking', thinking: '想了很久'.repeat(500) }, ...(plain as { content: unknown[] }).content] } as unknown as AgentMessage;
    expect(estimateMessages([withThinking])).toBeGreaterThan(estimateMessages([plain]) + 1000);
  });

  it('上下文大小优先用模型服务报的用量，再加上之后新增的消息', () => {
    const used = { ...assistant('答一'), usage: { input: 1_000, output: 500, cacheRead: 90_000, cacheWrite: 0, totalTokens: 91_500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as unknown as AgentMessage;
    const after = [user('第二轮'), toolResult('结果')];
    expect(contextTokens([system, user('第一轮'), used, ...after], 'sys')).toBe(91_500 + estimateMessages(after));
    // 出错的回复没有用量：往前找
    expect(contextTokens([system, user('第一轮'), used, user('再来'), assistant('出错')], 'sys')).toBe(91_500 + estimateMessages([user('再来'), assistant('出错')]));
    // 还没有回复：整段估算
    expect(contextTokens([system, user('第一轮')], 'sys')).toBeGreaterThan(2_000);
  });

  it('摘要放进保留的第一条用户消息开头', () => {
    const m = injectSummary(user('第三轮'), '## 已经完成的\n- 读了 a.md') as { content: string };
    expect(m.content).toMatch(/^【前面对话的摘要[\s\S]*读了 a\.md[\s\S]*【摘要结束[^】]*】\n\n第三轮$/);
    const arr = injectSummary({ role: 'user', content: [{ type: 'text', text: '原文' }], timestamp: 0 } as AgentMessage, 'S') as { content: { text: string }[] };
    expect(arr.content.map((c) => c.text).join('')).toMatch(/S[\s\S]*原文$/);
  });

  it('压缩位置存在会话里', () => {
    const store = new Store(':memory:');
    const s = store.createSession();
    expect(store.getCompaction(s.id)).toBeNull();
    store.setCompaction(s.id, 7, '摘要');
    expect(store.getCompaction(s.id)).toEqual({ upto: 7, summary: '摘要' });
  });
});
