import type { CustomProvider, ModelLimits, ModelLimitsMap } from '../config.ts';

type Endpoint = Pick<CustomProvider, 'api' | 'baseUrl'>;
type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function first(rows: Row[], names: string[]) {
  for (const name of names) {
    for (const item of rows) {
      const raw = item[name];
      const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
      if (valid(n)) return n;
    }
  }
}

/** 只读取明确表示模型容量的字段。限流、默认生成参数和本次 token 用量都不是模型上限。 */
export function readModelLimits(item: Row, api: Endpoint['api']): ModelLimits {
  const rows = [item, row(item.top_provider), row(item.limits), row(item.limit), row(item.model_info), row(item.capabilities), row(row(item.capabilities).limits), row(item.metadata)];
  const contextWindow = first(rows, [
    'context_window', 'contextWindow', 'context_length', 'contextLength', 'max_context_length', 'max_context_window', 'max_context_tokens', 'context_window_size',
    'max_model_len', 'max_position_embeddings', 'max_input_tokens', 'maxInputTokens', 'input_token_limit', 'inputTokenLimit',
  ]) ?? first([row(item.limit), row(item.limits)], ['context']);
  const maxTokens = first(rows, [
    'max_output_tokens', 'maxOutputTokens', 'max_completion_tokens', 'maxCompletionTokens', 'output_token_limit', 'outputTokenLimit',
    'max_output_length', 'maxTokens', 'max_response_tokens',
  ]) ?? first(api === 'anthropic' ? rows : [item, row(item.limits)], ['max_tokens'])
    ?? first([row(item.limit), row(item.limits)], ['output']);
  return consistentLimits({ contextWindow, maxTokens });
}

// 网关可能混用总长度和生成长度。矛盾的输出值不锁定表单，留给用户补填。
function consistentLimits({ contextWindow, maxTokens }: ModelLimits): ModelLimits {
  const limits: ModelLimits = {};
  if (contextWindow) limits.contextWindow = contextWindow;
  if (maxTokens && (!contextWindow || maxTokens <= contextWindow)) limits.maxTokens = maxTokens;
  return limits;
}

export function validateModelLimits(ids: string[], input?: ModelLimitsMap): ModelLimitsMap {
  const entries: [string, ModelLimits][] = [];
  for (const id of ids) {
    if (!input || !Object.hasOwn(input, id)) continue;
    const { contextWindow, maxTokens } = input[id] ?? {};
    if ((contextWindow !== undefined && !valid(contextWindow)) || (maxTokens !== undefined && !valid(maxTokens))) {
      throw new Error(`${id} 的上下文窗口和最大输出必须是正整数`);
    }
    if (contextWindow && maxTokens && maxTokens > contextWindow) throw new Error(`${id} 的最大输出不能超过上下文窗口`);
    if (contextWindow || maxTokens) entries.push([id, consistentLimits({ contextWindow, maxTokens })]);
  }
  return Object.fromEntries(entries);
}

async function requestModels(endpoint: Endpoint, key: string, signal: AbortSignal, id?: string): Promise<Row> {
  const base = endpoint.baseUrl.trim().replace(/\/+$/, '');
  const path = endpoint.api === 'anthropic' && !base.endsWith('/v1') ? '/v1/models' : '/models';
  const headers: Record<string, string> = endpoint.api === 'anthropic'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${key}` };
  const suffix = id ? '/' + encodeURIComponent(id) : '';
  const get = (path: string) => fetch(base + path + suffix, { headers, signal, redirect: 'error' });
  let res = await get(path);
  // 部分 Anthropic 兼容网关把列表直接挂在用户填写的地址下。
  if (res.status === 404 && path === '/v1/models') res = await get('/models');
  if (!res.ok) throw new Error(`获取模型列表失败（HTTP ${res.status}）`);
  return row(await res.json());
}

/** 列表可能只有 ID。详情只查询准备使用且缺参数的模型，共用超时，避免逐个遍历整个服务商目录。 */
export async function fetchModelList(endpoint: Endpoint, key: string, selected: string[] = [], signal = AbortSignal.timeout(10_000)) {
  const byId = new Map<string, ModelLimits>();
  let error: string | undefined;
  try {
    const body = await requestModels(endpoint, key, signal);
    const data = body.data ?? body.models;
    for (const item of Array.isArray(data) ? data : []) {
      const id = typeof item === 'string' ? item : row(item).id;
      if (typeof id === 'string' && id.trim()) byId.set(id.trim(), readModelLimits(row(item), endpoint.api));
    }
  } catch (e) {
    if (!selected.length) throw e;
    error = (e as Error).message;
  }
  const models = [...byId.keys()].sort();
  await completeMissing(endpoint, key, selected, byId, signal);
  return { models, limits: Object.fromEntries(byId), error };
}

async function completeMissing(endpoint: Endpoint, key: string, selected: string[], byId: Map<string, ModelLimits>, signal: AbortSignal) {
  const pending = [...new Set(selected)].filter(id => id && id !== '.' && id !== '..' && (!byId.get(id)?.contextWindow || !byId.get(id)?.maxTokens));
  const worker = async () => {
    while (pending.length && !signal.aborted) {
      const id = pending.shift()!;
      try {
        const body = await requestModels(endpoint, key, signal, id);
        const detail = row(body.data ?? body);
        if (detail.id && detail.id !== id) continue;
        byId.set(id, consistentLimits({ ...readModelLimits(detail, endpoint.api), ...byId.get(id) }));
      } catch {
        // 兼容网关经常没有详情接口，保留列表中已有的参数。
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
}

export async function discoverLimits(provider: CustomProvider, key: string, options: { signal?: AbortSignal; listed?: ModelLimitsMap } = {}): Promise<ModelLimitsMap> {
  const signal = options.signal ?? AbortSignal.timeout(5_000);
  const listed = options.listed;
  if (listed) {
    const byId = new Map(provider.models.map(id => [id, listed[id] ?? {}]));
    await completeMissing(provider, key, provider.models, byId, signal);
    return Object.fromEntries(byId);
  }
  const { limits, error } = await fetchModelList(provider, key, provider.models, signal);
  return Object.fromEntries(provider.models.map(id => [id, {
    ...(error && provider.limits?.[id]),
    ...(Object.hasOwn(limits, id) && limits[id]),
  }]));
}
