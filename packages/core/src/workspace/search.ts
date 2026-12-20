// 异步高速代码搜索与文件查找：优先调用本机 ripgrep (rg)，不可用或整台电脑模式下退回非阻塞异步 JS 遍历（支持多层级 .gitignore）。
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { basename, delimiter, join, relative, sep } from 'node:path';
import { shellPath } from '../shell-env.ts';
import { MAX_FILE_BYTES, SKIP_DIRS, Workspace, globToRegex, toLf } from './workspace.ts';

const WIN = process.platform === 'win32';
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let cachedRg: string | null | undefined;

/** 单个工作区内只合并相同取消信号、相同参数且仍在执行中的检索。完成或失败后立即失效。 */
export function concurrentSearch<T>() {
  const active = new Map<string, { signal?: AbortSignal; result: Promise<T> }>();
  return (args: unknown[], signal: AbortSignal | undefined, run: () => Promise<T>) => {
    const key = JSON.stringify(args);
    const current = active.get(key);
    if (current && current.signal === signal) return current.result;
    const result = run().finally(() => {
      if (active.get(key)?.result === result) active.delete(key);
    });
    active.set(key, { signal, result });
    return result;
  };
}

/** 检测本机是否安装了 ripgrep (rg)，结果缓存 */
export function findRipgrep(): string | null {
  if (cachedRg !== undefined) return cachedRg;
  const bin = WIN ? 'rg.exe' : 'rg';
  for (const dir of shellPath().split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, bin);
    if (existsSync(full)) {
      cachedRg = full;
      return cachedRg;
    }
  }
  cachedRg = null;
  return null;
}

export type FastGrepOptions = {
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  limit?: number;
  /** 匹配行前后各显示几行上下文（0-5） */
  context?: number;
  /** 只返回命中的文件路径，不返回匹配内容 */
  filesOnly?: boolean;
  /** 强制指定引擎（主要供测试验证两条路径） */
  engine?: 'auto' | 'rg' | 'js';
  signal?: AbortSignal;
};

export type FastGrepResult = {
  hits: string[];
  files: number;
  more: boolean;
  partial: boolean;
  engine: 'rg' | 'js';
  literal?: boolean;
};

async function isBinaryAsync(abs: string): Promise<boolean> {
  const fh = await open(abs, 'r');
  try {
    const buf = Buffer.alloc(8000);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

function runRg(rgBin: string, args: string[], cwd: string, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(rgBin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const MAX_OUT = 2 * 1024 * 1024;
    let truncated = false;
    const onAbort = () => { try { child.kill(); } catch { /* ignore */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      if (truncated) return;
      stdout += d;
      if (stdout.length > MAX_OUT) {
        truncated = true;
        try { child.kill(); } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 32_000) stderr += d.toString('utf-8');
    });
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: -1, stdout, stderr: e.message, truncated });
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, truncated });
    });
  });
}

function normalizeRel(ws: Workspace, rawPath: string): string | null {
  try {
    const r = ws.resolve(rawPath);
    return r.rel;
  } catch {
    return null;
  }
}

type RgText = { text: string } | { bytes: string };
type RgLine = { type: 'match' | 'context'; data: { path: RgText; lines: RgText; line_number: number } };
const rgText = (value: RgText) => 'text' in value ? value.text : Buffer.from(value.bytes, 'base64').toString('utf8');
const shortenLine = (line: string) => line.length > 300 ? `${line.slice(0, 300)}…` : line;

