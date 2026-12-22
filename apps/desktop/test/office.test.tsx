import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OfficeFile } from '@kaze/core';
import { OfficeCard, OfficePreview, toDraft } from '../src/renderer/src/office.tsx';
import { cellValue, columnName } from '../src/renderer/src/office-editor.tsx';

const base = { id: 'f', title: '设备', size: 64, base64: 'hidden-data', revision: 'v1' };
const excel: OfficeFile = { ...base, kind: 'excel', filename: '设备.xlsx',
  sheets: [{ name: '生产', rows: [['编号', '数量'], ['<img>', 12]] }, { name: '备用', rows: [['A']] }] };
const ppt: OfficeFile = { ...base, kind: 'ppt', filename: '设备.pptx',
  slides: [{ title: '规划', points: ['要点'] }, { title: '采购', points: [] }] };
const pdf: OfficeFile = { ...base, kind: 'pdf', filename: '设备.pdf', pages: 2, source: '## 清单' };
const pane = (file: OfficeFile, editing = false) => renderToStaticMarkup(
  <OfficePreview file={file} onClose={() => {}} onSave={async () => {}}
    drafts={editing ? new Map([['v1', toDraft(file)]]) : undefined} />);

it('工作表标签、数字与翻页控件正常显示，单元格文本安全转义', () => {
  const html = pane(excel);
  for (const text of ['生产', '备用', '复制本表', '编辑', '&lt;img&gt;', 'class="numeric">12']) expect(html).toContain(text);
  expect(html).not.toContain('<img>');
  const slides = pane(ppt);
  for (const text of ['规划', '要点', '下一页', '01 / 02', '预览缩放']) expect(slides).toContain(text);
  expect(slides).not.toContain('采购');
});
it.each([excel, ppt, pdf])('附件卡片与恢复的编辑草稿 $kind', file => {
  const card = renderToStaticMarkup(<OfficeCard file={file} />);
  expect(card).toContain('预览 ' + file.filename);
  expect(card).toContain('下载 ' + file.filename);
  const editor = pane(file, true);
  expect(editor).toContain('保存修改');
  expect(editor).toContain(file.kind === 'excel' ? '加表' : file.kind === 'ppt' ? '加页' : '## 清单');
  expect(editor).not.toContain(base.base64);
});
it('跨越 Z 列，输入时保留编号、精度、公式文本和未输完的小数', () => {
  expect([0, 25, 26, 63].map(columnName)).toEqual(['A', 'Z', 'AA', 'BL']);
  for (const s of ['00123', '1234567890123456', '1.', '1.00', '=1+2', '']) expect(cellValue(s)).toBe(s);
  expect(cellValue('-2.3')).toBe(-2.3);
  expect(cellValue('0')).toBe(0);
});
