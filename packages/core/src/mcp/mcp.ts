// MCP：连接用户配置的外部工具服务，把它们的工具交给 Kaze 用。
// 支持本地命令（stdio，比如 npx/uvx 启动的服务）和远程地址（Streamable HTTP，旧的 SSE 兜底）。
// 每个工具的说明和参数都会进提示词，所以界面上显示每个服务占多少 token，用不上的工具可以单独关掉。
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ConfigStore, McpServerConfig } from '../config.ts';
import { estimateTokens } from '../memory/memory.ts';
import type { ApprovalRequest } from '../agent/approvals.ts';

export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown>; tokens: number };
export type McpStatus = McpServerConfig & {
  state: 'off' | 'connecting' | 'connected' | 'error';
  error?: string;
  tools: (McpTool & { enabled: boolean })[];
  /** 启用的工具进提示词大约要占的 token */
  tokens: number;
};

type Conn = {
  client?: Client;
  /** 正在连接、还没连上的客户端：这时断开也要把它关掉，否则启动到一半的子进程会一直留在后台 */
  opening?: Client;
  state: McpStatus['state']; error?: string; tools: McpTool[]; stderr: string; gen: number;
};

const CONNECT_TIMEOUT = 60_000;
const CALL_TIMEOUT = 120_000;
const RESULT_LIMIT = 20_000;

export class McpManager {
  private readonly conns = new Map<string, Conn>();
  private shellPath: string | undefined;

  /** onChange：连接状态或工具清单变了（运行时据此重建 Agent） */
  constructor(private readonly config: ConfigStore, private readonly onChange: () => void = () => {}) {}

  private servers(): McpServerConfig[] {
    return this.config.get().mcp ?? [];
  }

  start() {
    for (const s of this.servers()) if (s.enabled) void this.connect(s.id);
  }

  status(): McpStatus[] {
    return this.servers().map((s) => {
      const c = this.conns.get(s.id);
      const off = new Set(s.disabledTools ?? []);
      const tools = (c?.tools ?? []).map((t) => ({ ...t, enabled: !off.has(t.name) }));
      return {
        ...s, state: s.enabled ? c?.state ?? 'connecting' : 'off', ...(c?.error ? { error: c.error } : {}),
        tools, tokens: tools.filter((t) => t.enabled).reduce((n, t) => n + t.tokens, 0),
      };
    });
  }

