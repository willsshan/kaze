import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { clearSuggestions, getSuggestions, setSuggestions } from '../src/renderer/src/live.ts';
import { NextSteps } from '../src/renderer/src/next-steps.tsx';

describe('对话框下一步建议', () => {
  it('按会话保存和清理建议，切会话不丢失', () => {
    setSuggestions('s-1', ['跑一遍单元测试', '看看本次改动']);
    setSuggestions('s-2', ['导出成 Word']);
    expect(getSuggestions('s-1')).toEqual(['跑一遍单元测试', '看看本次改动']);
    expect(getSuggestions('s-2')).toEqual(['导出成 Word']);
    clearSuggestions('s-1');
    expect(getSuggestions('s-1')).toEqual([]);
    expect(getSuggestions('s-2')).toEqual(['导出成 Word']);
    clearSuggestions('s-2');
  });

  it('空列表不渲染，有建议时渲染可发送、可填入与隐藏按钮', () => {
    expect(renderToStaticMarkup(<NextSteps items={[]} onSend={() => {}} onFill={() => {}} onDismiss={() => {}} />)).toBe('');
    const html = renderToStaticMarkup(
      <NextSteps items={['补上单元测试', '总结关键风险']} onSend={() => {}} onFill={() => {}} onDismiss={() => {}} />,
    );
    expect(html).toContain('下一步');
    expect(html).toContain('补上单元测试');
    expect(html).toContain('总结关键风险');
    expect(html).toContain('将「补上单元测试」填入输入框');
    expect(html).toContain('隐藏下一步建议');
  });
});
