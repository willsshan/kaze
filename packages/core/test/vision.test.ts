import { describe, expect, it } from 'vitest';
import type { Message, Model } from '@earendil-works/pi-ai';
import { Store } from '../src/store.ts';
import type { ModelGateway } from '../src/llm/gateway.ts';
import { Vision, canSeeImages } from '../src/vision/vision.ts';

const model = (provider: string, id: string, image: boolean) => ({ provider, id, name: `${provider}-${id}`, input: image ? ['text', 'image'] : ['text'] }) as unknown as Model<any>;

function setup(opts: { keys?: string[]; reply?: string } = {}) {
  const store = new Store(':memory:');
  const all = [model('deepseek', 'pro', false), model('deepseek', 'flash', true), model('kimi', 'k3', true)];
  const keys = new Set(opts.keys ?? ['deepseek']);
  const calls: { model: string; content: unknown }[] = [];
  const gateway = {
    listModels: () => all.map((m) => ({ provider: m.provider, id: m.id, available: keys.has(m.provider) })),
    models: {
      getModel: (p: string, id: string) => all.find((m) => m.provider === p && m.id === id),
      completeSimple: async (m: Model<any>, ctx: { messages: { content: unknown }[] }) => {
        calls.push({ model: m.id, content: ctx.messages[0].content });
        return { content: [{ type: 'text', text: opts.reply ?? '一张网页截图。文字：思考强度 低' }], stopReason: 'stop', usage: {} };
      },
    },
    smallOf: (p: string) => all.find((m) => m.provider === p && m.id === (p === 'deepseek' ? 'flash' : 'k3'))!,
    apiKey: (p: string) => (keys.has(p) ? 'k' : undefined),
    record: () => {},
  } as unknown as ModelGateway;
  return { vision: new Vision(store.db, gateway), calls, pro: all[0], flash: all[1] };
}

const img = (data: string) => ({ type: 'image' as const, data, mimeType: 'image/jpeg' });
const user = (...content: Message['content'] extends infer C ? C extends unknown[] ? C : never : never): Message => ({ role: 'user', content, timestamp: 0 }) as Message;

describe('看图', () => {
  it('能不能看图按模型的 input', () => {
    const { pro, flash } = setup();
    expect(canSeeImages(pro)).toBe(false);
    expect(canSeeImages(flash)).toBe(true);
  });

  it('替看不了图的模型找帮手：同一家能看图的优先，没有再找别家有 Key 的', () => {
    expect(setup().vision.helperFor(setup().pro)?.id).toBe('flash');
    const none = setup({ keys: [] });
    expect(none.vision.helperFor(none.pro)).toBeNull();
  });

  it('图换成转述；同一张图只看一次', async () => {
    const { vision, calls, pro } = setup();
    const msgs = [user({ type: 'text', text: '选的是哪档？' }, img('AAAA')), user({ type: 'text', text: '再看一下' }, img('AAAA'))];
    const looks: string[] = [];
    const out = await vision.replaceImages(msgs, pro, 's', undefined, (state, by) => looks.push(`${state}:${by}`));
    expect(calls).toHaveLength(1);
    expect(looks).toEqual(['start:deepseek-flash', 'end:deepseek-flash']);
    const text = (out[0].content as { type: string; text: string }[]).map((c) => c.text).join('');
    expect(text).toContain('选的是哪档？');
    expect(text).toContain('[图片 1：你看不到原图，下面是 deepseek-flash 看过之后的转述]');
    expect(text).toContain('思考强度 低');
    expect(out.every((m) => (m.content as { type: string }[]).every((c) => c.type === 'text'))).toBe(true);
    // 用户的问题一起带给看图的模型
    expect(JSON.stringify(calls[0].content)).toContain('选的是哪档？');
    await vision.replaceImages(msgs, pro, 's');
    expect(calls).toHaveLength(1);
  });

  it('没有能看图的模型：如实说看不了，不让模型瞎猜', async () => {
    const { vision, pro } = setup({ keys: [] });
    const out = await vision.replaceImages([user({ type: 'text', text: '这是什么' }, img('BBBB'))], pro, 's');
    expect(JSON.stringify(out)).toMatch(/看不了图.*不要猜/);
  });
});
