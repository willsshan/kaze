import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PrismCat, PrismVial } from '../src/renderer/src/prism.tsx';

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

  it('用文字标识等待确认和工具执行状态', () => {
    expect(renderToStaticMarkup(<PrismCat state="wait" />)).toContain('aria-label="等你确认"');
    expect(renderToStaticMarkup(<PrismCat state="work" />)).toContain('aria-label="正在执行工具"');
  });
});
