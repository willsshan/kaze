import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatNotification } from '../src/main/chat-notifications.ts';
import { api, resetConnection, setViewedSession, type ChatEvent } from '../src/renderer/src/api.ts';

const focused = { isVisible: () => true, isMinimized: () => false, isFocused: () => true };
const hidden = { ...focused, isVisible: () => false };

describe('对话系统通知', () => {
  it('只在前台查看同一个会话时静默，切页、失焦、隐藏和最小化后都提醒', () => {
    expect(chatNotification(focused, false, true, 'id', 'done')).toBeNull();
    expect(chatNotification(focused, false, false, 'id', 'done')).toMatchObject({ sessionId: 'id', view: 'chat' });
    for (const source of [hidden, { ...focused, isFocused: () => false }, { ...focused, isMinimized: () => true }]) {
      expect(chatNotification(source, false, true, 'id', 'approval')).toMatchObject({ sessionId: 'id', view: 'chat' });
    }
  });

  it('快速唤起的审批和提问定位到看板详情，回答结束回到对话', () => {
    expect(chatNotification(focused, true, false, 'id', 'done')).toBeNull();
    for (const kind of ['approval', 'question'] as const) {
      expect(chatNotification(hidden, true, false, 'id', kind)).toMatchObject({ sessionId: 'id', view: 'board' });
    }
    expect(chatNotification(hidden, true, false, 'id', 'done')).toMatchObject({ sessionId: 'id', view: 'chat' });
  });

  it('拒绝异常会话 ID 和通知类型', () => {
    expect(chatNotification(hidden, false, false, '../foo', 'done')).toBeNull();
    expect(chatNotification(hidden, false, false, 'id', 'constructor' as never)).toBeNull();
  });
});

function mockChat(...events: ChatEvent[]) {
  const notifyChat = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', { kaze: { notifyChat } });
  resetConnection({ port: 1234, token: 'test' });
  vi.stubGlobal('fetch', async () => new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
  return notifyChat;
}

afterEach(() => {
  setViewedSession(null);
  resetConnection();
  vi.unstubAllGlobals();
});

describe('交互对话流', () => {
  it('按事件发生时的页面判断正在看的会话，每个请求一次，整轮结束一次，不传正文', async () => {
    const approval = { type: 'approval', id: 'a', kind: 'fetch_url', host: 'example.org', url: 'https://example.org', path: 'fetch:example.org', why: '测试' } as const;
    const notify = mockChat(approval, approval, { type: 'question', id: 'b', questions: [] },
      { type: 'delta', text: '不应该出现在通知里' }, { type: 'assistant_end' }, { type: 'done' }, { type: 'done' });
    setViewedSession('chat');
    const stream = api.chat('chat', '开始', e => { if (e.type === 'delta') setViewedSession('chat'); });
    setViewedSession('other');
    await stream.done;
    expect(notify.mock.calls).toEqual([['chat', 'approval', false], ['chat', 'question', false], ['chat', 'done', true]]);
  });

  it('流中出错只发一次失败通知，不再报完成', async () => {
    const notify = mockChat({ type: 'error', message: '内部错误详情' }, { type: 'done' });
    await api.chat('id', '开始', () => {}).done;
    expect(notify.mock.calls).toEqual([['id', 'error', false]]);
  });

  it('群聊内部发出 done 后外层才报告异常，仍只发失败通知', async () => {
    const notify = mockChat({ type: 'done' }, { type: 'error', message: '群聊未完成' }, { type: 'done' });
    await api.chat('topic', '开始', () => {}).done;
    expect(notify.mock.calls).toEqual([['topic', 'error', false]]);
  });

  it('继续群聊到接力上限时只提示待接力', async () => {
    const notify = mockChat({ type: 'cap', seq: 1, count: 4, next: 'other' }, { type: 'done' });
    await api.continueRelay('topic', 1, () => {}).done;
    expect(notify.mock.calls).toEqual([['topic', 'relay', false]]);
  });

  it('主动停止、取消请求都不发通知', async () => {
    const notify = mockChat({ type: 'done', stopped: true });
    await api.chat('id', '开始', () => {}).done;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => init.signal?.throwIfAborted());
    const stream = api.chat('id', '开始', () => {});
    stream.abort();
    await expect(stream.done).rejects.toMatchObject({ name: 'AbortError' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('连接提前关闭不会当成成功，通知发送失败也不影响对话结果', async () => {
    const notify = mockChat({ type: 'delta', text: '一半' });
    notify.mockRejectedValue(new Error('通知不可用'));
    await expect(api.chat('id', '开始', () => {}).done).rejects.toThrow(/中断/);
    expect(notify.mock.calls).toEqual([['id', 'error', false]]);
    mockChat({ type: 'done' }).mockRejectedValue(new Error('通知不可用'));
    await expect(api.chat('id', '开始', () => {}).done).resolves.toBeUndefined();
  });
});
