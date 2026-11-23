import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeDshLogBuffer, importDshSessions, parseDshSessionFile, scanDshSessions, scanZstdFrames } from '../src/import/dsh.ts';
import { Store } from '../src/store.ts';
import { ConfigStore } from '../src/config.ts';
import { ModelGateway } from '../src/llm/gateway.ts';
import { Notes } from '../src/vault/notes.ts';
import { Journal } from '../src/vault/journal.ts';
import { Approvals } from '../src/agent/approvals.ts';
import { MemoryService } from '../src/memory/memory.ts';
import { Background } from '../src/memory/background.ts';
import { Agents } from '../src/agent/agents.ts';
import { Groups } from '../src/group/groups.ts';
import { GroupChat } from '../src/group/chat.ts';
import { Skills } from '../src/skills/skills.ts';
import { McpManager } from '../src/mcp/mcp.ts';
import { Scheduler } from '../src/schedule/schedule.ts';
import { Todos } from '../src/todos/todos.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Servers } from '../src/ssh/servers.ts';
import { Ssh } from '../src/ssh/ssh.ts';
import { Databases } from '../src/databases/databases.ts';
import { DbClients } from '../src/databases/client.ts';
import { Runtime } from '../src/agent/runtime.ts';
import { createApp } from '../src/server.ts';

function jsonl(...objs: unknown[]): string {
  return objs.map((o) => JSON.stringify(o)).join('\n') + '\n';
}

function makeZstdMultiFrame(...chunks: string[]): Buffer {
  return Buffer.concat(chunks.map((c) => zstdCompressSync(Buffer.from(c, 'utf-8'))));
}

