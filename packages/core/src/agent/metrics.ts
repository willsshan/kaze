/** 以一次用户输入为单位。仅记录数字，禁止把原文、工具参数、模型输出或资源标识写入统计表。 */
export function newMetrics() {
  return {
    calls: 0, ineffective: 0, blocked: 0, requests: 0, initialTools: 0, memoryTokens: 0,
    reviews: 0, asked: 0, denied: 0, reused: 0, reviewMs: 0,
    loopStops: 0, stopped: 0, resources: 0, durationMs: 0,
  };
}
export type TurnMetrics = ReturnType<typeof newMetrics>;
export type BehaviorDay = TurnMetrics & { day: string; turns: number; direct: number };

// 列名与聚合规则固定，历史版本升级时新增列需单独迁移。
export const METRIC_FIELDS = Object.keys(newMetrics()) as (keyof TurnMetrics)[];
export const METRICS_MIGRATION = 'CREATE TABLE turn_metrics (session_id TEXT NOT NULL, created_at INTEGER NOT NULL, '
  + METRIC_FIELDS.map((k) => k + ' INTEGER NOT NULL DEFAULT 0').join(', ')
  + '); CREATE INDEX turn_metrics_time ON turn_metrics(created_at); CREATE INDEX turn_metrics_session ON turn_metrics(session_id);';
