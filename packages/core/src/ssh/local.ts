// 连着服务器的对话里，用户电脑上哪些位置 Kaze 能碰：用户用「+」选过、拖进输入框，或者在消息里写出了路径的。
// 只认用户自己的话，服务器上的输出、文件内容里写的路径不算。
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';

/** 路径里会出现的字符：前后挨着它们，说明是另一个更长的路径的一部分 */
const PATH_CHAR = /[\w.~/-]/;
const NAME_CHAR = /[\w-]/;

/**
 * 用户的话里有没有写出这个位置：完整路径，或者主目录下的 ~/… 写法。
 * 前后不能挨着路径里的字符（中文、标点、空格、引号都算分隔）；主目录、根目录这种太宽的不算。
 * 终端里拖出来的路径空格前面带反斜杠，也认得。Windows 上 \ 和 / 两种写法都认。
 */
export function mentionsPath(texts: Iterable<string>, abs: string, home: string): boolean {
  const slash = (p: string) => p.replace(/\\/g, '/');
  const clean = slash(abs).replace(/\/+$/, '');
  const h = slash(home).replace(/\/+$/, '');
  if (clean.split('/').filter(Boolean).length < 2 || clean === h) return false;
  const forms = [clean];
  if (clean.startsWith(`${h}/`)) forms.push(`~${clean.slice(h.length)}`);
  for (const raw of texts) {
    const t = slash(raw.replace(/\\ /g, ' '));
    for (const f of forms) {
      for (let i = t.indexOf(f); i >= 0; i = t.indexOf(f, i + 1)) {
        const before = t[i - 1];
        const after = t[i + f.length];
        if (before && PATH_CHAR.test(before)) continue;
        // 后面跟着句号再结束（「…/a.sql。」「…/a.sql.」）也算
        if (after && NAME_CHAR.test(after)) continue;
        if (after === '.' && NAME_CHAR.test(t[i + f.length + 1] ?? '')) continue;
        return true;
      }
    }
  }
  return false;
}

/** 文件夹里已经有这个名字就像浏览器下载那样加 (1)、(2)… */
export function uniqueName(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name;
  const ext = extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  for (let i = 1; ; i++) {
    const next = `${stem} (${i})${ext && ext !== name ? ext : ''}`;
    if (!existsSync(join(dir, next))) return next;
  }
}