/** 高速内容搜索：工作文件夹模式优先 rg，自动处理无效正则、上下文行和 filesOnly */
export async function fastGrep(ws: Workspace, pattern: string, opts: FastGrepOptions = {}): Promise<FastGrepResult> {
  const limit = opts.limit ?? 100;
  const context = opts.filesOnly ? 0 : Math.min(Math.max(Math.floor(opts.context ?? 0), 0), 5);
  if (opts.signal?.aborted) return { hits: [], files: 0, more: false, partial: true, engine: 'js' };
  const target = ws.resolve(opts.path ?? '', true);
  const rgBin = opts.engine === 'js' ? null : !ws.computer ? findRipgrep() : null;

  if (rgBin) {
    const relTarget = relative(ws.root, target.abs).split(sep).join('/') || '.';
    const args = ['--no-config', '--json', '--engine', 'auto', `--max-filesize=${MAX_FILE_BYTES}`];
    if (opts.ignoreCase) args.push('-i');
    if (opts.filesOnly) args.push('-m', '1');
    if (context > 0) args.push('-C', String(context));
    if (opts.glob) args.push('-g', opts.glob);
    for (const skip of SKIP_DIRS) args.push('-g', `!${skip}`);

    const res = await runRg(rgBin, [...args, '--', pattern, relTarget], ws.root, opts.signal);
    if (res.code === 0 || res.code === 1 || res.stdout || opts.signal?.aborted) {
      const hits: string[] = [];
      const files = new Set<string>();
      const paths = new Map<string, string | null>();
      let more = false;
      let matchCount = 0;
      let previousFile = '';
      let previousLine = 0;
      const lines = res.stdout.split('\n');
      lines.pop(); // 被截断时最后一条 JSON 记录可能还没写完
      for (const line of lines) {
        const event = JSON.parse(line) as RgLine;
        if (event.type !== 'match' && event.type !== 'context') continue;
        const rawPath = rgText(event.data.path);
        if (!paths.has(rawPath)) paths.set(rawPath, normalizeRel(ws, rawPath));
        const file = paths.get(rawPath);
        if (!file) continue;
        const lineNumber = event.data.line_number;
        const match = event.type === 'match';
        if (match) {
          if (matchCount >= limit) { more = true; break; }
          matchCount++;
          files.add(file);
        }
        if (opts.filesOnly) {
          hits.push(file);
          continue;
        }
        if (context && previousFile && (previousFile !== file || lineNumber > previousLine + 1)) hits.push('--');
        const delim = match ? ':' : '-';
        const content = rgText(event.data.lines).replace(/\r?\n$/, '');
        hits.push(`${file}${delim}${lineNumber}${delim} ${shortenLine(content)}`);
        previousFile = file;
        previousLine = lineNumber;
      }
      const partial = res.truncated || (res.code !== 0 && res.code !== 1) || !!res.stderr || !!opts.signal?.aborted;
      return { hits, files: files.size, more, partial, engine: 'rg' };
    }
  }

  // ---------- 异步非阻塞 JS 回退（支持多层级 .gitignore、上下文行与 filesOnly） ----------
  let re: RegExp;
  let literal = false;
  try {
    re = new RegExp(pattern, opts.ignoreCase ? 'i' : '');
  } catch {
    re = new RegExp(escapeRe(pattern), opts.ignoreCase ? 'i' : '');
    literal = true;
  }
  const globRe = opts.glob ? globToRegex(opts.glob) : null;
  const globByName = !!opts.glob && !opts.glob.includes('/');
  ws.partial = false;

  const isSingleFile = existsSync(target.abs) && statSync(target.abs).isFile();
  const hits: string[] = [];
  const files = new Set<string>();
  let matchCount = 0;
  let checked = 0;
  let unreadable = false;

  const scanFile = async (abs: string, rel: string): Promise<boolean> => {
    if (globRe && !globRe.test(globByName ? basename(abs) : ws.computer ? relative(target.abs, abs).split(sep).join('/') : rel)) return false;
    try {
      if (await isBinaryAsync(abs)) return false;
      const lines = toLf(await readFile(abs, 'utf-8')).split('\n');
      const matchedIdx: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          matchedIdx.push(i);
          if (opts.filesOnly) break;
          if (matchCount + matchedIdx.length >= limit) break;
        }
      }
      if (!matchedIdx.length) return false;
      if (opts.filesOnly) {
        if (hits.length >= limit) return true;
        files.add(rel);
        hits.push(rel);
        return false;
      }
      files.add(rel);
      if (context === 0) {
        for (const i of matchedIdx) {
          if (matchCount >= limit) return true;
          matchCount++;
          const line = shortenLine(lines[i]);
          hits.push(`${rel}:${i + 1}: ${line}`);
        }
      } else {
        const matchSet = new Set(matchedIdx);
        // 合并重叠的上下文窗口，不相邻的块之间插 `--`
        const ranges: [number, number][] = [];
        for (const idx of matchedIdx) {
          const s = Math.max(0, idx - context);
          const e = Math.min(lines.length - 1, idx + context);
          const last = ranges.at(-1);
          if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
          else ranges.push([s, e]);
        }
        for (const [s, e] of ranges) {
          if (hits.length) hits.push('--');
          for (let i = s; i <= e; i++) {
            const isHit = matchSet.has(i);
            if (isHit) {
              if (matchCount >= limit) return true;
              matchCount++;
            }
            const line = shortenLine(lines[i]);
            hits.push(`${rel}${isHit ? ':' : '-'}${i + 1}${isHit ? ':' : '-'} ${line}`);
          }
        }
      }
      return matchCount >= limit;
    } catch {
      unreadable = true;
      return false;
    }
  };

  if (isSingleFile) {
    const hitCap = await scanFile(target.abs, target.rel);
    return { hits, files: files.size, more: hitCap && matchCount >= limit, partial: unreadable || !!opts.signal?.aborted, engine: 'js', literal };
  }

  for await (const e of ws.walkAsync(opts.path ?? '')) {
    if (opts.signal?.aborted) break;
    if (e.isDir || e.size > MAX_FILE_BYTES) continue;
    if (++checked % 32 === 0) await new Promise<void>((r) => setImmediate(r));
    const full = await scanFile(e.abs, e.rel);
    if (full) return { hits, files: files.size, more: true, partial: ws.partial || unreadable, engine: 'js', literal };
  }
  return { hits, files: files.size, more: false, partial: ws.partial || unreadable || !!opts.signal?.aborted, engine: 'js', literal };
}

