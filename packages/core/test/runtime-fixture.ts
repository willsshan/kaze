import { afterEach, vi } from 'vitest';
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { Runtime, type RuntimeDeps } from '../src/agent/runtime.ts';
import { ROUTE_PROMPT, type Intent } from '../src/agent/project-route.ts';
import { Store } from '../src/store.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Databases } from '../src/databases/databases.ts';
import { Type } from 'typebox';

const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.db.close(); });
export const call = (name: string, args: Record<string, unknown> = {}) => ({ type: 'toolCall' as const, name, arguments: args, id: name });
export const ssh = (server?: string) => call('server_run', { ...(server ? { server } : {}), command: 'docker ps', reason: '看容器' });
export const sql = (database?: string) => call('db_query', { ...(database ? { database } : {}), sql: 'select 1', reason: '测试' });
export const pick = (name: string, kind = '服务器') => '\n\n指定的资源：\n- ' + kind + '：' + name;

// 真实 Pi Agent 和工具分派。模型故意调用不在本轮声明里的工具；所有外部连接都替换成内存记录。
export function fixture(bound?: string, workspace: string | null = null, withMemory = false, simulateRows = false) {
  const answers: string[] = [];
  const chunks: string[] = [];
  const store = new Store(':memory:');
  stores.push(store);
  const session = store.createSession('kaze', 'test', workspace, null, bound ?? null);
  const hosts = ['A', 'B', 'A-east'].map((name) => ({ id: name, name, host: name + '.invalid', port: 22, env: 'test', perm: 'read' }));
  const servers = {
    directory: () => hosts.map(({ id, name }) => ({ id, name })),
    list: () => hosts, get: (id: string) => hosts.find((s) => s.id === id), find: (name: string) => hosts.find((s) => s.name === name),
    log() {}, touch() {}, lock: () => null, release() {},
  };
  const databases = new Databases(store.db);
  for (const name of ['订单库', '用户库', '缓存一', '缓存二', '队列一', '队列二']) {
    databases.add({ name, kind: name.includes('缓存') ? 'redis' : name.includes('队列') ? 'kafka' : 'mysql',
      host: 'mock.invalid', port: 1, user: 'fixture', database: 'shop', via: null, env: 'test', perm: 'read', tls: null, version: null });
  }
  const hits: string[] = [];
  const requests: { tools: string[]; prompt: string; messages: Message[] }[] = [];
  const replies: ReturnType<typeof call>[][] = [];
  const model = { api: 'openai-completions', provider: 'mock', id: 'mock', input: ['text'], contextWindow: 128000, maxTokens: 4096 };
  const beforeReply = vi.fn();
  const review = vi.fn(async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '{"decision":"allow","why":"本轮需要","readOnly":null}' }] }));
  const route = vi.fn(async (_request: string): Promise<Intent | undefined> => 'other');
  const gateway = {
    resolve: () => model, models: {
      async completeSimple(...args: [unknown, {systemPrompt: string; messages: {content: string}[]}]) {
        const context = args[1];
        if (context.systemPrompt !== ROUTE_PROMPT) return Reflect.apply(review, undefined, args);
        const intent = await route(JSON.parse(context.messages[0].content).request);
        return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ intent }) }] };
      },
    },
    apiKey: () => undefined, resolveRef: () => model, clampThinking: () => 'off', record() {},
    streamFn(_model: unknown, { messages }: { messages: Message[] }) {
      requests.push({ tools: getCurrentTools(messages).map((t) => t.name), prompt: JSON.stringify(messages.filter((m) => m.role === 'system')), messages });
      beforeReply();
      const tools = replies.shift() ?? [];
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: tools.length ? tools.map((t, i) => ({ ...t, id: t.id + i })) : [{ type: 'text', text: answers.shift() ?? 'ok' }],
        stopReason: tools.length ? 'toolUse' : 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } } } as AssistantMessage;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      if (!tools.length) for (const delta of chunks.splice(0)) stream.push({ type: 'text_delta', contentIndex: 0, delta, partial: message });
      stream.push({ type: 'done', reason: tools.length ? 'toolUse' : 'stop', message });
      return stream;
    },
  };
  const computer = { readOnlyToolNames: () => new Set(['computer_inspect']), describe: () => undefined,
    tools: () => ['computer_inspect', 'computer_act'].map((name) => ({ name, label: name, description: name, parameters: Type.Object({}),
      execute: async () => { hits.push(name); return { content: [{ type: 'text', text: 'mock' }], details: null }; } })) };
  const approval = vi.fn(async (): Promise<boolean | 'blocked'> => { hits.push('approval'); return false; });
  const notes = { about: '## 偏好\n- 回复用短句\n- 喜欢橙子', memory: '# 约定\n- 飞船代号是北辰\n- 之前在 B 用过代理', persona: '测试人格' };
  const memory = { agent: 'Kaze', available: withMemory,
    read: vi.fn((layer: keyof typeof notes) => notes[layer]),
    recent: vi.fn(() => ({ today: { day: '2026-01-01', items: ['飞船试航', '无关行程'] }, days: [] })),
    readProject: vi.fn(() => ({ exists: true, body: '# 工程\n本项目用 pnpm' })),
  };
  const deps = { store, gateway, changes: new Changes(store.db), servers, databases, computer,
    browser: { listTabs: async () => { hits.push('browser'); return []; } },
    config: { get: () => ({ approval: 'ask', browser: { enabled: true }, sandbox: { enabled: false } }) },
    mcp: { connectedNames: () => ['fixture'], describe: () => undefined,
      agentTools: () => [{ name: 'mcp__fixture__test', description: '查询当前项目关联的工单', parameters: Type.Object({}),
        execute: async () => { hits.push('mcp'); return { content: [], details: null }; } }] },
    notes: withMemory ? { vault: { root: '/fixture' } } : {}, journal: {}, memory,
    approvals: { request: approval, isRemembered: () => false },
    ssh: { exec: async ({ name }: { name: string }) => { hits.push(name); return { exitCode: 0, status: 'done', durationMs: 1, output: 'mock' }; } },
    dbClients: { use: async ({ name }: { name: string }, run: (client: unknown) => unknown) => {
      hits.push(name);
      if (!simulateRows) throw new Error('模拟数据库');
      return run({ read: async () => ({ columns: ['result'], rows: [['1']], total: 1, truncated: false }) });
    } },
  };
  const events: import('../src/agent/runtime.ts').ChatEvent[] = [];
  const runtime = new Runtime(deps as unknown as RuntimeDeps);
  const chat = async (text: string, ...batch: ReturnType<typeof call>[]) => {
    const start = requests.length;
    if (batch.length) replies.push(batch);
    await runtime.chat(session.id, text, (e) => { events.push(e); if (e.type === 'error') throw new Error(e.message); }, { hidden: true });
    return requests[start];
  };
  return { chat, answers, chunks, events, requests, hits, runtime, memory, notes, session, databases, store, hosts, replies, beforeReply, review, route, approval };
}
