import { mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { obsidianConfig } from '../src/vault/detect.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import { NoteIndex } from '../src/search/note-index.ts';
import { buildTools, extractSection, type ToolContext } from '../src/agent/tools.ts';
import { fetchPage, htmlToText } from '../src/web/web.ts';
import type { ApprovalRequest } from '../src/agent/approvals.ts';
import { MemoryService } from '../src/memory/memory.ts';
import type { Notes } from '../src/vault/notes.ts';

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'kaze-'));
  const root = join(base, 'notes');
  mkdirSync(join(root, '工作'), { recursive: true });
  writeFileSync(join(root, '工作', '周报模板.md'), '## 本周进展\n1. 完成了什么\n2. 遇到的问题\n');
  const vault = Vault.init(root);
  const store = new Store(':memory:');
  const journal = new Journal(store.db, join(base, 'blobs'));
  return { base, root, vault, journal };
}

describe('Vault', () => {
  it('拒绝越界、隐藏目录和指向外面的符号链接', () => {
    const { base, vault } = setup();
    expect(() => vault.resolve('../secret.md')).toThrow(/以外/);
    expect(() => vault.resolve('/etc/passwd')).toThrow(/以外/);
    expect(() => vault.resolve('.obsidian/app.json')).toThrow(/隐藏/);
    writeFileSync(join(base, 'outside.md'), 'x');
    // Windows 上普通用户建不了目录符号链接，用 junction（效果一样，别的系统会忽略这个参数）
    symlinkSync(base, join(vault.root, 'link'), 'junction');
    expect(() => vault.resolve('link/outside.md')).toThrow(/链接/);
    expect(vault.resolve('工作/周报模板.md').rel).toBe('工作/周报模板.md');
  });
});

describe('Journal', () => {
  it('写入、撤销，文件之后被改过就不让撤销', () => {
    const { vault, journal } = setup();
    const path = '工作/周报模板.md';
    const e1 = journal.write(vault, { path, after: '## 本周进展\n1. 最重要的进展\n', summary: '改为三条', reason: 't', actor: 'approved' });
    expect(journal.diff(e1)).toContain('+1. 最重要的进展');
    journal.revert(vault, e1.id);
    expect(readFileSync(join(vault.root, path), 'utf-8')).toContain('完成了什么');
    expect(() => journal.revert(vault, e1.id)).toThrow(/撤销过/);

    const e2 = journal.write(vault, { path: 'Kaze/Inbox/新.md', after: 'hi', summary: '新建', reason: 't', actor: 'kaze' });
    writeFileSync(join(vault.root, 'Kaze/Inbox/新.md'), 'user edited');
    expect(() => journal.revert(vault, e2.id)).toThrow(/之后又被改过/);
    writeFileSync(join(vault.root, 'Kaze/Inbox/新.md'), 'hi');
    journal.revert(vault, e2.id);
    expect(existsSync(join(vault.root, 'Kaze/Inbox/新.md'))).toBe(false);
  });

  it('写入前文件被别人改了就拒绝', () => {
    const { vault, journal } = setup();
    expect(() => journal.write(vault, { path: '工作/周报模板.md', after: 'x', summary: 's', reason: 'r', actor: 'kaze', expectBefore: 'stale' })).toThrow(/刚刚被修改过/);
  });
});

describe('Windows 换行', () => {
  it('读出来统一成 \\n，改的时候哈希对得上，写回保持 \\r\\n', () => {
    const { root, vault, journal } = setup();
    writeFileSync(join(root, '工作', 'crlf.md'), '# 标题\r\n\r\n- 第一条\r\n- 第二条\r\n');
    const note = vault.read('工作/crlf.md')!;
    expect(note.text).toBe('# 标题\n\n- 第一条\n- 第二条\n');
    const expectBefore = createHash('sha256').update(note.text).digest('hex');
    journal.write(vault, { path: '工作/crlf.md', after: note.text.replace('第二条', '改过的第二条'), summary: 's', reason: 'r', actor: 'kaze', expectBefore });
    expect(readFileSync(join(root, '工作', 'crlf.md'), 'utf-8')).toBe('# 标题\r\n\r\n- 第一条\r\n- 改过的第二条\r\n');
    expect(() => journal.write(vault, { path: '工作/crlf.md', after: vault.read('工作/crlf.md')!.text, summary: 's', reason: 'r', actor: 'kaze' })).toThrow(/没有变化/);
  });

  it('各系统的 Obsidian 配置位置', () => {
    expect(obsidianConfig('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a')).toMatch(/AppData.Roaming.obsidian.obsidian\.json$/);
    expect(obsidianConfig('darwin', {}, '/Users/a')).toBe(join('/Users/a', 'Library', 'Application Support', 'obsidian', 'obsidian.json'));
    expect(obsidianConfig('linux', {}, '/home/a')).toBe(join('/home/a', '.config', 'obsidian', 'obsidian.json'));
  });
});