  async connect(id: string): Promise<void> {
    const cfg = this.servers().find((s) => s.id === id);
    if (!cfg) return;
    const prev = this.conns.get(id);
    const gen = (prev?.gen ?? 0) + 1;
    await prev?.client?.close().catch(() => {});
    const conn: Conn = { state: 'connecting', tools: [], stderr: '', gen };
    this.conns.set(id, conn);
    this.onChange();
    const stale = () => this.conns.get(id)?.gen !== gen;
    const client = new Client({ name: 'kaze', version: '0.1.0' });
    conn.opening = client;
    try {
      await withTimeout(this.open(client, cfg, conn), CONNECT_TIMEOUT, '连接超时（60 秒）');
      conn.opening = undefined;
      if (stale()) return void client.close().catch(() => {});
      conn.client = client;
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {});
        for (const t of page.tools) {
          const description = (t.description ?? '').trim();
          tools.push({ name: t.name, description, inputSchema: t.inputSchema as Record<string, unknown>, tokens: estimateTokens(JSON.stringify({ n: t.name, d: description, p: t.inputSchema })) });
        }
        cursor = page.nextCursor;
      } while (cursor && tools.length < 500);
      conn.tools = tools;
      conn.state = 'connected';
      client.onclose = () => {
        if (stale() || conn.state !== 'connected') return;
        conn.state = 'error';
        conn.error = lastLine(conn.stderr) ?? '连接断开了';
        conn.client = undefined;
        this.onChange();
      };
    } catch (e) {
      conn.opening = undefined;
      if (stale()) return void client.close().catch(() => {});
      conn.state = 'error';
      conn.error = explain(e, conn.stderr, cfg);
      await client.close().catch(() => {});
      conn.client = undefined;
    }
    this.onChange();
  }

  private async open(client: Client, cfg: McpServerConfig, conn: Conn) {
    if (cfg.transport === 'stdio') {
      if (!cfg.command?.trim()) throw new Error('没有填启动命令');
      const transport = new StdioClientTransport({
        command: cfg.command.trim(),
        args: cfg.args ?? [],
        env: { ...getDefaultEnvironment(), PATH: this.path(), ...cfg.env },
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (d: Buffer) => { conn.stderr = (conn.stderr + d.toString()).slice(-4000); });
      await client.connect(transport);
      return;
    }
    if (!cfg.url?.trim()) throw new Error('没有填服务地址');
    const url = new URL(cfg.url.trim());
    const requestInit = { headers: cfg.headers ?? {} };
    try {
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
    } catch (e) {
      // 老的服务只支持 SSE
      await client.connect(new SSEClientTransport(url, { requestInit })).catch(() => { throw e; });
    }
  }

  /** 从桌面图标启动的应用拿不到终端里的 PATH，npx / uvx 会找不到，这里用登录 shell 取一次 */
  private path(): string {
    if (this.shellPath !== undefined) return this.shellPath;
    let p = process.env.PATH ?? '';
    if (process.platform !== 'win32') {
      try {
        const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__KZ__%s__KZ__" "$PATH"'], { timeout: 5000, encoding: 'utf-8' });
        const m = /__KZ__(.*)__KZ__/.exec(out);
        if (m) p = m[1];
      } catch {
        // 取不到就用自带的 PATH
      }
      const extra = ['/opt/homebrew/bin', '/usr/local/bin', `${process.env.HOME}/.local/bin`, `${process.env.HOME}/.cargo/bin`];
      p = [...new Set([...p.split(':'), ...extra])].filter(Boolean).join(':');
    }
    return (this.shellPath = p);
  }

  async disconnect(id: string) {
    const c = this.conns.get(id);
    if (!c) return;
    c.gen++;
    this.conns.delete(id);
    await Promise.all([c.client, c.opening].map((cl) => cl?.close().catch(() => {})));
  }

  async close() {
    await Promise.all([...this.conns.keys()].map((id) => this.disconnect(id)));
  }

  // ---------- 配置 ----------

  add(input: Partial<McpServerConfig>): McpServerConfig {
    const list = this.servers();
    const cfg = normalize(input, list.map((s) => s.id));
    this.config.update({ mcp: [...list, cfg] });
    if (cfg.enabled) void this.connect(cfg.id);
    return cfg;
  }

  async update(id: string, patch: Partial<McpServerConfig>) {
    const list = this.servers();
    const i = list.findIndex((s) => s.id === id);
    if (i < 0) throw new Error('没有这个服务');
    const before = list[i];
    const next = { ...before, ...patch, id };
    list[i] = next;
    this.config.update({ mcp: list });
    const reconnect = ['transport', 'command', 'args', 'env', 'cwd', 'url', 'headers'].some(
      (k) => JSON.stringify(before[k as keyof McpServerConfig]) !== JSON.stringify(next[k as keyof McpServerConfig]),
    );
    if (!next.enabled) {
      await this.disconnect(id);
      this.onChange();
    } else if (!before.enabled || reconnect) await this.connect(id);
    else this.onChange();
  }

  async remove(id: string) {
    await this.disconnect(id);
    this.config.update({ mcp: this.servers().filter((s) => s.id !== id) });
    this.onChange();
  }

  /** 粘贴 README 里常见的配置：{"mcpServers": {"名字": {"command": ..., "args": [...]}}}，也接受单个服务 */
  importJson(text: string): McpServerConfig[] {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('不是有效的 JSON。请把文档里整段配置（包括最外层的大括号）粘贴进来。');
    }
    const obj = data as Record<string, unknown>;
    const map = (obj.mcpServers ?? obj.servers ?? obj['mcp.servers']) as Record<string, Record<string, unknown>> | undefined;
    const entries: [string, Record<string, unknown>][] = map
      ? Object.entries(map)
      : obj.command || obj.url ? [[String(obj.name ?? 'mcp'), obj]] : Object.entries(obj as Record<string, Record<string, unknown>>);
    const added: McpServerConfig[] = [];
    for (const [name, raw] of entries) {
      if (!raw || typeof raw !== 'object' || (!raw.command && !raw.url && !raw.serverUrl)) continue;
      added.push(this.add({
        name,
        transport: raw.command ? 'stdio' : 'http',
        command: raw.command as string | undefined,
        args: Array.isArray(raw.args) ? raw.args.map(String) : [],
        env: (raw.env as Record<string, string>) ?? {},
        cwd: raw.cwd as string | undefined,
        url: (raw.url ?? raw.serverUrl) as string | undefined,
        headers: (raw.headers as Record<string, string>) ?? {},
      }));
    }
    if (!added.length) throw new Error('没有在这段配置里找到服务。需要有 command（本地命令）或 url（远程地址）。');
    return added;
  }

  // ---------- 给 Agent 的工具 ----------

  /** 已连接、已启用的工具。confirm 由运行时传入，走和改笔记一样的确认弹窗 */
  agentTools(confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>): AgentTool<any>[] {
    const out: AgentTool<any>[] = [];
    const used = new Set<string>();
    for (const s of this.servers()) {
      const c = this.conns.get(s.id);
      if (!s.enabled || c?.state !== 'connected' || !c.client) continue;
      const off = new Set(s.disabledTools ?? []);
      for (const t of c.tools) {
        if (off.has(t.name)) continue;
        let name = toolName(s.id, t.name);
        for (let i = 2; used.has(name); i++) name = toolName(s.id, `${t.name}_${i}`);
        used.add(name);
        out.push({
          name,
          label: `${s.name} · ${t.name}`,
          description: `【${s.name}】${t.description || t.name}`.slice(0, 1024),
          parameters: safeSchema(t.inputSchema) as never,
          executionMode: 'sequential',
          execute: async (_id, params, signal) => {
            const args = (params ?? {}) as Record<string, unknown>;
            if (s.confirm) {
              const ok = await confirm({ kind: 'mcp_tool', path: `mcp:${s.id}/${t.name}`, server: s.name, tool: t.name, description: t.description, args: JSON.stringify(args, null, 2) }, signal);
              if (!ok) throw new Error('用户没有同意这次调用。不要再试，告诉用户你本来打算做什么。');
            }
            const live = this.conns.get(s.id);
            if (!live?.client) throw new Error(`「${s.name}」现在没有连上，请用户在「技能与工具」里重新连接。`);
            const res = await live.client.callTool({ name: t.name, arguments: args }, undefined, { signal, timeout: CALL_TIMEOUT });
            return toResult(res as CallResult);
          },
        });
      }
    }
    return out;
  }

  /** 界面上显示的工具调用说明：「调用 计算器 的 add」，服务删掉了就退回工具名 */
  describe(toolName: string): string | undefined {
    const m = /^mcp__(.+?)__(.+)$/.exec(toolName);
    if (!m) return undefined;
    const s = this.servers().find((x) => x.id === m[1]);
    return `调用 ${s?.name ?? m[1]} 的 ${m[2]}`;
  }

  /** 给提示词用：已连接的服务名 */
  connectedNames(): string[] {
    return this.servers().filter((s) => s.enabled && this.conns.get(s.id)?.state === 'connected').map((s) => s.name);
  }
}

