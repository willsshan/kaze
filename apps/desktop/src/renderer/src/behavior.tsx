import type { BehaviorDay } from '@kaze/core';

const ratio = (n: number, total: number) => total ? (100 * n / total).toFixed(1) + '%' : '—';
const average = (n: number, total: number) => total ? (n / total).toFixed(1) : '—';
const elapsed = (d: BehaviorDay) => average(d.durationMs / 1000, d.turns) + ' 秒';
const intervention = (d: BehaviorDay) => ratio(d.asked + d.denied, d.reviews);

export function BehaviorPanel({ days }: { days?: BehaviorDay[] | null }) {
  if (days === undefined) return null;
  if (!days?.length) return <p className="muted usage-note">{days === null ? '暂时无法读取行为统计。' : '还没有行为记录。完成对话后可在这里查看工具调用和审核情况。'}</p>;

  // 先按次数求和，避免把仅有一轮的日期和高频日期赋予相同权重。
  const { day: _, ...sums } = days[0];
  for (const row of days.slice(1)) {
    for (const field of Object.keys(sums) as (keyof typeof sums)[]) sums[field] += row[field];
  }
  const total = { day: '', ...sums };
  return (
    <section className="box behavior" aria-label="执行概览">
      <strong>执行概览 · {total.turns} 轮</strong>
      <div className="behavior-grid">
        <div title="含模型响应、工具执行和用户确认等待时间">平均耗时<b>{elapsed(total)}</b>每轮 {average(total.requests, total.turns)} 次模型请求</div>
        <div title="未调用工具且正常完成的轮次占全部轮次的比例">直接回答<b>{ratio(total.direct, total.turns)}</b>{total.direct} 轮未用工具</div>
        <div title="工具执行失败、被拦截或工具搜索无匹配的次数占全部工具调用的比例">无效调用率<b>{ratio(total.ineffective, total.calls)}</b>{total.ineffective} / {total.calls} 次调用</div>
        <div title="独立审核要求询问用户或拒绝的次数占实际审核次数的比例，排除复用结果">审核介入率<b>{intervention(total)}</b>询问 {total.asked} · 拒绝 {total.denied}</div>
      </div>
      <p>拦截 {total.blocked} 次 · 循环终止 {total.loopStops} 轮 · 中断 {total.stopped} 轮 · 涉及 {total.resources} 个资源（每轮去重）</p>
      <p>独立审核 {total.reviews} 次 · 复用 {total.reused} 次 · 平均审核耗时 {total.reviews ? Math.round(total.reviewMs / total.reviews) + ' 毫秒' : '—'}</p>
      <p>每轮初始工具 {average(total.initialTools, total.turns)} 个 · 自动附带记忆约 {Math.round(total.memoryTokens / total.turns)} token / 轮（不含人格）</p>
      <details>
        <summary>按天查看</summary>
        <table>
          <thead><tr><th>日期</th><th>轮次</th><th>平均耗时</th><th>工具调用</th><th>无效调用率</th><th>审核介入率</th></tr></thead>
          <tbody>{days.map((d) => <tr key={d.day}><td>{d.day.slice(5)}</td><td>{d.turns}</td><td>{elapsed(d)}</td>
            <td>{d.calls}</td><td>{ratio(d.ineffective, d.calls)}</td><td>{intervention(d)}</td></tr>)}</tbody>
        </table>
      </details>
    </section>
  );
}