describe('tools', () => {
  function ctxFor(vault: Vault, journal: Journal, answer: boolean) {
    const asked: ApprovalRequest[] = [];
    const index = new NoteIndex();
    index.indexFolder(vault.root);
    const ctx: ToolContext = {
      sessionId: 's1', vault: () => vault, index: () => index, journal,
      confirm: async (req) => { asked.push(req); return answer; },
      webSearchKey: () => undefined, onWrite: () => index.indexFolder(vault.root),
      memory: new MemoryService({ vault, reindexSoon: () => {} } as unknown as Notes, journal),
      searchChats: () => [],
    };
    const tools = Object.fromEntries(buildTools(ctx).map((t) => [t.name, t]));
    const run = async (name: string, args: Record<string, unknown>) => {
      const r = await tools[name].execute('id', args as never);
      return (r.content[0] as { text: string }).text;
    };
    return { run, asked, tools };
  }

  it('Kaze 区域直接写，用户笔记要确认，拒绝就不改', async () => {
    const { vault, journal } = setup();
    const { run, asked, tools } = ctxFor(vault, journal, false);
    expect(tools.web_search).toBeUndefined();
    expect(await run('write_note', { path: 'Kaze/Inbox/读书.md', content: '# 读书', summary: '新建', reason: 'r' })).toContain('已新建');
    expect(asked).toHaveLength(0);

    const out = await run('edit_note', { path: '工作/周报模板.md', old_text: '2. 遇到的问题', new_text: '2. 卡住的地方', summary: '改', reason: 'r' });
    expect(out).toContain('没有同意');
    expect(asked[0].kind === 'edit_note' && asked[0].diff).toContain('+2. 卡住的地方');
    expect(readFileSync(join(vault.root, '工作/周报模板.md'), 'utf-8')).toContain('遇到的问题');
    expect(journal.list()).toHaveLength(1);
  });

  it('同意后写入并进入检索', async () => {
    const { vault, journal } = setup();
    const { run } = ctxFor(vault, journal, true);
    await run('edit_note', { path: '工作/周报模板.md', old_text: '2. 遇到的问题', new_text: '2. 卡住的地方', summary: '改', reason: 'r' });
    expect(journal.list()[0].actor).toBe('approved');
    expect(await run('search', { query: '卡住的地方' })).toContain('工作/周报模板.md');
    await expect(run('read_note', { path: '../x.md' })).rejects.toThrow(/以外/);
  });
});

describe('helpers', () => {
  it('按标题取一节', () => {
    const md = '# A\na\n## B\nb\n### C\nc\n## D\nd';
    expect(extractSection(md, 'B')).toBe('## B\nb\n### C\nc');
    expect(extractSection(md, 'X')).toBeNull();
  });

  it('网页转文字，拒绝内网地址', async () => {
    const { title, text } = htmlToText('<title>T &amp; x</title><script>bad()</script><p>你好</p><p>world</p>');
    expect(title).toBe('T & x');
    expect(text).toBe('你好\nworld');
    await expect(fetchPage('http://127.0.0.1:1/')).rejects.toThrow(/内网/);
    await expect(fetchPage('file:///etc/passwd')).rejects.toThrow(/http/);
  });
});

describe('search by note name', () => {
  it('用笔记文件名能搜到', () => {
    const { vault } = setup();
    const index = new NoteIndex();
    index.indexFolder(vault.root);
    expect(index.search('周报模板')[0]?.path).toBe('工作/周报模板.md');
  });
});
