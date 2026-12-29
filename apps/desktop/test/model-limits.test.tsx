import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelLimitFields, parseLimitDrafts } from '../src/renderer/src/providers.tsx';
import { PrismVial } from '../src/renderer/src/prism.tsx';

describe('模型参数设置', () => {
  it('区分接口返回、目录参考、手动设置和未获取，只有接口值为只读', () => {
    const html = renderToStaticMarkup(<ModelLimitFields id="relay/a" detected={{ contextWindow: 1000000 }}
      catalog={{ maxTokens: 100000 }} onChange={() => {}} />);
    expect(html).toContain('接口返回');
    expect(html).toContain('value="1000000"');
    expect(html).toContain('内置目录');
    expect(html).toContain('placeholder="100000"');
    expect(html.match(/readonly/gi)).toHaveLength(1);
    const manual = renderToStaticMarkup(<ModelLimitFields id="relay/b" draft={{ maxTokens: '90000' }} onChange={() => {}} />);
    expect(manual).toContain('未获取');
    expect(manual).toContain('手动设置');
    expect(manual).toContain('value="90000"');
  });

  it('只保存已选模型缺少的字段，校验整数及窗口大小', () => {
    const detected = { a: { contextWindow: 1000000 } };
    expect(parseLimitDrafts(['a'], { a: { contextWindow: '8192', maxTokens: '90000' }, b: { maxTokens: '1' } }, detected)).toEqual({ a: { maxTokens: 90000 } });
    expect(() => parseLimitDrafts(['a'], { a: { maxTokens: '1.5' } }, detected)).toThrow('正整数');
    expect(() => parseLimitDrafts(['a'], { a: { maxTokens: '1000001' } }, detected)).toThrow('超过');
  });

  it('按真实窗口显示占比，未知窗口仍可查看用量', () => {
    const meter = (contextWindow: number) => renderToStaticMarkup(<PrismVial model={{ name: 'relay', contextWindow }} used={13434} />);
    expect(meter(1000000)).toContain('占用，1%');
    expect(meter(0)).toContain('窗口未知');
  });
});
