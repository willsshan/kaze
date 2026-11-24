// Kaze 在工作文件夹里改过的文件：改前改后的全文都存进库，可以逐个撤销，也可以按对话轮次批量回滚。
// 撤销前先核对文件现在的内容还是 Kaze 改完的样子，之后被别人（或 Kaze 自己）又改过就不动它。
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import type { DB } from '../sqlite.ts';
import { unifiedDiff } from '../vault/journal.ts';
import { Workspace, WorkspaceError } from './workspace.ts';

/** 删除文件在 workspace_changes.after 列（NOT NULL）中的哨兵值（使用 Unicode 非字符包裹，兼容 node:sqlite C 字符串绑定且绝不与正常文件冲突） */
export const DELETED_SENTINEL = '\uFDD0__KAZE_FILE_DELETED_SENTINEL_7f9a2c__\uFDEF';
export const isDeletedAfter = (after: string | null): boolean => after === null || after === DELETED_SENTINEL;

export type Change = {
  id: number; sessionId: string; root: string; path: string;
  before: string | null; after: string; createdAt: number; revertedAt: number | null;
};

/** 改的是服务器上的文件时，root 记成 ssh:<服务器 id>，path 是服务器上的绝对路径 */
export const SERVER_ROOT = 'ssh:';
export const serverOfRoot = (root: string) => (root.startsWith(SERVER_ROOT) ? root.slice(SERVER_ROOT.length) : null);

/** 读写服务器上的文件（撤销服务器上的改动时用），见 ssh/tools.ts */
export type RemoteFiles = {
  read(serverId: string, path: string): Promise<string | null>;
  write(serverId: string, path: string, content: string | null): Promise<void>;
};

export type ChangeSummary = {
  id: number; path: string; isNew: boolean; isDeleted?: boolean; added: number; removed: number; createdAt: number;
  /** 改的是哪台服务器上的文件（服务器 id）；电脑上的文件没有 */
  server?: string;
  reverted: boolean;
  /** 文件现在还是 Kaze 改完的样子，能撤销 */
  canRevert: boolean;
};

/** 统计 diff 的增删行数 */
export function countDiff(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) added++;
    else if (l.startsWith('-') && !l.startsWith('---')) removed++;
  }
  return { added, removed };
}

const toChange = (r: Record<string, never>): Change => ({
  id: r.id, sessionId: r.session_id, root: r.root, path: r.path, before: r.before ?? null, after: r.after,
  createdAt: r.created_at, revertedAt: r.reverted_at ?? null,
});

export class Changes {
  /** 撤销服务器上的改动要用；没有接上服务器功能时为空 */
  remote?: RemoteFiles;

  constructor(private readonly db: DB) {}

  record(c: { sessionId: string; root: string; path: string; before: string | null; after: string | null }): number {
    const storedAfter = c.after === null ? DELETED_SENTINEL : c.after;
    const r = this.db
      .prepare('INSERT INTO workspace_changes (session_id, root, path, before, after, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(c.sessionId, c.root, c.path, c.before, storedAfter, Date.now());
    return Number(r.lastInsertRowid);
  }

  get(id: number): Change | undefined {
    const r = this.db.prepare('SELECT * FROM workspace_changes WHERE id = ?').get(id) as Record<string, never> | undefined;
    return r && toChange(r);
  }

  /** 记录里的路径是文件夹里的相对路径，或整台电脑模式下的 ~/… 和绝对路径，都按整台电脑模式解析 */
  private ws(c: Change): Workspace {
    return new Workspace(c.root, { computer: true });
  }

