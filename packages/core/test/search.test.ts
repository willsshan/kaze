import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NoteIndex, chunkMarkdown, cjkNgrams, matchQuery } from '../src/index.ts';

describe('cjk', () => {
  it('切出 2 字和 3 字片段', () => {
    expect(cjkNgrams('记忆系统')).toEqual(['记忆', '忆系', '系统', '记忆系', '忆系统']);
  });
  it('查询同时保留英文词和中文片段', () => {
    const q = matchQuery('Kaze 的记忆');
    expect(q).toContain('"kaze"');
    expect(q).toContain('"记忆"');
  });
});

describe('chunkMarkdown', () => {
  it('按标题切块并跳过 frontmatter', () => {
    const chunks = chunkMarkdown('a/调研.md', '---\ntitle: x\n---\n开头\n## 记忆\n内容一\n## 安全\n内容二\n');
    expect(chunks.map((c) => c.heading)).toEqual(['调研', '记忆', '安全']);
  });
});

describe('NoteIndex', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('中文检索命中正确段落，并且增量索引只重建改动的文件', () => {
    dir = mkdtempSync(join(tmpdir(), 'kaze-'));
    mkdirSync(join(dir, '.obsidian'));
    writeFileSync(join(dir, '.obsidian', 'x.md'), '不该被索引的记忆系统');
    writeFileSync(join(dir, '读书.md'), '## 记忆曲线\n近期记忆鲜明，远期逐渐淡化。\n## 习惯养成\n每天进步一点点。');
    writeFileSync(join(dir, '日记.md'), '今天吃了火锅。');
    const idx = new NoteIndex();
    expect(idx.indexFolder(dir)).toBe(2);

    const hits = idx.search('记忆怎么淡化');
    expect(hits[0]).toMatchObject({ path: '读书.md', heading: '记忆曲线' });
    expect(hits.some((h) => h.path.includes('.obsidian'))).toBe(false);

    expect(idx.indexFolder(dir)).toBe(0);
    writeFileSync(join(dir, '日记.md'), '今天讨论了恶意技能的问题。');
    expect(idx.indexFolder(dir)).toBe(1);
    expect(idx.search('恶意技能').map((h) => h.path)).toContain('日记.md');
  });
});
