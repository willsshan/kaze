import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseConfirmation, QuestionHistoryCard } from '../src/renderer/src/question-history.tsx';

describe('方案确认记录', () => {
  const question = '第 1 项 · 统一响应封装，按哪套定？';
  const answer = '统一用基座 ResponseWrapper（推荐）';
  const summary = `**方案确认**\n\n- ${question}：**${answer}**`;

  it('结构化记录和 Markdown 摘要显示相同的问答与推荐标签', () => {
    const html = renderToStaticMarkup(<QuestionHistoryCard items={[{ question, answer }]} />);
    expect(renderToStaticMarkup(<QuestionHistoryCard {...parseConfirmation(summary)!} />)).toBe(html);
    expect(html).toContain('统一响应封装，按哪套定？</dt>');
    expect(html).toContain('统一用基座 ResponseWrapper</span><small>推荐</small>');
    expect(html).not.toContain('todo-list');
  });

  it('多选保留每个选项的原文，跳过时不显示选中标记', () => {
    const items = [{ question, answer: 'A（推荐）、B' }, { question: '其他', answer: '未选择' }];
    const html = renderToStaticMarkup(<QuestionHistoryCard items={items} />);
    expect(html).toContain('A（推荐）、B');
    expect(html).toContain('class="unselected"');
    const skipped = parseConfirmation('**方案确认**\r\n- 测试：**已跳过**')!;
    expect(skipped.skipped).toBe(true);
    expect(renderToStaticMarkup(<QuestionHistoryCard {...skipped} />)).not.toContain('<dd><svg');
  });

  it('保留普通消息和包含后续正文的 Markdown', () => {
    expect(parseConfirmation('**方案确认**\n- 普通列表')).toBeNull();
    expect(parseConfirmation(summary + '\n\n后续说明')).toBeNull();
    expect(parseConfirmation('**方案确认**\n- 选项：**A** 或 **B**')).toBeNull();
  });
});
