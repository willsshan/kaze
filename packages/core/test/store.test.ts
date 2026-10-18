import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { stripTime, withTime } from '../src/agent/prompt.ts';

describe('Store', () => {
  it('会话按更新时间倒序，消息按顺序追加，用量按用途汇总', () => {
    const s = new Store(':memory:');
    const a = s.createSession();
    const b = s.createSession();
    s.appendMessages(a.id, [{ role: 'user', content: 'hi', timestamp: 1 } as never], 0);
    expect(s.listSessions()[0].id).toBe(a.id);
    s.appendMessages(a.id, [{ role: 'user', content: 'again', timestamp: 2 } as never], 1);
    expect(s.loadMessages(a.id).map((m) => (m as { content: string }).content)).toEqual(['hi', 'again']);
    expect(s.loadMessages(b.id)).toEqual([]);

    const base = { sessionId: a.id, logicalModel: 'kaze-main', provider: 'deepseek', model: 'm', cacheWrite: 0, reasoning: 0 };
    s.recordUsage({ ...base, purpose: 'chat', input: 100, cacheRead: 900, output: 50, costUsd: 0.001 });
    s.recordUsage({ ...base, purpose: 'title', input: 30, cacheRead: 0, output: 5, costUsd: 0.0001 });
    const rows = Object.fromEntries(s.usageSince(0).map((r) => [r.purpose, r]));
    expect(rows.chat.cacheRead).toBe(900);
    expect(s.sessionUsage(a.id).tokens).toBe(100 + 900 + 50 + 30 + 5);
  });
});

describe('prompt', () => {
  it('时间标记加在消息末尾，展示时能去掉', () => {
    const t = withTime('你好', new Date('2026-10-17T08:00:00Z'));
    expect(t.startsWith('你好\n\n（当前时间：')).toBe(true);
    expect(stripTime(t)).toBe('你好');
  });
});
