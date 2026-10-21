import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { ModelGateway } from '../src/llm/gateway.ts';
import { PRESETS, keyEnv } from '../src/llm/providers.ts';

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kaze-prov-'));
  const config = new ConfigStore(dir);
  return { config, gw: new ModelGateway(config, new Store(':memory:')) };
};

describe('服务商预设', () => {
  it('每家推荐的模型都在目录里，主模型和小模型都能解析', () => {
    const { gw } = setup();
    for (const p of PRESETS) {
      for (const id of p.models) expect(gw.models.getModel(p.id, id), `${p.id}/${id}`).toBeTruthy();
      expect(p.models).toContain(p.main);
      expect(p.models).toContain(p.small);
    }
    // 通义千问、智谱的价格借 OpenRouter 目录估算，不能是 0
    for (const id of ['qwen-plus', 'qwen-max', 'qwen-flash']) expect(gw.models.getModel('qwen', id)!.cost.input).toBeGreaterThan(0);
    expect(gw.models.getModel('zhipu', 'glm-5.3')!.cost.output).toBeGreaterThan(0);
  });

  it('只列有 Key 的服务商；设为默认会同时换主模型和小模型', () => {
    const { gw, config } = setup();
    const saved = { ...process.env };
    try {
      for (const p of PRESETS) delete process.env[keyEnv(p.id)];
      process.env[keyEnv('moonshotai-cn')] = 'test';
      expect(keyEnv('moonshotai-cn')).toBe('MOONSHOTAI_CN_API_KEY');
      expect(new Set(gw.listModels().map((m) => m.provider))).toEqual(new Set(['moonshotai-cn']));
      gw.setDefault('moonshotai-cn');
      expect(config.get().models).toEqual({ 'kaze-main': { provider: 'moonshotai-cn', model: 'kimi-k3' }, 'kaze-small': { provider: 'moonshotai-cn', model: 'kimi-k2.6' } });
      expect(gw.resolve('kaze-small').id).toBe('kimi-k2.6');
      // 自定义接口（比如 magpie）：固定 Key 写在配置里
      config.update({ providers: [{ id: 'magpie', name: 'magpie', api: 'openai', baseUrl: 'http://127.0.0.1:3425/v1', models: ['claude-sonnet', 'gpt-mini'], key: 'magpie' }] });
      gw.refreshCustom();
      expect(gw.listModels().filter((m) => m.provider === 'magpie').map((m) => m.id)).toEqual(['claude-sonnet', 'gpt-mini']);
      gw.setDefault('magpie');
      expect(gw.resolve('kaze-main')).toMatchObject({ id: 'claude-sonnet', baseUrl: 'http://127.0.0.1:3425/v1', api: 'openai-completions' });
      expect(gw.providers().find((p) => p.id === 'magpie')).toMatchObject({ hasKey: true, isDefault: true, kind: 'custom' });
    } finally {
      process.env = saved;
    }
  });

  it('DeepSeek 的思考强度按官方：关 / 低 / 高 / 最高，选哪档请求里就是哪档', async () => {
    const { gw } = setup();
    const pro = gw.models.getModel('deepseek', 'deepseek-v4-pro')!;
    const flash = gw.models.getModel('deepseek', 'deepseek-flash')!;
    expect(gw.thinkingLevels(pro)).toEqual(['off', 'low', 'high', 'max']);
    expect(gw.thinkingLevels(flash)).toEqual(['off', 'low', 'high', 'max']);
    // 以前存的「中」：官方把 medium 当 high
    expect(gw.clampThinking(pro, 'medium')).toBe('high');
    // 拦下请求，只看和思考有关的参数（关 = 不传 reasoning，和 Agent 一样）
    const realFetch = globalThis.fetch;
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => { body = JSON.parse(init?.body ?? '{}'); throw new Error('stop'); }) as typeof fetch;
    try {
      const sent = async (level: string) => {
        const s = gw.models.streamSimple(pro, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { apiKey: 'x', reasoning: level === 'off' ? undefined : (level as 'low') });
        await s.result().catch(() => {});
        return { thinking: body.thinking, effort: body.reasoning_effort };
      };
      expect(await sent('off')).toEqual({ thinking: { type: 'disabled' }, effort: undefined });
      expect(await sent('low')).toEqual({ thinking: { type: 'enabled' }, effort: 'low' });
      expect(await sent('high')).toEqual({ thinking: { type: 'enabled' }, effort: 'high' });
      expect(await sent('max')).toEqual({ thinking: { type: 'enabled' }, effort: 'max' });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
