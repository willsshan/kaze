import type { Link, Root, Text } from 'mdast';
import { SKIP, visit } from 'unist-util-visit';
import { documentExtension, documentPathKey } from './document-previews.ts';

const ALERTS: Record<string, string> = { NOTE: '说明', TIP: '提示', IMPORTANT: '重要', WARNING: '注意', CAUTION: '警告' };

/** 只读取围栏里明确提供的文件名，普通说明不冒充文件路径。 */
export function fenceFilename(meta?: string | null): string | undefined {
  if (!meta) return;
  return /(?:^|\s)(?:title|filename|file)=(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(meta)?.slice(1).find(Boolean)?.slice(0, 240);
}

export function remarkPresentation() {
  return (tree: Root) => {
    visit(tree, 'code', (node) => {
      const filename = fenceFilename(node.meta);
      if (filename) node.data = { ...node.data, hProperties: { ...node.data?.hProperties, 'data-filename': filename } };
    });
    visit(tree, 'blockquote', (node) => {
      const first = node.children[0];
      if (first?.type !== 'paragraph' || first.children[0]?.type !== 'text') return;
      const text = first.children[0];
      const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s*\n|\s*$)/.exec(text.value);
      if (!match) return;
      text.value = text.value.slice(match[0].length);
      if (!text.value) first.children.shift();
      if (!first.children.length) node.children.shift();
      node.data = { ...node.data, hProperties: { className: ['md-alert', `md-alert-${match[1].toLowerCase()}`], 'data-label': ALERTS[match[1]] } };
    });
  };
}

function safeDocumentPath(path: string) {
  return !path.includes('//') && !path.split('/').some(part => part.startsWith('.'))
    && !/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]|%(?:2e|2f|5c)/i.test(path);
}

