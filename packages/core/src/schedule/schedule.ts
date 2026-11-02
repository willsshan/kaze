// 提醒和定时任务。
// 提醒：到点只发系统通知，不调用模型。定时任务：到点让 Kaze 按 prompt 做一件事，做完把结果发通知。
// 时间规则只用人能看懂的几种：一次、每天、工作日、每周几、每月几号，全部按本机时区。
import { randomUUID } from 'node:crypto';
import type { DB } from '../sqlite.ts';
import type { TaskGrant } from '../agent/approvals.ts';

export type Repeat =
  | { type: 'once'; at: number }
  | { type: 'daily'; time: string }
  | { type: 'weekdays'; time: string }
  /** days：1 = 周一 … 7 = 周日 */
  | { type: 'weekly'; days: number[]; time: string }
  | { type: 'monthly'; day: number; time: string };

export type Schedule = {
  id: string;
  kind: 'remind' | 'task';
  title: string;
  /** 定时任务交给 Kaze 的要求；提醒没有 */
  prompt: string | null;
  repeat: Repeat;
  enabled: boolean;
  nextRun: number | null;
  lastRun: number | null;
  lastStatus: 'ok' | 'error' | null;
  lastResult: string | null;
  /** 定时任务每次运行的结果都记在这个对话里 */
  sessionId: string | null;
  /** 在哪个对话里创建的 */
  createdIn: string | null;
  createdAt: number;
  /** 属于哪个 Agent：定时任务由它来做 */
  agentId: string;
  /** 定时任务的授权单：被拦下的、允许的、不允许的操作 */
  grants: TaskGrant[];
};

export type ScheduleInput = { kind: 'remind' | 'task'; title: string; prompt?: string | null; repeat: Repeat; createdIn?: string | null; agentId?: string };

const WEEK = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function parseTime(t: string): [number, number] {
  const m = TIME.exec(t.trim());
  if (!m) throw new Error(`时间格式不对：「${t}」，要写成 HH:MM，比如 08:30`);
  return [Number(m[1]), Number(m[2])];
}

/** 周一 = 1 … 周日 = 7 */
const isoDay = (d: Date) => ((d.getDay() + 6) % 7) + 1;

/** 下一次该触发的时间（毫秒），严格晚于 after；一次性的已经过了返回 null */
export function nextRun(r: Repeat, after: number): number | null {
  if (r.type === 'once') return r.at > after ? r.at : null;
  const [h, m] = parseTime(r.time);
  const base = new Date(after);
  // 最多往后找 400 天，够覆盖每月 31 号这种
  for (let i = 0; i <= 400; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, h, m, 0, 0);
    if (d.getTime() <= after) continue;
    const ok =
      r.type === 'daily' ||
      (r.type === 'weekdays' && isoDay(d) <= 5) ||
      (r.type === 'weekly' && r.days.includes(isoDay(d))) ||
      (r.type === 'monthly' && d.getDate() === r.day);
    if (ok) return d.getTime();
  }
  return null;
}

/** 校验并规整模型或界面传来的规则 */
export function normalizeRepeat(r: Repeat, now = Date.now()): Repeat {
  switch (r.type) {
    case 'once': {
      const at = typeof r.at === 'number' ? r.at : NaN;
      if (!Number.isFinite(at)) throw new Error('缺少提醒时间');
      if (at <= now - 60_000) throw new Error('这个时间已经过去了');
      return { type: 'once', at };
    }
    case 'daily':
    case 'weekdays':
      parseTime(r.time);
      return { type: r.type, time: r.time.trim().padStart(5, '0') };
    case 'weekly': {
      parseTime(r.time);
      const days = [...new Set((r.days ?? []).map(Number))].filter((d) => d >= 1 && d <= 7).sort();
      if (!days.length) throw new Error('每周提醒需要说明是周几');
      return { type: 'weekly', days, time: r.time.trim().padStart(5, '0') };
    }
    case 'monthly': {
      parseTime(r.time);
      const day = Math.round(Number(r.day));
      if (!(day >= 1 && day <= 31)) throw new Error('每月提醒的日期要在 1 到 31 号之间');
      return { type: 'monthly', day, time: r.time.trim().padStart(5, '0') };
    }
    default:
      throw new Error('不认识的重复方式');
  }
}

