// 读 Word、PPT、PDF、Excel：转成纯文字给模型看。只读不改（改了存回去格式会坏）。
// Word（.docx）自己解析，保留标题、列表和表格；PDF 用 pdf.js（unpdf）；Excel 用 SheetJS，新旧格式都认；
// 老的 .doc / .rtf / .odt 在 macOS 上交给系统自带的 textutil。
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import * as XLSX from 'xlsx';
import * as cptable from 'xlsx/dist/cpexcel.full.mjs';
import { WorkspaceError, size } from './workspace.ts';

// 老的 .xls 里中文可能按 GBK 等代码页存，要有代码页表才能解出来
XLSX.set_cptable(cptable);

/** 能转成文字来读的文件 */
export const DOCUMENT_EXT = /\.(docx|pptx|pdf|xlsx|xlsm|xls|ods|numbers|doc|rtf|odt)$/i;
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const SHEET_EXT = new Set(['.xlsx', '.xlsm', '.xls', '.ods', '.numbers']);
const TEXTUTIL_EXT = new Set(['.doc', '.rtf', '.odt']);

/** 最近转过的几个文件：分段读大文件时不用每次重新解析。按路径、修改时间和大小认 */
const cache = new Map<string, string>();
const CACHE_SIZE = 6;

/** 把文档转成文字。转不了时抛出给模型看的说明 */
export async function readDocument(abs: string): Promise<string> {
  const st = statSync(abs);
  const name = basename(abs);
  if (st.size > MAX_DOCUMENT_BYTES) throw new WorkspaceError(`${name} 太大了（${size(st.size)}），超过 ${size(MAX_DOCUMENT_BYTES)} 的文档不读`);
  const key = `${abs}|${st.mtimeMs}|${st.size}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const ext = extname(abs).toLowerCase();
  let text: string;
  try {
    const buf = readFileSync(abs);
    text =
      ext === '.docx' ? docxText(buf) :
      ext === '.pptx' ? pptxText(buf) :
      ext === '.pdf' ? await pdfText(buf) :
      SHEET_EXT.has(ext) ? sheetText(buf) :
      await textutil(abs, ext);
  } catch (e) {
    if (e instanceof WorkspaceError) throw e;
    const msg = (e as Error).message ?? '';
    if (/password/i.test(msg)) throw new WorkspaceError(`${name} 加了密码，打不开。请用户先去掉密码，或者把内容复制出来`);
    throw new WorkspaceError(`${name} 读不了，文件可能损坏了，或者格式不对（${msg.slice(0, 120)}）`);
  }
  cache.set(key, text);
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return text;
}

// ---------- Word ----------

const decodeXml = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) => {
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    if (e[0] !== '#') return named[e.toLowerCase()];
    return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  });

/**
 * .docx 是一个 zip，正文在 word/document.xml。按顺序走一遍标签：
 * 段落 → 一行；标题样式 → #；列表 → -；表格 → Markdown 表格。修订里删掉的字（w:delText）和域代码不算正文。
 */
export function docxText(buf: Uint8Array): string {
  const files = unzipSync(buf, { filter: (f) => f.name === 'word/document.xml' });
  const xml = files['word/document.xml'];
  if (!xml) throw new Error('不是 Word 文档（缺少 word/document.xml）');
  const out: string[] = [];
  type Table = { rows: string[][]; row: string[] | null; cell: string[] | null };
  const tables: Table[] = [];
  let para: string | null = null;
  let heading = 0;
  let list = false;
  let inText = false;
  const emit = (line: string) => {
    const t = tables[tables.length - 1];
    if (t?.cell) t.cell.push(line);
    else out.push(line);
  };
  for (const m of strFromU8(xml).matchAll(/<(\/?)([\w:]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    const [, close, tag, attrs, selfClose, chars] = m;
    if (chars !== undefined) {
      if (inText && para !== null) para += decodeXml(chars);
      continue;
    }
    switch (tag) {
      case 'w:p':
        if (!close) {
          para = '';
          heading = 0;
          list = false;
          if (!selfClose) break;
        }
        if (para !== null) {
          const text = para.trim();
          if (text) emit(heading ? `${'#'.repeat(Math.min(heading, 6))} ${text}` : list ? `- ${text}` : text);
          else if (!tables.length) emit('');
        }
        para = null;
        break;
      case 'w:pStyle': {
        const val = /w:val="([^"]*)"/.exec(attrs)?.[1] ?? '';
        // 英文版样式叫 Heading1、Title，中文版 Word 里标题 1、2… 的样式编号常常就是 1、2…
        const n = /^(?:heading|标题)\s*(\d)$/i.exec(val)?.[1] ?? (/^\d$/.test(val) ? val : null);
        if (n) heading = Number(n);
        else if (/^title$/i.test(val)) heading = 1;
        break;
      }
      case 'w:numPr':
        list = true;
        break;
      case 'w:t':
        inText = !close && !selfClose;
        break;
      case 'w:tab':
        if (para !== null && !close) para += '\t';
        break;
      case 'w:br':
      case 'w:cr':
        if (para !== null && !close) para += '\n';
        break;
      case 'w:tbl':
        if (!close) tables.push({ rows: [], row: null, cell: null });
        else {
          const t = tables.pop();
          if (t) emit(renderTable(t.rows));
        }
        break;
      case 'w:tr': {
        const t = tables[tables.length - 1];
        if (!t) break;
        if (!close) t.row = [];
        else if (t.row) {
          t.rows.push(t.row);
          t.row = null;
        }
        break;
      }
      case 'w:tc': {
        const t = tables[tables.length - 1];
        if (!t) break;
        if (!close) t.cell = [];
        else if (t.cell) {
          t.row?.push(t.cell.join(' ').replace(/\s+/g, ' ').trim());
          t.cell = null;
        }
        break;
      }
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function renderTable(rows: string[][]): string {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => (r[i] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`;
  return ['', line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line), ''].join('\n');
}

