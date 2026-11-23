// 工作文件夹：对话绑定一个文件夹后，Kaze 可以在里面浏览、搜索、读写文件。
// 所有路径都限制在这个文件夹里（包括通过链接跳出去的）；浏览和搜索跳过依赖、版本库和 .gitignore 里的内容。
// 没有绑定文件夹的对话用「整台电脑」模式：从主目录开始，哪里都能看，但存密码、密钥、浏览器数据的地方不碰。
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export class WorkspaceError extends Error {}

/** 浏览和搜索时总是跳过的目录：版本库、依赖、各种缓存 */
export const SKIP_DIRS = new Set([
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
type ScopedRules = { base: string; rules: Rule[] };

/** .gitignore 的常用写法：名字、通配符、/开头锚定、/结尾只管目录、! 取反 */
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

function ignoredScoped(chain: ScopedRules[], abs: string, isDir: boolean): boolean {
  let out = false;
  for (const scope of chain) {
    const rel = relative(scope.base, abs).split(sep).join('/');
    if (!rel || up(rel)) continue;
    for (const r of scope.rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(r.anchored ? rel : basename(rel))) out = !r.negate;
    }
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

export type Entry = { abs: string; rel: string; isDir: boolean; size: number };

export type WorkspaceOptions = {
  /** 没有绑定文件夹的对话：以主目录为起点，电脑上哪里都能看（deny 里的除外），路径显示成 ~/… */
  computer?: boolean;
  /** 不许碰的位置（绝对路径）：存密码、密钥、浏览器数据的目录，Kaze 自己的数据目录 */
  deny?: string[];
};

/** 整台电脑模式下，从主目录往下找时不进的目录（明确指定了还是能看） */
const HOME_SKIP = new Set(['Library', 'AppData', 'Applications', 'OneDrive - Personal']);
/** 看起来是文件夹、其实是一个整体的「包」：照片图库、应用程序等，不往里面钻 */
const PACKAGE_DIR = /\.(photoslibrary|musiclibrary|tvlibrary|app|bundle|framework|xcarchive|imovielibrary)$/i;
/** 整台电脑模式下一次浏览或搜索最多看多少项、多久，超过就停下，只给已经看到的结果 */
const COMPUTER_VISIT_LIMIT = 60_000;
const COMPUTER_TIME_LIMIT = 8_000;
/** macOS 和 Windows 的文件名不分大小写 */
const FOLD = process.platform === 'win32' || process.platform === 'darwin';

/** 存密码、密钥、登录信息、浏览器数据的地方：读写都不行，命令里提到了也要先问 */
export function sensitivePaths(home: string, extra: string[] = []): string[] {
  const rel = [
    '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.netrc', '.git-credentials', '.npmrc', '.pypirc', '.config/gh', '.config/gcloud',
    'Library/Keychains', 'Library/Cookies', 'Library/Messages', 'Library/Mail', 'Library/Safari', 'Library/Application Support/com.apple.TCC',
    'Library/Application Support/Google/Chrome', 'Library/Application Support/Microsoft Edge', 'Library/Application Support/Firefox', 'Library/Application Support/BraveSoftware',
    'AppData/Roaming/Microsoft/Credentials', 'AppData/Local/Microsoft/Credentials', 'AppData/Roaming/Microsoft/Protect',
    'AppData/Local/Google/Chrome/User Data', 'AppData/Local/Microsoft/Edge/User Data', 'AppData/Roaming/Mozilla', 'AppData/Local/BraveSoftware',
  ];
  return [...rel.map((r) => join(home, ...r.split('/'))), ...extra];
}

export class Workspace {
  readonly root: string;
  readonly name: string;
  readonly computer: boolean;
  /** 上一次浏览或搜索因为范围太大提前停了 */
  partial = false;
  private readonly deny: string[];
  private readonly dirRules = new Map<string, Rule[]>();

  constructor(root: string, opts: WorkspaceOptions = {}) {
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new WorkspaceError(`文件夹不存在：${root}`);
    this.root = realpathSync(root);
    this.computer = !!opts.computer;
    this.name = this.computer ? '你的电脑' : basename(this.root) || this.root;
    this.deny = (opts.deny ?? []).map((p) => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    });
  }

  private inside(real: string, base = this.root) {
    const [a, b] = WIN ? [real.toLowerCase(), base.toLowerCase()] : [real, base];
    return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
  }

  private denied(abs: string): boolean {
    const a = FOLD ? abs.toLowerCase() : abs;
    return this.deny.some((d) => {
      const b = FOLD ? d.toLowerCase() : d;
      return a === b || a.startsWith(b + sep);
    });
  }

  /** 给模型和界面看的路径：文件夹模式是相对路径；整台电脑模式下主目录里的写成 ~/…（Windows 用完整路径） */
  show(abs: string): string {
    const rel = relative(this.root, abs);
    if (!this.computer) return rel.split(sep).join('/');
    if (WIN || up(rel) || !this.inside(abs)) return abs;
    return rel ? `~/${rel.split(sep).join('/')}` : '~';
  }

  /**
   * 路径 → 绝对路径和显示用的路径。文件夹模式：相对路径（或文件夹里的绝对路径），出了文件夹就报错；
   * 整台电脑模式：绝对路径、~/… 或相对主目录的路径都行。两种模式都不许碰 deny 里的位置。
   */
  resolve(path: string, allowRoot = false): { abs: string; rel: string } {
    const cleaned = (path ?? '').trim();
    const expanded = this.computer && /^~(?=$|[\\/])/.test(cleaned) ? this.root + cleaned.slice(1) : cleaned;
    const given = isAbsolute(expanded) ? resolve(expanded) : resolve(this.root, expanded || '.');
    if (!this.computer && up(relative(this.root, given)) && !isAbsolute(cleaned)) throw new WorkspaceError(`不能访问工作文件夹以外的路径：${path}`);
    // 已经存在的部分换成真实路径（链接展开），再看在不在文件夹里：既挡住指向外面的链接，也认得同一个文件夹的别名路径
    let probe = given;
    while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
    const abs = join(realpathSync(probe), relative(probe, given));
    if (this.denied(abs) || this.denied(given)) throw new WorkspaceError(`${path} 存放着密码、密钥或浏览器数据，Kaze 不能访问`);
    if (!this.computer) {
      const rel = relative(this.root, abs);
      if (up(rel) || !this.inside(abs)) {
        const viaLink = !up(relative(this.root, given));
        throw new WorkspaceError(viaLink ? `路径通过链接指向了工作文件夹以外：${path}` : `不能访问工作文件夹以外的路径：${path}`);
      }
    }
    const isRoot = WIN ? abs.toLowerCase() === this.root.toLowerCase() : abs === this.root;
    if (isRoot && !allowRoot) throw new WorkspaceError('路径不能为空');
    return { abs, rel: this.show(abs) };
  }

  /** 读取单个目录下的 .gitignore（按目录缓存） */
  private rulesAt(dirAbs: string): Rule[] {
    if (this.computer) return [];
    const hit = this.dirRules.get(dirAbs);
    if (hit) return hit;
    const file = join(dirAbs, '.gitignore');
    let parsed: Rule[] = [];
    try {
      if (existsSync(file)) parsed = parseGitignore(readFileSync(file, 'utf-8'));
    } catch {
      parsed = [];
    }
    this.dirRules.set(dirAbs, parsed);
    return parsed;
  }

  private async rulesAtAsync(dirAbs: string): Promise<Rule[]> {
    if (this.computer) return [];
    const hit = this.dirRules.get(dirAbs);
    if (hit) return hit;
    const file = join(dirAbs, '.gitignore');
    let parsed: Rule[] = [];
    try {
      parsed = parseGitignore(await readFile(file, 'utf-8'));
    } catch {
      parsed = [];
    }
    this.dirRules.set(dirAbs, parsed);
    return parsed;
  }

  /** 收集从根目录到 startAbs 沿途所有层级的 .gitignore 规则 */
  private initialRuleChain(startAbs: string): ScopedRules[] {
    if (this.computer) return [];
    const rel = relative(this.root, startAbs);
    const segs = rel && !up(rel) ? rel.split(sep).filter(Boolean) : [];
    const chain: ScopedRules[] = [];
    let cur = this.root;
    const rootRules = this.rulesAt(cur);
    if (rootRules.length) chain.push({ base: cur, rules: rootRules });
    for (const seg of segs) {
      cur = join(cur, seg);
      const r = this.rulesAt(cur);
      if (r.length) chain.push({ base: cur, rules: r });
    }
    return chain;
  }

  private async initialRuleChainAsync(startAbs: string): Promise<ScopedRules[]> {
    if (this.computer) return [];
    const rel = relative(this.root, startAbs);
    const segs = rel && !up(rel) ? rel.split(sep).filter(Boolean) : [];
    const chain: ScopedRules[] = [];
    let cur = this.root;
    const rootRules = await this.rulesAtAsync(cur);
    if (rootRules.length) chain.push({ base: cur, rules: rootRules });
    for (const seg of segs) {
      cur = join(cur, seg);
      const r = await this.rulesAtAsync(cur);
      if (r.length) chain.push({ base: cur, rules: r });
    }
    return chain;
  }

  private skip(abs: string, name: string, isDir: boolean, parent: string, chain: ScopedRules[]) {
    if (name === '.DS_Store' || (isDir && SKIP_DIRS.has(name))) return true;
    if (this.denied(abs)) return true;
    if (this.computer) {
      // 主目录下的隐藏项、系统和应用的数据目录、照片图库这类「包」都不进
      return name.startsWith('.') || (isDir && (PACKAGE_DIR.test(name) || (parent === this.root && HOME_SKIP.has(name))));
    }
    return ignoredScoped(chain, abs, isDir);
  }

  /** 从某个目录往下按层遍历，支持多层级 .gitignore，跳过不看的目录；不跟随链接进入别的目录。 */
  *walk(dir = '', maxDepth = Infinity): Generator<Entry & { depth: number }> {
    const start = this.resolve(dir, true);
    if (!existsSync(start.abs) || !statSync(start.abs).isDirectory()) throw new WorkspaceError(`没有这个文件夹：${dir || '.'}`);
    this.partial = false;
    const deadline = Date.now() + COMPUTER_TIME_LIMIT;
    let visited = 0;
    const queue: { abs: string; depth: number; chain: ScopedRules[] }[] = [
      { abs: start.abs, depth: 0, chain: this.initialRuleChain(start.abs) },
    ];
    while (queue.length) {
      const cur = queue.shift()!;
      let names: string[];
      try {
        names = readdirSync(cur.abs).sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }
      for (const name of names) {
        if (this.computer && (++visited > COMPUTER_VISIT_LIMIT || (visited % 500 === 0 && Date.now() > deadline))) {
          this.partial = true;
          return;
        }
        const abs = join(cur.abs, name);
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        const isDir = st.isDirectory();
        if (this.skip(abs, name, isDir, cur.abs, cur.chain)) continue;
        yield { abs, rel: this.show(abs), isDir, size: isDir ? 0 : st.size, depth: cur.depth + 1 };
        if (isDir && cur.depth + 1 < maxDepth) {
          const subRules = this.rulesAt(abs);
          const nextChain = subRules.length ? [...cur.chain, { base: abs, rules: subRules }] : cur.chain;
          queue.push({ abs, depth: cur.depth + 1, chain: nextChain });
        }
      }
    }
  }

  /** 异步非阻塞按层遍历（支持多层级 .gitignore），供高速搜索与找文件使用 */
  async *walkAsync(dir = '', maxDepth = Infinity): AsyncGenerator<Entry & { depth: number }> {
    const start = this.resolve(dir, true);
    if (!existsSync(start.abs) || !statSync(start.abs).isDirectory()) throw new WorkspaceError(`没有这个文件夹：${dir || '.'}`);
    this.partial = false;
    const deadline = Date.now() + COMPUTER_TIME_LIMIT;
    let visited = 0;
    const queue: { abs: string; depth: number; chain: ScopedRules[] }[] = [
      { abs: start.abs, depth: 0, chain: await this.initialRuleChainAsync(start.abs) },
    ];
    while (queue.length) {
      const cur = queue.shift()!;
      let names: string[];
      try {
        names = (await readdir(cur.abs)).sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }
      for (const name of names) {
        if (this.computer && (++visited > COMPUTER_VISIT_LIMIT || (visited % 500 === 0 && Date.now() > deadline))) {
          this.partial = true;
          return;
        }
        const abs = join(cur.abs, name);
        let st;
        try {
          st = await lstat(abs);
        } catch {
          continue;
        }
        const isDir = st.isDirectory();
        if (this.skip(abs, name, isDir, cur.abs, cur.chain)) continue;
        yield { abs, rel: this.show(abs), isDir, size: isDir ? 0 : st.size, depth: cur.depth + 1 };
        if (isDir && cur.depth + 1 < maxDepth) {
          const subRules = await this.rulesAtAsync(abs);
          const nextChain = subRules.length ? [...cur.chain, { base: abs, rules: subRules }] : cur.chain;
          queue.push({ abs, depth: cur.depth + 1, chain: nextChain });
        }
      }
    }
  }

  /** 范围太大、只看了一部分时附在结果后面的提醒 */
  private partialNote(): string {
    return this.partial ? '\n…范围太大，只看了一部分。指定一个更具体的目录（比如 ~/Documents、~/Desktop、~/Downloads）再试' : '';
  }

  /** 目录结构，给模型看：子目录带 /，文件带大小 */
  list(dir = '', depth = 2, limit = 400): string {
    const lines: string[] = [];
    let more = 0;
    for (const e of this.walk(dir, Math.min(Math.max(depth, 1), 6))) {
      if (lines.length >= limit) { more++; continue; }
      lines.push(e.isDir ? `${e.rel}/` : `${e.rel}  (${size(e.size)})`);
    }
    if (!lines.length) return `${dir || '.'} 是空的（或者里面的内容都被忽略了）${this.partialNote()}`;
    return lines.join('\n') + (more ? `\n…还有 ${more} 项没列出，可以指定子目录再看` : '') + this.partialNote();
  }

  /**
   * 按通配符找文件：不带 / 的只比文件名（*.ts 会匹配所有层级），带 / 的比路径
   * （文件夹模式下是相对文件夹的路径，整台电脑模式下是相对 dir 的路径）
   */
  find(pattern: string, dir = '', limit = 200): { files: string[]; more: number; partial: boolean } {
    const re = globToRegex(pattern.replace(/^\.\//, ''));
    const byName = !pattern.includes('/');
    const base = this.resolve(dir, true).abs;
    const files: string[] = [];
    let more = 0;
    for (const e of this.walk(dir)) {
      if (e.isDir) continue;
      const target = byName ? basename(e.abs) : this.computer ? relative(base, e.abs).split(sep).join('/') : e.rel;
      if (!re.test(target)) continue;
      if (files.length < limit) files.push(e.rel);
      else more++;
    }
    return { files, more, partial: this.partial };
  }

  /** 在文本文件里搜正则（无效的正则按普通文字搜），返回「路径:行号: 内容」 */
  grep(pattern: string, opts: { path?: string; glob?: string; ignoreCase?: boolean; limit?: number } = {}): { hits: string[]; files: number; more: boolean; partial: boolean } {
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
    this.partial = false;
    const candidates: { abs: string; rel: string }[] = existsSync(target.abs) && statSync(target.abs).isFile()
      ? [target]
      : [...this.walk(opts.path ?? '')].filter((e) => !e.isDir && e.size <= MAX_FILE_BYTES);
    const partial = this.partial;
    const hits: string[] = [];
    const files = new Set<string>();
    for (const { abs, rel } of candidates) {
      if (globRe && !globRe.test(globByName ? basename(abs) : this.computer ? relative(target.abs, abs).split(sep).join('/') : rel)) continue;
      try {
        if (isBinary(abs)) continue;
        const lines = toLf(readFileSync(abs, 'utf-8')).split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          if (hits.length >= limit) return { hits, files: files.size, more: true, partial };
          files.add(rel);
          const line = lines[i].length > 300 ? `${lines[i].slice(0, 300)}…` : lines[i];
          hits.push(`${rel}:${i + 1}: ${line}`);
        }
      } catch {
        // 读不了的文件跳过
      }
    }
    return { hits, files: files.size, more: false, partial };
  }

  /** 读文本文件；不存在返回 null。crlf 记下原来的换行，写回时保持 */
  read(path: string, target = this.resolve(path)): { rel: string; abs: string; raw: string; text: string; crlf: boolean } | null {
    const { abs, rel } = target;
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
