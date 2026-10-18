// 把一句话（「明天下午三点提醒我给王老师回邮件」）识别成提醒或定时任务，给快速唤起和提醒页的输入框用。
// 只识别不保存，界面上让用户确认后再建。
import type { ModelGateway } from '../llm/gateway.ts';
import { parseJson } from '../memory/background.ts';
import { nextRun, normalizeRepeat, parseLocal, repeatText, whenText, type Repeat } from './schedule.ts';

export type Parsed = { kind: 'remind' | 'task'; title: string; prompt: string | null; repeat: Repeat; preview: string; next: number };

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 明显不带时间的话就不用问模型了 */
export const MAYBE_TIME = /提醒|闹钟|叫我|明天|后天|大后天|今天|今晚|早上|上午|中午|下午|傍晚|晚上|凌晨|点|分钟后|小时后|天后|周[一二三四五六日天末]|星期|礼拜|每天|每周|每月|工作日|号|\d{1,2}[:：]\d{2}|tomorrow|tonight|remind|every|\bat\b|\d\s?(am|pm)/i;

const PROMPT = (now: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())} ${WEEK[now.getDay()]}`;
  return `现在是 ${stamp}（本地时间）。判断用户这句话是不是要设提醒或定时任务，输出一个 JSON，不要别的文字：
- 不是（没有时间，或者只是在问问题）：{"none": true}
- 提醒（到点通知用户去做某事）：{"kind": "remind", "title": "要做的事，去掉时间词，简短", ...时间}
- 定时任务（到点由助理自动做事，比如「每天早上帮我总结日记」）：{"kind": "task", "title": "简短的名字", "prompt": "到点时助理要做的事，写完整", ...时间}
时间二选一：
- 一次性：{"at": "YYYY-MM-DD HH:MM"}。「下午三点」指今天 15:00，如果已经过了就是明天；「三点」按常理推断上午还是下午；「半小时后」按现在时间换算。
- 重复：{"repeat": "daily" | "weekdays" | "weekly" | "monthly", "time": "HH:MM", "days": [1-7，周一是 1]（weekly 才要）, "day": 几号（monthly 才要）}
只说了日期没说时刻时，用 09:00。`;
};

export async function parseSchedule(gateway: ModelGateway, text: string, now = new Date()): Promise<Parsed | null> {
  if (!MAYBE_TIME.test(text)) return null;
  const model = gateway.resolve('kaze-small');
  const res = await gateway.models.completeSimple(
    model,
    { systemPrompt: PROMPT(now), messages: [{ role: 'user', content: text.slice(0, 500), timestamp: Date.now() }] },
    { apiKey: gateway.apiKey(model.provider), maxTokens: 300 },
  );
  gateway.record(res, 'cron', 'kaze-small', null);
  const out = res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
  const j = parseJson<{ none?: boolean; kind?: 'remind' | 'task'; title?: string; prompt?: string; at?: string; repeat?: string; time?: string; days?: number[]; day?: number }>(out);
  if (!j || j.none || !j.title) return null;
  try {
    const raw: Repeat = j.repeat
      ? j.repeat === 'weekly' ? { type: 'weekly', days: j.days ?? [], time: j.time ?? '' }
        : j.repeat === 'monthly' ? { type: 'monthly', day: j.day ?? 0, time: j.time ?? '' }
          : { type: j.repeat as 'daily' | 'weekdays', time: j.time ?? '' }
      : { type: 'once', at: parseLocal(j.at ?? '') };
    const repeat = normalizeRepeat(raw, now.getTime());
    const next = nextRun(repeat, now.getTime() - 1);
    if (next === null) return null;
    const kind = j.kind === 'task' ? 'task' : 'remind';
    return {
      kind, title: j.title.trim(), prompt: kind === 'task' ? (j.prompt ?? j.title).trim() : null, repeat, next,
      preview: repeat.type === 'once' ? whenText(next, now.getTime()) : repeatText(repeat, now.getTime()),
    };
  } catch {
    return null;
  }
}
