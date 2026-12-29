import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactLimits } from '../src/agent/compact.ts';
import { ConfigStore, type CustomProvider } from '../src/config.ts';
import { ModelGateway } from '../src/llm/gateway.ts';
import { fetchModelList, readModelLimits } from '../src/llm/model-limits.ts';
import { catalogLimits } from '../src/llm/providers.ts';
import { createApp } from '../src/server.ts';
import { Store } from '../src/store.ts';

const id = 'workbuddy/kimi-k3.2-flash';
const provider: CustomProvider = { id: 'custom-relay', name: 'Relay', api: 'openai', baseUrl: 'https://example.invalid/v1', models: [id] };
const headers = { authorization: 'Bearer test', 'content-type': 'application/json' };
const stores: Store[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  stores.splice(0).forEach(s => s.db.close());
});

function setup(p: CustomProvider = provider) {
  const dir = mkdtempSync(join(tmpdir(), 'kaze-limits-'));
  const config = new ConfigStore(dir);
  const store = new Store(':memory:');
  stores.push(store);
  config.update({ providers: [p] });
  const gateway = new ModelGateway(config, store);
  const app = createApp({ token: 'test', config, gateway, store, runtime: { invalidate: vi.fn() } } as never);
  const post = (body: unknown, path = '/providers/custom') => app.request(path, { headers, method: 'POST', body: JSON.stringify(body) });
  const send = async (maxTokens?: number) => {
    let payload: Record<string, unknown> | undefined;
    const model = gateway.resolveRef(p.id + '/' + id);
    const result = await gateway.streamFn(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, {
      apiKey: 'placeholder', reasoning: 'high', maxTokens,
      fetch: async () => { throw new Error('offline'); },
      onPayload(data) { payload = data as Record<string, unknown>; throw new Error('offline'); },
    }).result();
    return { payload, error: result.errorMessage };
  };
  return { config, dir, gateway, post, send, app };
}

