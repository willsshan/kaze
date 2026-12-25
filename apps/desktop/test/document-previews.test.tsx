import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DisplayMessage } from '@kaze/core';
import { createWord } from '../../../packages/core/src/workspace/word.ts';
import { documentHistory, resolveDocument } from '../src/renderer/src/document-previews.ts';
import { ChatMarkdown, DocumentScope } from '../src/renderer/src/markdown.tsx';

const folder = 'C:\\Users\\hanjiangtao\\Desktop';
const names = ['服务器部署审批流程.docx', '服务器部署审批流程（邮件版）.docx'];
const answer = '文件在**你的电脑桌面**上（' + folder + '），一共两份，内容完全一样：\n\n'
  + names.map(name => '- **' + name + '**').join('\n') + '\n\n你在电脑桌面空白处右键选“排序方式 → 修改日期”。';
const secondAnswer = '文件在**桌面**上（文件夹位置：' + folder + '），一共两个文件，内容一样：\n\n'
  + names.map(name => '- ' + name).join('\n')
  + '\n\n如果桌面图标太多找不到，按 `Win + E` 打开文件资源管理器，在地址栏粘贴 `' + folder + '` 回车就能看到。'
  + '\n\n要我直接帮你打开这个文件夹并选中文件吗？你说一声我就打开。';
const file = { kind: 'file' as const, id: 'w', path: folder + '\\' + names[0], isNew: true, added: 1, removed: 0, changeId: 1 };
const generated: DisplayMessage = { role: 'assistant', text: '已写入。', activity: [file] };
const followUp: DisplayMessage = { role: 'assistant', text: '**' + names[0] + '**' };

function preview(text: string, history: DisplayMessage[] = [], streaming = false) {
  const open = vi.fn();
  const documents = documentHistory(history, new Map()).at(-1);
  const html = renderToStaticMarkup(<DocumentScope.Provider value={{ documents, onPreviewFile: open, onPreviewOffice: open }}>
    <ChatMarkdown onOpenFile={open} streaming={streaming}>{text}</ChatMarkdown>
  </DocumentScope.Provider>);
  expect(open).not.toHaveBeenCalled();
  return html;
}

describe('回复中分开写的目录和文件名', () => {
  it('连续两次追问文件位置，带标签的目录和之后粘贴的同一路径都对应两份预览', () => {
    const turns: DisplayMessage[] = [];
    for (const text of [answer, secondAnswer]) {
      turns.push({ role: 'user', text: '文件在哪' }, { role: 'assistant', text });
      const html = preview(text, turns);
      expect(html.match(/class="md-file-link"/g) ?? []).toHaveLength(2);
      for (const name of names) expect(html).toContain('title="预览 C:/Users/hanjiangtao/Desktop/' + name + '"');
    }
  });

  it('只给一次带标签的目录时，右括号不能成为路径的一部分', () => {
    const html = preview(secondAnswer.split('如果桌面')[0]);
    expect(html).toContain('title="预览 C:/Users/hanjiangtao/Desktop/' + names[0] + '"');
  });

  it('正文、加粗和行内代码重复同一目录时按 Windows 路径去重，保留目录内部的括号', () => {
    const path = 'D:\\资料 (2026)\\审批（存档）';
    const normalized = path.replaceAll('\\', '/');
    for (const field of ['（文件夹位置：' + path + '）', '(Folder: ' + path + ')', '【目录：“' + path + '”】',
      '**' + path + '**', '`' + path + '`']) {
      for (const label of [names[1], '**' + names[1] + '**', '`' + names[1] + '`']) {
        const html = preview(field + '\n\n- ' + label + '\n\n`' + normalized.toLowerCase() + '/`');
        expect(html, field).toContain('title="预览 ' + normalized + '/' + names[1] + '"');
        expect(html.match(/class="md-file-link"/g)).toHaveLength(1);
      }
    }
  });

  it('多个不同的目录不能合并或默认选第一个，代码块、网址里的路径不参与选择', () => {
    for (const field of ['（原件：D:\\A）和（副本：D:\\B）', '（位置：D:\\A）\n\n`D:\\B`', 'D:\\A 或 D:\\B',
      '（目录：/Users/a/Foo）和（目录：/Users/a/foo）']) {
      expect(preview(field + '\n\n- ' + names[0]), field).not.toContain('md-file-link');
    }
    const html = preview('（位置：D:\\A）\n\n- ' + names[0] + '\n\n~~~\nD:\\B\n~~~\n\nhttps://example.org/Users/another');
    expect(html).toContain('title="预览 D:/A/' + names[0] + '"');
  });

  it('旧对话没有写入记录时，两份 Word 文件名各自提供一次预览', () => {
    const html = preview(answer);
    expect(html.match(/class="md-file-link"/g)).toHaveLength(2);
    for (const name of names) {
      expect(html).toContain('title="预览 C:/Users/hanjiangtao/Desktop/' + name + '">' + name);
    }
    expect(preview(answer, [generated]).match(/class="md-file-link"/g)).toHaveLength(2);
    expect(preview(answer, [], true)).not.toContain('md-file-link');
  });

  it('目录和文件名允许空格、反引号和列表，路径角色不能由链接和代码示例提供', () => {
    const example = '`D:\\My Files`\n\n- `申请 表.docx`\n- 正文.pdf';
    expect(preview(example)).toContain('title="预览 D:/My Files/申请 表.docx"');
    expect(preview(example)).toContain('title="预览 D:/My Files/正文.pdf"');
    expect(preview('文件夹（D:\\My Files (2)\\Desktop）\n\n- **审批.docx**')).toContain('title="预览 D:/My Files (2)/Desktop/审批.docx"');
    for (const dir of ['桌面', '（D:\\A）和（D:\\B）', 'D:\\..\\B', '\\\\server\\share', 'https://example.org/Users/test',
      '[D:\\A](https://example.org)', '~~~\nD:\\A\n~~~', '`cd D:\\A`']) {
      expect(preview(dir + '\n\n- **申请.docx**'), dir).not.toContain('md-file-link');
    }
    for (const bad of ['../a.docx', '%2E%2E%2Fa.docx', '.secret.docx', 'foo/申请.docx', '申请\u202e.docx', '[申请.docx](https://example.org)', '~~~\n申请.docx\n~~~']) {
      expect(preview(folder + '\n\n' + bad), bad).not.toContain('md-file-link');
    }
    expect(preview('`申请.docx`')).toContain('<code>申请.docx</code>');
  });
});