/** 「YYYY-MM-DD HH:MM」按本机时区解析 */
export function parseLocal(s: string): number {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`时间格式不对：「${s}」，要写成 YYYY-MM-DD HH:MM`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}

/** 给人看的时间：今天 15:00 / 明天 9:30 / 10月21日 周三 15:00 */
export function whenText(t: number, now = Date.now()): string {
  const d = new Date(t);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day0 = new Date(now);
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(day0.getFullYear(), day0.getMonth(), day0.getDate()).getTime()) / 86_400_000);
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  if (diff === 2) return `后天 ${hm}`;
  const year = d.getFullYear() !== day0.getFullYear() ? `${d.getFullYear()}年` : '';
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[isoDay(d)]} ${hm}`;
}

export function repeatText(r: Repeat, now = Date.now()): string {
  switch (r.type) {
    case 'once': return whenText(r.at, now);
    case 'daily': return `每天 ${r.time}`;
    case 'weekdays': return `工作日 ${r.time}`;
    case 'weekly': return `每${r.days.length === 7 ? '天' : r.days.map((d) => WEEK[d]).join('、')} ${r.time}`;
    case 'monthly': return `每月 ${r.day} 号 ${r.time}`;
  }
}

// ---------- 存储与调度 ----------

export type Fire = (s: Schedule, late: boolean) => Promise<void>;

const TICK_MS = 20_000;
/** 一次运行最多记几条被拦下的（模型换着写法反复试的，不全列出来）；一个任务的授权单最多几条 */
const MAX_BLOCKED = 5;
const MAX_GRANTS = 30;
/** 电脑睡眠或关机错过太久的一次性提醒仍然补发，但标注「错过了」 */
const LATE_MS = 10 * 60_000;

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Set<string>();

  constructor(private readonly db: DB, private readonly fire: Fire) {}

  start() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  list(): Schedule[] {
    return (this.db.prepare('SELECT * FROM schedules ORDER BY enabled DESC, next_run IS NULL, next_run, created_at DESC').all() as Row[]).map(toSchedule);
  }

  get(id: string): Schedule | undefined {
    const r = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Row | undefined;
    return r && toSchedule(r);
  }

  add(input: ScheduleInput, now = Date.now()): Schedule {
    const title = input.title.trim().slice(0, 200);
    if (!title) throw new Error('提醒需要写明内容');
    if (input.kind === 'task' && !input.prompt?.trim()) throw new Error('定时任务需要写明让 Kaze 做什么');
    const repeat = normalizeRepeat(input.repeat, now);
    const next = nextRun(repeat, now - 1);
    if (next === null) throw new Error('算不出下一次的时间，请换个说法');
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO schedules (id, kind, title, prompt, repeat, enabled, next_run, created_in, created_at, agent_id) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)')
      .run(id, input.kind, title, input.kind === 'task' ? input.prompt!.trim() : null, JSON.stringify(repeat), next, input.createdIn ?? null, now, input.agentId ?? 'kaze');
    return this.get(id)!;
  }

  setEnabled(id: string, enabled: boolean, now = Date.now()) {
    const s = this.get(id);
    if (!s) throw new Error('没有这个提醒');
    const next = enabled ? nextRun(s.repeat, now) : s.nextRun;
    if (enabled && next === null) throw new Error('这个提醒的时间已经过了，请重新建一个');
    this.db.prepare('UPDATE schedules SET enabled = ?, next_run = ? WHERE id = ?').run(enabled ? 1 : 0, next, id);
  }

  remove(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes) > 0;
  }

  setSession(id: string, sessionId: string) {
    this.db.prepare('UPDATE schedules SET session_id = ? WHERE id = ?').run(sessionId, id);
  }

  /** 立刻执行一次（「现在试一下」按钮），不影响下次时间 */
  async runNow(id: string) {
    const s = this.get(id);
    if (!s) throw new Error('没有这个提醒');
    await this.execute(s, false);
  }

  async tick(now = Date.now()) {
    const due = (this.db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run IS NOT NULL AND next_run <= ?').all(now) as Row[]).map(toSchedule);
    for (const s of due) {
      if (this.running.has(s.id)) continue;
      // 先算好下一次再执行，执行出错也不会反复触发
      const next = nextRun(s.repeat, Math.max(now, s.nextRun!));
      this.db.prepare('UPDATE schedules SET next_run = ?, enabled = ? WHERE id = ?').run(next, next === null ? 0 : 1, s.id);
      void this.execute(s, now - s.nextRun! > LATE_MS);
    }
  }

  private async execute(s: Schedule, late: boolean) {
    this.running.add(s.id);
    let status: 'ok' | 'error' = 'ok';
    let result: string | null = null;
    try {
      await this.fire(s, late);
    } catch (e) {
      status = 'error';
      result = e instanceof Error ? e.message : String(e);
    } finally {
      this.running.delete(s.id);
      this.db.prepare('UPDATE schedules SET last_run = ?, last_status = ?, last_result = COALESCE(?, last_result) WHERE id = ?').run(Date.now(), status, result, s.id);
    }
  }

  /**
   * 一次运行结束：这次被拦下的换掉上次的（上次拦下、这次没碰到的不再提），允许和不允许的留着。
   * 返回这次被拦下、要用户处理的
   */
  recordBlocked(id: string, hits: Omit<TaskGrant, 'state' | 'at'>[], now = Date.now()): TaskGrant[] {
    const s = this.get(id);
    if (!s) return [];
    const kept = s.grants.filter((g) => g.state !== 'blocked');
    const blocked: TaskGrant[] = [];
    for (const h of hits) {
      if (kept.some((g) => g.key === h.key) || blocked.some((g) => g.key === h.key)) continue;
      if (blocked.length < MAX_BLOCKED && kept.length + blocked.length < MAX_GRANTS) blocked.push({ ...h, state: 'blocked', at: now });
    }
    this.saveGrants(id, [...blocked, ...kept]);
    return blocked;
  }

  /** 用户在「提醒」页处理一条：允许、不允许，或者收回（删掉，下次碰到再问） */
  setGrant(id: string, key: string, state: 'allowed' | 'denied' | null, now = Date.now()) {
    const s = this.get(id);
    if (!s) throw new Error('没有这个定时任务');
    if (!s.grants.some((g) => g.key === key)) throw new Error('这一项已经不在了，刷新一下再试');
    this.saveGrants(id, state ? s.grants.map((g) => (g.key === key ? { ...g, state, at: now } : g)) : s.grants.filter((g) => g.key !== key));
  }

  private saveGrants(id: string, grants: TaskGrant[]) {
    this.db.prepare('UPDATE schedules SET grants = ? WHERE id = ?').run(JSON.stringify(grants), id);
  }

  setResult(id: string, result: string) {
    this.db.prepare('UPDATE schedules SET last_result = ? WHERE id = ?').run(result.slice(0, 2000), id);
  }
}

type Row = Record<string, never>;
function toSchedule(r: Row): Schedule {
  return {
    id: r.id, kind: r.kind, title: r.title, prompt: r.prompt, repeat: JSON.parse(r.repeat) as Repeat, enabled: !!r.enabled,
    nextRun: r.next_run, lastRun: r.last_run, lastStatus: r.last_status, lastResult: r.last_result, sessionId: r.session_id,
    createdIn: r.created_in, createdAt: r.created_at, agentId: r.agent_id ?? 'kaze', grants: JSON.parse(r.grants ?? '[]') as TaskGrant[],
  };
}

export const SCHEDULE_MIGRATION = `CREATE TABLE schedules (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT, repeat TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, next_run INTEGER, last_run INTEGER, last_status TEXT, last_result TEXT,
  session_id TEXT, created_in TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX schedules_next ON schedules(enabled, next_run);`;

/** 定时任务的授权单 */
export const SCHEDULE_GRANTS_MIGRATION = `ALTER TABLE schedules ADD COLUMN grants TEXT NOT NULL DEFAULT '[]';`;
