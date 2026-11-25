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
      // 无 Key 的自定义接口（如本机 Ollama / 内网网关）：同样可用且可设为默认
      config.update({
        providers: [
          ...config.get().providers,
          { id: 'custom-local', name: '本机 Ollama', api: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3:32b'] },
        ],
      });
      gw.refreshCustom();
      expect(gw.listModels().find((m) => m.ref === 'custom-local/qwen3:32b')).toMatchObject({ available: true, providerName: '本机 Ollama' });
      expect(gw.providers().find((p) => p.id === 'custom-local')).toMatchObject({ hasKey: true, kind: 'custom' });
      expect(gw.apiKey('custom-local')).toBeTruthy();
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

  it('不同预设与自定义模型的思考强度按真实能力同步，换默认模型时自动对齐思考档位', () => {
    const { gw, config } = setup();
    // 内置多服务商：支持完整的 minimal / xhigh 档位，且严格匹配官方范围
    expect(gw.thinkingLevels(gw.models.getModel('anthropic', 'claude-sonnet-5-5')!)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(gw.thinkingLevels(gw.models.getModel('anthropic', 'claude-haiku-5-5')!)).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(gw.thinkingLevels(gw.models.getModel('openai', 'gpt-6.1-sol')!)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(gw.thinkingLevels(gw.models.getModel('google', 'gemini-4-argon')!)).toEqual(['low', 'medium', 'high']);
    expect(gw.thinkingLevels(gw.models.getModel('google', 'gemini-3.5-flash-lite')!)).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(gw.thinkingLevels(gw.models.getModel('moonshotai-cn', 'kimi-k3')!)).toEqual(['low', 'high', 'max']);
    // 只有开关的模型（Kimi K2.6、通义千问 3.7）只暴露「关 / 开」，不造假档位
    expect(gw.thinkingLevels(gw.models.getModel('moonshotai-cn', 'kimi-k2.6')!)).toEqual(['off', 'high']);
    expect(gw.thinkingLevels(gw.models.getModel('qwen', 'qwen-plus')!)).toEqual(['off', 'high']);
    expect(gw.thinkingLevels(gw.models.getModel('qwen', 'qwen-max')!)).toEqual(['off', 'high']);
    // 智谱 GLM-5.3 走官方 low / high / max
    expect(gw.thinkingLevels(gw.models.getModel('zhipu', 'glm-5.3')!)).toEqual(['low', 'high', 'max']);

    // 自定义 OpenAI / Anthropic 兼容中转站：自动识别已知模型与推理模型家族的思考档位，非推理模型为 off
    config.update({
      providers: [
        {
          id: 'custom-relay',
          name: '中转站',
          api: 'openai',
          baseUrl: 'https://relay.example.com/v1',
          models: ['claude-sonnet-5-5', 'gpt-5.4', 'gpt-4o', 'deepseek-v4-pro', 'qwen3:32b', 'glm-5.3'],
        },
        {
          id: 'custom-claude',
          name: 'Claude 代理',
          api: 'anthropic',
          baseUrl: 'https://claude-proxy.example.com',
          models: ['claude-opus-4-7', 'claude-sonnet-4.6'],
        },
      ],
    });
    gw.refreshCustom();
    expect(gw.thinkingLevels(gw.models.getModel('custom-relay', 'claude-sonnet-5-5')!)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(gw.thinkingLevels(gw.models.getModel('custom-relay', 'gpt-5.4')!)).toEqual(['off', 'low', 'medium', 'high', 'xhigh']);
    expect(gw.thinkingLevels(gw.models.getModel('custom-relay', 'gpt-4o')!)).toEqual(['off']);
    expect(gw.thinkingLevels(gw.models.getModel('custom-relay', 'deepseek-v4-pro')!)).toEqual(['off', 'low', 'high', 'max']);
    expect(gw.thinkingLevels(gw.models.getModel('custom-relay', 'qwen3:32b')!)).toEqual(['off', 'low', 'medium', 'high']);
    expect(gw.thinkingLevels(gw.models.getModel('custom-relay', 'glm-5.3')!)).toEqual(['low', 'high', 'max']);
    // 通用 OpenAI 中转站必须关掉 supportsDeveloperRole，防止开启思考后发出 role:"developer" 导致 400
    expect((gw.models.getModel('custom-relay', 'gpt-5.4')!.compat as Record<string, unknown> | undefined)?.supportsDeveloperRole).toBe(false);
    // 第三方 Anthropic 代理保留自适应思考但不注入私有 mid-convo beta
    expect(gw.thinkingLevels(gw.models.getModel('custom-claude', 'claude-opus-4-7')!)).toContain('xhigh');
    expect(gw.thinkingLevels(gw.models.getModel('custom-claude', 'claude-sonnet-4.6')!)).toContain('max');
    expect((gw.models.getModel('custom-claude', 'claude-opus-4-7')!.compat as Record<string, unknown> | undefined)?.supportsMidConvoEffort).toBeUndefined();

    // 切换默认服务商时自动把 config.thinking 对齐到新主模型支持的档位
    config.update({ thinking: 'off' });
    gw.setDefault('anthropic'); // claude-sonnet-5-5 不支持 off，自动抬到 low
    expect(config.get().thinking).toBe('low');
    config.update({ thinking: 'xhigh' });
    gw.setDefault('google'); // gemini-4-argon 最高 high，自动落到 high
    expect(config.get().thinking).toBe('high');
  });
});
