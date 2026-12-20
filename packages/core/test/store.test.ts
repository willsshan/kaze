import { newMetrics } from '../src/agent/metrics.ts';
import { createApp } from '../src/server.ts';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Journal, KEEP_DAYS } from '../src/vault/journal.ts';
import { Vault } from '../src/vault/vault.ts';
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

    const base = { sessionId: a.id, logicalModel: 'kaze-main', provider: 'deepseek', model: 'm', cacheWrite: 10, reasoning: 0 };
    s.recordUsage({ ...base, purpose: 'chat', input: 100, cacheRead: 900, output: 50, costUsd: 0.001 });
    s.recordUsage({ ...base, purpose: 'title', input: 30, cacheRead: 0, output: 5, costUsd: 0.0001 });
    const rows = Object.fromEntries(s.usageSince(0).map((r) => [r.purpose, r]));
    expect(rows.chat.cacheRead).toBe(900);
    expect(rows.chat.cacheWrite).toBe(10);
    expect(s.sessionUsage(a.id).tokens).toBe(100 + 900 + 50 + 30 + 5 + 20);
  });

  it('listSessions 默认返回全部会话，不再截断为 50 条，传入 limit 时仍按上限截取', () => {
    const s = new Store(':memory:');
    for (let i = 0; i < 65; i++) s.createSession('kaze', `对话 ${i}`);
    expect(s.listSessions()).toHaveLength(65);
    expect(s.listSessions('kaze', 10)).toHaveLength(10);
  });
});

describe('删除对话和清理旧版本', () => {
  it('删掉对话后消息、检索、改文件记录都没了，别的对话不受影响', () => {
    const s = new Store(':memory:');
    const a = s.createSession();
    const b = s.createSession();
    s.appendMessages(a.id, [{ role: 'user', content: '我的银行卡密码提示是小狗的名字', timestamp: 1 } as never], 0);
    s.appendMessages(b.id, [{ role: 'user', content: '小狗今天去打疫苗', timestamp: 1 } as never], 0);
    new Changes(s.db).record({ sessionId: a.id, root: '/p', path: 'a.txt', before: 'old', after: 'new' });
    expect(s.searchMessages('小狗').map((h) => h.sessionId).sort()).toEqual([a.id, b.id].sort());
    s.deleteSession(a.id);
    expect(s.getSession(a.id)).toBeFalsy();
    expect(s.loadMessages(a.id)).toEqual([]);
    expect(s.searchMessages('小狗').map((h) => h.sessionId)).toEqual([b.id]);
    expect(s.searchMessages('银行卡')).toEqual([]);
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM workspace_changes').get()).toEqual({ n: 0 });
  });

  it('过期的改动记录和没人用的旧版本全文会被清掉', () => {
    const base = mkdtempSync(join(tmpdir(), 'kaze-prune-'));
    mkdirSync(join(base, 'notes'));
    const vault = Vault.init(join(base, 'notes'));
    const s = new Store(':memory:');
    const journal = new Journal(s.db, join(base, 'blobs'));
    const old = journal.write(vault, { path: 'Kaze/Inbox/日记.md', after: '很久以前写的私事', summary: 's', reason: 'r', actor: 'kaze' });
    s.db.prepare('UPDATE write_journal SET created_at = ? WHERE id = ?').run(Date.now() - (KEEP_DAYS + 1) * 86_400_000, old.id);
    journal.write(vault, { path: 'Kaze/Inbox/新.md', after: '最近写的', summary: 's', reason: 'r', actor: 'kaze' });
    writeFileSync(join(base, 'blobs', 'a'.repeat(64)), '没人引用的旧版本');
    expect(journal.prune()).toBe(2);
    expect(journal.list().map((e) => e.path)).toEqual(['Kaze/Inbox/新.md']);
    expect(readdirSync(join(base, 'blobs'))).toHaveLength(1);
    expect(existsSync(join(base, 'notes', 'Kaze/Inbox/日记.md'))).toBe(true);
  });
});

describe('prompt', () => {
  it('时间标记加在消息末尾，展示时能去掉', () => {
    const t = withTime('你好', new Date('2026-10-17T08:00:00Z'));
    expect(t.startsWith('你好\n\n（当前时间：')).toBe(true);
    expect(stripTime(t)).toBe('你好');
  });
});

it('行为统计跨重启保存，按本地日期汇总。接口只返回聚合值，删除会话同步清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kaze-metrics-'));
  const file = join(dir, 'store.db');
  let store = new Store(file);
  try {
    const a = store.createSession(), b = store.createSession();
    store.recordMetrics(a.id, { ...newMetrics(), requests: 1 });
    store.db.prepare('UPDATE turn_metrics SET created_at = 1').run();
    store.recordMetrics(a.id, { ...newMetrics(), requests: 2, calls: 3, blocked: 2, ineffective: 2 });
    store.recordMetrics(b.id, { ...newMetrics(), requests: 1, stopped: 1 });
    store.db.close();
    store = new Store(file);
    expect(store.behaviorSince(0)).toHaveLength(2);
    expect(store.behaviorSince(0)[0].direct).toBe(1);
    const app = createApp({ token: 'tok', store } as never);
    const request = (days: string) => app.request('/usage/behavior?days=' + days, { headers: { authorization: 'Bearer tok' } });
    for (const days of ['0', 'NaN', '1.5', '366']) expect((await request(days)).status).toBe(400);
    const data = await (await request('14')).json();
    expect(data).toEqual([{ ...newMetrics(), day: expect.any(String), direct: 0, turns: 2, requests: 3, calls: 3, blocked: 2, ineffective: 2, stopped: 1 }]);
    store.deleteSession(a.id);
    expect(store.behaviorSince(0)).toMatchObject([{ turns: 1, calls: 0, stopped: 1 }]);
    store.deleteSession(b.id);
    expect(store.behaviorSince(0)).toEqual([]);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
