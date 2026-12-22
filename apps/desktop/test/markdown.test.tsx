import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatMarkdown } from '../src/renderer/src/markdown.tsx';
import { fenceFilename, localMarkdownPath, safeMarkdownUrl, scopeDiagram, tableTsv } from '../src/renderer/src/markdown-utils.ts';
import { highlightCode } from '../src/renderer/src/markdown-highlight.ts';

const render = (text: string) => renderToStaticMarkup(<ChatMarkdown>{text}</ChatMarkdown>);

describe('Markdown 阅读组件', () => {
  it('区分代码围栏和行内代码，只展示模型明确给出的文件名', () => {
    const html = render('行内 `const x = 1`\n\n```typescript title="src/app.ts"\nconst x = 1;\n```');
    expect(html).toContain('<code>const x = 1</code>');
    expect(html).toContain('md-code-card');
    expect(html).toContain('src/app.ts');
    expect(html).toContain('复制代码');
    expect(html).toContain('md-window-dots');
    expect(fenceFilename('这里是代码')).toBeUndefined();
    expect(fenceFilename('filename="目录/带 空格.ts"')).toBe('目录/带 空格.ts');
  });

  it('保留表格对齐、任务列表、嵌套列表和提示卡正文', () => {
    const html = render('| 名字 | 数量 |\n| :--- | ---: |\n| Kaze | 12 |\n\n- [x] 已完成\n  - 子项\n\n> [!WARNING]\n> **保留备份**\n>\n> 再次核对。');
    expect(html).toContain('md-table-scroll');
    expect(html).toContain('text-align:right');
    expect(html).toContain('checked=""');
    expect(html).toContain('md-alert-warning');
    expect(html).toContain('data-label="注意"');
    expect(html).toContain('<strong>保留备份</strong>');
    expect(html).toContain('再次核对。');
    expect(html).not.toContain('[!WARNING]');
  });

  it('渲染行内和块级公式，禁止公式里的可执行链接', () => {
    const html = render('质量 $E=mc^2$\n\n$$\n\\frac{a}{b}\n$$\n\n$\\href{javascript:alert(1)}{x}$');
    expect(html).toContain('katex-mathml');
    expect(html).toContain('katex-display');
    expect(html).not.toContain('href="javascript:');
  });

  it('不执行原始 HTML 或危险链接，本地文件保持为预览操作', () => {
    const html = render('<script>alert(1)</script>\n\n[坏链接](javascript:alert%281%29)\n\n[文件](file:///tmp/a.ts)');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
    expect(localMarkdownPath('file:///tmp/a%20b.ts')).toBe('file:///tmp/a b.ts');
    expect(localMarkdownPath('C:\\目录\\a.ts:12')).toBe('C:\\目录\\a.ts:12');
    expect(localMarkdownPath('https://example.com')).toBeNull();
    for (const url of ['javascript:alert(1)', 'vbscript:x', 'data:text/html,a', '//example.com/a']) expect(safeMarkdownUrl(url)).toBe('');
    expect(safeMarkdownUrl('data:image/svg+xml;base64,PHN2Zz4=', true)).toBe('');
    expect(safeMarkdownUrl('data:image/png;base64,AAAA', true)).toContain('data:image/png');
  });

  it('外部图片先显示加载入口，错误地址仍保留替代文字', () => {
    const html = render('![参考图](https://example.com/image.png)\n\n![缺失图](javascript:x)');
    expect(html).toContain('加载图片');
    expect(html).toContain('参考图');
    expect(html).not.toContain('<img');
    expect(html).toContain('缺失图');
  });

  it('高亮内容转义 HTML，未知语言与过长代码回退为纯文本', () => {
    expect(highlightCode('const html = "<img onerror=x>";', 'typescript')).toContain('&lt;img');
    expect(highlightCode('select * from users', 'sql')).toContain('hljs-keyword');
    expect(highlightCode('<script>x</script>', 'unknown-language')).toBeNull();
    expect(highlightCode('x'.repeat(80_001), 'typescript')).toBeNull();
  });

  it('放大图表使用独立 SVG 标识，箭头、滤镜和样式引用保持匹配', () => {
    const svg = '<svg id="graph"><style>#graph .node{filter:url(#shadow-small)} #graph:hover{fill:red}</style><g id="shadow"/><g id="shadow-small"/><path marker-end="url(#shadow)" data-id="shadow"/></svg>';
    const scoped = scopeDiagram(svg, 'modal');
    expect(scoped).toContain('id="modal-graph"');
    expect(scoped).toContain('#modal-graph:hover');
    expect(scoped).toContain('url(#modal-shadow-small)');
    expect(scoped).toContain('marker-end="url(#modal-shadow)"');
    expect(scoped).toContain('data-id="shadow"');
    expect(scoped).not.toContain('url(#shadow');
  });

  it('表格复制成制表符分列，单元格中的换行不产生额外数据行', () => {
    const table = { rows: [{ cells: [{ textContent: ' 名字 ' }, { textContent: '数量' }] }, { cells: [{ textContent: 'Kaze\nAgent' }, { textContent: '12' }] }] } as unknown as HTMLTableElement;
    expect(tableTsv(table)).toBe('名字\t数量\nKaze Agent\t12');
  });
});