type CallResult = {
  content?: ({ type: 'text'; text: string } | { type: 'image'; mimeType: string } | { type: 'resource'; resource: { uri: string; text?: string } } | { type: string; [k: string]: unknown })[];
  structuredContent?: unknown;
  isError?: boolean;
};

function toResult(res: CallResult): AgentToolResult<unknown> {
  const parts: string[] = [];
  for (const c of res.content ?? []) {
    if (c.type === 'text') parts.push(String((c as { text: string }).text));
    else if (c.type === 'image') parts.push('[返回了一张图片，当前模型看不了图片]');
    else if (c.type === 'resource') {
      const r = (c as { resource: { uri: string; text?: string } }).resource;
      parts.push(r.text ? `${r.uri}\n${r.text}` : `[资源] ${r.uri}`);
    } else if (c.type === 'resource_link') parts.push(`[链接] ${String((c as { uri?: string }).uri ?? '')}`);
  }
  if (!parts.length && res.structuredContent !== undefined) parts.push(JSON.stringify(res.structuredContent, null, 2));
  let text = parts.join('\n\n') || '（没有返回内容）';
  if (text.length > RESULT_LIMIT) text = `${text.slice(0, RESULT_LIMIT)}\n\n…（内容太长，只保留了前 ${RESULT_LIMIT} 字）`;
  if (res.isError) throw new Error(text);
  return { content: [{ type: 'text', text }], details: null };
}

