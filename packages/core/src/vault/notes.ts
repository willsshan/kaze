// 当前连接的笔记文件夹及其索引。文件夹里有改动（用户在 Obsidian 里编辑、Kaze 写入）时自动增量重建索引。
import { createHash } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { NoteIndex } from '../search/note-index.ts';
import { Vault } from './vault.ts';

export type NotesStatus = { path: string | null; notes: number; indexing: boolean; error?: string };

export class Notes {
  vault: Vault | null = null;
  index: NoteIndex | null = null;
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private indexing = false;
  private error: string | undefined;

  constructor(private readonly dataDir: string) {}

  /** 切换到某个文件夹（create 为 true 时不存在就新建）；传 null 断开。 */
  open(path: string | null, create = false) {
    this.close();
    this.error = undefined;
    if (!path) return;
    if (!existsSync(path) && !create) {
      this.error = `找不到笔记文件夹：${path}`;
      return;
    }
    this.vault = Vault.init(path);
    // 每个文件夹一个索引库，换文件夹不会串
    const id = createHash('sha1').update(this.vault.root).digest('hex').slice(0, 12);
    this.index = new NoteIndex(join(this.dataDir, `index-${id}.db`));
    this.reindexNow();
    try {
      this.watcher = watch(this.vault.root, { recursive: true }, (_e, file) => {
        if (file && !String(file).split(/[\\/]/).some((p) => p.startsWith('.'))) this.reindexSoon();
      });
    } catch {
      // 监听失败不影响使用，只是外部改动要等下次写入或重启才进索引
    }
  }

  reindexSoon(delay = 1500) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reindexNow(), delay);
  }

  reindexNow() {
    if (!this.vault || !this.index) return;
    this.indexing = true;
    try {
      this.index.indexFolder(this.vault.root);
      this.error = undefined;
    } catch (e) {
      this.error = `索引失败：${(e as Error).message}`;
    } finally {
      this.indexing = false;
    }
  }

  status(): NotesStatus {
    const notes = this.index ? (this.index.db.prepare('SELECT count(*) AS n FROM notes').get() as { n: number }).n : 0;
    return { path: this.vault?.root ?? null, notes, indexing: this.indexing, ...(this.error ? { error: this.error } : {}) };
  }

  close() {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
    this.index?.db.close();
    this.index = null;
    this.vault = null;
  }
}