describe('收件箱草稿预览', () => {
  const path = 'Kaze/Inbox/后端开发规范-代码库总结-20261215.md';
  const preview = (text: string) => renderToStaticMarkup(<ChatMarkdown onOpenFile={() => {}}>{text}</ChatMarkdown>);

  it('反引号、纯文本和带空格的 Windows 路径可点击，句号留在链接外', () => {
    expect(preview('初稿已写好：`' + path + '`。')).toContain('title="预览 ' + path + '">' + path + '</button>。');
    expect(preview('初稿已写好：' + path + '。')).toContain(path + '</button>。');
    expect(preview('`Kaze\\Inbox\\文档 1.md`')).toContain('title="预览 Kaze/Inbox/文档 1.md"');
    expect(preview(path + '、' + path).match(/md-file-link/g)).toHaveLength(2);
  });

  it('跳过代码块、已有链接、路径穿越和不支持预览的视图', () => {
    expect(preview('```\n' + path + '\n```')).not.toContain('md-file-link');
    expect(preview('[' + path + '](https://example.org)')).not.toContain('md-file-link');
    expect(preview('`Kaze/Inbox/../secret.md`')).not.toContain('md-file-link');
    expect(render('`' + path + '`')).toContain('<code>' + path + '</code>');
  });
});

describe('本机文档预览', () => {
  const preview = (text: string) => renderToStaticMarkup(<ChatMarkdown onOpenFile={() => {}}>{text}</ChatMarkdown>);
  it('旧回复里的行内代码和单独一行的 Windows 绝对路径可点击', () => {
    const md = 'D:\\Download\\未命名 2.md';
    const doc = 'C:\\Users\\test\\Documents\\关于进一步加强全员安全意识的通知.docx';
    for (const path of [md, doc]) {
      const html = preview('已排版：\x60' + path + '\x60。\n\n保存到：\n\n' + path);
      expect(html.match(/class="md-file-link"/g)).toHaveLength(2);
      expect(html).toContain('title="预览 ' + path.replaceAll('\\', '/') + '"');
      expect(html).toContain(path + '</button>。');
    }
  });
  it('不把远程链接、相对穿越路径或命令示例变为本机按钮', () => {
    for (const s of ['https://example.org/Users/a/test.md', '\x60D:\\a\\..\\test.docx\x60', '\x60cat D:\\a\\test.md\x60',
      '~~~\nC:\\Docs\\file.pdf\n~~~', '[C:\\Docs\\file.pdf](https://example.org)', '\\\\server\\share\\a.md'])
      expect(preview(s)).not.toContain('md-file-link');
  });
});