/** 模型只接受 ^[a-zA-Z0-9_-]{1,64}$ 的工具名 */
function toolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/** 工具参数必须是 object 类型的 JSON Schema，有的服务给的不规范，兜底成空对象 */
function safeSchema(s: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!s || typeof s !== 'object' || s.type !== 'object') return { type: 'object', properties: {} };
  const { $schema: _drop, ...rest } = s;
  return { properties: {}, ...rest };
}

function normalize(input: Partial<McpServerConfig>, taken: string[]): McpServerConfig {
  const name = (input.name ?? '').trim() || (input.transport === 'http' ? hostOf(input.url) : input.command?.split(/[\\/]/).at(-1)?.replace(/\.(exe|cmd|bat)$/i, '')) || 'MCP 服务';
  let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20);
  if (!base) base = `s${Math.random().toString(36).slice(2, 6)}`;
  let id = base;
  for (let i = 2; taken.includes(id); i++) id = `${base}${i}`;
  const transport = input.transport ?? (input.url ? 'http' : 'stdio');
  return {
    id, name, enabled: input.enabled ?? true, transport,
    ...(transport === 'stdio'
      ? { command: (input.command ?? '').trim(), args: input.args ?? [], env: input.env ?? {}, ...(input.cwd ? { cwd: input.cwd } : {}) }
      : { url: (input.url ?? '').trim(), headers: input.headers ?? {} }),
    confirm: input.confirm ?? true,
    disabledTools: input.disabledTools ?? [],
  };
}

function hostOf(url?: string) {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

function lastLine(s: string): string | undefined {
  return s.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 300);
}

/** 把常见的连接失败翻译成人话 */
function explain(e: unknown, stderr: string, cfg: McpServerConfig): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Windows 经 cmd 启动，命令不存在时报的是「is not recognized…」（中文系统是「不是内部或外部命令」），写在 stderr 里
  const missing = /ENOENT|spawn .* ENOENT|not found/i.test(msg) || /is not recognized as an internal or external command|不是内部或外部命令/i.test(stderr);
  if (missing && cfg.transport === 'stdio') {
    const cmd = cfg.command ?? '';
    const hint = /^(npx|node|npm)$/.test(cmd) ? '，需要先安装 Node.js（nodejs.org）' : /^(uvx|uv)$/.test(cmd) ? '，需要先安装 uv（docs.astral.sh/uv）' : /^(python3?|pip)$/.test(cmd) ? '，需要先安装 Python' : '';
    return `找不到命令「${cmd}」${hint}`;
  }
  if (/401|403|unauthorized|forbidden/i.test(msg)) return '服务拒绝了连接，可能需要填写或更换 Key / Token';
  if (/ECONNREFUSED|fetch failed|ENOTFOUND/i.test(msg)) return '连不上这个地址，请检查网址和网络';
  const tail = lastLine(stderr);
  return (tail && !msg.includes(tail) ? `${msg}：${tail}` : msg).slice(0, 400);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
}
