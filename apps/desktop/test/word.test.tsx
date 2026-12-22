import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createWord } from '../../../packages/core/src/workspace/word.ts';
import { OfficeCard, OfficePreview } from '../src/renderer/src/office.tsx';

it('附件卡片可以预览、下载，右栏使用静态表格并转义用户内容', () => {
  const file = createWord('id', '设备清单', '## 示例\n|设备|数量|\n|---|---|\n|交换机|2|\n<script>alert(1)</script>');
  const card = renderToStaticMarkup(<OfficeCard file={file} onPreview={() => {}} />);
  expect(card).toContain('预览 设备清单.docx');
  expect(card).toContain('下载 设备清单.docx');
  const pane = renderToStaticMarkup(<OfficePreview file={file} onClose={() => {}} />);
  expect(pane).toContain('file-drawer');
  expect(pane).toContain('<td>交换机</td>');
  expect(pane).toContain('复制全文');
  expect(pane).toContain('下载 设备清单.docx');
  expect(pane).toContain('&lt;script&gt;');
  expect(pane).not.toContain('<script>');
  expect(pane).not.toContain(file.base64);
});
