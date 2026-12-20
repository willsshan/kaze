import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/core/benchmark/replay.ts'],
    testTimeout: 30_000,
    sequence: { concurrent: false },
  },
});
