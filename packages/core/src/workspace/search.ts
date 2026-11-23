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

function runRg(rgBin: string, args: string[], cwd: string, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(rgBin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const MAX_OUT = 2 * 1024 * 1024;
    let truncated = false;
    const onAbort = () => { try { child.kill(); } catch { /* ignore */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => {
      if (truncated) return;
      stdout += d.toString('utf-8');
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
      resolve({ code: -1, stdout, stderr: e.message });
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr });
    });
  });
}

function normalizeRel(ws: Workspace, rawPath: string): string | null {
  const cleaned = rawPath.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
  try {
    const r = ws.resolve(cleaned);
    return r.rel;
  } catch {
    return null;
  }
}

/** 高速内容搜索：工作文件夹模式优先 rg，自动处理无效正则、上下文行和 filesOnly */
export async function fastGrep(ws: Workspace, pattern: string, opts: FastGrepOptions = {}): Promise<FastGrepResult> {
  const limit = opts.limit ?? 100;
  const context = opts.filesOnly ? 0 : Math.min(Math.max(Math.floor(opts.context ?? 0), 0), 5);
  const rgBin = opts.engine === 'js' ? null : !ws.computer ? findRipgrep() : null;

  if (rgBin && opts.engine !== 'js') {
    const target = ws.resolve(opts.path ?? '', true);
    const relTarget = relative(ws.root, target.abs).split(sep).join('/') || '.';
    const baseArgs = ['--color=never', '--no-heading', `--max-filesize=${MAX_FILE_BYTES}`];
    if (opts.ignoreCase) baseArgs.push('-i');
    if (opts.filesOnly) baseArgs.push('--files-with-matches');
    else {
      baseArgs.push('--line-number');
      if (context > 0) baseArgs.push('-C', String(context));
    }
    if (opts.glob) baseArgs.push('-g', opts.glob);
    for (const skip of SKIP_DIRS) baseArgs.push('-g', `!${skip}`);

    let res = await runRg(rgBin, [...baseArgs, '--', pattern, relTarget], ws.root, opts.signal);
    if (res.code === 2 && /regex parse error/i.test(res.stderr)) {
      res = await runRg(rgBin, [...baseArgs, '-F', '--', pattern, relTarget], ws.root, opts.signal);
    }
    if (res.code === 0 || res.code === 1 || (res.code === null && res.stdout.length > 0)) {
      const rawLines = toLf(res.stdout).split('\n').filter((l) => l.length > 0);
      const hits: string[] = [];
      const files = new Set<string>();
      let more = false;
      const singleFile = existsSync(target.abs) && statSync(target.abs).isFile();

      if (opts.filesOnly) {
        for (const line of rawLines) {
          const rel = normalizeRel(ws, line.trim());
          if (!rel) continue;
          if (hits.length >= limit) { more = true; break; }
          files.add(rel);
          hits.push(rel);
        }
      } else {
        let matchCount = 0;
        for (const raw of rawLines) {
          if (raw === '--') {
            if (hits.length && hits[hits.length - 1] !== '--') hits.push('--');
            continue;
          }
          // rg 单文件搜索默认不带文件名前缀，多文件带「path:line:text」或上下文「path-line-text」
          let fileRel: string | null = null;
          let lineNo = '';
          let sepChar = ':';
          let content = '';
          if (singleFile) {
            const m = /^(\d+)([:-])(.*)$/.exec(raw);
            if (!m) continue;
            fileRel = target.rel;
            lineNo = m[1];
            sepChar = m[2];
            content = m[3];
          } else {
            const m = /^(.+?)([:-])(\d+)\2(.*)$/.exec(raw);
            if (!m) continue;
            fileRel = normalizeRel(ws, m[1]);
            if (!fileRel) continue;
            sepChar = m[2];
            lineNo = m[3];
            content = m[4];
          }
          if (sepChar === ':') {
            if (matchCount >= limit) { more = true; break; }
            matchCount++;
            files.add(fileRel);
          }
          const trimmed = content.length > 300 ? `${content.slice(0, 300)}…` : content;
          hits.push(`${fileRel}${sepChar}${lineNo}${sepChar} ${trimmed}`);
        }
        if (hits.at(-1) === '--') hits.pop();
      }
      return { hits, files: files.size, more, partial: false, engine: 'rg' };
    }
  }

  // ---------- 异步非阻塞 JS 回退（支持多层级 .gitignore、上下文行与 filesOnly） ----------
  let re: RegExp;
  try {
    re = new RegExp(pattern, opts.ignoreCase ? 'i' : '');
  } catch {
    re = new RegExp(escapeRe(pattern), opts.ignoreCase ? 'i' : '');
  }
  const globRe = opts.glob ? globToRegex(opts.glob) : null;
  const globByName = !!opts.glob && !opts.glob.includes('/');
  const target = ws.resolve(opts.path ?? '', true);
  ws.partial = false;

  const isSingleFile = existsSync(target.abs) && statSync(target.abs).isFile();
  const hits: string[] = [];
  const files = new Set<string>();
  let matchCount = 0;
  let checked = 0;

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
          const line = lines[i].length > 300 ? `${lines[i].slice(0, 300)}…` : lines[i];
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
            const line = lines[i].length > 300 ? `${lines[i].slice(0, 300)}…` : lines[i];
            hits.push(`${rel}${isHit ? ':' : '-'}${i + 1}${isHit ? ':' : '-'} ${line}`);
          }
        }
      }
      return matchCount >= limit;
    } catch {
      return false;
    }
  };

  if (isSingleFile) {
    const hitCap = await scanFile(target.abs, target.rel);
    return { hits, files: files.size, more: hitCap && matchCount >= limit, partial: false, engine: 'js' };
  }

  for await (const e of ws.walkAsync(opts.path ?? '')) {
    if (opts.signal?.aborted) break;
    if (e.isDir || e.size > MAX_FILE_BYTES) continue;
    if (++checked % 32 === 0) await new Promise<void>((r) => setImmediate(r));
    const full = await scanFile(e.abs, e.rel);
    if (full) return { hits, files: files.size, more: true, partial: ws.partial, engine: 'js' };
  }
  return { hits, files: files.size, more: false, partial: ws.partial, engine: 'js' };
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
