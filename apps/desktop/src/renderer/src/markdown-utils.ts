import type { Link, Root, Text } from 'mdast';
import { SKIP, visit } from 'unist-util-visit';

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

/** 助手常把草稿路径写成行内代码或纯文本。只在支持预览的视图生成链接。 */
export function remarkInboxLinks() {
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === 'link' || node.type === 'linkReference') return SKIP;
      if (!parent || index == null || (node.type !== 'inlineCode' && node.type !== 'text')) return;
      const value = node.value;
      const pattern = node.type === 'inlineCode'
        ? /^(?:\.\/)?Kaze[\\/]Inbox[\\/][^\r\n<>:*?"|]+\.md$/gi
        : /(?<![\w./\\-])(?:\.\/)?Kaze[\\/]Inbox[\\/][^\s<>:*?"|，。；、]+?\.md(?![\w/\\]|\.\w)/gi;
      const parts: (Link | Text)[] = [];
      let start = 0;
      for (const match of value.matchAll(pattern)) {
        const path = match[0].replaceAll('\\', '/').replace(/^\.\//, '');
        if (path.split('/').some((part) => !part || part.startsWith('.'))) continue;
        if (match.index > start) parts.push({ type: 'text', value: value.slice(start, match.index) });
        parts.push({ type: 'link', url: path.replaceAll('%', '%25'), children: [{ type: 'text', value: match[0] }] });
        start = match.index + match[0].length;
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
