import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../src/store.ts';
import { ConfigStore } from '../src/config.ts';
import { Journal } from '../src/vault/journal.ts';
import { Notes } from '../src/vault/notes.ts';
import { fileName, fitTranscript, freePath, linkedNote, noteFolders, parseNote, redact, renderForNote, renderNote, saveNote } from '../src/notes/session-note.ts';

const user = (text: string) => ({ role: 'user', content: text, timestamp: 0 }) as unknown as AgentMessage;
const kaze = (text: string, calls: { name: string; arguments: object }[] = []) =>
  ({ role: 'assistant', content: [{ type: 'text', text }, ...calls.map((c, i) => ({ type: 'toolCall', id: `t${i}`, ...c }))] }) as unknown as AgentMessage;
const result = (text: string) => ({ role: 'toolResult', toolCallId: 't0', toolName: 'read_note', content: [{ type: 'text', text }], isError: false }) as unknown as AgentMessage;

describe('整理成笔记：文本处理', () => {
  it('解析标题、标签和正文，去掉外层代码块', () => {
    const n = parseNote('```markdown\n# Nginx 502：keepalive 超时\n标签：排错, nginx，线上故障\n\n结论：调大超时。\n\n## 根因\n...\n```');
    expect(n.title).toBe('Nginx 502：keepalive 超时');
    expect(n.tags).toEqual(['排错', 'nginx', '线上故障']);
    expect(n.body.startsWith('结论：调大超时。')).toBe(true);
  });

  it('去掉被抄进小节标题的写作提示，别的标题不动', () => {
    const n = parseNote('# T\n\n## 解决方法（具体的命令、代码改动、配置，放进代码块）\nx\n## 根因 —— 真正的原因\ny\n## 方案 A（Redis）\nz');
    expect(n.body).toContain('## 解决方法\nx');
    expect(n.body).toContain('## 根因\ny');
    expect(n.body).toContain('## 方案 A（Redis）');
  });

  it('隐去像密钥、密码、带凭据连接串的内容', () => {
    const { text, count } = redact('key 是 sk-abcdefghijklmnopqrstuv，password: hunter22\n连接 postgres://app:S3cret@db:5432/x\n普通文字 token 很多');
    expect(text).not.toMatch(/sk-abc|hunter22|S3cret/);
    expect(text).toContain('postgres://app:***@db');
    expect(text).toContain('普通文字 token 很多');
    expect(count).toBe(3);
  });

  it('组装 YAML 头，文件名去掉非法字符', () => {
    const md = renderNote({ title: 'A: B', tags: ['排错', 'c#'], body: '正文', date: '2026-10-18', source: 'Kaze 对话「x」' });
    expect(md).toMatch(/^---\ntitle: "A: B"\ndate: 2026-10-18\ntags: \[排错, "c#"\]\nsource: /);
    expect(md).toContain('\n# A: B\n\n正文\n');
    expect(fileName('Redis/连接 * 超时?')).toBe('Redis 连接 超时.md');
    expect(fileName('  ')).toBe('对话笔记.md');
  });

  it('对话记录带上工具调用和截断的工具结果，太长时保留开头和结尾', () => {
    const msgs = [user('线上 502 了'), kaze('我先看看配置', [{ name: 'read_note', arguments: { path: 'nginx.md' } }]), result('x'.repeat(2000)), kaze('原因是 keepalive')];
    const t = renderForNote(msgs);
    expect(t).toContain('【用户】线上 502 了');
    expect(t).toContain('【Kaze 读了');
    expect(t).toMatch(/【工具结果】x{600}…/);
    const long = fitTranscript([user('开头的问题'), ...Array.from({ length: 200 }, (_, i) => kaze(`中间第 ${i} 段 ${'很长'.repeat(100)}`)), kaze('最后的结论')], 5000);
    expect(long.length).toBeLessThan(5100);
    expect(long).toContain('开头的问题');
    expect(long).toContain('最后的结论');
    expect(long).toContain('已省略');
  });
});

describe('整理成笔记：保存', () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-note-'));
    const root = join(dir, 'vault');
    mkdirSync(join(root, '工作', '复盘'), { recursive: true });
    writeFileSync(join(root, '工作', '已有.md'), '# 别人的笔记\n');
    const store = new Store(':memory:');
    const config = new ConfigStore(dir);
    const notes = new Notes(dir);
    notes.open(root);
    const journal = new Journal(store.db, join(dir, 'blobs'));
    const s = store.createSession();
    store.renameSession(s.id, '排查 502');
    return { root, store, config, notes, journal, gateway: null as never, sid: s.id };
  }

  it('新建、再次保存时更新同一篇，并且记进改动记录', () => {
    const d = setup();
    const a = saveNote(d, d.sid, { path: '工作/复盘/Nginx 502.md', content: '# Nginx 502\n\n第一版\n' });
    expect(a.updated).toBe(false);
    expect(readFileSync(join(d.root, '工作/复盘/Nginx 502.md'), 'utf-8')).toContain('第一版');
    expect(linkedNote(d.store, d.notes.vault, d.sid)).toBe('工作/复盘/Nginx 502.md');
    expect(d.config.get().noteFolder).toBe('工作/复盘');
    const b = saveNote(d, d.sid, { path: '工作/复盘/Nginx 502.md', content: '# Nginx 502\n\n第二版\n' });
    expect(b.updated).toBe(true);
    const log = d.journal.list();
    expect(log.map((e) => e.summary)).toEqual(['更新对话笔记《Nginx 502》', '把对话整理成笔记《Nginx 502》']);
    expect(log[0].actor).toBe('user');
    expect(log[0].tool).toBe('session-note');
    d.notes.close();
  });

  it('不覆盖别的同名笔记，不能写到库外', () => {
    const d = setup();
    expect(() => saveNote(d, d.sid, { path: '工作/已有.md', content: '# x\n' })).toThrow(/已经有一篇/);
    expect(readFileSync(join(d.root, '工作/已有.md'), 'utf-8')).toBe('# 别人的笔记\n');
    expect(() => saveNote(d, d.sid, { path: '../外面.md', content: '# x\n' })).toThrow(/以外/);
    expect(() => saveNote(d, d.sid, { path: '工作/x.txt', content: '# x\n' })).toThrow(/\.md/);
    expect(freePath(d.notes.vault!, '工作', '已有.md')).toBe('工作/已有 2.md');
    expect(noteFolders(d.notes.vault!)).toEqual(expect.arrayContaining(['工作', '工作/复盘']));
    d.notes.close();
  });
});
