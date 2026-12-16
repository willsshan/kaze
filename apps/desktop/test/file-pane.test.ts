import { describe, expect, it } from 'vitest';
import { filePaneSize } from '../src/renderer/src/file-pane.tsx';

describe('右侧文件栏宽度', () => {
  it('默认宽度适应聊天区，允许用户拖过原来的 480px 上限', () => {
    expect(filePaneSize(900, null).width).toBe(414);
    expect(filePaneSize(1400, null).width).toBe(480);
    expect(filePaneSize(1400, 880).width).toBe(880);
  });

  it('限制过窄和过宽的拖动，给对话区留出空间', () => {
    expect(filePaneSize(900, 12).width).toBe(220);
    expect(filePaneSize(900, 1800).width).toBe(560);
    expect(filePaneSize(572, 560).width).toBe(309);
    expect(filePaneSize(900, 560).width).toBe(560);
  });

  it('极窄和暂时隐藏的视图不会产生负宽度或超出容器', () => {
    for (const available of [0, 80, 360, 519]) {
      const result = filePaneSize(available, 880);
      expect(result.compact).toBe(true);
      expect(result.width).toBeGreaterThanOrEqual(0);
      expect(result.width).toBeLessThanOrEqual(available);
    }
  });
});
