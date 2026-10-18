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
});
