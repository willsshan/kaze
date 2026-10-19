// 工作文件夹：对话绑定一个文件夹后，Kaze 可以在里面浏览、搜索、读写文件。
// 所有路径都限制在这个文件夹里（包括通过链接跳出去的）；浏览和搜索跳过依赖、版本库和 .gitignore 里的内容。
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export class WorkspaceError extends Error {}

/** 浏览和搜索时总是跳过的目录：版本库、依赖、各种缓存 */
const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', '.pnpm-store', '.yarn',
  '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.venv', 'venv', '.tox', '.gradle', 'Pods', 'DerivedData', '.DS_Store',
]);
/** 能读、能改的文件上限 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
const WIN = process.platform === 'win32';

export const toLf = (s: string) => s.replace(/\r\n?/g, '\n');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 相对路径是不是跑到上一级去了（..foo 这种名字不算） */
const up = (rel: string) => /^\.\.([\\/]|$)/.test(rel) || isAbsolute(rel);

/** 通配符转正则：** 跨目录，* 和 ? 不跨，{a,b} 任选其一 */
export function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; ) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 3; } else { re += '.*'; i += 2; }
    } else if (c === '*') { re += '[^/]*'; i++; }
    else if (c === '?') { re += '[^/]'; i++; }
    else if (c === '{' && glob.indexOf('}', i) > i) {
      const end = glob.indexOf('}', i);
      re += `(?:${glob.slice(i + 1, end).split(',').map((p) => p.split('*').map(escapeRe).join('[^/]*')).join('|')})`;
      i = end + 1;
    } else { re += escapeRe(c); i++; }
  }
  return new RegExp(`^${re}$`, WIN ? 'i' : '');
}

type Rule = { re: RegExp; negate: boolean; dirOnly: boolean; anchored: boolean };

/** 根目录 .gitignore 的常用写法：名字、通配符、/开头锚定、/结尾只管目录、! 取反 */
export function parseGitignore(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of toLf(text).split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    line = line.replace(/\/+$/, '');
    const anchored = line.includes('/');
    line = line.replace(/^\/+/, '');
    if (line) rules.push({ re: globToRegex(line), negate, dirOnly, anchored });
  }
  return rules;
}

function ignored(rules: Rule[], rel: string, isDir: boolean): boolean {
  let out = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(r.anchored ? rel : basename(rel))) out = !r.negate;
  }
  return out;
}

