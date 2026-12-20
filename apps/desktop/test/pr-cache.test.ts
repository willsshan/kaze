import { expect, it, vi } from 'vitest';
import { PrCache } from '../src/renderer/src/pr-cache.ts';

it('PR 视图按需加载、合并并发读取，刷新、切换范围或失效后重新请求', async () => {
  const cache = new PrCache<number>();
  const load = vi.fn(async () => 1);
  expect(load).not.toHaveBeenCalled();
  const first = cache.load('A/main', load, true);
  expect(cache.load('A/main', load, true)).toBe(first);
  await first;
  await cache.load('A/main', load, true);
  expect(load).toHaveBeenCalledOnce();
  await cache.load('A/main', load, false);
  await cache.load('B/main', load, true);
  await cache.load('B/dev', load, true);
  cache.invalidate();
  await cache.load('B/dev', load, true);
  expect(load).toHaveBeenCalledTimes(5);
});

it('PR 查询失败可以重试，成功后缓存 30 秒', async () => {
  vi.useFakeTimers();
  try {
    const cache = new PrCache<number>();
    const load = vi.fn(async () => 1).mockRejectedValueOnce(new Error('offline'));
    await expect(cache.load('A', load, true)).rejects.toThrow('offline');
    await cache.load('A', load, true);
    vi.advanceTimersByTime(30_001);
    await cache.load('A', load, true);
    expect(load).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});
