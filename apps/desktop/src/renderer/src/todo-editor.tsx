import { useRef, useState, type RefObject } from 'react';
import type { TodoGroupView, TodoPatch, TodoRepeat } from '@kaze/core';
import { addDays, draftPatch, weekday, weekNames, type Draft } from './todo-view.ts';

export const starIcon = <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="m10 2.5 2.3 4.8 5.2.6-3.8 3.7 1.1 5.3-4.8-2.6-4.8 2.6 1.1-5.3-3.8-3.7 5.2-.6Z" /></svg>;

type Props = {
  today: string;
  groups: TodoGroupView[];
  initial: Draft;
  onSubmit: (patch: TodoPatch) => Promise<boolean>;
  onCancel: () => void;
  inputRef?: RefObject<HTMLInputElement | null>;
};

/** 新建和修改共用。已有的日期、重复规则等只在用户改过时提交。 */
export function TodoEditor({ today, groups, initial, onSubmit, onCancel, inputRef }: Props) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const set = (changes: Partial<Draft>) => setDraft(d => ({ ...d, ...changes }));
  const adding = !!inputRef;
  const { text, due, time, repeat, important, group } = draft;
  const tomorrow = addDays(today, 1);
  const tooLong = text.trim().length > 500 && text.trim() !== initial.text;
  const missingGroup = !groups.some(g => g.name === group);
  const submit = async () => {
    if (busy || !text.trim() || tooLong || missingGroup) return;
    const patch = draftPatch(initial, draft);
    if (!Object.keys(patch).length) return onCancel();
    setBusy(true);
    try {
      if (await onSubmit(patch)) {
        if (adding) {
          setDraft(initial);
          inputRef.current?.focus();
        } else onCancel();
      }
    } finally {
      setBusy(false);
    }
  };

  const changeRepeat = (key: TodoRepeat['type'] | 'none') => {
    if (key === 'weekly') set({ repeat: { type: 'weekly', days: [weekday(due!)] } });
    else if (key === 'monthly') set({ repeat: { type: 'monthly', day: Number(due!.slice(8)) } });
    else set({ repeat: key === 'none' ? null : { type: key } });
  };
  const days = repeat?.type === 'weekly' && repeat.days.length ? repeat.days : due ? [weekday(due)] : [];

  return (
    <div className="todo-editor" onKeyDown={e => {
      if (e.key === 'Escape' && !e.nativeEvent.isComposing && !busy) onCancel();
    }}>
      <input ref={inputRef} className="todo-editor-text" autoFocus value={text} readOnly={busy}
        placeholder="要做什么？回车添加" aria-label={adding ? '新待办' : '待办内容'}
        onChange={e => set({ text: e.target.value })}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(); }} />
      <div className="todo-editor-opts">
        {[today, tomorrow].map((date, i) =>
          <button key={date} className={`chip-btn ${due === date ? 'on' : ''}`} aria-pressed={due === date}
            onClick={() => set({ due: due === date ? null : date })}>{i ? '明天' : '今天'}</button>)}
        <label className={`todo-opt ${due && due !== today && due !== tomorrow ? 'on' : ''}`} title="截止日期">
          <input type="date" aria-label="截止日期" value={due ?? ''} onChange={e => set({ due: e.target.value || null })} />
        </label>
        {due && <>
          <label className={`todo-opt ${time ? 'on' : ''}`} title="到点发系统通知">
            <input type="time" aria-label="提醒时间" value={time ?? ''} onChange={e => set({ time: e.target.value || null })} />
          </label>
          <select className={`todo-opt ${repeat ? 'on' : ''}`} aria-label="重复" value={repeat?.type ?? 'none'}
            onChange={e => changeRepeat(e.target.value as TodoRepeat['type'] | 'none')}>
            <option value="none">不重复</option><option value="daily">每天</option>
            <option value="weekdays">工作日</option><option value="weekly">每周</option><option value="monthly">每月</option>
          </select>
        </>}
        <button className={`chip-btn ${important ? 'on' : ''}`} aria-pressed={important} onClick={() => set({ important: !important })}>{starIcon}重要</button>
        <select className="todo-opt" value={group} onChange={e => set({ group: e.target.value })} aria-label="所属分组">
          {missingGroup && <option value={group} disabled>{group}（已移除）</option>}
          {groups.map(g => <option key={g.name} value={g.name}>{g.name}</option>)}
        </select>
      </div>
      {due && repeat?.type === 'weekly' &&
        <div className="todo-weekdays" role="group" aria-label="每周重复日期">
          {weekNames.map((name, i) => {
            const n = i + 1;
            const active = days.includes(n);
            return <button key={name} aria-pressed={active} disabled={active && days.length === 1}
              onClick={() => set({ repeat: { type: 'weekly', days: active ? days.filter(d => d !== n) : [...days, n].sort() } })}>{name}</button>;
          })}
        </div>}
      {due && repeat?.type === 'monthly' &&
        <label className="todo-monthly">每月
          <select className="todo-opt" aria-label="每月重复日期" value={repeat.day ?? Number(due.slice(8))}
            onChange={e => set({ repeat: { type: 'monthly', day: Number(e.target.value) } })}>
            {Array.from({ length: 31 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 日</option>)}
          </select>
          当月没有这一天时，安排在月底
        </label>}
      <div className="todo-editor-bottom">
        <span className={tooLong || missingGroup ? 'error' : 'muted small'}>
          {missingGroup ? '分组已移除，请重新选择' : tooLong ? '待办内容请控制在 500 字以内' : !due && initial.due && (initial.repeat || initial.time) ? '清除日期也会取消提醒和重复' :
            due && time ? `${time} 发送系统通知` : due ? '仅设日期，早上 9 点汇总提醒' : '未安排日期'}
        </span>
        <button className="link" disabled={busy} onClick={onCancel}>取消</button>
        <button className="btn-primary" disabled={busy || !text.trim() || tooLong || missingGroup} onClick={() => void submit()}>{adding ? '添加' : '保存'}</button>
      </div>
    </div>
  );
}

export function Composer({ initial, today, groups, onSubmit }: Omit<Props, 'onCancel' | 'inputRef'>) {
  const [adding, setAdding] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return adding ? (
    <div className="todo-composer">
      <TodoEditor today={today} groups={groups} initial={initial} inputRef={input}
        onCancel={() => setAdding(false)} onSubmit={onSubmit} />
    </div>
  ) : (
    <button className="todo-composer-closed" onClick={() => setAdding(true)}>
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden><path d="M9 3v12M3 9h12" /></svg>
      添加待办<kbd>N</kbd>
    </button>
  );
}