/** 文件开头有 0 字节就当二进制，不读、不搜 */
function isBinary(abs: string): boolean {
  const fd = openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(8000);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

export type Entry = { rel: string; isDir: boolean; size: number };

export class Workspace {
  readonly root: string;
  readonly name: string;
  private rules: Rule[] | null = null;

  constructor(root: string) {
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new WorkspaceError(`文件夹不存在：${root}`);
    this.root = realpathSync(root);
    this.name = basename(this.root) || this.root;
  }

  private inside(real: string) {
    const [a, b] = WIN ? [real.toLowerCase(), this.root.toLowerCase()] : [real, this.root];
    return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
  }

  /** 相对路径（或文件夹里的绝对路径）→ 绝对路径和统一用 / 的相对路径；出了文件夹就报错 */
  resolve(path: string, allowRoot = false): { abs: string; rel: string } {
    const cleaned = (path ?? '').trim();
    const given = isAbsolute(cleaned) ? resolve(cleaned) : resolve(this.root, cleaned || '.');
    if (up(relative(this.root, given)) && !isAbsolute(cleaned)) throw new WorkspaceError(`不能访问工作文件夹以外的路径：${path}`);
    // 已经存在的部分换成真实路径（链接展开），再看在不在文件夹里：既挡住指向外面的链接，也认得同一个文件夹的别名路径
    let probe = given;
    while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
    const abs = join(realpathSync(probe), relative(probe, given));
    const rel = relative(this.root, abs);
    if (up(rel) || !this.inside(abs)) {
      const viaLink = !up(relative(this.root, given));
      throw new WorkspaceError(viaLink ? `路径通过链接指向了工作文件夹以外：${path}` : `不能访问工作文件夹以外的路径：${path}`);
    }
    if (!rel && !allowRoot) throw new WorkspaceError('路径不能为空');
    return { abs, rel: rel.split(sep).join('/') };
  }

  private ignoreRules(): Rule[] {
    if (this.rules) return this.rules;
    const file = join(this.root, '.gitignore');
    this.rules = existsSync(file) ? parseGitignore(readFileSync(file, 'utf-8')) : [];
    return this.rules;
  }

  private skip(rel: string, name: string, isDir: boolean) {
    return (isDir && SKIP_DIRS.has(name)) || name === '.DS_Store' || ignored(this.ignoreRules(), rel, isDir);
  }

  /** 从某个目录往下按层遍历，跳过不看的目录；不跟随链接进入别的目录 */
  *walk(dir = '', maxDepth = Infinity): Generator<Entry & { depth: number }> {
    const start = this.resolve(dir, true);
    if (!existsSync(start.abs) || !statSync(start.abs).isDirectory()) throw new WorkspaceError(`没有这个文件夹：${dir || '.'}`);
    const queue: { abs: string; rel: string; depth: number }[] = [{ ...start, depth: 0 }];
    while (queue.length) {
      const cur = queue.shift()!;
      let names: string[];
      try {
        names = readdirSync(cur.abs).sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }
      for (const name of names) {
        const abs = join(cur.abs, name);
        const rel = cur.rel ? `${cur.rel}/${name}` : name;
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        const isDir = st.isDirectory();
        if (this.skip(rel, name, isDir)) continue;
        yield { rel, isDir, size: isDir ? 0 : st.size, depth: cur.depth + 1 };
        if (isDir && cur.depth + 1 < maxDepth) queue.push({ abs, rel, depth: cur.depth + 1 });
      }
    }
  }

  /** 目录结构，给模型看：子目录带 /，文件带大小 */
  list(dir = '', depth = 2, limit = 400): string {
    const lines: string[] = [];
    let more = 0;
    for (const e of this.walk(dir, Math.min(Math.max(depth, 1), 6))) {
      if (lines.length >= limit) { more++; continue; }
      lines.push(e.isDir ? `${e.rel}/` : `${e.rel}  (${size(e.size)})`);
    }
    if (!lines.length) return `${dir || '.'} 是空的（或者里面的内容都被忽略了）`;
    return lines.join('\n') + (more ? `\n…还有 ${more} 项没列出，可以指定子目录再看` : '');
  }

  /** 按通配符找文件：不带 / 的只比文件名（*.ts 会匹配所有层级），带 / 的比相对路径 */
  find(pattern: string, dir = '', limit = 200): { files: string[]; more: number } {
    const re = globToRegex(pattern.replace(/^\.\//, ''));
    const byName = !pattern.includes('/');
    const files: string[] = [];
    let more = 0;
    for (const e of this.walk(dir)) {
      if (e.isDir || !re.test(byName ? basename(e.rel) : e.rel)) continue;
      if (files.length < limit) files.push(e.rel);
      else more++;
    }
    return { files, more };
  }

  /** 在文本文件里搜正则（无效的正则按普通文字搜），返回「路径:行号: 内容」 */
  grep(pattern: string, opts: { path?: string; glob?: string; ignoreCase?: boolean; limit?: number } = {}): { hits: string[]; files: number; more: boolean } {
    let re: RegExp;
    try {
      re = new RegExp(pattern, opts.ignoreCase ? 'i' : '');
    } catch {
      re = new RegExp(escapeRe(pattern), opts.ignoreCase ? 'i' : '');
    }
    const limit = opts.limit ?? 100;
    const globRe = opts.glob ? globToRegex(opts.glob) : null;
    const globByName = !!opts.glob && !opts.glob.includes('/');
    const target = this.resolve(opts.path ?? '', true);
    const candidates: string[] = existsSync(target.abs) && statSync(target.abs).isFile()
      ? [target.rel]
      : [...this.walk(opts.path ?? '')].filter((e) => !e.isDir && e.size <= MAX_FILE_BYTES).map((e) => e.rel);
    const hits: string[] = [];
    const files = new Set<string>();
    for (const rel of candidates) {
      if (globRe && !globRe.test(globByName ? basename(rel) : rel)) continue;
      const abs = join(this.root, rel);
      try {
        if (isBinary(abs)) continue;
        const lines = toLf(readFileSync(abs, 'utf-8')).split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          if (hits.length >= limit) return { hits, files: files.size, more: true };
          files.add(rel);
          const line = lines[i].length > 300 ? `${lines[i].slice(0, 300)}…` : lines[i];
          hits.push(`${rel}:${i + 1}: ${line}`);
        }
      } catch {
        // 读不了的文件跳过
      }
    }
    return { hits, files: files.size, more: false };
  }

  /** 读文本文件；不存在返回 null。crlf 记下原来的换行，写回时保持 */
  read(path: string): { rel: string; abs: string; raw: string; text: string; crlf: boolean } | null {
    const { abs, rel } = this.resolve(path);
    if (!existsSync(abs)) return null;
    const st = statSync(abs);
    if (st.isDirectory()) throw new WorkspaceError(`${rel} 是文件夹，用 list_files 看里面有什么`);
    if (st.size > MAX_FILE_BYTES) throw new WorkspaceError(`${rel} 太大了（${size(st.size)}），超过 ${size(MAX_FILE_BYTES)} 的文件不读也不改`);
    if (isBinary(abs)) throw new WorkspaceError(`${rel} 不是文本文件`);
    const raw = readFileSync(abs, 'utf-8');
    return { rel, abs, raw, text: toLf(raw), crlf: raw.includes('\r\n') };
  }

  /** 写文件，需要时建好上层目录 */
  writeRaw(abs: string, raw: string) {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, raw);
  }
}

export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 项目说明：AGENTS.md（Codex 等工具通用的约定），没有就看 CLAUDE.md */
export function projectInstructions(ws: Workspace, limit = 8_000): { file: string; text: string } | null {
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const abs = join(ws.root, file);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const text = toLf(readFileSync(abs, 'utf-8')).trim();
    if (!text) continue;
    return { file, text: text.length > limit ? `${text.slice(0, limit)}\n…（后面还有，需要时用 read_file 读 ${file}）` : text };
  }
  return null;
}