const pathPairs = new Map([['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['「', '」'], ['“', '”']]);
const pathClosers = new Set(pathPairs.values());
const fieldBreaks = '\r\n，。；、,;："';
// 英文冒号可以引出地址，但不能把路径里另一个盘符截断成目录名。
const fieldStarts = fieldBreaks + ':';

// 从路径开头向右读。外层标点结束路径，路径内部成对的括号（如“项目（终稿）”）保留。
function* directoryTokens(text: string) {
  for (const match of text.matchAll(/[a-z]:[\\/]|\/(?:Users|home|tmp|var|private)\/|~\//gi)) {
    let before = match.index - 1;
    while (before >= 0 && /[ \t\u00a0]/.test(text[before])) before--;
    if (before >= 0 && !fieldStarts.includes(text[before]) && !pathPairs.has(text[before])) continue;

    const stack: string[] = [];
    let end = match.index + match[0].length;
    for (; end < text.length && end - match.index <= 1024; end++) {
      const char = text[end];
      if (pathClosers.has(char)) {
        if (stack.at(-1) !== char) break;
        stack.pop();
      } else if (pathPairs.has(char)) {
        stack.push(pathPairs.get(char)!);
      } else if (!stack.length && fieldBreaks.includes(char)) break;
    }
    if (!stack.length && end - match.index <= 1024) yield text.slice(match.index, end).trimEnd();
  }
}

// 只接受正文里独立、明确的本机目录。行内代码必须整段是目录，不能从命令里提取。
function documentDirectory(tree: Root) {
  const dirs = new Map<string, string>();
  visit(tree, node => {
    if (node.type === 'link' || node.type === 'linkReference') return SKIP;
    if (node.type !== 'text' && node.type !== 'inlineCode') return;
    if (!node.value.includes('/') && !node.value.includes('\\')) return;
    const tokens = node.type === 'inlineCode' ? [node.value.trim()] : directoryTokens(node.value);
    for (const token of tokens) {
      const path = token.replaceAll('\\', '/').replace(/\/$/, '');
      if (!/^(?:[a-z]:\/|\/(?:Users|home|tmp|var|private)\/|~\/)[^<>:*?"|\x60]{1,1024}$/i.test(path)) continue;
      if (!safeDocumentPath(path) || path.split('/').at(-1)?.includes('.')) continue;
      const key = documentPathKey(path);
      if (!dirs.has(key)) dirs.set(key, path);
    }
  });
  return dirs.size === 1 ? dirs.values().next().value : undefined;
}

/** 已有会话里的本地文档也能按需预览。路径只绑定按钮，绝不在渲染消息时读盘。 */
export function remarkDocumentLinks() {
  return (tree: Root) => {
    const directory = documentDirectory(tree);
    visit(tree, (node, index, parent) => {
      if (node.type === 'link' || node.type === 'linkReference') return SKIP;
      if (!parent || index == null || (node.type !== 'inlineCode' && node.type !== 'text')) return;
      const value = node.value;
      // 保留原始 Markdown 子节点。没有唯一匹配时仍按原样渲染文字或行内代码。
      if (value.length <= 255 && documentExtension.test(value) && value === value.trim()
        && !/[\\/<>:*?"|\x60]/.test(value) && safeDocumentPath(value)) {
        const reference: Link = {
          type: 'link', url: '', children: [node],
          data: { hProperties: { 'data-document-name': value, 'data-document-directory': directory } },
        };
        parent.children.splice(index, 1, reference);
        return SKIP;
      }
      const inbox = node.type === 'inlineCode'
        ? /^(?:\.\/)?Kaze[\\/]Inbox[\\/][^\r\n<>:*?"|]+\.md$/gi
        : /(?<![\w./\\-])(?:\.\/)?Kaze[\\/]Inbox[\\/][^\s<>:*?"|，。；、]+?\.md(?![\w/\\]|\.\w)/gi;
      const absolute = /(?<![\w./\\:@%?=&-])(?:[a-z]:[\\/]|\/(?:Users|home|tmp|var|private)\/|~\/)[^<>\r\n:*?"|\x60，。；、]{1,1024}?\.(?:mdx?|markdown|txt|docx?|xlsx?|pptx|pdf)(?![\w/\\]|\.\w)/gi;
      const matches = [...value.matchAll(absolute), ...value.matchAll(inbox)].sort((a, b) => a.index - b.index);
      const parts: (Link | Text)[] = [];
      let start = 0;
      for (const match of matches) {
        if (match.index < start) continue;
        const raw = match[0];
        if (node.type === 'inlineCode' && raw !== value) continue;
        const path = raw.replaceAll('\\', '/').replace(/^\.\//, '');
        if (!safeDocumentPath(path)) continue;
        if (match.index > start) parts.push({ type: 'text', value: value.slice(start, match.index) });
        parts.push({ type: 'link', url: path.replaceAll('%', '%25'), children: [{ type: 'text', value: raw }] });
        start = match.index + raw.length;
      }
      if (!start) return;
      if (start < value.length) parts.push({ type: 'text', value: value.slice(start) });
      parent.children.splice(index, 1, ...parts);
      return [SKIP, index + parts.length];
    });
  };
}

export function localMarkdownPath(href: string): string | null {
  if (!href || href.startsWith('#') || href.startsWith('//')) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^file:\/\//i.test(href) && !/^[a-z]:[\\/]/i.test(href)) return null;
  try { return decodeURIComponent(href); } catch { return href; }
}

export function safeMarkdownUrl(url: string, image = false): string {
  const clean = url.trim();
  if (image) {
    if (/^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z\d+/=\s]+$/i.test(clean)) return clean;
    if (/^https?:\/\//i.test(clean)) return clean;
    return localMarkdownPath(clean) !== null ? clean : '';
  }
  if (/^(?:https?:\/\/|mailto:|tel:|#)/i.test(clean)) return clean;
  return localMarkdownPath(clean) !== null ? clean : '';
}

/** 从 DOM 提取单元格显示文本，表格里的换行不会破坏复制后的行列。 */
export function tableTsv(table: HTMLTableElement): string {
  return Array.from(table.rows, (row) => Array.from(row.cells, (cell) => (cell.textContent ?? '').replace(/[\t\r\n]+/g, ' ').trim()).join('\t')).join('\n');
}

/** 同一图表同时出现在正文与放大窗口时，SVG 标记与样式 ID 各自独立。 */
export function scopeDiagram(svg: string, prefix: string): string {
  const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  if (!ids.length) return svg;
  const mapping = new Map(ids.map((id) => [id, `${prefix}-${id}`]));
  const alternatives = ids.sort((a, b) => b.length - a.length).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return svg.replace(new RegExp(`(\\sid="|#)(${alternatives})(?=["\\s).:{\\[>]|$)`, 'g'), (_all, lead: string, id: string) => `${lead}${mapping.get(id)}`);
}
