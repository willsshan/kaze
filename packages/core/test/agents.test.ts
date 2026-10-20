import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import type { Notes } from '../src/vault/notes.ts';
import { MemoryService, dayKey } from '../src/memory/memory.ts';
import { Agents, DEFAULT_AGENT, personaText } from '../src/agent/agents.ts';
import { Scheduler } from '../src/schedule/schedule.ts';
import { NoteIndex } from '../src/search/note-index.ts';
import { buildTools, type ToolContext } from '../src/agent/tools.ts';

function setup() {
  const root = join(mkdtempSync(join(tmpdir(), 'kaze-agents-')), 'notes');
  mkdirSync(root, { recursive: true });
  const vault = Vault.init(root);
  const store = new Store(':memory:');
  const journal = new Journal(store.db, join(root, '..', 'blobs'));
  const memory = new MemoryService({ vault, available: true, reindexSoon: () => {} } as unknown as Notes, journal);
  return { root, vault, journal, store, memory, agents: new Agents(store.db) };
}

const meta = { reason: '测试', tool: 'memory' as const };

describe('多个 Agent', () => {
  it('默认只有 Kaze；新建的有自己的名字、头像和模板人格；名字不能重复、不能带路径符号', () => {
    const { agents } = setup();
    expect(agents.list().map((a) => a.name)).toEqual(['Kaze']);
    const w = agents.create({ name: '工作搭子', avatar: '☕', template: 'work' });
    expect(w).toMatchObject({ name: '工作搭子', avatar: '☕', folder: '工作搭子' });
    expect(w.persona).toContain('名字：工作搭子');
    expect(w.persona).toContain('主动指出风险');
    expect(agents.list().map((a) => a.name)).toEqual(['Kaze', '工作搭子']);
    expect(() => agents.create({ name: '工作搭子' })).toThrow(/已经有/);
    expect(() => agents.create({ name: 'a/b' })).toThrow(/符号/);
    expect(() => agents.create({ name: '  ' })).toThrow(/名字/);
    // 改名不动记忆目录
    expect(agents.update(w.id, { name: '同事' })).toMatchObject({ name: '同事', folder: '工作搭子' });
    expect(() => agents.remove(DEFAULT_AGENT)).toThrow(/不能删除/);
    // 删掉的 Agent 留下了记忆目录：同名新建时换一个目录，不接着用旧记忆
    agents.remove(w.id);
    expect(agents.create({ name: '工作搭子' }, (f) => f === '工作搭子').folder).toBe('工作搭子 2');
    // 找不到的 id 当作 Kaze
    expect(agents.resolve('nope').id).toBe(DEFAULT_AGENT);
  });

  it('人格、记忆、近况各管各的；「关于我」大家共享', () => {
    const { root, memory, agents } = setup();
    const w = agents.create({ name: '工作搭子', template: 'work' });
    const wm = memory.as(w);
    // 还没写人格文件时用模板
    expect(wm.read('persona')).toContain('名字：工作搭子');
    expect(memory.read('persona')).toContain('名字：Kaze');
    wm.apply('memory', [{ op: 'add', text: '周报只写三条' }], meta);
    expect(wm.read('memory')).toContain('周报只写三条');
    expect(memory.read('memory')).not.toContain('周报只写三条');
    expect(wm.path('memory')).toBe('Kaze/Agents/工作搭子/记忆.md');
    // 关于我：一个 Agent 记下，另一个也看得到
    wm.apply('about', [{ op: 'add', text: '叫我 Jayton' }], meta);
    expect(memory.read('about')).toContain('叫我 Jayton');
    // 近况写在同一篇日记里的不同区块
    memory.applyDay([{ op: 'add', text: '聊了周末去哪玩' }], meta);
    wm.applyDay([{ op: 'add', text: '在写季度报告' }], meta);
    const diary = readFileSync(join(root, memory.dailyPath(dayKey())), 'utf-8');
    expect(diary).toContain('### Kaze 近况\n- 聊了周末去哪玩');
    expect(diary).toContain('<!-- kaze:工作搭子 -->\n### 工作搭子 近况\n- 在写季度报告\n<!-- /kaze:工作搭子 -->');
    expect(memory.day(dayKey()).items).toEqual(['聊了周末去哪玩']);
    expect(wm.day(dayKey()).items).toEqual(['在写季度报告']);
    // 常驻上下文：自己的人格和近况 + 共享的关于我
    const snap = wm.snapshot()!;
    expect(snap.persona).toContain('名字：工作搭子');
    expect(snap.memory).toContain('叫我 Jayton');
    expect(snap.memory).toContain('在写季度报告');
    expect(snap.memory).not.toContain('周末去哪玩');
    expect(memory.isMemoryPath(wm.path('persona'))).toBe(true);
  });

  it('会话和定时任务属于各自的 Agent', () => {
    const { store, agents } = setup();
    const w = agents.create({ name: '写作伙伴', template: 'writing' });
    store.createSession(DEFAULT_AGENT);
    const s = store.createSession(w.id);
    expect(store.listSessions(w.id).map((x) => x.id)).toEqual([s.id]);
    expect(store.listSessions(DEFAULT_AGENT)).toHaveLength(1);
    const sch = new Scheduler(store.db, async () => {});
    const t = sch.add({ kind: 'task', title: '每周选题', prompt: '列三个选题', repeat: { type: 'daily', time: '09:00' }, agentId: w.id });
    expect(sch.get(t.id)!.agentId).toBe(w.id);
    expect(sch.add({ kind: 'remind', title: '喝水', repeat: { type: 'daily', time: '10:00' } }).agentId).toBe(DEFAULT_AGENT);
  });

  it('人格模板', () => {
    expect(personaText('小风')).toContain('名字：小风');
    expect(personaText('小风', 'life')).toContain('## 擅长');
  });

  it('别的 Agent 的记忆：检索不到、读不了、浏览时看不见；日记里只看得到自己的近况', async () => {
    const { vault, journal, memory, agents } = setup();
    const w = agents.create({ name: '工作搭子', template: 'work' });
    const wm = memory.as(w);
    wm.apply('memory', [{ op: 'add', text: '周报只写三条，周五下午发' }], meta);
    memory.apply('memory', [{ op: 'add', text: '周报不用管' }], meta);
    wm.applyDay([{ op: 'add', text: '写了周报初稿' }], meta);
    memory.applyDay([{ op: 'add', text: '聊了周末爬山' }], meta);
    const index = new NoteIndex();
    index.indexFolder(vault.root);
    const toolsOf = (m: MemoryService) => {
      const ctx = { sessionId: 's', vault: () => vault, index: () => index, journal, confirm: async () => true, webSearchKey: () => undefined, onWrite: () => {}, memory: m, searchChats: () => [] } as ToolContext;
      const tools = Object.fromEntries(buildTools(ctx).map((t) => [t.name, t]));
      return async (name: string, args: Record<string, unknown>) => ((await tools[name].execute('id', args as never)).content[0] as { text: string }).text;
    };
    const kaze = toolsOf(memory);
    const work = toolsOf(wm);
    expect(await kaze('search', { query: '周报', scope: 'notes' })).not.toContain('三条');
    expect(await work('search', { query: '周报', scope: 'notes' })).toContain('三条');
    await expect(kaze('read_note', { path: 'Kaze/Agents/工作搭子/记忆.md' })).rejects.toThrow(/另一个 Agent/);
    expect(await work('read_note', { path: 'Kaze/Agents/工作搭子/记忆.md' })).toContain('三条');
    expect(await kaze('list_notes', { dir: 'Kaze/Agents' })).not.toContain('工作搭子');
    expect(await kaze('list_notes', { dir: 'Kaze/Agents' })).toContain('Kaze/Agents/Kaze/');
    const diary = memory.dailyPath(dayKey());
    expect(await kaze('read_note', { path: diary })).toContain('爬山');
    expect(await kaze('read_note', { path: diary })).not.toContain('周报初稿');
    expect(await work('read_note', { path: diary })).toContain('周报初稿');
    expect(await work('read_note', { path: diary })).not.toContain('爬山');
  });
});
