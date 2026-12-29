import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../src/store.ts';
import { buildSuggestionInput, NextStepSuggester, parseSuggestions } from '../src/agent/next-steps.ts';
import type { ModelGateway } from '../src/llm/gateway.ts';

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});

function makeStore() {
  const store = new Store(':memory:');
  stores.push(store);
  return store;
}

function assistantMsg(text: string, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-chat',
    content: [{ type: 'text', text }],
    usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

function fakeGateway(reply: string, apiKey = 'sk-test') {
  const completeSimple = vi.fn().mockResolvedValue(assistantMsg(reply));
  const record = vi.fn();
  const gateway = {
    resolve: vi.fn().mockReturnValue({ provider: 'deepseek', id: 'deepseek-flash', maxTokens: 4096 }),
    apiKey: vi.fn().mockReturnValue(apiKey),
    models: { completeSimple },
    record,
  } as unknown as ModelGateway;
  return { gateway, completeSimple, record };
}

describe('下一步建议（next-steps）', () => {
  it('清洗、去重、过滤空泛词并限制为最多 3 条', () => {
    const raw = '```json\n{"suggestions":["1. 补上对应的单元测试", "继续", "「把方案导出成 Word」", "补上对应的单元测试", "- 检查打包结果", "再多一条不应保留"]}\n```';
    expect(parseSuggestions(raw)).toEqual([
      '补上对应的单元测试',
      '把方案导出成 Word',
      '检查打包结果',
    ]);
  });

  it('未完成、被停止或出错的会话不生成建议', () => {
    const store = makeStore();
    const s = store.createSession('kaze', '测试');
    expect(buildSuggestionInput({ store }, s)).toBeNull();

    store.appendMessages(s.id, [{ role: 'user', content: '你好', timestamp: Date.now() }, assistantMsg('已停止', 'aborted')], 0, 'stopped');
    expect(buildSuggestionInput({ store }, s)).toBeNull();
  });

  it('调用 kaze-small 生成建议、记录用量，并在同一消息序号下命中缓存', async () => {
    const store = makeStore();
    const s = store.createSession('kaze', '重构列表', '/tmp/proj');
    store.appendMessages(s.id, [
      { role: 'user', content: '帮我重构一下列表过滤逻辑', timestamp: Date.now() },
      assistantMsg('我已经把过滤逻辑抽成纯函数并更新了调用方。'),
    ], 0);

    const { gateway, completeSimple, record } = fakeGateway('{"suggestions":["跑一遍列表过滤的单测","看看这次改动的 diff","把排序逻辑也一起抽出来"]}');
    const suggester = new NextStepSuggester({ gateway, store, changedFiles: () => ['src/filter.ts'] });

    const first = await suggester.suggest(s.id);
    const second = await suggester.suggest(s.id);
    expect(first).toEqual(['跑一遍列表过滤的单测', '看看这次改动的 diff', '把排序逻辑也一起抽出来']);
    expect(second).toEqual(first);
    expect(completeSimple).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.anything(), 'suggest', 'kaze-small', s.id);
  });

  it('无 API Key、忙碌或模型失败时安静返回空列表', async () => {
    const store = makeStore();
    const s = store.createSession('kaze', '测试');
    store.appendMessages(s.id, [
      { role: 'user', content: '解释一下 SSE', timestamp: Date.now() },
      assistantMsg('SSE 是服务端单向推送协议。'),
    ], 0);

    const noKey = fakeGateway('{"suggestions":["和 WebSocket 对比一下"]}', '');
    expect(await new NextStepSuggester({ gateway: noKey.gateway, store }).suggest(s.id)).toEqual([]);

    const busy = fakeGateway('{"suggestions":["和 WebSocket 对比一下"]}');
    expect(await new NextStepSuggester({ gateway: busy.gateway, store, isBusy: () => true }).suggest(s.id)).toEqual([]);
    expect(busy.completeSimple).not.toHaveBeenCalled();
  });

  it('群聊接力等待确认时不生成建议，正常回复后可带成员列表生成建议', async () => {
    const store = makeStore();
    const topic = store.createSession('group:1', '接口评审');
    store.appendGroupMessage(topic.id, { speaker: 'user', kind: 'user', text: '看看登录接口设计' });
    store.appendGroupMessage(topic.id, { speaker: 'architect', kind: 'agent', text: '建议用短期 Token 配合刷新机制。' });
    store.appendGroupMessage(topic.id, { speaker: 'system', kind: 'cap', text: '已接力 3 次', meta: { next: 'security' } });

    const { gateway, completeSimple } = fakeGateway('{"suggestions":["让 @安全顾问 检查鉴权漏洞","把接口文档写下来"]}');
    const suggester = new NextStepSuggester({
      gateway,
      store,
      groupInfo: () => ({ name: '研发组', members: ['架构师', '安全顾问'] }),
    });
    expect(await suggester.suggest(topic.id)).toEqual([]);
    expect(completeSimple).not.toHaveBeenCalled();

    store.appendGroupMessage(topic.id, { speaker: 'security', kind: 'agent', text: '刷新 Token 建议加单次轮换和黑名单校验。' });
    const res = await suggester.suggest(topic.id);
    expect(res).toEqual(['让 @安全顾问 检查鉴权漏洞', '把接口文档写下来']);
    expect(completeSimple).toHaveBeenCalledTimes(1);
  });
});
