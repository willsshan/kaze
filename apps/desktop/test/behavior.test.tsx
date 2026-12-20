import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { BehaviorPanel } from '../src/renderer/src/behavior.tsx';
import { newMetrics } from '../../../packages/core/src/agent/metrics.ts';

it('概览按总次数而非每日百分比的平均值展示，空分母不产生虚假命中率', () => {
  const base = { ...newMetrics(), turns: 1, direct: 1, day: '2026-01-01', durationMs: 1000 };
  const rows = [base, { ...base, day: '2026-01-02', turns: 3, direct: 0, durationMs: 7000,
    calls: 5, ineffective: 2, reviews: 4, asked: 1, denied: 2, reused: 3 }];
  const html = renderToStaticMarkup(<BehaviorPanel days={rows} />);
  expect(html).toContain('25.0%');
  expect(html).toContain('40.0%');
  expect(html).toContain('75.0%');
  expect(html).toContain('2.0 秒');
  expect(html).toContain('—');
  expect(html).not.toMatch(/NaN|Infinity/);
  expect(rows[0].turns).toBe(1);
});

it('空记录和读取失败分别提示', () => {
  expect(renderToStaticMarkup(<BehaviorPanel days={[]} />)).toContain('还没有行为记录');
  expect(renderToStaticMarkup(<BehaviorPanel days={null} />)).toContain('暂时无法读取');
});
