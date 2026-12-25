import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Turn } from '../src/renderer/src/live.ts';
import { CAT_STATES, PrismCat, PrismVial, resolvePrismCatState, type CatState } from '../src/renderer/src/prism.tsx';

describe('棱镜主题', () => {
  const model = { name: '测试模型', contextWindow: 128_000 };
  it('按选中模型的窗口计算液位，超出容量时保留实际百分比', () => {
    const render = (used: number) => renderToStaticMarkup(<PrismVial model={model} used={used} />);
    expect(render(46_080)).toContain('width:36%');
    expect(render(32)).toContain('&lt;1%');
    const overflow = render(160_000);
    expect(overflow).toContain('125%');
    expect(overflow).toContain('width:100%');
    expect(overflow).toContain('data-full="true"');
  });

  it('缺少模型窗口或调用记录时不显示虚构的占比', () => {
    expect(renderToStaticMarkup(<PrismVial used={1} />)).toBe('');
    expect(renderToStaticMarkup(<PrismVial model={model} />)).toContain('暂无数据');
  });

  it('用文字和姿态标识全部会话状态', () => {
    for (const [state, label] of Object.entries(CAT_STATES) as [CatState, string][]) {
      const html = renderToStaticMarkup(<PrismCat state={state} />);
      expect(html).toContain(`data-state="${state}"`);
      expect(html).toContain(`aria-label="${label}"`);
      expect(html).toContain(`>${label}<`);
    }
    const custom = renderToStaticMarkup(<PrismCat state="work" label="正在整理上下文" />);
    expect(custom).toContain('aria-label="正在整理上下文"');
    expect(custom).toContain('pc-paw-wave');
    expect(custom).toContain('pc-fx-think');
    expect(custom).toContain('pc-fx-happy');
    expect(custom).toContain('pc-fx-sleep');
  });

  it('按会话实时状态推导像素猫的动作与优先级', () => {
    const thinking: Turn = { role: 'assistant', text: '', streaming: true, parts: [{ kind: 'thinking', text: '分析中' }] };
    const working: Turn = { ...thinking, parts: [{ kind: 'tool', id: 't1', name: 'read_file', label: '读取', status: 'running' }] };
    const talking: Turn = { ...thinking, parts: [{ kind: 'text', text: '正在回答' }] };
    const failed: Turn = { ...working, streaming: false, parts: [{ kind: 'tool', id: 't1', name: 'read_file', label: '读取', status: 'failed' }] };

    expect(resolvePrismCatState({})).toEqual({ state: 'idle' });
    expect(resolvePrismCatState({ hasDraft: true })).toEqual({ state: 'typing' });
    expect(resolvePrismCatState({ dragging: true, celebrating: true })).toEqual({ state: 'typing', label: '松手放进来' });
    expect(resolvePrismCatState({ celebrating: true })).toEqual({ state: 'happy' });
    expect(resolvePrismCatState({ busy: true, latestTurn: thinking })).toEqual({ state: 'think' });
    expect(resolvePrismCatState({ busy: true, latestTurn: working })).toEqual({ state: 'work' });
    expect(resolvePrismCatState({ busy: true, latestTurn: talking })).toEqual({ state: 'talk' });
    expect(resolvePrismCatState({ busy: true, latestTurn: { ...thinking, compacting: true } })).toEqual({ state: 'work', label: '正在整理上下文' });
    expect(resolvePrismCatState({ busy: true, latestTurn: { ...thinking, looking: 'vision' } })).toEqual({ state: 'think', label: '正在看图' });
    expect(resolvePrismCatState({ busy: true, latestTurn: { ...thinking, retrying: '重试中' } })).toEqual({ state: 'think', label: '正在重试' });
    expect(resolvePrismCatState({ external: true })).toEqual({ state: 'work', label: '后台处理中' });
    expect(resolvePrismCatState({ busy: true, approval: { id: 'a1' }, latestTurn: working })).toEqual({ state: 'wait' });
    expect(resolvePrismCatState({ busy: true, question: { id: 'q1' }, latestTurn: working })).toEqual({ state: 'wait' });
    expect(resolvePrismCatState({ error: '连接中断', approval: { id: 'a1' } })).toEqual({ state: 'oops' });
    expect(resolvePrismCatState({ latestTurn: failed })).toEqual({ state: 'oops' });
  });
});
