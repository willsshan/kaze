import { strToU8, zipSync } from 'fflate';

export type Block = { kind: 'heading' | 'paragraph'; text: string } | { kind: 'table'; rows: string[][] };
export type Letterhead = { issuer: string; number: string; date: string };
export type WordAttachment = {
  letterhead?: Letterhead;
  kind: 'word';
  source?: string;
  revision?: string;
  id: string;
  filename: string;
  title: string;
  blocks: Block[];
  size: number;
  base64: string;
};

// Word 与右侧预览共用同一份内容。只生成静态文字，不解析 HTML、外链或宏。
export function clean(value: string) {
  return value.replace(/[\ud800-\udfff]/gu, '�').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').trim();
}

export function filename(title: string, extension = 'docx') {
  let name = Array.from(title.replace(/[\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g, '_')).slice(0, 80).join('')
    .replace(/^\.+|[. ]+$/g, '');
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) name = '_' + name;
  while (Buffer.byteLength(name) > 240) name = Array.from(name).slice(0, -1).join('');
  return (name || '文档') + '.' + extension;
}

function cells(line: string) {
  return line.replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(s => s.trim().replaceAll('\\|', '|'));
}

export function parseBlocks(title: string, body: string) {
  const blocks: Block[] = [];
  const lines = body.split(/\r\n?|\n/).map(s => s.trim().replace(/\*\*([^*]+)\*\*/g, '$1'));
  if (lines[0].replace(/^#{1,6}\s+/, '') === title) lines.shift();
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line.includes('|') && lines[i + 1]?.includes('|') && cells(lines[i + 1]).every(c => /^:?-+:?$/.test(c))) {
      const rows = [cells(line)];
      const width = rows[0].length;
      if (width > 16) throw new Error('表格最多 16 列，请拆分表格。');
      i++;
      while (lines[i + 1]?.includes('|')) {
        const row = cells(lines[++i]);
        if (row.length !== width) throw new Error('表格各行列数需一致，单元格内的竖线请写成 \\|。');
        rows.push(row);
      }
      count += rows.length * width;
      blocks.push({ kind: 'table', rows });
    } else {
      const heading = /^#{1,6}\s+/.test(line);
      blocks.push({ kind: heading ? 'heading' : 'paragraph', text: line.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '• ') });
      count++;
    }
    if (count > 4000) throw new Error('段落或表格单元格过多，请拆分文档。');
  }
  if (!blocks.length) throw new Error('请提供标题以外的正文。');
  return blocks;
}

const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function paragraph(value: string, style: 'title' | 'heading' | 'paragraph' | 'header' | 'cell') {
  const cell = style === 'header' || style === 'cell';
  const bold = style !== 'paragraph' && style !== 'cell';
  const size = style === 'title' ? 36 : style === 'heading' ? 28 : cell ? 20 : 22;
  return '<w:p><w:pPr>' + (bold ? '<w:keepNext/>' : '') +
    '<w:spacing w:after="' + (cell ? 60 : 160) + '" w:line="340" w:lineRule="auto"/>' +
    (style === 'title' ? '<w:jc w:val="center"/>' : '') + '</w:pPr>' +
    '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/>' +
    (bold ? '<w:b/><w:color w:val="193B61"/>' : '') +
    '<w:sz w:val="' + size + '"/></w:rPr><w:t xml:space="preserve">' + xml(value) + '</w:t></w:r></w:p>';
}

function table(rows: string[][]) {
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map(edge => '<w:' + edge + ' w:val="single" w:sz="4" w:color="BCCBDA"/>').join('');
  const weights = rows[0].map((_, i) => Math.max(4, ...rows.map(row => Math.min(22, row[i].length))));
  const sum = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map(w => Math.floor(9638 * w / sum));
  return '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>' + borders + '</w:tblBorders></w:tblPr>' +
    '<w:tblGrid>' + widths.map(w => '<w:gridCol w:w="' + w + '"/>').join('') + '</w:tblGrid>' +
    rows.map((row, i) => '<w:tr>' + (i ? '' : '<w:trPr><w:tblHeader/></w:trPr>') +
      row.map((s, j) => '<w:tc><w:tcPr><w:tcW w:w="' + widths[j] + '" w:type="dxa"/>' +
        (i ? '' : '<w:shd w:val="clear" w:fill="E6EFF8"/>') + '</w:tcPr>' +
        paragraph(s, i ? 'cell' : 'header') + '</w:tc>').join('') + '</w:tr>').join('') + '</w:tbl>';
}

