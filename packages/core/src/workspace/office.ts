// 聊天附件只有静态内容，生成和编辑走同一套校验，客户端不能提交路径或任意二进制文件。
import { randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { clean, createWord, filename, parseBlocks, type Letterhead, type WordAttachment } from './word.ts';

export type Sheet = { name: string; rows: (string | number | boolean)[][] };
export type Slide = { title: string; points: string[] };
export type OfficeInput =
  | { kind: 'word'; title: string; content: string; letterhead?: Partial<Letterhead> }
  | { kind: 'pdf'; title: string; content: string }
  | { kind: 'excel'; title: string; sheets: Sheet[] }
  | { kind: 'ppt'; title: string; slides: Slide[] };

type Binary = { id: string; filename: string; size: number; base64: string; title: string; revision: string };
export type OfficeFile = WordAttachment | Binary & (
  | { kind: 'pdf'; source: string; pages: number }
  | { kind: 'excel'; sheets: Sheet[] }
  | { kind: 'ppt'; slides: Slide[] }
);

function required(value: string, max: number, label: string) {
  if (typeof value !== 'string' || !clean(value) || value.length > max) throw new Error(label + '需要 1～' + max + ' 个字符。');
  return clean(value).replace(/\s+/g, ' ');
}

function workbook(input: Sheet[]) {
  if (!Array.isArray(input) || !input.length || input.length > 12) throw new Error('需要 1～12 个工作表。');
  const book = XLSX.utils.book_new();
  const names = new Set<string>();
  let count = 0;
  const sheets = input.map(s => {
    const name = required(s.name, 31, '工作表名');
    if (/[\\/?:*\[\]]|^'|'$/.test(name) || names.has(name.toLowerCase())) throw new Error('工作表名重复或包含不支持的字符。');
    names.add(name.toLowerCase());
    if (!Array.isArray(s.rows) || !s.rows.length || s.rows.length > 1000) throw new Error('每张表需要 1～1000 行。');
    const width = Math.max(...s.rows.map(row => Array.isArray(row) ? row.length : 0));
    if (!width || width > 64 || (count += width * s.rows.length) > 12000) throw new Error('每张表最多 64 列，工作簿合计最多 12000 个单元格。');
    const rows = s.rows.map(row => {
      if (!Array.isArray(row)) throw new Error('表格的每行都需要是数组。');
      return Array.from({ length: width }, (_, j) => {
        const v = row[j] ?? '';
        if (typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v !== 'string' || v.length > 4096) throw new Error('单元格仅支持数值、布尔值或不超过 4096 字的文本。');
        return v;
      });
    });
    // aoa_to_sheet 将以 =、+ 等开头的字符串也保存为文本，不执行外部公式。
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = rows[0].map((_, j) => ({
      wch: Math.min(55, Math.max(10, ...rows.map(row => String(row[j]).replace(/[^\x00-\xff]/g, 'xx').length + 3))),
    }));
    if (rows.length > 1) ws['!autofilter'] = { ref: ws['!ref']! };
    XLSX.utils.book_append_sheet(book, ws, name);
    return { name, rows };
  });
  return { sheets, bytes: XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer };
}

function checkSlides(slides: Slide[]) {
  if (!Array.isArray(slides) || slides.length < 1 || slides.length > 40) throw new Error('演示文稿需要 1～40 页。');
  return slides.map((slide, i) => {
    const title = required(slide.title, 54, '第 ' + (i + 1) + ' 页标题');
    if (!Array.isArray(slide.points) || slide.points.length > 6) throw new Error('每页最多 6 条要点。');
    const points = slide.points.map(t => required(t, 72, '幻灯片要点'));
    return { title, points };
  });
}

export async function createOffice(id: string, input: OfficeInput): Promise<OfficeFile> {
  if (JSON.stringify(input).length > 180000) throw new Error('附件内容过长，请拆分后再生成。');
  const title = required(input.title, 180, '标题').replace(/\.(docx?|xlsx?|pptx?|pdf)$/i, '').trim();
  if (!title) throw new Error('请提供文档标题。');
  const revision = randomUUID();
  const binary = (bytes: Uint8Array, ext: string) => ({
    id, title, revision, filename: filename(title, ext), size: bytes.length, base64: Buffer.from(bytes).toString('base64'),
  });
  switch (input.kind) {
    case 'word':
    case 'pdf': {
      if (typeof input.content !== 'string' || input.content.length > 80000) throw new Error('正文最多 8 万字。');
      if (input.kind === 'word') return { ...createWord(id, title, input.content, input.letterhead), revision };
      const { makePdf } = await import('./pdf.ts');
      const { bytes, pages } = await makePdf(title, parseBlocks(title, clean(input.content)));
      return { ...binary(bytes, 'pdf'), kind: 'pdf', source: input.content, pages };
    }
    case 'excel': {
      const { sheets, bytes } = workbook(input.sheets);
      return { ...binary(bytes, 'xlsx'), kind: 'excel', sheets };
    }
    case 'ppt': {
      const slides = checkSlides(input.slides);
      const { makeSlides } = await import('./slides.ts');
      return { ...binary(await makeSlides(title, slides), 'pptx'), kind: 'ppt', slides };
    }
    default: throw new Error('不支持的附件类型。');
  }
}