describe('自定义接口的模型参数', () => {
  it('分别识别不同格式的窗口和输出，跳过无效值和默认参数', () => {
    expect(readModelLimits({ context_length: '1000000', top_provider: { max_completion_tokens: 90000 } }, 'openai'))
      .toEqual({ contextWindow: 1000000, maxTokens: 90000 });
    expect(readModelLimits({ capabilities: { limits: { max_model_len: 8192, max_output_tokens: 512 } } }, 'openai'))
      .toEqual({ contextWindow: 8192, maxTokens: 512 });
    expect(readModelLimits({ limit: { context: 1000000, output: 90000 } }, 'openai')).toEqual({ contextWindow: 1000000, maxTokens: 90000 });
    expect(readModelLimits({ context_window: 8192, max_output_tokens: 1000000 }, 'openai')).toEqual({ contextWindow: 8192 });
    expect(readModelLimits({ context_length: -1, max_tokens: 0, max_output_tokens: '1.5', default_parameters: { max_tokens: 8192 } }, 'openai')).toEqual({});
  });

  it('只补查选中的缺失参数，带斜线的 ID 保持完整，详情不会抹掉列表数据', async () => {
    const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/models')
      ? { data: [{ id, context_length: 1000000 }, { id: 'other' }, { id: 'full', context_window: 200000, max_output_tokens: 80000 }] }
      : { id, max_completion_tokens: 131072 }));
    vi.stubGlobal('fetch', fetch);
    const list = await fetchModelList(provider, 'x', [id, 'full']);
    expect(fetch.mock.calls.map(c => c[0])).toEqual([provider.baseUrl + '/models', provider.baseUrl + '/models/' + encodeURIComponent(id)]);
    expect(list.limits[id]).toEqual({ contextWindow: 1000000, maxTokens: 131072 });
  });

  it('旧配置自动探测一次，界面、实际请求、压缩和重启后读取的值一致', async () => {
    const { app, dir, gateway, send } = setup();
    const fetch = vi.fn(async () => Response.json({ data: [{ id, context_length: 1000000, max_output_tokens: 131072 }] }));
    vi.stubGlobal('fetch', fetch);
    const list = await (await app.request('/models', { headers })).json();
    await app.request('/models', { headers });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(list.models).toContainEqual(expect.objectContaining({ id, contextWindow: 1000000, maxTokens: 131072 }));
    expect(compactLimits(gateway.resolveRef(provider.id + '/' + id))).toEqual({ trigger: 600000, keep: 150000 });
    expect((await send()).payload?.max_completion_tokens).toBe(131072);
    expect(new ConfigStore(dir).get().providers[0].limits?.[id]).toEqual({ contextWindow: 1000000, maxTokens: 131072 });
  });

  it('保存时按字段优先用接口值，缺少的取手填，随后刷新可以替换手填值，探测用的 Key 不落盘', async () => {
    const { post, config, send, gateway } = setup();
    let output: number | undefined;
    vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [{ id, context_window: 1048576, max_output_tokens: output }] }) : new Response(null, { status: 404 }));
    const body = { ...provider, probeKey: 'secret-probe', manualLimits: { [id]: { contextWindow: 900000, maxTokens: 96000 }, removed: { maxTokens: 1 } } };
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('secret-probe');
    expect(JSON.stringify(config.get())).not.toContain('secret-probe');
    expect(config.get().providers[0].manualLimits).not.toHaveProperty('removed');
    expect(gateway.resolveRef(provider.id + '/' + id)).toMatchObject({ contextWindow: 1048576, maxTokens: 96000 });
    expect((await send()).payload?.max_completion_tokens).toBe(96000);
    output = 128000;
    await post(body);
    expect((await send()).payload?.max_completion_tokens).toBe(128000);
  });

  it('未知容量不伪造窗口、不压缩，也不向 OpenAI 兼容接口发送虚构的输出长度', async () => {
    const { send, gateway, post } = setup();
    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
    const model = gateway.resolveRef(provider.id + '/' + id);
    expect(model).toMatchObject({ contextWindow: 0, maxTokens: 0 });
    expect(compactLimits(model).trigger).toBe(Infinity);
    const { payload } = await send();
    expect(payload?.model).toBe(id);
    expect(payload).not.toHaveProperty('max_tokens');
    expect(payload).not.toHaveProperty('max_completion_tokens');
    expect((await send(256)).payload?.max_completion_tokens).toBe(256);
    expect((await post({ ...provider, manualLimits: { [id]: { contextWindow: 1000000, maxTokens: 131072 } } })).status).toBe(200);
    expect((await send()).payload?.max_completion_tokens).toBe(131072);
  });

  it('Anthropic 详情和列表使用正确地址，未知时提示填写，已知时发出实际 max_tokens', async () => {
    const p = { ...provider, api: 'anthropic' as const, baseUrl: 'https://example.invalid' };
    const { send, post } = setup(p);
    expect((await send()).error).toContain('手动填写');
    const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/models')
      ? { data: [{ id, max_input_tokens: 1000000 }] } : { id, max_tokens: 100000 }));
    vi.stubGlobal('fetch', fetch);
    expect((await post(p)).status).toBe(200);
    expect(fetch.mock.calls[0][0]).toBe(p.baseUrl + '/v1/models');
    expect((await send()).payload?.max_tokens).toBe(100000);
  });

  it('目录已知的模型保留完整上限，也可在接口没返回时手动调整', async () => {
    const known = 'kimi-k3';
    const p = { ...provider, models: [known] };
    const { gateway, post } = setup(p);
    const model = gateway.resolveRef(provider.id + '/' + known);
    expect(model.maxTokens).toBeGreaterThan(32768);
    expect(model.maxTokens).toBe(catalogLimits([known])[known].maxTokens);
    expect(compactLimits({ contextWindow: 1000000, maxTokens: 1000000 }).trigger).toBe(600000);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
    expect((await post({ ...p, manualLimits: { [known]: { contextWindow: 400000, maxTokens: 100000 } } })).status).toBe(200);
    expect(gateway.resolveRef(provider.id + '/' + known)).toMatchObject({ contextWindow: 400000, maxTokens: 100000 });
  });

  it('更改接口地址不会把原来的 Key 带去探测，探测失败时保留刚取得的参数', async () => {
    const { post, gateway } = setup({ ...provider, key: 'old-secret' });
    const mock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', mock);
    const baseUrl = 'https://example.org/v1';
    await post({ baseUrl, api: provider.api, provider: provider.id, selected: [id] }, '/providers/fetch-models');
    await post({ ...provider, baseUrl, limits: { [id]: { contextWindow: 1000000 } }, manualLimits: { [id]: { maxTokens: 50000 } } });
    expect(mock.mock.calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(mock.mock.calls)).not.toContain('old-secret');
    expect(gateway.resolveRef(provider.id + '/' + id)).toMatchObject({ contextWindow: 1000000, maxTokens: 50000 });
  });

  it('非法或冲突的手填参数拒绝保存', async () => {
    const { post, config } = setup();
    for (const maxTokens of [0, -1, 1.5, 8193, '8192', Number.MAX_SAFE_INTEGER + 1]) {
      expect((await post({ ...provider, manualLimits: { [id]: { contextWindow: 8192, maxTokens } } })).status).toBe(400);
    }
    expect(config.get().providers[0]).toEqual(provider);
  });
});