/** 只读幻灯片文本，不执行嵌入内容。按演示文稿关系表排序，避免调整页序后仍按文件名展示。 */
export function pptxText(buf: Uint8Array) {
  let size = 0;
  const files = unzipSync(buf, { filter: f => {
    if (!/^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/.test(f.name)) return false;
    if ((size += f.originalSize) > MAX_DOCUMENT_BYTES) throw new WorkspaceError('幻灯片文字过多');
    return true;
  } });
  const xml = (name: string) => files[name] ? strFromU8(files[name]) : '';
  const targets = new Map<string, string>();
  for (const [tag] of xml('ppt/_rels/presentation.xml.rels').matchAll(/<Relationship\s[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(tag)?.[1];
    const slide = /\bTarget="(?:\/ppt\/)?(slides\/slide\d+\.xml)"/.exec(tag)?.[1];
    if (id && slide) targets.set(id, 'ppt/' + slide);
  }
  const slides = [...xml('ppt/presentation.xml').matchAll(/<p:sldId\s[^>]*?r:id="([^"]+)"/g)]
    .map(m => targets.get(m[1])).filter((s): s is string => !!s && !!files[s]);
  if (!slides.length) throw new WorkspaceError('没有找到可读取的幻灯片');
  const seen = new Set<string>();
  return slides.map((name, i) => {
    if (seen.has(name)) throw new WorkspaceError('幻灯片引用重复');
    seen.add(name);
    const lines = xml(name).split('</a:p>').map(p => [...p.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)]
      .map(m => decodeXml(m[1])).join('')).filter(Boolean);
    return ['--- 第 ' + (i + 1) + ' 页 ---', ...lines].join('\n');
  }).join('\n\n');
}

// ---------- PDF ----------

async function pdfText(buf: Uint8Array): Promise<string> {
  const { getDocumentProxy, extractText } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { totalPages, text } = await extractText(pdf, { mergePages: false });
  const pages = text as string[];
  if (!pages.join('').trim()) return `（这个 PDF 共 ${totalPages} 页，但里面没有可以读的文字，可能是扫描件或图片）`;
  return pages.map((t, i) => `--- 第 ${i + 1} 页 ---\n${fixRadicals(t.trim())}`).join('\n\n');
}

/**
 * 不少中文字体（比如苹方）导出的 PDF，常用字会被映射成长得一样的「部首」字符：⼗ ⽉ ⼈ ⻔ 其实是 十 月 人 门。
 * 康熙部首（U+2F00 起）用 NFKC 就能换回来；部首补充（U+2E80 起）没有标准的换法，用 Unicode 的
 * EquivalentUnifiedIdeograph.txt 生成的对照表。别的字符（全角标点等）保持原样。
 */
const RADICAL_SUPPLEMENT = (() => {
  const chars = Array.from('⺁厂⺂乛⺃乚⺄乙⺅亻⺆冂⺇𠘨⺈刀⺉刂⺊卜⺋㔾⺌小⺍小⺎兀⺏尣⺐尢⺑𡯂⺒巳⺓幺⺔彑⺕𫜹⺖忄⺗心⺘扌⺙攵⺛旡⺜日⺝月⺞歺⺟母⺠民⺡氵⺢氺⺣灬⺤爫⺥爫⺦丬⺧牛⺨犭⺩王⺪𤴔⺫目⺬示⺭礻⺮𥫗⺯糹⺰纟⺱罓⺲罒⺳㓁⺴冗⺵𦉫⺶羊⺷𦍌⺸𦍋⺹耂⺺肀⺻聿⺼肉⺽𦥑⺾艹⺿艹⻀艹⻁虎⻂衤⻃覀⻄西⻅见⻆角⻇𧢲⻈讠⻉贝⻊𧾷⻋车⻌辶⻍辶⻎辶⻏邑⻐钅⻑長⻒镸⻓长⻔门⻕𨸏⻖阝⻗雨⻘青⻙韦⻚页⻛风⻜飞⻝食⻞𩙿⻟飠⻠饣⻡𩠐⻢马⻣骨⻤鬼⻥鱼⻦鸟⻧卤⻨麦⻩黄⻪黾⻫斉⻬齐⻭歯⻮齿⻯竜⻰龙⻱龜⻲亀⻳龟');
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < chars.length; i += 2) map.set(chars[i], chars[i + 1]);
  return map;
})();

