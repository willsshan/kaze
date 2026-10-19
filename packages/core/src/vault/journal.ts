// 写入日志：Kaze 对笔记文件夹的每一次写入都先记账再落盘，之后可以逐条查看 diff、撤销。
// 改前改后的全文按 sha256 存在 <数据目录>/blobs/，同样的内容只存一份。记录保留 KEEP_DAYS 天，过期的连同全文一起清掉。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { DB } from '../sqlite.ts';
import { VaultError, toLf, type Vault } from './vault.ts';

export type Actor = 'kaze' | 'approved' | 'revert' | 'user';

export type JournalEntry = {
  id: number;
  createdAt: number;
  root: string;
  path: string;
  beforeHash: string | null;
  afterHash: string | null;
  summary: string;
  reason: string;
  actor: Actor;
  sessionId: string | null;
  tool: string | null;
  revertedBy: number | null;
};

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const patch = createTwoFilesPatch(path, path, before ?? '', after ?? '', '', '', { context: 3 });
  // 去掉文件头，只留 @@ 块
  const lines = patch.split('\n');
  const first = lines.findIndex((l) => l.startsWith('@@'));
  return first < 0 ? '' : lines.slice(first).join('\n').trimEnd();
}

/** 改动记录保留多久：超过就不能再撤销，存的旧版本全文也删掉 */
export const KEEP_DAYS = 90;

export class Journal {
  constructor(private readonly db: DB, private readonly blobDir: string) {
    mkdirSync(blobDir, { recursive: true });
  }

  private putBlob(text: string): string {
    const hash = sha256(text);
    const file = join(this.blobDir, hash);
    if (!existsSync(file)) writeFileSync(file, text);
    return hash;
  }

  blob(hash: string | null): string | null {
    return hash ? readFileSync(join(this.blobDir, hash), 'utf-8') : null;
  }

  /**
   * 写入一篇笔记（after 为 null 表示删除）。expectBefore 是调用方读到的内容哈希，
   * 文件在这期间被用户改过就拒绝写入，避免覆盖用户正在编辑的内容。
   */
  write(vault: Vault, w: {
    path: string; after: string | null; summary: string; reason: string; actor: Actor;
    sessionId?: string | null; tool?: string | null; expectBefore?: string | null;
  }): JournalEntry {
    const { abs, rel } = vault.resolve(w.path);
    const before = existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
    const beforeHash = before === null ? null : sha256(before);
    // 调用方读到的是统一成 \n 的内容，原文件可能是 \r\n：两种哈希都认
    if (w.expectBefore !== undefined && w.expectBefore !== beforeHash && (before === null || w.expectBefore !== sha256(toLf(before)))) {
      throw new VaultError(`${rel} 刚刚被修改过，请重新读取后再改`);
    }
    // 原文件用 \r\n 换行的，写回时保持
    if (w.after !== null && before?.includes('\r\n') && !w.after.includes('\r')) w = { ...w, after: w.after.replace(/\n/g, '\r\n') };
    if (before === w.after || (before !== null && w.after !== null && toLf(before) === toLf(w.after))) throw new VaultError('内容没有变化');
    const stored = before === null ? null : this.putBlob(before);
    const afterHash = w.after === null ? null : this.putBlob(w.after);

    if (w.after === null) rmSync(abs);
    else {
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.kaze-tmp`;
      writeFileSync(tmp, w.after);
      renameSync(tmp, abs);
    }
    const now = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO write_journal (created_at, root, path, before_hash, after_hash, summary, reason, actor, session_id, tool)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(now, vault.root, rel, stored, afterHash, w.summary, w.reason, w.actor, w.sessionId ?? null, w.tool ?? null);
    return this.get(Number(lastInsertRowid))!;
  }

  /** 删掉过期的记录，再删掉没有任何记录用到的全文（包括用户删掉的笔记的旧版本）。返回删了几个文件 */
  prune(now = Date.now()): number {
    this.db.prepare('DELETE FROM write_journal WHERE created_at < ?').run(now - KEEP_DAYS * 86_400_000);
    const used = new Set<string>();
    for (const r of this.db.prepare('SELECT before_hash AS b, after_hash AS a FROM write_journal').all() as { b: string | null; a: string | null }[]) {
      if (r.b) used.add(r.b);
      if (r.a) used.add(r.a);
    }
    let removed = 0;
    for (const name of readdirSync(this.blobDir)) {
      if (/^[0-9a-f]{64}$/.test(name) && !used.has(name)) {
        rmSync(join(this.blobDir, name), { force: true });
        removed++;
      }
    }
    return removed;
  }

  list(limit = 200): JournalEntry[] {
    return (this.db.prepare('SELECT * FROM write_journal ORDER BY id DESC LIMIT ?').all(limit) as Record<string, never>[]).map(toEntry);
  }

  get(id: number): JournalEntry | undefined {
    const r = this.db.prepare('SELECT * FROM write_journal WHERE id = ?').get(id) as Record<string, never> | undefined;
    return r && toEntry(r);
  }

  diff(e: JournalEntry): string {
    return unifiedDiff(e.path, this.blob(e.beforeHash), this.blob(e.afterHash));
  }

  /** 撤销一条写入：文件之后又被改过就拒绝，免得把后来的改动一起抹掉。 */
  revert(vault: Vault, id: number): JournalEntry {
    const e = this.get(id);
    if (!e) throw new VaultError('没有这条记录');
    if (e.revertedBy) throw new VaultError('这条改动已经撤销过了');
    if (e.root !== vault.root) throw new VaultError('这条改动属于另一个笔记文件夹');
    const { abs } = vault.resolve(e.path);
    const current = existsSync(abs) ? sha256(readFileSync(abs, 'utf-8')) : null;
    if (current !== e.afterHash) throw new VaultError('这篇笔记之后又被改过，不能直接撤销。请先撤销后面的改动，或手动修改。');
    const undo = this.write(vault, {
      path: e.path, after: this.blob(e.beforeHash), summary: `撤销：${e.summary}`, reason: '在改动记录里撤销', actor: 'revert',
      sessionId: e.sessionId,
    });
    this.db.prepare('UPDATE write_journal SET reverted_by = ? WHERE id = ?').run(undo.id, id);
    return undo;
  }
}

function toEntry(r: Record<string, never>): JournalEntry {
  return {
    id: r.id, createdAt: r.created_at, root: r.root, path: r.path, beforeHash: r.before_hash, afterHash: r.after_hash,
    summary: r.summary, reason: r.reason, actor: r.actor, sessionId: r.session_id, tool: r.tool, revertedBy: r.reverted_by,
  };
}