/** 高速找文件：优先 rg --files，不可用时退回异步多层级 .gitignore 遍历 */
export async function fastFind(
  ws: Workspace,
  pattern: string,
  dir = '',
  limit = 200,
  opts: { engine?: 'auto' | 'rg' | 'js'; signal?: AbortSignal } = {},
): Promise<{ files: string[]; more: number; partial: boolean; engine: 'rg' | 'js' }> {
  const re = globToRegex(pattern.replace(/^\.\//, ''));
  const byName = !pattern.includes('/');
  const base = ws.resolve(dir, true).abs;
  const rgBin = opts.engine === 'js' ? null : !ws.computer ? findRipgrep() : null;

  if (rgBin && opts.engine !== 'js') {
    const relTarget = relative(ws.root, base).split(sep).join('/') || '.';
    const args = ['--files', '--color=never'];
    for (const skip of SKIP_DIRS) args.push('-g', `!${skip}`);
    args.push(relTarget);
    const res = await runRg(rgBin, args, ws.root, opts.signal);
    if (res.code === 0 || res.code === 1) {
      const files: string[] = [];
      let more = 0;
      for (const raw of toLf(res.stdout).split('\n')) {
        if (!raw.trim()) continue;
        const rel = normalizeRel(ws, raw.trim());
        if (!rel) continue;
        const target = byName ? basename(rel) : rel;
        if (!re.test(target)) continue;
        if (files.length < limit) files.push(rel);
        else more++;
      }
      return { files, more, partial: false, engine: 'rg' };
    }
  }

  const files: string[] = [];
  let more = 0;
  let count = 0;
  for await (const e of ws.walkAsync(dir)) {
    if (opts.signal?.aborted) break;
    if (e.isDir) continue;
    if (++count % 64 === 0) await new Promise<void>((r) => setImmediate(r));
    const target = byName ? basename(e.abs) : ws.computer ? relative(base, e.abs).split(sep).join('/') : e.rel;
    if (!re.test(target)) continue;
    if (files.length < limit) files.push(e.rel);
    else more++;
  }
  return { files, more, partial: ws.partial, engine: 'js' };
}