  private current(c: Change): string | null {
    const abs = this.ws(c).resolve(c.path).abs;
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  private expectedDisk(c: Change): string | null {
    return isDeletedAfter(c.after) ? null : c.after;
  }

  private canRevert(c: Change): boolean {
    if (c.revertedAt) return false;
    // 服务器上的文件要连上去才知道现在是什么样，撤销时再核对
    if (serverOfRoot(c.root)) return true;
    try {
      return this.current(c) === this.expectedDisk(c);
    } catch {
      return false;
    }
  }

  summarize(c: Change): ChangeSummary {
    const deleted = isDeletedAfter(c.after);
    const afterForDiff = deleted ? null : c.after;
    return {
      id: c.id,
      path: c.path,
      isNew: c.before === null && !deleted,
      ...(deleted ? { isDeleted: true } : {}),
      createdAt: c.createdAt,
      reverted: !!c.revertedAt,
      canRevert: this.canRevert(c),
      ...countDiff(unifiedDiff(c.path, c.before, afterForDiff)),
      ...(serverOfRoot(c.root) ? { server: serverOfRoot(c.root)! } : {}),
    };
  }

  list(sessionId: string): ChangeSummary[] {
    return (this.db.prepare('SELECT * FROM workspace_changes WHERE session_id = ? ORDER BY id').all(sessionId) as Record<string, never>[])
      .map((r) => this.summarize(toChange(r)));
  }

  diff(id: number): { path: string; diff: string; isNew: boolean; isDeleted?: boolean } {
    const c = this.get(id);
    if (!c) throw new WorkspaceError('没有这条改动');
    const deleted = isDeletedAfter(c.after);
    return {
      path: c.path,
      diff: unifiedDiff(c.path, c.before, deleted ? null : c.after),
      isNew: c.before === null && !deleted,
      ...(deleted ? { isDeleted: true } : {}),
    };
  }

  /** 撤销：恢复成改之前的内容；原来没有这个文件就删掉；被删的文件恢复原内容 */
  async revert(id: number): Promise<ChangeSummary> {
    const c = this.get(id);
    if (!c) throw new WorkspaceError('没有这条改动');
    if (c.revertedAt) throw new WorkspaceError('这条改动已经撤销过了');
    const expected = this.expectedDisk(c);
    const server = serverOfRoot(c.root);
    if (server) {
      if (!this.remote) throw new WorkspaceError('现在连不了服务器');
      if ((await this.remote.read(server, c.path)) !== expected) {
        throw new WorkspaceError(`服务器上的 ${c.path} 在这之后又被改过了，不能直接撤销。如果是 Kaze 后面又改了它，先撤销后面那次`);
      }
      await this.remote.write(server, c.path, c.before);
      this.db.prepare('UPDATE workspace_changes SET reverted_at = ? WHERE id = ?').run(Date.now(), id);
      return this.summarize({ ...c, revertedAt: Date.now() });
    }
    const ws = this.ws(c);
    const { abs } = ws.resolve(c.path);
    if (this.current(c) !== expected) {
      throw new WorkspaceError(`${c.path} 在这之后又被改过了，不能直接撤销。如果是 Kaze 后面又改了它，先撤销后面那次`);
    }
    if (c.before === null) {
      if (existsSync(abs)) unlinkSync(abs);
    } else {
      ws.writeRaw(abs, c.before);
    }
    this.db.prepare('UPDATE workspace_changes SET reverted_at = ? WHERE id = ?').run(Date.now(), id);
    return this.summarize({ ...c, revertedAt: Date.now() });
  }

  /**
   * 按轮次回退：把 sessionId 在 sinceMs 之后产生的所有本地未撤销文件改动按逆序（id DESC）一一回滚并清掉记录。
   * 若某个文件后来被用户手动修改过，安全跳过该文件并计入 skippedFiles，绝不强行覆盖用户的手改内容。
   */
  revertSince(sessionId: string, sinceMs: number): { revertedFiles: number; skippedFiles: string[] } {
    const rows = (this.db
      .prepare('SELECT * FROM workspace_changes WHERE session_id = ? AND created_at >= ? ORDER BY id DESC')
      .all(sessionId, sinceMs) as Record<string, never>[]).map(toChange);

    const revertedSet = new Set<string>();
    const skippedSet = new Set<string>();
    const delStmt = this.db.prepare('DELETE FROM workspace_changes WHERE id = ?');

    for (const c of rows) {
      if (!c.revertedAt && !serverOfRoot(c.root)) {
        try {
          const ws = this.ws(c);
          const { abs } = ws.resolve(c.path);
          const cur = existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
          if (cur === this.expectedDisk(c)) {
            if (c.before === null) {
              if (existsSync(abs)) unlinkSync(abs);
            } else {
              ws.writeRaw(abs, c.before);
            }
            revertedSet.add(c.path);
          } else {
            skippedSet.add(c.path);
          }
        } catch {
          skippedSet.add(c.path);
        }
      }
      delStmt.run(c.id);
    }
    return { revertedFiles: revertedSet.size, skippedFiles: [...skippedSet] };
  }
}
