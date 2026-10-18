import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Scheduler, nextRun, normalizeRepeat, parseLocal, repeatText, whenText, type Schedule } from '../src/schedule/schedule.ts';
import { MAYBE_TIME } from '../src/schedule/parse.ts';
import { buildTools } from '../src/agent/tools.ts';

// 2026-10-18 是周日
const t = (s: string) => parseLocal(s);

describe('下一次触发时间', () => {
  it('每天、工作日、每周、每月', () => {
    const now = t('2026-10-18 10:00');
    expect(nextRun({ type: 'daily', time: '09:00' }, now)).toBe(t('2026-10-19 09:00'));
    expect(nextRun({ type: 'daily', time: '10:30' }, now)).toBe(t('2026-10-18 10:30'));
    expect(nextRun({ type: 'weekdays', time: '08:00' }, t('2026-10-16 09:00'))).toBe(t('2026-10-19 08:00')); // 周五之后跳到周一
    expect(nextRun({ type: 'weekly', days: [3, 5], time: '15:00' }, now)).toBe(t('2026-10-21 15:00'));
    expect(nextRun({ type: 'monthly', day: 31, time: '09:00' }, t('2026-11-01 00:00'))).toBe(t('2026-12-31 09:00')); // 11 月没有 31 号
    expect(nextRun({ type: 'once', at: t('2026-10-19 15:00') }, now)).toBe(t('2026-10-19 15:00'));
    expect(nextRun({ type: 'once', at: t('2026-10-17 15:00') }, now)).toBeNull();
  });

  it('校验和显示', () => {
    const now = t('2026-10-18 10:00');
    expect(() => normalizeRepeat({ type: 'once', at: t('2026-10-17 10:00') }, now)).toThrow('已经过去');
    expect(() => normalizeRepeat({ type: 'daily', time: '25:00' }, now)).toThrow('HH:MM');
    expect(() => normalizeRepeat({ type: 'weekly', days: [], time: '08:00' }, now)).toThrow('周几');
    expect(normalizeRepeat({ type: 'daily', time: '8:05' }, now)).toEqual({ type: 'daily', time: '08:05' });
    expect(whenText(t('2026-10-18 15:00'), now)).toBe('今天 15:00');
    expect(whenText(t('2026-10-19 09:05'), now)).toBe('明天 9:05');
    expect(whenText(t('2026-10-21 15:00'), now)).toBe('10月21日 周三 15:00');
    expect(repeatText({ type: 'weekly', days: [1, 3], time: '08:00' })).toBe('每周一、周三 08:00');
    expect(MAYBE_TIME.test('明天下午三点提醒我回邮件')).toBe(true);
    expect(MAYBE_TIME.test('复利是什么意思')).toBe(false);
  });
});

describe('调度器', () => {
  it('到点触发，重复的排到下一次，一次性的触发后停用', async () => {
    const store = new Store(':memory:');
    const fired: [string, boolean][] = [];
    const sch = new Scheduler(store.db, async (s, late) => { fired.push([s.title, late]); });
    const now = t('2026-10-18 10:00');
    const once = sch.add({ kind: 'remind', title: '回邮件', repeat: { type: 'once', at: t('2026-10-18 15:00') } }, now);
    const daily = sch.add({ kind: 'remind', title: '喝水', repeat: { type: 'daily', time: '15:00' } }, now);
    await sch.tick(t('2026-10-18 14:59'));
    expect(fired).toEqual([]);
    await sch.tick(t('2026-10-18 15:00'));
    await new Promise((r) => setTimeout(r, 10));
    expect(fired.sort()).toEqual([['喝水', false], ['回邮件', false]]);
    expect(sch.get(once.id)).toMatchObject({ enabled: false, nextRun: null, lastStatus: 'ok' });
    expect(sch.get(daily.id)!.nextRun).toBe(t('2026-10-19 15:00'));
    // 电脑睡了一晚上：第二天下午才醒，补发并标注错过
    fired.length = 0;
    await sch.tick(t('2026-10-20 14:00'));
    await new Promise((r) => setTimeout(r, 10));
    expect(fired).toEqual([['喝水', true]]);
    expect(sch.get(daily.id)!.nextRun).toBe(t('2026-10-20 15:00'));
  });

  it('出错记下来，不会反复触发', async () => {
    const store = new Store(':memory:');
    let calls = 0;
    const sch = new Scheduler(store.db, async () => { calls++; throw new Error('模型连不上'); });
    const s = sch.add({ kind: 'task', title: '总结', prompt: '总结昨天的日记', repeat: { type: 'daily', time: '08:00' } }, t('2026-10-18 07:00'));
    await sch.tick(t('2026-10-18 08:00'));
    await sch.tick(t('2026-10-18 08:00'));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(sch.get(s.id)).toMatchObject({ lastStatus: 'error', lastResult: '模型连不上' });
  });

  it('Kaze 用 schedule 工具设、查、取消', async () => {
    const store = new Store(':memory:');
    const sch = new Scheduler(store.db, async () => {});
    const tools = buildTools({ sessionId: 's1', schedules: sch, vault: () => null, index: () => null, webSearchKey: () => undefined } as never);
    const run = async (args: object) => {
      const r = await tools.find((x) => x.name === 'schedule')!.execute('1', args as never);
      return (r.content[0] as { text: string }).text;
    };
    const future = new Date(Date.now() + 86_400_000);
    const p = (n: number) => String(n).padStart(2, '0');
    const at = `${future.getFullYear()}-${p(future.getMonth() + 1)}-${p(future.getDate())} 15:00`;
    expect(await run({ action: 'add', title: '给王老师回邮件', at })).toMatch(/已设好提醒：明天 15:00「给王老师回邮件」/);
    expect(await run({ action: 'add', kind: 'task', title: '日记总结', prompt: '总结昨天的日记', repeat: 'daily', time: '08:00' })).toContain('已设好定时任务：每天 08:00');
    expect(await run({ action: 'add', title: '没时间' })).toContain('缺少时间');
    const list = await run({ action: 'list' });
    expect(list).toContain('给王老师回邮件');
    const id = /\[(\w{8})\] 提醒/.exec(list)![1];
    expect(await run({ action: 'cancel', id })).toContain('已取消：给王老师回邮件');
    expect(sch.list().map((s: Schedule) => s.title)).toEqual(['日记总结']);
  });
});
