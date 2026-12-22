import { useSyncExternalStore } from 'react';
import type { Activity, ChangeSummary, TurnPart } from '@kaze/core';
import type { ApprovalEvent, ChatEvent, DisplayMessage, QuestionEvent } from './api.ts';

/** looking：当前模型看不了图，正由这个模型替它看图；retrying：流意外中断正在自动重试 */
export type Turn = DisplayMessage & { streaming?: boolean; compacting?: boolean; looking?: string; retrying?: string; stepStart?: number; turnKey?: string };

// 从成功的本机改动构建最终入口。回复省略路径、同一文件修改多次、重开历史会话都能还原。
export function documentOutputs(activities: Activity[], changes: ReadonlyMap<number, Pick<ChangeSummary, 'reverted'>>) {
  const files = new Map<string, string>();
  function record(path: string, id: number, deleted: boolean) {
    if (changes.get(id)?.reverted || !/\.(?:mdx?|markdown|txt|docx?|xlsx?|pptx|pdf)$/i.test(path)) return;
    const key = /^[a-z]:[\\/]/i.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path;
    if (deleted) files.delete(key);
    else files.set(key, path);
  }
  for (const a of activities) {
    if (a.kind === 'file' && !a.server) record(a.path, a.changeId, !!a.isDeleted);
    if (a.kind === 'patch') for (const f of a.files) record(f.path, f.changeId, f.action === 'delete');
  }
  return Array.from(files.values());
}

type ContentEvent = Extract<ChatEvent, { type: 'assistant_step' | 'correction' | 'delta' | 'thinking' | 'retry' | 'tool' | 'output' | 'activity' }>;

export function updateTurnContent(turn: Turn, event: ContentEvent): Turn {
  const parts = turn.parts ?? [];
  switch (event.type) {
    case 'assistant_step':
      return { ...turn, stepStart: parts.length };
    case 'correction': {
      const kept = parts.filter((part, i) => i < (turn.stepStart ?? 0) || part.kind !== 'text');
      const next: TurnPart[] = [...kept, {kind: 'text', text: event.text}];
      return { ...turn, parts: next, text: next.filter(p => p.kind === 'text').map(p => p.text).join('\n\n') };
    }
    case 'delta':
    case 'thinking': {
      const kind = event.type === 'delta' ? 'text' : 'thinking';
      const last = parts.at(-1);
      const append = last?.kind === kind && parts.length > (turn.stepStart ?? 0);
      const next: TurnPart = { kind, text: append ? last.text + event.text : event.text };
      const newParts = append ? [...parts.slice(0, -1), next] : [...parts, next];
      const text = kind === 'text' ? turn.text + (!append && turn.text ? '\n\n' : '') + event.text : turn.text;
      return { ...turn, parts: newParts, text, retrying: undefined };
    }
    case 'retry': {
      const kept = event.resetStep ? parts.slice(0, turn.stepStart ?? 0) : parts;
      const text = kept.filter((p) => p.kind === 'text').map((p) => p.text).join('\n\n');
      return { ...turn, parts: kept, text, retrying: `${event.reason}，正在自动重试（${event.attempt}/${event.max}）…` };
    }
    case 'tool': {
      const activity = event.activity ? upsertActivity(turn.activity, event.activity) : turn.activity;
      if (event.state === 'start') {
        const part: TurnPart = { kind: 'tool', id: event.id, name: event.name, label: event.label, path: event.path, status: 'running' };
        return { ...turn, parts: [...parts, part], activity, retrying: undefined };
      }
      const status = event.status ?? (event.isError ? 'failed' : 'done');
      return { ...turn, activity, parts: parts.map((part) => part.kind === 'tool' && part.id === event.id ? { ...part, status, detail: event.detail } : part) };
    }
    case 'output':
      return { ...turn, activity: turn.activity?.map((a) => a.id === event.id && a.kind === 'command' ? { ...a, output: (a.output + event.text).slice(-20_000) } : a) };
    case 'activity':
      return { ...turn, activity: upsertActivity(turn.activity, event.activity) };
  }
}

