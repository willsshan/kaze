import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Windows CI 上并发拉起大量隔离进程叠加 Defender 扫描，普通文件/SQLite 测试偶发超过默认 5s；
    // 统一将默认单测超时提升至 20s 并在 Windows 上限制并发 worker 数，彻底消除偶发超时误报
    testTimeout: 20_000,
    ...(process.platform === 'win32' ? { maxWorkers: 4 } : {}),
  },
});
