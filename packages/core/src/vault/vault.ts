// 笔记文件夹：Kaze 读写用户文件的唯一入口。所有路径都在这里做白名单检查，
// 先解析成绝对路径、展开符号链接，再确认仍在文件夹内，防止 ../ 和符号链接绕过。
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Kaze 自己的区域：在这里写不用问用户 */
export const KAZE_AREA = 'Kaze';
export const INBOX = `${KAZE_AREA}/Inbox`;
const READABLE = /\.(md|markdown|txt)$/i;

export class VaultError extends Error {}

/** 统一成 \n 换行。Windows 上有些编辑器存的是 \r\n，Kaze 内部一律按 \n 处理，写回时再还原 */
export const toLf = (s: string) => s.replace(/\r\n?/g, '\n');

export class Vault {
  readonly root: string;

  constructor(root: string) {
    this.root = realpathSync(root);
  }

  /** 新建笔记文件夹：建好 Kaze 区域和一篇说明。已有文件夹只补缺的目录。 */
  static init(root: string): Vault {
    mkdirSync(join(root, INBOX), { recursive: true });
    return new Vault(root);
  }

  /** 把 Agent 给的相对路径解析成文件夹内的路径；越界、隐藏目录一律拒绝。 */
  resolve(path: string): { abs: string; rel: string } {
    const cleaned = path.trim().replace(/^\/+/, '');
    if (!cleaned) throw new VaultError('路径不能为空');
    const abs = isAbsolute(path) ? resolve(path) : resolve(this.root, cleaned);
    const rel = relative(this.root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new VaultError(`不能访问笔记文件夹以外的路径：${path}`);
    if (rel.split(sep).some((part) => part.startsWith('.'))) throw new VaultError(`不能访问隐藏文件或目录：${path}`);
    // 展开已存在的最深一级，确认符号链接没有指到外面
    let probe = abs;
    while (!existsSync(probe)) probe = dirname(probe);
    const real = realpathSync(probe);
    if (real !== this.root && !real.startsWith(this.root + sep)) throw new VaultError(`路径通过链接指向了笔记文件夹以外：${path}`);
    return { abs, rel: rel.split(sep).join('/') };
  }

  isKazeArea(rel: string): boolean {
    return rel === KAZE_AREA || rel.startsWith(`${KAZE_AREA}/`);
  }

  /** 读文本笔记；不存在返回 null。 */
  read(path: string): { rel: string; text: string } | null {
    const { abs, rel } = this.resolve(path);
    if (!READABLE.test(rel)) throw new VaultError('只能读 Markdown 或纯文本文件');
    if (!existsSync(abs)) return null;
    if (!statSync(abs).isFile()) throw new VaultError(`${rel} 是文件夹，不是笔记`);
    return { rel, text: toLf(readFileSync(abs, 'utf-8')) };
  }

  /** 列出一个目录下的子目录和笔记，跳过隐藏项。 */
  list(dir = ''): { dirs: string[]; notes: string[] } {
    const abs = dir ? this.resolve(dir).abs : this.root;
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new VaultError(`没有这个文件夹：${dir}`);
    const dirs: string[] = [];
    const notes: string[] = [];
    for (const name of readdirSync(abs).sort()) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      const rel = relative(this.root, join(abs, name)).split(sep).join('/');
      if (statSync(join(abs, name)).isDirectory()) dirs.push(`${rel}/`);
      else if (READABLE.test(name)) notes.push(rel);
    }
    return { dirs, notes };
  }
}
