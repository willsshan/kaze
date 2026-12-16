import type { Activity } from './api.ts';

type Confirmation = Pick<Extract<Activity, { kind: 'question' }>, 'items' | 'skipped'>;

/** 仅识别整段为确认摘要的消息，普通列表、代码示例仍按原文展示。 */
export function parseConfirmation(text: string): Confirmation | null {
  if (!text.startsWith('**方案确认**')) return null;
  const [heading, ...lines] = text.trim().split(/\r?\n/);
  if (heading.trim() !== '**方案确认**') return null;
  const items: Confirmation['items'] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = /^[-*]\s+(.+?)\s*[：:]\s*\*\*(.+)\*\*$/.exec(line.trim());
    if (!match || match[2].includes('**')) return null;
    items.push({ question: match[1].trim(), answer: match[2].trim() });
  }
  return items.length ? { items, skipped: items.every((item) => item.answer === '已跳过') } : null;
}

export function QuestionHistoryCard({ items, skipped }: Confirmation) {
  return (
    <section className="q-history" aria-label="方案确认">
      <div className="q-history-head">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <rect x="3" y="3" width="14" height="14" rx="4" />
          <path d={skipped ? 'M7 10h6' : 'm6.5 10 2.4 2.5 4.8-5'} />
        </svg>
        方案确认
        {skipped && <span>已跳过</span>}
      </div>
      <dl>
        {items.map(({ question, answer }, i) => {
          const prefix = /^第\s*(\d+)\s*项\s*[·•]\s*/.exec(question);
          const number = prefix?.[1] ?? (items.length > 1 ? i + 1 : null);
          const inactive = skipped || answer === '未选择' || answer === '已跳过';
          const recommended = !inactive && !answer.includes('、') && /[（(]推荐[）)]$/.test(answer);
          return (
            <div className="q-history-item" key={i}>
              <dt>{number && <span>第 {number} 项</span>}{question.slice(prefix?.[0].length ?? 0)}</dt>
              <dd className={inactive ? 'unselected' : undefined}>
                {!inactive && <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m3 8 3 3 7-7" /></svg>}
                <span>{recommended ? answer.slice(0, -4).trimEnd() : answer}</span>
                {recommended && <small>推荐</small>}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
