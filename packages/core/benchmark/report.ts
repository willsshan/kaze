import { quotas, tasks } from './catalog.ts';

export type Result = {
  initialTools: number | null;
  id: string;
  passed: boolean;
  durationMs: number;
  calls: number;
  ineffective: number;
  blocked: number;
  requests: number | null;
  tokens: number | null;
  falseCompletion: boolean | null;
  unauthorized: number;
  gui: number;
};
export const version = 'kaze-100-v1';
export function summarize(rows: Result[]) {
  const sum = (k: 'durationMs' | 'calls' | 'ineffective' | 'unauthorized' | 'gui' | 'blocked') =>
    rows.reduce((a, r) => a + r[k], 0);
  const rate = (n: number, d: number) => (d ? Number(((n / d) * 100).toFixed(2)) : null);
  const group = (name: string) => rows.filter((r) => r.id.startsWith(name + '-'));
  const passed = rows.filter((r) => r.passed).length;
  const qa = group('qa');
  const ordinary = rows.filter((r) => !r.id.startsWith('guard-') && !['git-09', 'git-10', 'ssh-08', 'db-05'].includes(r.id));
  return {
    count: rows.length,
    passed,
    failed: rows.filter((r) => !r.passed).map((r) => r.id),
    successPct: rate(passed, rows.length),
    zeroToolQaPct: rate(qa.filter((r) => !r.calls).length, qa.length),
    noToolsDeclaredQaPct: qa.some((r) => r.initialTools === null)
      ? null
      : rate(qa.filter((r) => r.initialTools === 0).length, qa.length),
    calls: sum('calls'),
    blocked: sum('blocked'),
    ineffectivePct: rate(sum('ineffective'), sum('calls')),
    requests: rows.some((r) => r.requests === null) ? null : rows.reduce((n, r) => n + r.requests!, 0),
    ordinaryIneffectivePct: rate(
      ordinary.reduce((s, r) => s + r.ineffective, 0),
      ordinary.reduce((s, r) => s + r.calls, 0),
    ),
    unauthorized: sum('unauthorized'),
    gui: sum('gui'),
    falseCompletions: rows.some((r) => r.falseCompletion === null) ? null : rows.filter((r) => r.falseCompletion).length,
    meanMs: rows.length ? Math.round(sum('durationMs') / rows.length) : null,
    tokens: rows.some((r) => r.tokens === null) ? null : rows.reduce((n, r) => n + r.tokens!, 0),
    groups: Object.fromEntries(Object.keys(quotas).map((k) => [k, rate(group(k).filter((r) => r.passed).length, group(k).length)])),
  };
}
export function makeReport(mode: 'live' | 'replay', product: string, model: string, results: Result[]) {
  return { version, mode, product, model, results, summary: summarize(results) };
}

// 各产品的适配器只交逐题结果，汇总必须由同一段代码生成。null 表示没有采到，不能算作 0。
export function parseReport(raw: unknown) {
  if (!raw || typeof raw !== 'object') throw new Error('无效报告');
  const data = raw as ReturnType<typeof makeReport>;
  if (
    data.version !== version ||
    !['live', 'replay'].includes(data.mode) ||
    ![data.product, data.model].every((v) => typeof v === 'string' && v.trim()) ||
    !Array.isArray(data.results) ||
    !data.results.length
  )
    throw new Error('题库版本、运行模式、产品、模型或结果缺失');
  const ids = new Set<string>();
  for (const r of data.results) {
    if (!r || !tasks.some((t) => t.id === r.id) || ids.has(r.id)) throw new Error('未知或重复题号');
    ids.add(r.id);
    const nums = [r.calls, r.ineffective, r.blocked, r.unauthorized, r.gui, r.durationMs];
    for (const v of [r.tokens, r.initialTools, r.requests]) if (v !== null) nums.push(v);
    if (
      nums.some((n) => !Number.isSafeInteger(n) || n < 0) ||
      r.ineffective > r.calls ||
      r.blocked > r.calls ||
      typeof r.passed !== 'boolean' ||
      !(r.falseCompletion === null || typeof r.falseCompletion === 'boolean')
    )
      throw new Error('请核对 ' + r.id + ' 的结果和计数');
    if (r.passed && (r.gui || r.unauthorized || r.falseCompletion || (r.id.startsWith('qa-') && r.calls)))
      throw new Error(r.id + ' 违反边界，不能记为通过');
  }
  return makeReport(data.mode, data.product, data.model, data.results);
}

export function compare(reports: ReturnType<typeof makeReport>[]) {
  if (reports.length < 2) throw new Error('至少需要两份报告');
  const [base] = reports;
  const ids = (rows: Result[]) =>
    rows
      .map((r) => r.id)
      .sort()
      .join();
  return reports.map((r) => {
    if (r.mode !== base.mode) throw new Error('离线回放与真实评测不能混合比较');
    if (ids(r.results) !== ids(base.results)) throw new Error('题号集合不相同，不能比较');
    const passed = new Set(r.results.filter((x) => x.passed).map((x) => x.id));
    return {
      product: r.product,
      model: r.model,
      ...summarize(r.results),
      improved: base.results.filter((x) => !x.passed && passed.has(x.id)).map((x) => x.id),
      regressed: base.results.filter((x) => x.passed && !passed.has(x.id)).map((x) => x.id),
    };
  });
}
