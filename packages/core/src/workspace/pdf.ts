import { readFileSync } from 'node:fs';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PageSizes, rgb, type PDFPage } from 'pdf-lib';
import type { Block } from './word.ts';

// 字形按四字节对齐。fontkit 为小子集使用短 loca 偏移，直接用原始 WOFF 会丢失部分字形。
declare const __KAZE_PDF_FONT__: string;
const fontBytes = typeof __KAZE_PDF_FONT__ === 'string'
  ? Buffer.from(__KAZE_PDF_FONT__, 'base64') : readFileSync(new URL('../../assets/noto-sans-sc.ttf', import.meta.url));

export async function makePdf(title: string, blocks: Block[]) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(title);
  const font = await doc.embedFont(fontBytes, { subset: true });
  const glyphs = new Set(font.getCharacterSet());
  const widths = new Map<string, number>();
  const [width, height] = PageSizes.A4;
  const left = 46, available = width - 2 * left;
  const ink = rgb(.09, .18, .25), accent = rgb(.01, .42, .39), gray = rgb(.79, .84, .86);
  let page: PDFPage;
  let y = 0;
  function nextPage() {
    if (doc.getPageCount() >= 160) throw new Error('文档超过 160 页，请拆分后导出。');
    page = doc.addPage(PageSizes.A4);
    y = height - 54;
    page.drawRectangle({ x: left, y: y + 14, width: 38, height: 3, color: accent });
    page.drawText(String(doc.getPageCount()), { font, x: width - left - 12, y: 26, size: 9, color: accent });
  }
  function wrap(s: string, size: number, max: number) {
    const rows: string[] = [];
    let line = '', used = 0;
    for (const ch of s.replace(/\t/g, '    ')) {
      if (!glyphs.has(ch.codePointAt(0)!)) throw new Error('PDF 字体不支持字符「' + ch + '」，请替换该字符后重试。');
      if (!widths.has(ch)) widths.set(ch, font.widthOfTextAtSize(ch, 1));
      const w = widths.get(ch)! * size;
      if (used + w > max && line) {
        rows.push(line);
        line = '';
        used = 0;
      }
      line += ch;
      used += w;
    }
    rows.push(line);
    return rows;
  }
  function paragraph(value: string, size: number, heading: boolean) {
    const step = size * 1.65;
    if (heading && y < 100 + step) nextPage();
    for (const line of wrap(value, size, available)) {
      if (y - step < 48) nextPage();
      page.drawText(line, { font, x: left, y: y - size, size, color: heading ? accent : ink });
      y -= step;
    }
    y -= heading ? 8 : 6;
  }
  function table(rows: string[][]) {
    const size = rows[0].length > 8 ? 8 : 10;
    const step = size * 1.45;
    const weights = rows[0].map((_, i) => Math.min(20, Math.max(5, ...rows.map(row => row[i].length))));
    const total = weights.reduce((a, b) => a + b, 0);
    const sizes = weights.map(n => 18 + n * (available - 18 * weights.length) / total);
    function row(cells: string[], header = false) {
      const lines = cells.map((s, i) => wrap(s, size, sizes[i] - 8));
      const count = Math.max(...lines.map(a => a.length));
      const h = count * step + 10;
      if (h > (header ? 200 : 500)) throw new Error('表格单行过高，请将长文本拆成多行。');
      if (y - h < 52) {
        nextPage();
        if (!header) row(rows[0], true);
      }
      let x = left;
      lines.forEach((values, i) => {
        page.drawRectangle({ x, y: y - h, width: sizes[i], height: h, borderWidth: .5, borderColor: gray,
          color: header ? rgb(.9, .95, .95) : rgb(1, 1, 1) });
        values.forEach((text, line) => page.drawText(text, { font, size, x: x + 4, y: y - 4 - size - step * line, color: ink }));
        x += sizes[i];
      });
      y -= h;
    }
    rows.forEach((r, i) => row(r, i === 0));
    y -= 14;
  }
  nextPage();
  paragraph(title, 21, true);
  for (const b of blocks) {
    if (b.kind === 'table') table(b.rows);
    else paragraph(b.text, b.kind === 'heading' ? 15 : 11.5, b.kind === 'heading');
  }
  return { bytes: await doc.save(), pages: doc.getPageCount() };
}
