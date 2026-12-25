import { describe, expect, it } from 'vitest';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PDFDict, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import * as XLSX from 'xlsx';
import { createApp } from '../src/server.ts';
import { pptxText } from '../src/workspace/documents.ts';
import { createOffice, type OfficeFile } from '../src/workspace/office.ts';
import { call, fixture } from './runtime-fixture.ts';

const title = '配置清单';
const sheets = [{ name: '设备', rows: [['编号', '台数', '备注'], ['0001', 2, '=1+1']] },
  { name: '备用', rows: [['启用', '数量'], [false, 0]] }];
const slides = [{ title, points: [] }, { title: '备用设备', points: ['A & B <示例>', '交换机'] }];
const content = '## 设备清单\n|名称|数量|\n|---|---|\n|交换机|2|';

describe('Office 附件生成与回读', () => {
  it('保留工作表顺序、类型与前导零，外部公式只作为文本', async () => {
    const file = await createOffice('id', { kind: 'excel', title: title + '.xlsx', sheets });
    expect(file.filename).toBe(title + '.xlsx');
    const book = XLSX.read(Buffer.from(file.base64, 'base64'), { type: 'buffer' });
    expect(book.SheetNames).toEqual(['设备', '备用']);
    expect(book.Sheets.设备.A2.v).toBe('0001');
    expect(book.Sheets.设备.B2.v).toBe(2);
    expect(book.Sheets.设备.C2.v).toBe('=1+1');
    expect(book.Sheets.设备.C2.f).toBeUndefined();
    expect(book.Sheets.备用.A2.v).toBe(false);
    expect(book.Sheets.备用.B2.v).toBe(0);
  });
  it('幻灯片为原生文字，可按页回读标题、要点与转义字符', async () => {
    const file = await createOffice('id', { kind: 'ppt', title, slides });
    expect(file.filename).toBe(title + '.pptx');
    expect(pptxText(Buffer.from(file.base64, 'base64'))).toMatch(/第 1 页.*配置清单.*第 2 页.*备用设备.*A & B <示例>.*交换机/s);
  });
  it('中文 PDF 可跨页，保留表格和末段，文档页数与预览一致', async () => {
    const file = await createOffice('id', { kind: 'pdf', title, content: content + '\n\n' + '正常运行\n'.repeat(60) + '完成验收' });
    const bytes = Buffer.from(file.base64, 'base64');
    // Unicode 映射正常也可能渲染空白，检查嵌入的每个字形都有真实轮廓（测试文本不含空格）。
    const pdf = await PDFDocument.load(bytes);
    const key = PDFName.of('FontFile2');
    const descriptor = pdf.context.enumerateIndirectObjects().map(([, v]) => v)
      .find((v): v is PDFDict => v instanceof PDFDict && v.has(key))!;
    const stream = descriptor.lookup(key);
    if (!(stream instanceof PDFRawStream)) throw new Error('未嵌入 TrueType 字体');
    const font = fontkit.create(decodePDFRawStream(stream).decode());
    expect(font.numGlyphs).toBeGreaterThan(10);
    for (let i = 1; i < font.numGlyphs; i++) expect(font.getGlyph(i).path.bbox.width).toBeGreaterThan(0);
    const doc = await getDocumentProxy(Uint8Array.from(bytes));
    const result = await extractText(doc, { mergePages: true });
    expect(result.totalPages).toBeGreaterThan(1);
    expect(file).toMatchObject({ pages: result.totalPages });
    expect(result.text).toMatch(/配置清单.*交换机.*完成验收/s);
  }, 15000);
  it('拒绝冲突表名、过宽表格、非法单元格、过长页面和空正文', async () => {
    const excel = (input: typeof sheets) => createOffice('id', { kind: 'excel', title, sheets: input });
    await expect(excel([sheets[0], sheets[0]])).rejects.toThrow(/重复/);
    await expect(excel([{ name: 'A', rows: [Array(65).fill('')] }])).rejects.toThrow(/64/);
    await expect(excel([{ name: 'A', rows: [[Infinity]] }])).rejects.toThrow(/单元格/);
    await expect(createOffice('id', { kind: 'ppt', title, slides: [{ title, points: Array(7).fill('a') }] })).rejects.toThrow(/最多/);
    await expect(createOffice('id', { kind: 'pdf', title, content: ' ' })).rejects.toThrow();
  });
});

describe('附件工具与保存边界', () => {
  it('同一会话按题目切换工具，不访问已绑定服务器，不回传附件字节', async () => {
    const f = fixture('A', null, true);
    for (const [text, tool] of [
      ['生成 Excel，主题为服务器配置清单', call('create_excel', { title, sheets })],
      ['生成主题为数据库配置清单的PPT', call('create_ppt', { title, slides })],
      ['生成 PDF，主题为如何查询服务器', call('create_pdf', { title, content })],
    ] as const) {
      const req = await f.chat(text, tool);
      expect(req.tools.filter(n => n !== 'ask_user')).toEqual([tool.name]);
      expect(f.events).toContainEqual(expect.objectContaining({ name: tool.name, status: 'done' }));
      expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toMatch(/UEsDB|JVBER/);
    }
    expect(f.hits).toEqual([]);
    expect(f.approval).not.toHaveBeenCalled();
    expect((await f.chat('如何生成 PDF？')).tools).not.toContain('create_pdf');
    expect((await f.chat('生成 Excel 和 PDF')).tools.sort()).toEqual(['create_excel', 'create_pdf']);
    f.store.setSessionMode(f.session.id, 'plan');
    expect((await f.chat('生成 Excel')).tools).not.toContain('create_excel');
  });
  it('同名文件独立保存，校验认证、会话、格式、内容和并发版本', async () => {
    const f = fixture();
    const app = createApp({ token: 'tok', store: f.store, runtime: f.runtime } as never);
    for (let i = 0; i < 2; i++) await f.chat('生成 Excel 设备清单', call('create_excel', { title, sheets }));
    const files = () => f.runtime.displayMessages(f.session.id).flatMap(m => m.activity ?? []).filter(a => a.kind === 'excel');
    const [first, second] = files();
    expect(first.revision).not.toBe(second.revision);
    const other = f.store.createSession('kaze', 'other');
    const save = (data: unknown, id = f.session.id, token = 'tok') =>
      app.request('/sessions/' + id + '/attachments/' + first.revision, {
        method: 'PUT', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(data),
      });
    const edit = { kind: 'excel', title, sheets: [{ name: '修订表', rows: [['设备'], ['新设备']] }] };
    expect((await save(edit, f.session.id, 'other')).status).toBe(401);
    expect((await save(edit, other.id)).status).toBe(409);
    expect((await save({ kind: 'word', title, content })).status).toBe(409);
    expect((await save({ ...edit, sheets: [] })).status).toBe(400);
    const results = await Promise.all([save(edit), save(edit)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const saved = await results.find(r => r.ok)!.json() as OfficeFile;
    expect(saved.revision).not.toBe(first.revision);
    expect(XLSX.read(Buffer.from(saved.base64, 'base64')).Sheets.修订表.A2.v).toBe('新设备');
    f.runtime.invalidate();
    expect(files()).toEqual([saved, second]);
    await f.chat('清单中有什么？');
    const context = JSON.stringify(f.requests.at(-1)!.messages);
    expect(context).toContain('新设备');
    expect(context).not.toContain('UEsDB');
  });
});
