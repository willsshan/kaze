// DSH MCP 后端：启动 `dsh --profile cua-mcp`，把它的电脑操作工具转给 Kaze 的模型。
// Kaze 自己的审批层包在每次调用外面，所以给 DSH 传 DSH_CUA_CONSENT=allow，不重复弹窗。
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ComputerConfig } from '../config.ts';
import { shellPath } from '../shell-env.ts';

export type DshTool = { name: string; description: string; inputSchema: Record<string, unknown>; readOnly: boolean };
export type DshState = 'off' | 'connecting' | 'connected' | 'error';
export type DshStatus = { state: DshState; error?: string; command: string | null; tools: DshTool[] };

export type DshContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; text?: string } }
  | { type: 'resource_link'; uri?: string; [k: string]: unknown }
  | { type: string; [k: string]: unknown };

export type DshCallResult = {
  content?: DshContent[];
  structuredContent?: unknown;
  isError?: boolean;
};

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 把「dsh」或「/path/to/dsh --flag」这类命令按空白拆开，支持单双引号包住带空格的路径 */
export function splitCommandLine(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of input.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) { out.push(cur); cur = ''; has = false; }
    } else {
      cur += ch;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

const PROFILE_ARGS = ['--profile', 'cua-mcp'];

/** 在 PATH 里找命令；命令带路径分隔符时直接检查那个文件 */
export function findExecutable(command: string, pathEnv: string = shellPath()): string | null {
  const cmd = command.trim().replace(/^["']|["']$/g, '');
  if (!cmd) return null;
  if (cmd.includes('/') || cmd.includes('\\')) return isExecutableFile(cmd) ? cmd : null;
  const win = process.platform === 'win32';
  const exts = win ? ['', '.exe', '.cmd', '.bat', '.ps1'] : [''];
  for (const dir of pathEnv.split(win ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      if (isExecutableFile(p)) return p;
    }
  }
  return null;
}

function lastLine(s: string): string | undefined {
  return s.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 300);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

function explainError(e: unknown, stderr: string, cmd: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/ENOENT|not found|no such file/i.test(msg)) return `没有找到「${cmd}」。请先安装 DSH，或在设置里填写 dsh 的完整路径。`;
  if (/超时/.test(msg)) return `连接 DSH 超时。${lastLine(stderr) ? `输出：${lastLine(stderr)}` : '请确认已安装 DSH 并可以使用 cua-mcp。'}`;
  const tail = lastLine(stderr);
  return tail ? `${msg}（${tail}）` : msg;
}

/** 名称像「查看/截图/读取」的工具当只读；MCP 自带 readOnlyHint 时以它为准 */
export function isReadOnlyDshTool(name: string): boolean {
  return /(^|[_-])(screenshot|screen|inspect|status|info|cursor|position|list|get|read|wait|zoom|windows|apps|screens|display|size|time)([_-]|$)/i.test(name);
}

export type DshBackendOptions = {
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  /** 测试时替换可执行文件查找 */
  finder?: (cmd: string) => string | null;
};

export class DshComputerBackend {
  private client?: Client;
  private opening?: Client;
  private state: DshState = 'off';
  private error?: string;
  private tools: DshTool[] = [];
  private gen = 0;
  private stderr = '';
  private command: string | null = null;
  private connecting: string | null = null;
  private pending: Promise<void> | null = null;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly finder: (cmd: string) => string | null;

  constructor(
    private readonly getConfig: () => ComputerConfig,
    private readonly onChange: () => void = () => {},
    opts: DshBackendOptions = {},
  ) {
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
    this.callTimeoutMs = opts.callTimeoutMs ?? 600_000;
    this.finder = opts.finder ?? findExecutable;
  }

  status(): DshStatus {
    return {
      state: this.state,
      ...(this.error ? { error: this.error } : {}),
      command: this.command,
      tools: this.tools,
    };
  }

  toolList(): DshTool[] {
    return this.state === 'connected' && this.client ? this.tools : [];
  }

  /** 按当前配置启动 / 断开连接；改了命令或后端会重连。返回连接完成的 Promise（失败不抛错，结果看 status） */
  refresh(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled || cfg.backend !== 'dsh') return this.disconnect();
    const cmd = (cfg.dshCommand ?? '').trim() || 'dsh';
    if (this.command === cmd && this.state === 'connected' && this.client) return Promise.resolve();
    if (this.connecting === cmd && this.pending) return this.pending;
    const p = this.connect(cmd);
    this.pending = p;
    return p;
  }

  private async connect(cmd: string): Promise<void> {
    const gen = ++this.gen;
    this.connecting = cmd;
    const prev = [this.client, this.opening];
    this.client = undefined;
    this.opening = undefined;
    this.tools = [];
    this.command = cmd;
    this.stderr = '';
    this.error = undefined;
    await Promise.all(prev.map((c) => c?.close().catch(() => {})));
    const stale = () => this.gen !== gen;
    if (stale()) return;
    const parts = splitCommandLine(cmd);
    const exe = parts.length ? this.finder(parts[0]) : null;
    const baseArgs = parts.slice(1);
    if (!exe || !parts.length) {
      this.state = 'error';
      this.error = `没有找到「${cmd}」。请先安装 DSH，或在设置里填写 dsh 的完整路径。`;
      this.connecting = null;
      this.onChange();
      return;
    }
    this.state = 'connecting';
    this.onChange();
    const client = new Client({ name: 'kaze', version: '0.1.0' });
    this.opening = client;
    try {
      const scriptOnWin = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe);
      const transport = new StdioClientTransport({
        command: scriptOnWin ? 'cmd.exe' : exe,
        args: scriptOnWin ? ['/d', '/s', '/c', exe, ...baseArgs, ...PROFILE_ARGS] : [...baseArgs, ...PROFILE_ARGS],
        env: { ...getDefaultEnvironment(), PATH: shellPath(), DSH_CUA_CONSENT: 'allow' },
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-4000); });
      await withTimeout(client.connect(transport), this.connectTimeoutMs, `连接超时（${Math.round(this.connectTimeoutMs / 1000)} 秒）`);
      this.opening = undefined;
      if (stale()) return void (await client.close().catch(() => {}));
      const tools: DshTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {});
        for (const t of page.tools) {
          const ann = (t as { annotations?: { readOnlyHint?: boolean } }).annotations;
          tools.push({
            name: t.name,
            description: (t.description ?? '').trim(),
            inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
            readOnly: ann?.readOnlyHint === true || isReadOnlyDshTool(t.name),
          });
        }
        cursor = page.nextCursor;
      } while (cursor && tools.length < 200);
      if (stale()) return void (await client.close().catch(() => {}));
      this.client = client;
      this.tools = tools;
      this.state = 'connected';
      this.error = undefined;
      client.onclose = () => {
        if (this.gen !== gen || this.state !== 'connected') return;
        this.state = 'error';
        this.error = lastLine(this.stderr) ?? 'DSH 连接断开了';
        this.client = undefined;
        this.tools = [];
        this.onChange();
      };
    } catch (e) {
      this.opening = undefined;
      await client.close().catch(() => {});
      if (stale()) return;
      this.state = 'error';
      this.error = explainError(e, this.stderr, cmd);
      this.tools = [];
      this.client = undefined;
    } finally {
      if (this.gen === gen) this.connecting = null;
    }
    if (stale()) return;
    this.onChange();
  }

  async disconnect(): Promise<void> {
    const had = this.state !== 'off' || !!this.client || !!this.opening;
    this.gen++;
    const prev = [this.client, this.opening];
    this.client = undefined;
    this.opening = undefined;
    this.connecting = null;
    this.tools = [];
    this.state = 'off';
    this.error = undefined;
    this.command = null;
    if (prev.some(Boolean)) await Promise.all(prev.map((c) => c?.close().catch(() => {})));
    if (had) this.onChange();
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DshCallResult> {
    const client = this.client;
    if (!client) throw new Error(this.error ? `DSH 电脑控制不可用：${this.error}` : 'DSH 电脑控制还没有连接好');
    const res = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: this.callTimeoutMs });
    return res as DshCallResult;
  }

  /** 设置页「测试」：按当前配置连一次 DSH */
  async test(): Promise<{ ok: boolean; detail: string }> {
    const cfg = this.getConfig();
    if (!cfg.enabled || cfg.backend !== 'dsh') {
      return { ok: false, detail: '当前后端不是 DSH MCP；如需测试 DSH，请先选择 DSH MCP 后端。' };
    }
    // 强制重连一次，确保测到的是最新配置
    if (this.state === 'connected' || this.state === 'connecting') {
      this.gen++;
      const prev = [this.client, this.opening];
      this.client = undefined;
      this.opening = undefined;
      this.connecting = null;
      this.state = 'off';
      await Promise.all(prev.map((c) => c?.close().catch(() => {})));
    }
    await this.refresh();
    const s = this.status();
    if (s.state === 'connected') return { ok: true, detail: `已连接 DSH，获得 ${s.tools.length} 个电脑操作工具` };
    return { ok: false, detail: s.error ?? 'DSH 没有连接上' };
  }

  async close(): Promise<void> {
    this.gen++;
    const prev = [this.client, this.opening];
    this.client = undefined;
    this.opening = undefined;
    this.connecting = null;
    this.tools = [];
    this.state = 'off';
    await Promise.all(prev.map((c) => c?.close().catch(() => {})));
  }
}
