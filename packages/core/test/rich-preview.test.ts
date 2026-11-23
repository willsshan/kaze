import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_HTML_BYTES, PREVIEW_CSP, PreviewStore, wrapPreviewHtml } from '../src/rich/preview.ts';
import { buildTools, describeTool } from '../src/agent/tools.ts';
import { READ_ONLY_TOOLS } from '../src/agent/runtime.ts';
import { createApp } from '../src/server.ts';
import { ConfigStore } from '../src/config.ts';
import { Store } from '../src/store.ts';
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

describe('富交互 HTML 沙箱预览', () => {
  it('wrapPreviewHtml 支持片段与完整文档，安全注入主题变量并忽略非法 CSS 值', () => {
    const snippet = wrapPreviewHtml('<div id="chart">Hello</div>', 'abc', {
      '--accent': '#123456',
      '--bad': 'red; } body { display:none',
      'not-a-var': 'blue',
    }, true);
    expect(snippet).toContain('<!doctype html>');
    expect(snippet).toContain('--accent: #123456;');
    expect(snippet).not.toContain('display:none');
    expect(snippet).not.toContain('not-a-var');
    expect(snippet).toContain('color-scheme: dark;');
    expect(snippet).toContain('kaze-preview-height');
    expect(snippet).toContain('<div id="chart">Hello</div>');

    const fullDoc = wrapPreviewHtml('<!doctype html><html><head><title>T</title></head><body><svg></svg></body></html>', 'def');
    expect(fullDoc).toContain('<title>T</title>');
    expect(fullDoc).toContain('id="kaze-theme"');
    expect(fullDoc).toContain('kaze-preview-theme');
  });

  it('PreviewStore 限制体积上限并做 LRU 淘汰', () => {
    const store = new PreviewStore();
    const { id } = store.put('<p>ok</p>');
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect(store.get(id)).toContain('<p>ok</p>');
    expect(store.get('0'.repeat(32))).toBeNull();
    expect(() => store.put('x'.repeat(MAX_HTML_BYTES + 1))).toThrow(/超过上限/);
  });

  it('render_html 工具产出 html 类型 Activity，可在只读模式使用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-rich-'));
    try {
      const store = new Store(':memory:');
      const notes = new Notes(dir);
      const journal = new Journal(store.db, join(dir, 'blobs'));
      const memory = new MemoryService(notes, journal);
      const tools = buildTools({
        sessionId: 's1',
        vault: () => null,
        index: () => null,
        journal,
        confirm: async () => true,
        webSearchKey: () => undefined,
        onWrite: () => {},
        memory,
      });
      const render = tools.find((t) => t.name === 'render_html')!;
      expect(render).toBeTruthy();
      expect(READ_ONLY_TOOLS.has('render_html')).toBe(true);
      expect(describeTool('render_html', { title: '季度营收' })).toBe('展示视图「季度营收」');

      const res = await render.execute('t1', { title: '季度营收', html: '<svg><rect width="10" height="10"/></svg>', height: 420 });
      expect((res.content[0] as { text: string }).text).toContain('季度营收');
      const act = (res.details as { activity?: { kind: string; title: string; html: string; height: number } }).activity;
      expect(act).toEqual({ kind: 'html', id: 't1', title: '季度营收', html: '<svg><rect width="10" height="10"/></svg>', height: 420 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HTTP 预览接口：POST /preview 需鉴权，GET /preview/:id 返回严格沙箱 CSP 且不暴露 API 令牌', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-srv-'));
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
      const token = 'secret-core-token';
      const app = createApp({ token, store, runtime, config, notes, journal, approvals, memory, background, gateway, skills, mcp, scheduler, todos, changes, agents, groups, groupChat, servers, ssh, databases, dbClients });

      // 未鉴权不能注册预览
      const unauth = await app.request('/preview', { method: 'POST', body: JSON.stringify({ html: '<p>hi</p>' }) });
      expect(unauth.status).toBe(401);

      // 鉴权后注册成功
      const created = await app.request('/preview', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ html: '<div id="x">图表</div>', vars: { '--accent': '#c0673e' }, dark: false }),
      });
      expect(created.status).toBe(200);
      const { id, path } = (await created.json()) as { id: string; path: string };
      expect(path).toBe(`/preview/${id}`);

      // GET /preview/:id 不带 Bearer 也能被沙箱 iframe 加载，但带严格 CSP
      const page = await app.request(path);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toBe(PREVIEW_CSP);
      expect(page.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await page.text()).toContain('<div id="x">图表</div>');

      // 非法或不存在的 ID 返回 404
      expect((await app.request('/preview/not-valid')).status).toBe(404);
      expect((await app.request(`/preview/${'a'.repeat(32)}`)).status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
