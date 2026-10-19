import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import * as XLSX from 'xlsx';
import { docxText, fixRadicals, readDocument } from '../src/workspace/documents.ts';
import { Workspace } from '../src/workspace/workspace.ts';
import { Changes } from '../src/workspace/changes.ts';
import { workspaceTools } from '../src/workspace/tools.ts';
import { Store } from '../src/store.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'kaze-doc-'));

/** 跟 Word 存出来的结构一样的 .docx：中文版的标题样式编号是 1、2，列表、表格、修订删掉的字、制表符、换行 */
function docx(): Uint8Array {
  const p = (inner: string, style?: string, list = false) =>
    `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${list ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : ''}</w:pPr>${inner}</w:p>`;
  const r = (t: string) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`;
  const cell = (t: string) => `<w:tc><w:tcPr/>${p(r(t))}</w:tc>`;
  const body = [
    p(r('季度复盘'), '1'),
    p(r('收入 &amp; 支出'), 'Heading2'),
    p(r('收入增长') + '<w:r><w:delText>（删掉的旧数字 50%）</w:delText></w:r>' + r(' 20%')),
    p(r('完成招聘'), undefined, true),
    p(r('上线新版'), undefined, true),
    `<w:tbl><w:tblPr/><w:tr>${cell('项目')}${cell('负责人')}</w:tr><w:tr>${cell('官网')}${cell('张三 | 李四')}</w:tr></w:tbl>`,
    p(r('姓名') + '<w:r><w:tab/></w:r>' + r('王五') + '<w:r><w:br/></w:r>' + r('第二行')),
  ].join('');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`;
  return zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': strToU8(xml) });
}

describe('读 Word、PDF、Excel', () => {
  it('Word：标题、列表、表格、制表符和换行，修订里删掉的字不算', () => {
    expect(docxText(docx())).toBe([
      '# 季度复盘',
      '## 收入 & 支出',
      '收入增长 20%',
      '- 完成招聘',
      '- 上线新版',
      '',
      '| 项目 | 负责人 |',
      '| --- | --- |',
      '| 官网 | 张三 \\| 李四 |',
      '',
      '姓名\t王五\n第二行',
    ].join('\n'));
  });

  it('PDF：按页分开，苹方这类字体导出的「部首」字符换回普通汉字', async () => {
    const text = await readDocument(join(import.meta.dirname, 'fixtures', 'expense.pdf'));
    expect(text).toContain('--- 第 1 页 ---');
    expect(text).toContain('十月出差报销单');
    expect(text).toContain('部门：市场部');
    expect(text).toContain('合计：1,984 元');
    expect(fixRadicals('⼗⽉⻔⻓，全角：标点')).toBe('十月门长，全角：标点');
  });

  it('Excel：新旧格式都认，每个工作表一节，日期写成 2026-10-08、金额按显示的格式', async () => {
    const dir = tmp();
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['日期', '项目', '金额'], [new Date(2026, 9, 8), '高铁', 1104]], { cellDates: true });
    ws.C2.z = '#,##0.00';
    XLSX.utils.book_append_sheet(wb, ws, '十月');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['旧数据']]), '草稿');
    wb.Workbook = { Sheets: [{ name: '十月', Hidden: 0 }, { name: '草稿', Hidden: 1 }] };
    for (const [file, bookType] of [['账单.xlsx', 'xlsx'], ['账单.xls', 'biff8']] as const) {
      writeFileSync(join(dir, file), XLSX.write(wb, { type: 'buffer', bookType }));
      const text = await readDocument(join(dir, file));
      expect(text, file).toContain('2 个工作表');
      expect(text, file).toContain('## 工作表「十月」');
      expect(text, file).toContain('2026-10-08,高铁,"1,104.00"');
      expect(text, file).toContain('## 工作表「草稿」（隐藏）');
    }
  });

  it('read_file 能读文档、带行号分段；文档不能用 edit_file / write_file 改；坏文件给出说明', async () => {
    const root = tmp();
    writeFileSync(join(root, '复盘.docx'), docx());
    writeFileSync(join(root, '坏了.pdf'), 'not a pdf');
    const tools = Object.fromEntries(workspaceTools({ sessionId: 's', workspace: new Workspace(root), changes: new Changes(new Store(':memory:').db), confirm: async () => true }).map((t) => [t.name, t]));
    const run = async (name: string, args: Record<string, unknown>) => ((await tools[name].execute('t', args as never)).content[0] as { text: string }).text;
    const out = await run('read_file', { path: '复盘.docx', offset: 2, limit: 2 });
    expect(out).toContain('    2\t## 收入 & 支出');
    expect(out).toContain('    3\t收入增长 20%');
    expect(out).toContain('接着读用 offset: 4');
    await expect(run('edit_file', { path: '复盘.docx', old_text: '季度', new_text: '年度' })).rejects.toThrow(/只能读/);
    await expect(run('write_file', { path: '新表.xlsx', content: 'a,b' })).rejects.toThrow(/只能读/);
    await expect(run('read_file', { path: '坏了.pdf' })).rejects.toThrow(/读不了/);
  });
});