describe('DSH（DeepSeek Harness）会话一键导入', () => {
  it('能解析拼接 Zstandard 帧并容忍末尾残缺帧', () => {
    const f1 = zstdCompressSync(Buffer.from('{"type":"session","version":4,"id":"s1","createdAt":1000}\n'));
    const f2 = zstdCompressSync(Buffer.from('{"type":"session/title","seq":0,"time":2000,"data":{"title":"测试"}}\n'));
    const torn = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]); // 末尾残缺帧
    const combined = Buffer.concat([f1, f2, torn]);
    const frames = scanZstdFrames(combined);
    expect(frames).toHaveLength(2);
    const decoded = decodeDshLogBuffer(combined);
    expect(decoded).toContain('"id":"s1"');
    expect(decoded).toContain('"title":"测试"');
  });

  it('能扫描 ~/.dsh/sessions（含 .jsonl.zstd 与多代际文件），过滤子 Agent 与非人类注入上下文', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-dsh-'));
    const proj = join(dir, 'my-proj');
    mkdirSync(proj, { recursive: true });
    const sessionsRoot = join(dir, 'dsh-home', 'sessions');
    const s1Dir = join(sessionsRoot, '--my-proj--', 'sess-001');
    const s2Dir = join(sessionsRoot, '_no-cwd', 'sess-sub');
    mkdirSync(s1Dir, { recursive: true });
    mkdirSync(s2Dir, { recursive: true });

    // 旧代际 v0（应当被同目录 v4 覆盖，不重复）
    writeFileSync(join(s1Dir, 'session.jsonl'), jsonl(
      { type: 'session', version: 0, id: 'sess-001', createdAt: 1_700_000_000_000, cwd: proj, isSeeded: false, delegationDepth: 0 },
      { type: 'user/message', seq: 0, time: 1_700_000_001_000, surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧版本内容' }] } },
    ));

    // 新代际 v4 拼接 zstd 帧：含标题、普通提问、注入消息、多步助手推理+回复、图片附件标记
    const header = jsonl({ type: 'session', version: 4, id: 'sess-001', createdAt: 1_700_000_000_000, cwd: proj, isSeeded: false, delegationDepth: 0 });
    const body = jsonl(
      { type: 'session/title', seq: 0, time: 1_700_000_001_000, data: { title: '排查支付接口超时' } },
      { type: 'user/message', seq: 1, time: 1_700_000_002_000, surfaceOp: 'append', data: { source: { kind: 'system-inject' }, content: [{ type: 'text', text: '内部注入上下文，不该导入' }] } },
      { type: 'user/message', seq: 2, time: 1_700_000_003_000, surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '看看这个报错截图' }, { type: 'image', attachment: { name: 'err.png', width: 800, height: 600, bytes: 1234 } }] } },
      { type: 'assistant/message', seq: 3, time: 1_700_000_004_000, surfaceOp: 'append', data: { turn: 0, step: 0, message: { content: [{ type: 'reasoning', text: '先检查连接池配置' }, { type: 'text', text: '我先查一下代码。' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] }, usage: { inputTokens: 100, outputTokens: 20 } } },
      { type: 'assistant/message', seq: 4, time: 1_700_000_005_000, surfaceOp: 'append', data: { turn: 0, step: 1, message: { content: [{ type: 'text', text: '根因是连接池上限过小，调大到 50 即可。' }] }, usage: { inputTokens: 120, outputTokens: 30 } } },
    );
    writeFileSync(join(s1Dir, 'session.v4.jsonl.zstd'), makeZstdMultiFrame(header, body));

    // 子 Agent 会话（默认隐藏）
    writeFileSync(join(s2Dir, 'session.v4.jsonl'), jsonl(
      { type: 'session', version: 4, id: 'sess-sub', createdAt: 1_700_000_010_000, origin: 'subagent', delegationDepth: 1, parentSession: 'sess-001', isSeeded: false },
      { type: 'user/message', seq: 0, time: 1_700_000_011_000, surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '子任务' }] } },
    ));

    try {
      const store = new Store(':memory:');
      // 传入 dsh-home 根目录也能自动钻进 sessions 子目录
      const scan = scanDshSessions(store, { root: join(dir, 'dsh-home') });
      expect(scan.exists).toBe(true);
      expect(scan.total).toBe(1);
      expect(scan.newCount).toBe(1);
      expect(scan.subagentSkipped).toBe(1);
      expect(scan.sessions[0].title).toBe('排查支付接口超时');
      expect(scan.sessions[0].cwd).toBe(proj);
      expect(scan.sessions[0].cwdExists).toBe(true);
      expect(scan.sessions[0].version).toBe(4);
      expect(scan.sessions[0].preview).toContain('看看这个报错截图');

      // 勾选包含子 Agent 时能看到 2 条
      const scanAll = scanDshSessions(store, { root: join(dir, 'dsh-home'), includeSubagents: true });
      expect(scanAll.total).toBe(2);

      // 一键导入全部
      const res1 = importDshSessions(store, { root: join(dir, 'dsh-home') });
      expect(res1.imported).toHaveLength(1);
      expect(res1.skipped).toBe(0);
      expect(res1.imported[0].workspace).toBe(proj);

      // 验证落库的消息、思考过程、全文搜索与复盘水位
      const sid = res1.imported[0].sessionId;
      const saved = store.getSession(sid)!;
      expect(saved.title).toBe('排查支付接口超时');
      expect(saved.workspace).toBe(proj);
      expect(saved.createdAt).toBe(1_700_000_000_000);
      expect(saved.updatedAt).toBe(1_700_000_005_000);

      const msgs = store.loadMessages(sid);
      expect(msgs).toHaveLength(2);
      expect(msgs[0].role).toBe('user');
      expect(String(msgs[0].content)).toContain('[图片: err.png]');
      expect(String(msgs[0].content)).not.toContain('内部注入上下文');
      expect(msgs[1].role).toBe('assistant');
      const aContent = msgs[1].content as { type: string; text?: string; thinking?: string }[];
      expect(aContent.find((b) => b.type === 'thinking')?.thinking).toContain('先检查连接池配置');
      expect(aContent.find((b) => b.type === 'text')?.text).toContain('根因是连接池上限过小');

      // ⌘K 全局搜索立刻能搜到导入的 DSH 会话
      const search = store.searchChats('连接池上限');
      expect(search.sessions.some((s) => s.id === sid)).toBe(true);

      // 导入的旧历史已标记 reviewed_upto，不会触发后台重复复盘
      expect(store.pendingReviews()).toHaveLength(0);

      // 再次一键导入自动去重跳过
      const res2 = importDshSessions(store, { root: join(dir, 'dsh-home') });
      expect(res2.imported).toHaveLength(0);
      expect(res2.skipped).toBe(1);

      // 在 Kaze 里删掉该会话后，允许重新导入
      store.deleteSession(sid);
      const res3 = importDshSessions(store, { root: join(dir, 'dsh-home') });
      expect(res3.imported).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parseDshSessionFile 对无效文件安全返回 null，HTTP 路由完整可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-dsh-http-'));
    const badFile = join(dir, 'bad.jsonl');
    writeFileSync(badFile, 'not json\n');
    expect(parseDshSessionFile(badFile)).toBeNull();

    const dshRoot = join(dir, 'sessions');
    const oneDir = join(dshRoot, '_no-cwd', 's-http');
    mkdirSync(oneDir, { recursive: true });
    writeFileSync(join(oneDir, 'session.v4.jsonl'), jsonl(
      { type: 'session', version: 4, id: 's-http', createdAt: 1_700_100_000_000, cwd: '/path/that/does/not/exist', isSeeded: false, delegationDepth: 0 },
      { type: 'user/message', seq: 0, time: 1_700_100_001_000, surfaceOp: 'append', data: { source: { kind: 'user' }, content: '你好 DSH' } },
      { type: 'assistant/message', seq: 1, time: 1_700_100_002_000, surfaceOp: 'append', data: { turn: 0, step: 0, message: { content: [{ type: 'text', text: '你好！' }] } } },
    ));

    try {
      const config = new ConfigStore(dir);
      const store = new Store(':memory:');
      const gateway = new ModelGateway(config, store);
      const notes = new Notes(dir);
      const journal = new Journal(store.db, join(dir, 'blobs'));
      const approvals = new Approvals();
      const memory = new MemoryService(notes, journal);
      const agents = new Agents(store.db);
      const groups = new Groups(store.db);
      const background = new Background({ store, gateway, memory, agents, groups });
      const skills = new Skills(dir, config, notes, journal);
      const mcp = new McpManager(config, () => {});
      const scheduler = new Scheduler(store.db, async () => {});
      const todos = new Todos({ vault: () => notes.vault, journal, onWrite: () => {} });
      const changes = new Changes(store.db);
      const servers = new Servers(store.db, join(dir, 'ssh'));
      const ssh = new Ssh(servers);
      const databases = new Databases(store.db);
      const dbClients = new DbClients(databases, servers, ssh);
      const runtime = new Runtime({ gateway, store, config, notes, journal, approvals, memory, agents, groups, skills, mcp, schedules: scheduler, changes, servers, ssh, databases, dbClients, todos, dataDir: dir });
      const groupChat = new GroupChat({ store, runtime, groups, agents, gateway, notes, journal, skills });
      const token = 'tok';
      const app = createApp({ token, store, runtime, config, notes, journal, approvals, memory, background, gateway, skills, mcp, scheduler, todos, changes, agents, groups, groupChat, servers, ssh, databases, dbClients });

      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const scanRes = await app.request(`/import/dsh/scan?root=${encodeURIComponent(dshRoot)}`, { headers });
      expect(scanRes.status).toBe(200);
      const scanBody = (await scanRes.json()) as { total: number; newCount: number; sessions: { dshId: string; cwdExists: boolean }[] };
      expect(scanBody.total).toBe(1);
      expect(scanBody.newCount).toBe(1);
      expect(scanBody.sessions[0].cwdExists).toBe(false);

      const impRes = await app.request('/import/dsh', {
        method: 'POST',
        headers,
        body: JSON.stringify({ root: dshRoot }),
      });
      expect(impRes.status).toBe(200);
      const impBody = (await impRes.json()) as { imported: { sessionId: string; workspace: string | null }[]; skipped: number };
      expect(impBody.imported).toHaveLength(1);
      // 不存在的 cwd 自动退回普通对话，不产生断链项目
      expect(impBody.imported[0].workspace).toBeNull();

      // displayMessages 能正常展示导入后的对话
      const display = runtime.displayMessages(impBody.imported[0].sessionId);
      expect(display).toHaveLength(2);
      expect(display[0].text).toBe('你好 DSH');
      expect(display[1].text).toBe('你好！');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
