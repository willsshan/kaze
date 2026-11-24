// 跨文件语义/类型诊断服务（LSP 级增量 TypeScript LanguageService 守护进程）：
// 当工作区存在 tsconfig.json 且安装了 typescript 时，按需拉起沙箱隔离的常驻增量检查子进程，
// 在 edit_file / write_file / apply_patch / lsp_diagnostics 时毫秒级返回跨文件类型错误、未导入符号与参数不匹配。
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { commandEnv, killTree } from './command.ts';
import { wrapSandboxedProgram, type SandboxOptions } from './sandbox.ts';

export type SemanticDiagnostic = {
  file: string;
  line: number;
  col: number;
  code: number;
  severity: 'error' | 'warning';
  message: string;
};

export type SemanticCheckResult = {
  available: boolean;
  diagnostics: SemanticDiagnostic[];
};

const IDLE_TTL_MS = 5 * 60_000;
const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);

export type TsProjectInfo = {
  kind: 'ts5' | 'ts7';
  tsconfigPath: string;
  tsEntryPath: string;
  projectDir: string;
};

/** 向上查找最近的 tsconfig.json 与已安装的 TypeScript（同时兼容 TS 4/5 LanguageService 与 TS 7 tsgo 原生增量守护进程） */
export function findTsProject(absFileOrDir: string, stopRoot: string): TsProjectInfo | null {
  const safeReal = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  let cur = existsSync(absFileOrDir) && !extname(absFileOrDir) ? safeReal(absFileOrDir) : safeReal(dirname(resolve(absFileOrDir)));
  const root = safeReal(stopRoot);
  let tsconfigPath: string | null = null;
  // 先在 stopRoot 范围内找最近的 tsconfig.json
  while (true) {
    const candidate = join(cur, 'tsconfig.json');
    if (!tsconfigPath && existsSync(candidate)) tsconfigPath = safeReal(candidate);
    if (cur === root || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  if (!tsconfigPath) {
    const rootCfg = join(root, 'tsconfig.json');
    if (existsSync(rootCfg)) tsconfigPath = safeReal(rootCfg);
  }
  if (!tsconfigPath) return null;

  // 再从 tsconfig 目录往上（最多 4 层，支持 monorepo 根 node_modules）找 typescript
  const projectDir = dirname(tsconfigPath);
  let probe = projectDir;
  for (let depth = 0; depth < 5; depth++) {
    const ts5Lib = join(probe, 'node_modules', 'typescript', 'lib', 'typescript.js');
    if (existsSync(ts5Lib)) return { kind: 'ts5', tsconfigPath, tsEntryPath: ts5Lib, projectDir };
    const ts7Api = join(probe, 'node_modules', 'typescript', 'dist', 'api', 'async', 'api.js');
    if (existsSync(ts7Api)) return { kind: 'ts7', tsconfigPath, tsEntryPath: ts7Api, projectDir };
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

/** 运行在子进程内的 TypeScript 4/5 LanguageService JSON-RPC 循环 */
const TS5_WORKER_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const [tsLibPath, tsconfigPath] = process.argv.slice(1);
const ts = require(tsLibPath);
const projectDir = path.dirname(tsconfigPath);

const cfgFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(cfgFile.config || {}, ts.sys, projectDir);
const rootFiles = new Set(parsed.fileNames.map((f) => path.resolve(f)));
const versions = new Map();
const overrides = new Map();
const normKey = (f) => {
  let r = path.resolve(f);
  try { r = fs.realpathSync(r); } catch {}
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

const host = {
  getScriptFileNames: () => [...rootFiles],
  getScriptVersion: (fileName) => {
    const key = normKey(fileName);
    if (overrides.has(key)) return String(versions.get(key) || 1);
    try {
      const mtime = fs.statSync(path.resolve(fileName)).mtimeMs;
      return String(mtime);
    } catch {
      return '0';
    }
  },
  getScriptSnapshot: (fileName) => {
    const key = normKey(fileName);
    if (overrides.has(key)) return ts.ScriptSnapshot.fromString(overrides.get(key));
    const abs = path.resolve(fileName);
    if (!fs.existsSync(abs)) return undefined;
    try {
      return ts.ScriptSnapshot.fromString(fs.readFileSync(abs, 'utf-8'));
    } catch {
      return undefined;
    }
  },
  getCurrentDirectory: () => projectDir,
  getCompilationSettings: () => ({ ...parsed.options, noEmit: true, skipLibCheck: true }),
  getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
  fileExists: (f) => overrides.has(normKey(f)) || ts.sys.fileExists(f),
  readFile: (f) => {
    const key = normKey(f);
    return overrides.has(key) ? overrides.get(key) : ts.sys.readFile(f);
  },
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
};

const service = ts.createLanguageService(host, ts.createDocumentRegistry());

function checkOne(abs, content) {
  const resolved = path.resolve(abs);
  const key = normKey(resolved);
  rootFiles.add(resolved);
  if (typeof content === 'string') {
    overrides.set(key, content);
    versions.set(key, (versions.get(key) || 0) + 1);
  } else {
    overrides.delete(key);
  }
  const all = [
    ...service.getSyntacticDiagnostics(resolved),
    ...service.getSemanticDiagnostics(resolved),
  ];
  return all.slice(0, 15).map((d) => {
    const pos = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
    return {
      file: path.relative(projectDir, resolved).split(path.sep).join('/'),
      line: pos.line + 1,
      col: pos.character + 1,
      code: d.code,
      severity: d.category === ts.DiagnosticCategory.Error ? 'error' : 'warning',
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    };
  }).filter((d) => d.severity === 'error');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
    const out = [];
    for (const item of req.files || []) {
      out.push(...checkOne(item.path, item.content));
    }
    process.stdout.write(JSON.stringify({ id: req.id, diagnostics: out }) + '\\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ id: req && req.id, error: String(e && e.message || e) }) + '\\n');
  }
});
`;

/** 运行在子进程内的 TypeScript 7+（tsgo 原生增量守护进程）JSON-RPC 桥接循环 */
const TS7_WORKER_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const [tsApiPath, rawTsconfigPath] = process.argv.slice(1);
let tsconfigPath = path.resolve(rawTsconfigPath);
try { tsconfigPath = fs.realpathSync(tsconfigPath); } catch {}
const { API, DiagnosticCategory } = await import(pathToFileURL(tsApiPath).href);
const projectDir = path.dirname(tsconfigPath);
const overrides = new Map();
const normKey = (f) => {
  let r = path.resolve(f);
  try { r = fs.realpathSync(r); } catch {}
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

const api = new API({
  cwd: projectDir,
  fs: {
    readFile: (fileName) => {
      const key = normKey(fileName);
      return overrides.has(key) ? overrides.get(key) : undefined;
    },
    fileExists: (fileName) => {
      const key = normKey(fileName);
      return overrides.has(key) ? true : undefined;
    },
  },
});

function offsetToLineCol(text, offset) {
  let line = 1;
  let lastNl = -1;
  const end = Math.min(Math.max(0, offset || 0), text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: end - lastNl };
}

let opened = false;
let prevSnapshot = null;

async function checkFiles(items) {
  const changed = [];
  for (const item of items) {
    let resolved = path.resolve(item.path);
    try { resolved = fs.realpathSync(resolved); } catch {}
    const key = normKey(resolved);
    if (typeof item.content === 'string') overrides.set(key, item.content);
    else overrides.delete(key);
    changed.push(resolved);
  }
  const snap = await api.updateSnapshot({
    ...(opened ? {} : { openProjects: [tsconfigPath] }),
    openFiles: changed,
    fileChanges: { changed, created: changed },
  });
  opened = true;
  if (prevSnapshot) { try { await prevSnapshot.dispose(); } catch {} }
  prevSnapshot = snap;

  const out = [];
  for (const resolved of changed) {
    const proj = snap.getProject(tsconfigPath) || (await snap.getDefaultProjectForFile(resolved)) || snap.getProjects()[0];
    if (!proj) continue;
    const [syn, sem] = await Promise.all([
      proj.program.getSyntacticDiagnostics(resolved),
      proj.program.getSemanticDiagnostics(resolved),
    ]);
    let src = overrides.get(normKey(resolved));
    if (src === undefined) {
      try { src = fs.readFileSync(resolved, 'utf-8'); } catch { src = ''; }
    }
    for (const d of [...syn, ...sem]) {
      if (d.category !== DiagnosticCategory.Error) continue;
      let pos = d.pos || 0;
      while (pos < (d.end || pos) && pos < src.length && /\\s/.test(src[pos])) pos++;
      const { line, col } = offsetToLineCol(src, pos);
      out.push({
        file: path.relative(projectDir, resolved).split(path.sep).join('/'),
        line,
        col,
        code: d.code,
        severity: 'error',
        message: d.text,
      });
      if (out.length >= 15) break;
    }
  }
  return out;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
rl.on('line', (line) => {
  if (!line.trim()) return;
  queue = queue.then(async () => {
    let req;
    try {
      req = JSON.parse(line);
      const diagnostics = await checkFiles(req.files || []);
      process.stdout.write(JSON.stringify({ id: req.id, diagnostics }) + '\\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ id: req && req.id, error: String(e && e.message || e), diagnostics: [] }) + '\\n');
    }
  });
});
rl.on('close', () => { api.close().catch(() => {}); });
`;

type WorkerEntry = {
  key: string;
  child: ChildProcess;
  cleanupSandbox: () => void;
  nextId: number;
  pending: Map<number, (diags: SemanticDiagnostic[]) => void>;
  idleTimer: NodeJS.Timeout;
  buf: string;
};

export class LspManager {
  private readonly workers = new Map<string, WorkerEntry>();

  /** 对单个或多个 .ts/.tsx 文件执行增量语义类型诊断（超时安全降级，绝不阻塞编辑） */
  async checkFiles(
    workspaceRoot: string,
    files: { absPath: string; content?: string }[],
    opts: { timeoutMs?: number; sandbox?: SandboxOptions } = {},
  ): Promise<SemanticCheckResult> {
    const tsFiles = files.filter((f) => TS_EXT.has(extname(f.absPath).toLowerCase()));
    if (!tsFiles.length) return { available: false, diagnostics: [] };

    const proj = findTsProject(tsFiles[0].absPath, workspaceRoot);
    if (!proj) return { available: false, diagnostics: [] };

    const worker = this.getOrSpawn(proj, opts.sandbox);
    if (!worker) return { available: false, diagnostics: [] };

    const id = ++worker.nextId;
    const timeoutMs = opts.timeoutMs ?? 2_000;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        worker.pending.delete(id);
        resolvePromise({ available: true, diagnostics: [] });
      }, timeoutMs);

      worker.pending.set(id, (diagnostics) => {
        clearTimeout(timer);
        resolvePromise({ available: true, diagnostics });
      });

      try {
        worker.child.stdin?.write(`${JSON.stringify({
          id,
          files: tsFiles.map((f) => ({ path: f.absPath, content: f.content })),
        })}\n`);
      } catch {
        clearTimeout(timer);
        worker.pending.delete(id);
        resolvePromise({ available: false, diagnostics: [] });
      }
    });
  }

  stopAll() {
    for (const w of this.workers.values()) this.killWorker(w);
    this.workers.clear();
  }

  private getOrSpawn(proj: TsProjectInfo, sandbox?: SandboxOptions): WorkerEntry | null {
    const existing = this.workers.get(proj.tsconfigPath);
    if (existing && existing.child.exitCode === null && !existing.child.killed) {
      this.bumpIdle(existing);
      return existing;
    }
    const baseProg = proj.kind === 'ts7'
      ? { file: process.execPath, args: ['--input-type=module', '-e', TS7_WORKER_SCRIPT, proj.tsEntryPath, proj.tsconfigPath] }
      : { file: process.execPath, args: ['-e', TS5_WORKER_SCRIPT, proj.tsEntryPath, proj.tsconfigPath] };
    const wrapped = sandbox
      ? wrapSandboxedProgram(baseProg, sandbox)
      : { program: baseProg, cleanup: () => {}, sandboxed: false };

    let child: ChildProcess;
    try {
      child = spawn(wrapped.program.file, wrapped.program.args, {
        cwd: proj.projectDir,
        env: commandEnv(),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch {
      wrapped.cleanup();
      return null;
    }

    const entry: WorkerEntry = {
      key: proj.tsconfigPath,
      child,
      cleanupSandbox: wrapped.cleanup,
      nextId: 0,
      pending: new Map(),
      idleTimer: setTimeout(() => this.evict(proj.tsconfigPath), IDLE_TTL_MS),
      buf: '',
    };
    entry.idleTimer.unref?.();

    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      entry.buf += chunk;
      let idx: number;
      while ((idx = entry.buf.indexOf('\n')) >= 0) {
        const line = entry.buf.slice(0, idx).trim();
        entry.buf = entry.buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; diagnostics?: SemanticDiagnostic[] };
          if (msg.id != null) {
            const cb = entry.pending.get(msg.id);
            entry.pending.delete(msg.id);
            cb?.(Array.isArray(msg.diagnostics) ? msg.diagnostics : []);
          }
        } catch { /* ignore malformed line */ }
      }
    });

    const onExit = () => {
      clearTimeout(entry.idleTimer);
      entry.cleanupSandbox();
      for (const cb of entry.pending.values()) cb([]);
      entry.pending.clear();
      if (this.workers.get(proj.tsconfigPath) === entry) this.workers.delete(proj.tsconfigPath);
    };
    child.on('error', onExit);
    child.on('close', onExit);

    this.workers.set(proj.tsconfigPath, entry);
    return entry;
  }

  private bumpIdle(entry: WorkerEntry) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.evict(entry.key), IDLE_TTL_MS);
    entry.idleTimer.unref?.();
  }

  private evict(key: string) {
    const entry = this.workers.get(key);
    if (!entry) return;
    this.workers.delete(key);
    this.killWorker(entry);
  }

  private killWorker(entry: WorkerEntry) {
    clearTimeout(entry.idleTimer);
    if (entry.child.pid) killTree(entry.child.pid);
    entry.cleanupSandbox();
  }
}
