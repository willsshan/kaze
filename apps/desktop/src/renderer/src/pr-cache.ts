import type { PullRequestOverview } from './api.ts';

// 仅缓存最近一次主动打开的 PR 页。手动刷新和写操作不复用旧结果。
export class PrCache<T> {
  private entry?: { key: string; pending: Promise<T>; expires: number };

  load(key: string, fetch: () => Promise<T>, reuse: boolean) {
    if (reuse && this.entry?.key === key && Date.now() < this.entry.expires) return this.entry.pending;
    const entry = { key, pending: fetch(), expires: Infinity };
    this.entry = entry;
    entry.pending.then(() => { entry.expires = Date.now() + 30_000; }, () => {
      if (this.entry === entry) this.invalidate();
    });
    return entry.pending;
  }

  invalidate() { this.entry = undefined; }
}

export const prCache = new PrCache<PullRequestOverview>();