function upsertActivity(list: Activity[] = [], activity: Activity): Activity[] {
  const index = list.findIndex((item) => item.id === activity.id || (item.kind === 'todo' && activity.kind === 'todo'));
  return index < 0 ? [...list, activity] : list.map((item, i) => i === index ? activity : item);
}

export function endTurnStream(turn: Turn): Turn {
  if (!turn.streaming) return turn;
  const pending = new Set(turn.parts?.flatMap((part) => part.kind === 'tool' && part.status === 'running' ? [part.id] : []));
  return {
    ...turn, streaming: false, retrying: undefined,
    parts: turn.parts?.map((part) => part.kind === 'tool' && pending.has(part.id) ? { ...part, status: 'stopped' } : part),
    activity: turn.activity?.map((item) => item.kind === 'command' && item.status === 'running' && pending.has(item.id) ? { ...item, status: 'stopped' } : item),
  };
}

/**
 * 每个对话正在进行的那一轮：消息、是否在回答、出错、等确认的操作、怎么停下。
 * 放在对话页外面，切到别的对话时这一轮在后台接着跑，切回来接着看；以前对话页一关就把它停掉了。
 */
export type LiveState = {
  turns: Turn[];
  busy: boolean;
  error: string | null;
  approval: ApprovalEvent | null;
  question: QuestionEvent | null;
  nextUp: string | null;
  abort: () => void;
  /** 正开着这个对话的页面数；没人看、也没在回答时就丢掉，下次打开从后台重新读 */
  mounted: number;
};

const EMPTY: LiveState = { turns: [], busy: false, error: null, approval: null, question: null, nextUp: null, abort: () => {}, mounted: 0 };
const states = new Map<string, LiveState>();
const listeners = new Set<() => void>();

const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};
export const getLive = (id: string): LiveState => states.get(id) ?? EMPTY;

export function updateLive(id: string, patch: Partial<LiveState> | ((s: LiveState) => Partial<LiveState>)) {
  const s = getLive(id);
  states.set(id, { ...s, ...(typeof patch === 'function' ? patch(s) : patch) });
  for (const f of listeners) f();
}

type SetStateArg<T> = T | ((prev: T) => T);
const field = <K extends keyof LiveState>(id: string, k: K) => (v: SetStateArg<LiveState[K]>) =>
  updateLive(id, (s) => ({ [k]: typeof v === 'function' ? (v as (p: LiveState[K]) => LiveState[K])(s[k]) : v }));

/** 和 useState 的 setter 用法一样，只是改的是这个对话的共享状态 */
export const liveSetters = (id: string) => ({
  setTurns: field(id, 'turns'),
  setBusy: field(id, 'busy'),
  setError: field(id, 'error'),
  setApproval: field(id, 'approval'),
  setQuestion: field(id, 'question'),
  setNextUp: field(id, 'nextUp'),
});

export const useLive = (id: string) => useSyncExternalStore(subscribe, () => getLive(id));

/** 对话页打开时调用，返回关掉时调用的函数 */
export function retainLive(id: string): () => void {
  updateLive(id, (s) => ({ mounted: s.mounted + 1 }));
  return () => {
    const s = getLive(id);
    if (s.mounted <= 1 && !s.busy) states.delete(id);
    else states.set(id, { ...s, mounted: s.mounted - 1 });
    for (const f of listeners) f();
  };
}

/** 侧边栏用：这个对话是不是在后台回答、是不是在等你确认 */
export function useLiveStatus(id: string): 'approval' | 'busy' | null {
  return useSyncExternalStore(subscribe, () => {
    const s = states.get(id);
    return s?.approval || s?.question ? 'approval' : s?.busy ? 'busy' : null;
  });
}