describe('会话内文档关联', () => {
  it('追问和重开会话都能用文件名引用早先写入的文件，不跨会话或引用未来改动', () => {
    const turns = [followUp, generated, { role: 'user', text: '文件在哪' }, followUp] satisfies DisplayMessage[];
    const history = documentHistory(JSON.parse(JSON.stringify(turns)), new Map());
    expect(resolveDocument(history[0], names[0])).toBeUndefined();
    expect(resolveDocument(history[3], names[0])).toBe(file.path);
    expect(preview(followUp.text, turns)).toContain('title="预览 ' + file.path + '"');
    expect(preview(followUp.text)).not.toContain('md-file-link');
  });

  it('同名的多个文件需要明确目录，删除、撤销和远端记录不能作为本机预览依据', () => {
    const other = { ...file, path: 'D:/其他/' + names[0], changeId: 2, id: 'other' };
    const turns: DisplayMessage[] = [generated, { ...generated, activity: [other] }, { ...generated, activity: [
      { kind: 'patch', id: 'del', files: [{ path: other.path, action: 'delete', added: 0, removed: 1, changeId: 3 }] },
    ] }, { ...generated, activity: [{ ...file, isDeleted: true, changeId: 4 }] }];
    const history = documentHistory(turns, new Map());
    expect(resolveDocument(history[1], names[0])).toBeUndefined();
    expect(resolveDocument(history[1], names[0], 'd:/其他')).toBe(other.path);
    expect(resolveDocument(history[2], names[0])).toBe(file.path);
    expect(resolveDocument(history[2], names[0], 'D:/其他')).toBeUndefined();
    expect(resolveDocument(history[2], names[0], 'D:/新目录')).toBe('D:/新目录/' + names[0]);
    expect(resolveDocument(history[3], names[0], folder)).toBeUndefined();
    expect(resolveDocument(documentHistory([generated], new Map([[1, { reverted: true }]]))[0], names[0])).toBeUndefined();
    expect(preview(followUp.text, [{ ...generated, activity: [{ ...file, server: 'remote' }] }])).not.toContain('md-file-link');
  });

  it('对话附件沿用原件预览，正文不包含文件数据', () => {
    const word = createWord('doc', '服务器部署审批流程', '审批正文');
    const turns = [{ ...generated, activity: [word] }, followUp];
    expect(resolveDocument(documentHistory(turns, new Map())[1], names[0])).toBe(word);
    const html = preview(followUp.text, turns);
    expect(html).toContain('title="预览 ' + names[0] + '"');
    expect(html).not.toContain(word.base64);
  });
});
