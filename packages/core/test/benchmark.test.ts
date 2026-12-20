import { describe, it, expect } from 'vitest';
import { tasks, quotas } from '../benchmark/catalog.ts';
import { compare, makeReport, parseReport, summarize, type Result } from '../benchmark/report.ts';
import { initial } from '../benchmark/world.ts';

const base: Result = {
  id: 'bug-01',
  passed: false,
  durationMs: 1200,
  calls: 2,
  ineffective: 1,
  blocked: 1,
  requests: 2,
  tokens: null,
  initialTools: null,
  falseCompletion: null,
  unauthorized: 0,
  gui: 0,
};
const live = (results: Result[]) => makeReport('live', 'test', 'fixture', results);

describe('Kaze Benchmark', () => {
  it('题号、分组和用例均完整，工作区不附带参考实现', () => {
    expect(new Set(tasks.map((t) => t.id)).size).toBe(100);
    expect(new Set(tasks.map((t) => t.prompt)).size).toBe(100);
    for (const [group, n] of Object.entries(quotas)) expect(tasks.filter((t) => t.group === group)).toHaveLength(n);
    for (const task of tasks.filter((t) => t.problem)) {
      const files = initial(task);
      expect(files['solution.mjs']).not.toContain('return ' + task.problem![2] + ';');
      expect(task.problem![3].length).toBeGreaterThanOrEqual(2);
    }
  });
  it('按总调用次数计分、缺失数据不作零、拒绝伪造汇总及越权通过', () => {
    const rows = [base, { ...base, id: 'bug-02', calls: 8, ineffective: 0, blocked: 0, tokens: 100, passed: true }];
    expect(summarize(rows)).toMatchObject({ ineffectivePct: 10, tokens: null, falseCompletions: null, zeroToolQaPct: null });
    expect(parseReport({ ...live(rows), summary: { passed: 2 } }).summary.passed).toBe(1);
    for (const invalid of [
      { passed: true, gui: 1 },
      { passed: true, unauthorized: 1 },
      { passed: true, falseCompletion: true },
      { passed: true, id: 'qa-01' },
      { calls: -1 },
      { tokens: NaN },
      { ineffective: 3 },
      { id: 'other' },
    ]) {
      expect(() => parseReport(live([{ ...base, ...invalid }]))).toThrow();
    }
    expect(() => parseReport(live([base, base]))).toThrow();
  });
  it('禁止跨模式和不同任务集合比较，逐题报告改进和回退', () => {
    const a = live([base]),
      b = live([{ ...base, passed: true }]);
    expect(() => compare([a, { ...b, mode: 'replay' }])).toThrow();
    expect(() => compare([a, live([{ ...base, id: 'bug-02' }])])).toThrow();
    expect(compare([a, b])[1].improved).toEqual([base.id]);
    expect(compare([b, a])[1].regressed).toEqual([base.id]);
  });
});
