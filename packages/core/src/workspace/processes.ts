// 后台常驻进程管理：供模型启动开发服务器、监听服务等长期运行的命令，随时查看日志、提取本地地址并按需停止。
// 会话删除或 Core 退出时自动清理所有残留进程树，不留孤儿进程。
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { commandEnv, killTree, shellFor } from './command.ts';
import { wrapSandboxedProgram, type SandboxOptions } from './sandbox.ts';

const WIN = process.platform === 'win32';
const MAX_BUFFER = 64 * 1024;
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+(?:\/[^\s'"<>)\]]*)?/gi;

export type ManagedProcessStatus = 'running' | 'exited' | 'stopped';

export type ManagedProcessInfo = {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  status: ManagedProcessStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  urls: string[];
  sandboxed: boolean;
  logPath?: string;
};

type ManagedEntry = {
  info: ManagedProcessInfo;
  child: ChildProcess;
  buffer: string;
  /** 自启动以来累计写入的字符总数（用于增量读取 offset） */
  totalChars: number;
  logStream?: WriteStream;
  cleanupSandbox: () => void;
  listeners: Set<() => void>;
};

function extractUrls(text: string, existing: string[]): boolean {
  let added = false;
  for (const m of text.matchAll(LOCAL_URL_RE)) {
    const url = m[0].replace(/[.,;!?]+$/, '');
    if (!existing.includes(url)) {
      existing.push(url);
      added = true;
    }
  }
  return added;
}

export class ProcessManager {
  private readonly procs = new Map<string, ManagedEntry>();
  private readonly spillDir?: string;
  private readonly maxPerSession: number;

  constructor(opts: { spillDir?: string; maxPerSession?: number } = {}) {
    this.spillDir = opts.spillDir;
    this.maxPerSession = opts.maxPerSession ?? 5;
  }

  /** 启动一个后台进程，等待一小段时间收集初始输出或本地服务地址 */
  async start(opts: {
    sessionId: string;
    command: string;
    cwd: string;
    waitMs?: number;
    sandbox?: SandboxOptions;
    signal?: AbortSignal;
  }): Promise<{ info: ManagedProcessInfo; output: string; nextOffset: number }> {
    const active = [...this.procs.values()].filter((p) => p.info.sessionId === opts.sessionId && p.info.status === 'running');
    if (active.length >= this.maxPerSession) {
      throw new Error(`这个对话已经有 ${active.length} 个正在运行的后台进程，请先用 stop_process 停掉不需要的再启动新的`);
    }
    const id = `p-${randomUUID().slice(0, 8)}`;
    const baseProg = shellFor(opts.command);
    const wrapped = opts.sandbox
      ? wrapSandboxedProgram({ file: baseProg.file, args: baseProg.args }, opts.sandbox)
      : { program: { file: baseProg.file, args: baseProg.args }, cleanup: () => {}, sandboxed: false };

    let logPath: string | undefined;
    let logStream: WriteStream | undefined;
    if (this.spillDir) {
      try {
        mkdirSync(this.spillDir, { recursive: true });
        logPath = join(this.spillDir, `${id}.log`);
        logStream = createWriteStream(logPath, { flags: 'a' });
        logStream.on('error', () => { /* 忽略日志写失败 */ });
      } catch {
        logPath = undefined;
      }
    }

    const child = spawn(wrapped.program.file, wrapped.program.args, {
      cwd: opts.cwd,
      env: commandEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !WIN,
      windowsHide: true,
    });

    const entry: ManagedEntry = {
      info: {
        id,
        sessionId: opts.sessionId,
        command: opts.command,
        cwd: opts.cwd,
        status: 'running',
        exitCode: null,
        startedAt: Date.now(),
        urls: [],
        sandboxed: wrapped.sandboxed,
        ...(logPath ? { logPath } : {}),
      },
      child,
      buffer: '',
      totalChars: 0,
      logStream,
      cleanupSandbox: wrapped.cleanup,
      listeners: new Set(),
    };
    this.procs.set(id, entry);

    const notify = () => {
      for (const fn of entry.listeners) fn();
    };
    const append = (chunk: string) => {
      if (!chunk) return;
      entry.totalChars += chunk.length;
      entry.buffer = (entry.buffer + chunk).slice(-MAX_BUFFER);
      entry.logStream?.write(chunk);
      extractUrls(chunk, entry.info.urls);
      notify();
    };
    const decOut = new TextDecoder('utf-8');
    const decErr = new TextDecoder('utf-8');
    child.stdout?.on('data', (d: Buffer) => append(decOut.decode(d, { stream: true })));
    child.stderr?.on('data', (d: Buffer) => append(decErr.decode(d, { stream: true })));

    const finish = (code: number | null, err?: Error) => {
      if (err) append(`\n${err.message}\n`);
      if (entry.info.status === 'running') {
        entry.info.status = 'exited';
        entry.info.exitCode = code;
        entry.info.endedAt = Date.now();
      }
      entry.logStream?.end();
      entry.cleanupSandbox();
      notify();
    };
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));

    const waitMs = Math.min(Math.max(opts.waitMs ?? 2_000, 100), 15_000);
    await new Promise<void>((resolve) => {
      let settled = false;
      let grace: NodeJS.Timeout | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (grace) clearTimeout(grace);
        entry.listeners.delete(onUpdate);
        opts.signal?.removeEventListener('abort', done);
        resolve();
      };
      const onUpdate = () => {
        if (entry.info.status !== 'running') { done(); return; }
        // 一旦检测到本地服务 URL，留 150ms 收集同行剩余输出后立即返回
        if (entry.info.urls.length && !grace) grace = setTimeout(done, 150);
      };
      entry.listeners.add(onUpdate);
      opts.signal?.addEventListener('abort', done, { once: true });
      const timer = setTimeout(done, waitMs);
      onUpdate();
    });

    return {
      info: { ...entry.info, urls: [...entry.info.urls] },
      output: entry.buffer,
      nextOffset: entry.totalChars,
    };
  }

  /** 读取某个后台进程的输出（支持从上次 offset 增量读，或只看末尾 tailLines 行） */
  read(sessionId: string, id: string, opts: { offset?: number; tailLines?: number } = {}): { info: ManagedProcessInfo; output: string; nextOffset: number } {
    const entry = this.require(sessionId, id);
    let output: string;
    if (opts.offset != null && opts.offset >= 0) {
      const bufStart = entry.totalChars - entry.buffer.length;
      if (opts.offset <= bufStart) output = entry.buffer;
      else if (opts.offset >= entry.totalChars) output = '';
      else output = entry.buffer.slice(opts.offset - bufStart);
    } else {
      output = entry.buffer;
    }
    if (opts.tailLines != null && opts.tailLines > 0) {
      const lines = output.split('\n');
      output = lines.slice(-Math.min(opts.tailLines, 500)).join('\n');
    }
    return {
      info: { ...entry.info, urls: [...entry.info.urls] },
      output,
      nextOffset: entry.totalChars,
    };
  }

  /** 列出这个对话启动过的所有后台进程 */
  list(sessionId: string): ManagedProcessInfo[] {
    return [...this.procs.values()]
      .filter((e) => e.info.sessionId === sessionId)
      .map((e) => ({ ...e.info, urls: [...e.info.urls] }));
  }

  /** 停止某个后台进程及其全部子进程 */
  stop(sessionId: string, id: string): ManagedProcessInfo {
    const entry = this.require(sessionId, id);
    this.killEntry(entry);
    return { ...entry.info, urls: [...entry.info.urls] };
  }

  /** 清理一个会话下的所有后台进程 */
  stopSession(sessionId: string) {
    for (const [id, entry] of this.procs) {
      if (entry.info.sessionId !== sessionId) continue;
      this.killEntry(entry);
      this.procs.delete(id);
    }
  }

  /** Core 退出时清理全部后台进程 */
  stopAll() {
    for (const entry of this.procs.values()) this.killEntry(entry);
    this.procs.clear();
  }

  private killEntry(entry: ManagedEntry) {
    if (entry.info.status === 'running') {
      entry.info.status = 'stopped';
      entry.info.endedAt = Date.now();
      if (entry.child.pid) killTree(entry.child.pid);
    }
    entry.logStream?.end();
    entry.cleanupSandbox();
  }

  private require(sessionId: string, id: string): ManagedEntry {
    const entry = this.procs.get(id);
    if (!entry || entry.info.sessionId !== sessionId) {
      throw new Error(`找不到后台进程 ${id}（可能已清理或不属于当前对话）`);
    }
    return entry;
  }
}
