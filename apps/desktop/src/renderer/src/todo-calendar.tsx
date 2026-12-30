import { useState } from 'react';
import { addDays, addMonths, calendarDays, monthDay, weekNames } from './todo-view.ts';

type Props = {
  today: string;
  selected: string | null;
  dates: Map<string, number>;
  onPick: (date: string | null) => void;
  dragging: boolean;
  onDrop: (date: string) => void;
};

const arrow = <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m10 3-5 5 5 5" /></svg>;

export function TodoCalendar({ today, selected, dates, onPick, dragging, onDrop }: Props) {
  const [month, setMonth] = useState(false);
  const [hover, setHover] = useState('');
  const focus = selected ?? today;
  const days = calendarDays(focus, month);
  const move = (n: number) => onPick(month ? addMonths(focus, n) : addDays(focus, n * 7));
  const label = month ? '月' : '周';
  const title = month ? `${focus.slice(0, 4)} 年 ${Number(focus.slice(5, 7))} 月` : `${monthDay(days[0])} – ${monthDay(days[6])}`;

  return (
    <section className={`todo-calendar ${month ? 'month' : ''}`} aria-label="待办日历">
      <div className="todo-calendar-head">
        <button aria-label={`上一${label}`} onClick={() => move(-1)}>{arrow}</button>
        <strong>{title}</strong>
        <button className="todo-next" aria-label={`下一${label}`} onClick={() => move(1)}>{arrow}</button>
        {selected !== today && <button onClick={() => onPick(today)}>回到今天</button>}
        {selected && <button onClick={() => onPick(null)}>全部计划</button>}
        <div className="todo-calendar-switch">
          <button aria-pressed={!month} onClick={() => setMonth(false)}>周</button>
          <button aria-pressed={month} onClick={() => setMonth(true)}>月</button>
        </div>
      </div>
      <div className="todo-days">
        {month && weekNames.map(name => <span key={name}>{name}</span>)}
        {days.map((day, i) => {
          const count = dates.get(day) ?? 0;
          const name = weekNames[i % 7];
          const other = month && day.slice(0, 7) !== focus.slice(0, 7);
          return (
            <button key={day} title={`${day} ${name} · ${count} 条待处理`} aria-label={`${day} ${name}，${count} 条待处理`}
              aria-pressed={selected === day} aria-current={day === today ? 'date' : undefined}
              className={`todo-day ${other ? 'other' : ''} ${dragging && hover === day ? 'drop-into' : ''}`}
              onClick={() => onPick(day)}
              onDragOver={e => { if (dragging) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setHover(day); } }}
              onDragLeave={() => setHover('')}
              onDrop={e => { if (dragging) { e.preventDefault(); setHover(''); onDrop(day); } }}>
              {!month && <span>{name}</span>}
              <b>{Number(day.slice(8))}</b>
              <span className={`todo-dots ${day < today ? 'late' : ''}`} aria-hidden>
                {Array.from({ length: Math.min(3, count) }, (_, j) => <i key={j} />)}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
