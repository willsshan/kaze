import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../src/store.ts';
import { pieces, plainText, snippet, tier } from '../src/search/chats.ts';
import { TASK_PREFIX } from '../src/agent/prompt.ts';

const user = (text: string) => ({ role: 'user', content: text, timestamp: 0 }) as unknown as AgentMessage;
const kaze = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] }) as unknown as AgentMessage;

function chat(store: Store, title: string, msgs: AgentMessage[]) {
  const s = store.createSession();
  store.renameSession(s.id, title);
  store.appendMessages(s.id, msgs, 1);
  return s.id;
}

function fixture() {
  const store = new Store(':memory:');
  const weekly = chat(store, '工作安排', [
    user('以后周报就按这个模板写：本周完成、下周计划、风险'),
    kaze('好的，**周报模板**我记下了。'),
    user('今天天气不错'),
    kaze('是的，适合出去走走。'),
  ]);
  const trip = chat(store, '日本旅行', [
    user('帮我规划京都三天的行程'),
    kaze('第一天去清水寺，第二天岚山，第三天伏见稻荷。'),
  ]);
  const report = chat(store, '季度报告', [
    user('季度报告的模板在哪里'),
    kaze('在 工作/报告模板.md 里。'),
  ]);
  const code = chat(store, '写代码', [user('C++ 和 Rust 哪个适合写 Kaze？'), kaze('Kaze 现在用 TypeScript。')]);
  return { store, weekly, trip, report, code };
}

describe('search pieces & tiers', () => {
  it('中文词两个字一组切开，英文整词保留', () => {
    expect(pieces('周报模板')).toEqual(['周报', '模板']);
    expect(pieces('数据库')).toEqual(['数据', '据库']);
    expect(pieces('c++')).toEqual(['c++']);
    expect(pieces('kaze记忆')).toEqual(['kaze', '记忆']);
  });
  it('完整包含、每块都在、部分出现分三档', () => {
    expect(tier('我的周报模板', ['周报模板'])).toBe(3);
    expect(tier('周报就按这个模板写', ['周报模板'])).toBe(2);
    expect(tier('季度报告的模板', ['周报模板'])).toBe(1);
    expect(tier('今天天气', ['周报模板'])).toBe(0);
    expect(tier('Rust and C++', ['c++', 'rust'])).toBe(2);
  });
  it('片段去掉 Markdown 并高亮', () => {
    expect(plainText('## 标题\n- **加粗** 和 [链接](http://x)')).toBe('标题 加粗 和 链接');
    const long = `${'前面的内容'.repeat(20)}这里是周报模板的说明${'后面的内容'.repeat(20)}`;
    const seg = snippet(long, ['周报', '模板'], 10);
    expect(seg[0].text.startsWith('…')).toBe(true);
    expect(seg.filter((s) => s.hit).map((s) => s.text)).toEqual(['周报模板']);
    expect(seg.at(-1)!.text.endsWith('…')).toBe(true);
  });
});

describe('Store.searchChats', () => {
  it('跨会话找到提问和回答，并且不带只沾边的结果', () => {
    const { store, weekly, report } = fixture();
    const r = store.searchChats('周报模板');
    expect(r.precise).toBe(true);
    expect(r.sessions.map((s) => s.id)).toEqual([weekly]);
    expect(r.sessions[0].seqs).toEqual([1, 2]);
    expect(r.sessions[0].hits.map((h) => h.role)).toEqual(['user', 'assistant']);
    expect(r.sessions.some((s) => s.id === report)).toBe(false);
  });

  it('只搜提问或只搜回答', () => {
    const { store } = fixture();
    expect(store.searchChats('周报模板', { role: 'assistant' }).sessions[0].hits.map((h) => h.seq)).toEqual([2]);
    expect(store.searchChats('清水寺', { role: 'user' }).sessions).toEqual([]);
    expect(store.searchChats('清水寺', { role: 'assistant' }).sessions).toHaveLength(1);
  });

  it('多个词、英文前缀、符号、单个汉字都能搜', () => {
    const { store, trip, code } = fixture();
    expect(store.searchChats('京都 行程').sessions.map((s) => s.id)).toEqual([trip]);
    expect(store.searchChats('typescr').sessions.map((s) => s.id)).toEqual([code]);
    expect(store.searchChats('c++').sessions.map((s) => s.id)).toEqual([code]);
    expect(store.searchChats('岚').sessions.map((s) => s.id)).toEqual([trip]);
  });

  it('会话标题也能搜到', () => {
    const { store, trip } = fixture();
    const r = store.searchChats('日本旅行');
    expect(r.sessions[0].id).toBe(trip);
    expect(r.sessions[0].titleHit).toBe(true);
    expect(r.sessions[0].titleSnippet.some((s) => s.hit)).toBe(true);
  });

  it('没有完全匹配时退回相近结果', () => {
    const { store, weekly, report } = fixture();
    const r = store.searchChats('月报模板');
    expect(r.precise).toBe(false);
    expect(r.sessions.map((s) => s.id).sort()).toEqual([weekly, report].sort());
  });

  it('相近模式下覆盖词多的会话排在前面', () => {
    const store = new Store(':memory:');
    chat(store, '代码', [user('TypeScript 里怎么写泛型函数')]);
    const en = chat(store, '学英语', [user('我想练英语口语'), user('shadowing 具体怎么做')]);
    const r = store.searchChats('怎么学口语');
    expect(r.precise).toBe(false);
    expect(r.sessions[0].id).toBe(en);
  });

  it('按时间过滤', () => {
    const { store } = fixture();
    expect(store.searchChats('周报模板', { since: Date.now() + 1000 }).sessions).toEqual([]);
  });

  it('定时任务的开场说明不进索引', () => {
    const store = new Store(':memory:');
    chat(store, '定时：晨报', [user(`${TASK_PREFIX('晨报')}整理今天的日程`), kaze('今天没有安排。')]);
    expect(store.searchChats('自动运行').sessions).toEqual([]);
    expect(store.searchChats('整理今天的日程').sessions).toHaveLength(1);
  });

  it('Agent 翻历史仍然返回扁平结果，并排除当前会话', () => {
    const { store, weekly, report } = fixture();
    const hits = store.searchMessages('模板', 5, weekly);
    expect(hits.every((h) => h.sessionId === report)).toBe(true);
    expect(hits[0].text).toContain('模板');
  });
});