export function fixRadicals(text: string): string {
  return text.replace(/[\u2E80-\u2FDF]/g, (c) => RADICAL_SUPPLEMENT.get(c) ?? c.normalize('NFKC'));
}

// ---------- Excel ----------

/** 每个工作表一节，每行一行、逗号分隔（日期、金额按表格里显示的样子） */
export function sheetText(buf: Uint8Array): string {
  // 日期统一写成 2026-10-08：表格里默认的日期格式（14 号）在不同语言的 Excel 里显示不一样，读出来会是 10/8/26
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, dense: true, dateNF: 'yyyy-mm-dd' });
  const hidden = new Set((wb.Workbook?.Sheets ?? []).filter((s) => s.Hidden).map((s) => s.name));
  const parts = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const csv = XLSX.utils.sheet_to_csv(ws, { blankrows: false, strip: true }).trim();
    const ref = ws['!ref'];
    return `## 工作表「${name}」${hidden.has(name) ? '（隐藏）' : ''}${ref ? `　范围 ${ref}` : ''}\n${csv || '（空）'}`;
  });
  return `（${wb.SheetNames.length} 个工作表，每行是表格的一行，逗号分隔）\n\n${parts.join('\n\n')}`;
}

// ---------- 老格式 ----------

function textutil(abs: string, ext: string): Promise<string> {
  if (!TEXTUTIL_EXT.has(ext)) return Promise.reject(new WorkspaceError(`不支持 ${ext} 文件`));
  if (process.platform !== 'darwin') {
    return Promise.reject(new WorkspaceError(`${basename(abs)} 是老的 ${ext} 格式，在 Windows 上读不了。请用户用 Word 另存为 .docx 再试`));
  }
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/textutil', ['-convert', 'txt', '-stdout', abs], { maxBuffer: MAX_DOCUMENT_BYTES, timeout: 30_000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.replace(/\r\n?/g, '\n').trim());
    });
  });
}
