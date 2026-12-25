import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { expect, it, afterEach } from 'vitest';
import { createOffice } from '../src/workspace/office.ts';
import { createTurn } from '../src/agent/turn-context.ts';
import { call, fixture } from './runtime-fixture.ts';

const notice = '再写一个红头公文，按照标准的公文写，主题的加强安全意识';
const title = '关于加强安全意识的通知';
const content = '各部门：\n## 一、提高认识\n加强培训。';
it('第二轮省略 Word 时，公文直接走内置附件，不查技能、安装依赖或浏览本机', async () => {
  const f = fixture(undefined, null, true);
  await f.chat('生成 Word，主题为设备配置清单', call('create_word', { title: '设备配置清单', content: '设备明细' }));
  const req = await f.chat(notice, call('create_word', { title, content }));
  expect(req.tools).toEqual(['create_word']);
  expect(req.prompt).toContain('公文模板');
  expect(f.hits).toEqual([]);
  f.runtime.invalidate();
  const [original, result] = f.runtime.displayMessages(f.session.id).flatMap(m => m.activity ?? []).filter(a => a.kind === 'word');
  expect(original.letterhead).toBeUndefined();
  expect(result.letterhead?.issuer).toBe('〔发文机关〕');
  const xml = strFromU8(unzipSync(Buffer.from(result.base64, 'base64'))['word/document.xml']);
  expect(xml).toContain('w:color="C00000"');
  expect(xml).toContain('w:pBdr');
  expect(xml).toContain('加强培训');
  expect(createTurn('生成红头公文 PDF', {}).officeTools).toEqual(['create_pdf']);
  expect(createTurn('怎么写红头公文？', {}).officeTools).toEqual([]);
  expect(createTurn('写一个生成红头公文的脚本', {}).officeTools).toEqual([]);
  expect(createTurn('生成 Word，主题为公文写作', {}).officialWord).toBe(false);
});

it('公文的发文机关、文号和日期随编辑保存并正确转义', async () => {
  const letterhead = { issuer: '甲 & 乙', number: '办〔2026〕1号', date: '2026年12月1日' };
  const file = await createOffice('id', { kind: 'word', title, content, letterhead });
  expect(file).toMatchObject({ letterhead });
  const xml = strFromU8(unzipSync(Buffer.from(file.base64, 'base64'))['word/document.xml']);
  expect(xml.match(/甲 &amp; 乙/g)).toHaveLength(2);
  expect(xml).toContain(letterhead.date);
  expect(xml).toContain(letterhead.number);
});

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });
const path = '未命名 2.md';
const prompt = '"' + path + '" 这个文件重新排版';
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'kaze-format-'));
  dirs.push(root);
  writeFileSync(join(root, path), '#标题\r\n正文');
  writeFileSync(join(root, 'other.md'), '别的文件');
  const f = fixture(undefined, root, true);
  f.approval.mockResolvedValue(true);
  return { ...f, root };
}
it('Windows 引号路径与引用文件识别为单文档排版，保留复合任务与咨询边界', () => {
  const win = 'D:\\Download\\未命名 2.md';
  expect(createTurn('"' + win + '" 这个文件重新排版', {}).formatPath).toBe(win);
  expect(createTurn('重新排版\n\n引用的文件：\n- ' + win, {}).formatPath).toBe(win);
  expect(createTurn('重新排版 docs/test.md', {}).formatPath).toBe('docs/test.md');
  expect(createTurn('重新排版 a.md 和 b.md', {}).formatPath).toBeUndefined();
  expect(createTurn('重新排版 a.md 并导出 Word', {}).formatPath).toBeUndefined();
  expect(createTurn('如何重新排版 a.md？', {}).formatPath).toBe('a.md');
  expect(createTurn('不要执行，如何重新排版 a.md？', {}).noExecute).toBe(true);
});
it('排版仅允许读取并修改指定文件，拒绝读写其他文件、运行命令和搜索', async () => {
  const f = setup();
  f.replies.push([call('read_file', { path })], [call('edit_file', { path, old_text: '#标题', new_text: '# 标题' })]);
  const req = await f.chat(prompt);
  expect(req.tools.sort()).toEqual(['edit_file', 'read_file', 'write_file']);
  expect(readFileSync(join(f.root, path), 'utf8')).toBe('# 标题\r\n正文');
  const other = 'other.md';
  await f.chat(prompt, call('read_file', { path: other }), call('edit_file', { path: other, old_text: '别的', new_text: '其他' }));
  expect(readFileSync(join(f.root, other), 'utf8')).toBe('别的文件');
  expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('只允许处理用户指定的 Markdown 文件');
});
it('只读文件提前停止，不改属性、不改内容、不需要命令审批', async () => {
  const f = setup();
  const file = join(f.root, path);
  chmodSync(file, 0o444);
  try {
    await f.chat(prompt, call('read_file', { path }));
    expect(f.requests.at(-1)!.tools).toEqual([]);
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('只读');
    expect(statSync(file).mode & 0o222).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('#标题\r\n正文');
    expect(f.approval).not.toHaveBeenCalled();
  } finally { chmodSync(file, 0o644); }
});
