// 笔记全文索引：按标题把 Markdown 切块，存进 SQLite FTS5，检索时只返回片段。
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { toLf } from '../vault/vault.ts';
import { indexText, matchQuery } from './cjk.ts';
import { openDb, tx, type DB } from '../sqlite.ts';

export type Chunk = { path: string; heading: string; text: string };
export type Hit = { path: string; heading: string; snippet: string; score: number };

const SKIP_DIRS = new Set(['.git', '.obsidian', '.trash', 'node_modules']);
const SNIPPET_CHARS = 300;
/** 2：文件名计入标题列 */
const INDEX_VERSION = 2;

/** 按 Markdown 标题切块；没有标题的开头部分用文件名作标题。 */
export function chunkMarkdown(path: string, md: string): Chunk[] {
  const body = md.replace(/^---\n[\s\S]*?\n---\n/, '');
  const chunks: Chunk[] = [];
  let heading = path.replace(/\.md$/, '').split('/').at(-1)!;
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join('\n').trim();
    if (text) chunks.push({ path, heading, text });
    lines = [];
  };
  for (const line of body.split('\n')) {
    const m = line.match(/^#{1,6}\s+(.*)$/);
    if (m) {
      flush();
      heading = m[1].trim();
    } else {
      lines.push(line);
    }
  }
  flush();
  return chunks;
}

export function listMarkdown(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.md')) out.push(full);
    }
  };
  walk(root);
  return out;
}

export class NoteIndex {
  readonly db: DB;

  constructor(dbPath = ':memory:') {
    this.db = openDb(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (path TEXT PRIMARY KEY, hash TEXT NOT NULL, mtime INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS note_chunks (id INTEGER PRIMARY KEY, path TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS note_chunks_path ON note_chunks(path);
      CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(heading, body, content='', contentless_delete=1);
    `);
    // 索引格式变了就清空重建（索引随时可以从笔记重新生成）
    const v = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (v < INDEX_VERSION) {
      this.db.exec(`DELETE FROM notes; DELETE FROM note_chunks; DELETE FROM note_fts; PRAGMA user_version = ${INDEX_VERSION};`);
    }
  }

  /** 增量索引：内容哈希没变的文件跳过。返回实际重建的文件数。 */
  indexFolder(root: string): number {
    const files = listMarkdown(root);
    const seen = new Set<string>();
    let changed = 0;
    const getNote = this.db.prepare('SELECT hash FROM notes WHERE path = ?');
    const reindex = (rel: string, md: string, hash: string, mtime: number) => tx(this.db, () => {
      this.removeNote(rel);
      const insChunk = this.db.prepare('INSERT INTO note_chunks (path, heading, text) VALUES (?, ?, ?)');
      const insFts = this.db.prepare('INSERT INTO note_fts (rowid, heading, body) VALUES (?, ?, ?)');
      // 文件名也算进标题列：用笔记名就能搜到这篇
      const title = rel.replace(/\.md$/, '').split('/').at(-1)!;
      for (const c of chunkMarkdown(rel, md)) {
        const { lastInsertRowid } = insChunk.run(c.path, c.heading, c.text);
        insFts.run(Number(lastInsertRowid), indexText(c.heading === title ? title : `${title} ${c.heading}`), indexText(c.text));
      }
      this.db.prepare('INSERT OR REPLACE INTO notes (path, hash, mtime) VALUES (?, ?, ?)').run(rel, hash, mtime);
    });
    for (const full of files) {
      const rel = relative(root, full).split(sep).join('/');
      seen.add(rel);
      const md = toLf(readFileSync(full, 'utf-8'));
      const hash = createHash('sha1').update(md).digest('hex');
      const prev = getNote.get(rel) as { hash: string } | undefined;
      if (prev?.hash === hash) continue;
      reindex(rel, md, hash, Math.round(statSync(full).mtimeMs));
      changed++;
    }
    for (const { path } of this.db.prepare('SELECT path FROM notes').all() as unknown as { path: string }[]) {
      if (!seen.has(path)) tx(this.db, () => this.removeNote(path));
    }
    return changed;
  }

  private removeNote(path: string) {
    const ids = this.db.prepare('SELECT id FROM note_chunks WHERE path = ?').all(path) as unknown as { id: number }[];
    const del = this.db.prepare('DELETE FROM note_fts WHERE rowid = ?');
    for (const { id } of ids) del.run(id);
    this.db.prepare('DELETE FROM note_chunks WHERE path = ?').run(path);
    this.db.prepare('DELETE FROM notes WHERE path = ?').run(path);
  }

  search(query: string, limit = 5): Hit[] {
    const match = matchQuery(query);
    if (!match) return [];
    // 标题命中权重更高；bm25 越小越相关。
    const rows = this.db
      .prepare(
        `SELECT c.path, c.heading, c.text, bm25(note_fts, 3.0, 1.0) AS score
         FROM note_fts JOIN note_chunks c ON c.id = note_fts.rowid
         WHERE note_fts MATCH ? ORDER BY score LIMIT ?`,
      )
      .all(match, limit) as unknown as { path: string; heading: string; text: string; score: number }[];
    return rows.map((r) => ({ path: r.path, heading: r.heading, snippet: snippet(r.text, query), score: r.score }));
  }
}

/** 取命中词附近的一段，最多 300 字。 */
function snippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= SNIPPET_CHARS) return flat;
  const probes = Array.from(query.replace(/\s+/g, '')).slice(0, 4).join('');
  let at = -1;
  for (let len = probes.length; len >= 2 && at < 0; len--) at = flat.indexOf(probes.slice(0, len));
  const start = Math.max(0, (at < 0 ? 0 : at) - 60);
  return (start > 0 ? '…' : '') + flat.slice(start, start + SNIPPET_CHARS) + '…';
}