function letterFields(input: Partial<Letterhead>): Letterhead {
  const field = (s: string | undefined, fallback: string) => {
    if (s === undefined) return fallback;
    if (typeof s !== 'string' || s.length > 80) throw new Error('公文字段仅支持 80 字以内的文本。');
    return clean(s).replace(/\s+/g, ' ') || fallback;
  };
  return { issuer: field(input.issuer, '〔发文机关〕'), number: field(input.number, '〔发文字号〕'), date: field(input.date, '〔成文日期〕') };
}

// 红头公文使用原生段落边框与字体，版头、正文、落款均可在 Word 里继续编辑。
function officialBody(title: string, blocks: Block[], head: Letterhead) {
  const p = (s: string, role: 'issuer' | 'number' | 'title' | 'heading' | 'paragraph' | 'signature' | 'date') => {
    const red = role === 'issuer';
    const large = red || role === 'title';
    const font = large ? '华文中宋' : role === 'heading' ? '黑体' : '仿宋';
    const size = red ? Math.max(40, Math.min(64, Math.floor(850 / (s.length + 1)))) : large ? 44 : 32;
    const align = large || role === 'number' ? 'center' : role === 'signature' || role === 'date' ? 'right' : 'both';
    return '<w:p><w:pPr>' + (role === 'paragraph' || role === 'date' ? '' : '<w:keepNext/>') +
      (role === 'number' ? '<w:pBdr><w:bottom w:val="single" w:sz="12" w:space="6" w:color="C00000"/></w:pBdr>' : '') +
      '<w:spacing w:before="' + (role === 'signature' ? 560 : 0) + '" w:after="' + (role === 'number' ? 760 : large ? 420 : 0) +
      '" w:line="' + (red ? 940 : large ? 660 : 560) + '" w:lineRule="exact"/>' +
      (role === 'heading' || role === 'paragraph' && !/[：:]$/.test(s) ? '<w:ind w:firstLine="640"/>' : '') +
      '<w:jc w:val="' + align + '"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="' + font + '"/>' +
      (red ? '<w:b/><w:color w:val="C00000"/>' : '') + '<w:sz w:val="' + size + '"/></w:rPr><w:t xml:space="preserve">' + xml(s) + '</w:t></w:r></w:p>';
  };
  return p(head.issuer, 'issuer') + p(head.number, 'number') + p(title, 'title') +
    blocks.map(b => b.kind === 'table' ? table(b.rows) : p(b.text, b.kind)).join('') +
    p(head.issuer, 'signature') + p(head.date, 'date');
}

export function createWord(id: string, heading: string, content: string, fields?: Partial<Letterhead>): WordAttachment {
  const title = clean(heading).replace(/\s+/g, ' ').replace(/\.docx?$/i, '').trim();
  if (!title || title.length > 180 || content.length > 80000) throw new Error('请提供 1～180 字的标题和不超过 8 万字的正文。');
  const blocks = parseBlocks(title, clean(content));
  const letterhead = fields && letterFields(fields);
  const margins = letterhead ? [2098, 1474, 1984, 1587] : [1417, 1134, 1417, 1134];
  const body = letterhead ? officialBody(title, blocks, letterhead) : paragraph(title, 'title') + blocks.map(b => b.kind === 'table' ? table(b.rows) : paragraph(b.text, b.kind)).join('');
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(declaration + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8(declaration + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(declaration + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="' + margins[0] + '" w:right="' + margins[1] + '" w:bottom="' + margins[2] + '" w:left="' + margins[3] + '" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>'),
  });
  return { kind: 'word', letterhead, source: content, id, filename: filename(title), title, blocks, size: bytes.length, base64: Buffer.from(bytes).toString('base64') };
}
