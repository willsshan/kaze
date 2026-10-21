// 服务商预设：用户只要选一家、填 Key。
// - builtin：Pi 自带目录（模型和价格随 Pi 升级更新），这里只挑几个推荐的放进模型选择器；
// - compat：OpenAI 兼容接口，Pi 没有按量计费的目录（通义千问、智谱），模型名在这里写好，价格借 OpenRouter 目录估算；
// - 自定义接口（任意 OpenAI / Anthropic 兼容地址，包括本机的 magpie）由用户在设置里添加，存在 config.providers。
import { createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { moonshotaiCnProvider } from '@earendil-works/pi-ai/providers/moonshotai-cn';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import type { CustomProvider } from '../config.ts';

export type Preset = {
  id: string;
  name: string;
  hint: string;
  /** 去哪里拿 Key */
  keyUrl: string;
  keyPlaceholder: string;
  /** 推荐的模型，第一个当主模型，最后一个当后台杂活的小模型 */
  models: string[];
  main: string;
  small: string;
  region: 'cn' | 'global';
} & ({ kind: 'builtin'; create: () => ReturnType<typeof createProvider> } | { kind: 'compat'; baseUrl: string; prices: Record<string, string> });

export const PRESETS: Preset[] = [
  {
    id: 'deepseek', name: 'DeepSeek', hint: '中文好、便宜，推荐', keyUrl: 'https://platform.deepseek.com/api_keys', keyPlaceholder: 'sk-...',
    models: ['deepseek-v4-pro', 'deepseek-flash'], main: 'deepseek-v4-pro', small: 'deepseek-flash', region: 'cn', kind: 'builtin', create: deepseekProvider,
  },
  {
    id: 'moonshotai-cn', name: 'Kimi', hint: '月之暗面，长文本好', keyUrl: 'https://platform.moonshot.cn/console/api-keys', keyPlaceholder: 'sk-...',
    models: ['kimi-k3', 'kimi-k2.6'], main: 'kimi-k3', small: 'kimi-k2.6', region: 'cn', kind: 'builtin', create: moonshotaiCnProvider,
  },
  {
    id: 'qwen', name: '通义千问', hint: '阿里云百炼', keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key', keyPlaceholder: 'sk-...',
    models: ['qwen-max', 'qwen-plus', 'qwen-flash'], main: 'qwen-plus', small: 'qwen-flash', region: 'cn', kind: 'compat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    // 百炼的别名指向当前最新版本，价格按 OpenRouter 上对应版本估算
    prices: { 'qwen-max': 'qwen/qwen3.7-max', 'qwen-plus': 'qwen/qwen-plus', 'qwen-flash': 'qwen/qwen3.7-flash' },
  },
  {
    id: 'zhipu', name: '智谱 GLM', hint: '智谱开放平台', keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys', keyPlaceholder: '一串字母数字',
    models: ['glm-5.3', 'glm-5.3-flash'], main: 'glm-5.3', small: 'glm-5.3-flash', region: 'cn', kind: 'compat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    prices: { 'glm-5.3': 'z-ai/glm-5.3', 'glm-5.3-flash': 'z-ai/glm-5.3-flash' },
  },
  {
    id: 'anthropic', name: 'Claude', hint: 'Anthropic', keyUrl: 'https://console.anthropic.com/settings/keys', keyPlaceholder: 'sk-ant-...',
    models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'], main: 'claude-sonnet-5-5', small: 'claude-haiku-5-5', region: 'global', kind: 'builtin', create: anthropicProvider,
  },
  {
    id: 'openai', name: 'OpenAI', hint: 'ChatGPT 背后的模型', keyUrl: 'https://platform.openai.com/api-keys', keyPlaceholder: 'sk-...',
    models: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna'], main: 'gpt-6.1-sol', small: 'gpt-6-luna', region: 'global', kind: 'builtin', create: openaiProvider,
  },
  {
    id: 'google', name: 'Gemini', hint: 'Google', keyUrl: 'https://aistudio.google.com/apikey', keyPlaceholder: 'AIza...',
    models: ['gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'], main: 'gemini-4-argon', small: 'gemini-3.5-flash-lite', region: 'global', kind: 'builtin', create: googleProvider,
  },
];

/** magpie 默认在本机这个地址提供 OpenAI 兼容接口，Key 固定是 magpie */
export const MAGPIE = { id: 'magpie', name: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', key: 'magpie' };

/** Key 的环境变量名，和 config.ts 的 apiKeyFor 一致：moonshotai-cn → MOONSHOTAI_CN_API_KEY */
export const keyEnv = (provider: string) => `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;

/** 和 Pi 的 envApiKeyAuth 一样：已保存的凭据优先，否则读环境变量（桌面端把钥匙串里的 Key 放进环境变量） */
function envKeyAuth(name: string, provider: string) {
  return {
    apiKey: {
      name,
      resolve: async ({ ctx, credential }: { ctx: { env: (k: string) => Promise<string | undefined> }; credential?: { key?: string } }) => {
        if (credential?.key) return { auth: { apiKey: credential.key }, source: 'stored credential' };
        const value = await ctx.env(keyEnv(provider));
        return value ? { auth: { apiKey: value }, source: keyEnv(provider) } : undefined;
      },
    },
  } as never;
}

/**
 * DeepSeek 官方的思考强度（api-docs.deepseek.com/guides/thinking_mode）：V4 Pro 和 V4 Flash 都是 low / high / max 三档，
 * 关掉思考用 thinking: disabled。官方把 medium 当成 high，所以这里不单列「中」。
 * Pi 自带的目录里 V4 Pro 没有 low，选「低」会被悄悄换成「高」，所以用官方的档位覆盖。
 */
export const DEEPSEEK_EFFORT = { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } as const;

function deepseekProvider() {
  return createProvider({
    id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com',
    auth: envKeyAuth('DeepSeek API key', 'deepseek'),
    models: Object.values(DEEPSEEK_MODELS).map((m) => ({ ...m, thinkingLevelMap: { ...DEEPSEEK_EFFORT } })),
    api: openAICompletionsApi(),
  });
}

const OPENROUTER = OPENROUTER_MODELS as unknown as Record<string, Model<any>>;
const openrouterModel = (id: string) => Object.values(OPENROUTER).find((m) => m.id === id);

/** OpenAI 兼容接口的一个模型。价格不知道时为 0，界面上显示「价格未知」 */
function compatModel(provider: string, baseUrl: string, api: 'openai' | 'anthropic', id: string, name?: string, priceRef?: string): Model<any> {
  const ref = priceRef ? openrouterModel(priceRef) : undefined;
  return {
    id, name: name ?? id, provider, baseUrl,
    api: api === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    reasoning: false,
    input: ['text'],
    cost: ref?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: ref?.contextWindow ?? 128_000,
    maxTokens: Math.min(ref?.maxTokens ?? 16_384, 32_768),
  } as Model<any>;
}

export function compatProvider(p: Extract<Preset, { kind: 'compat' }>) {
  return createProvider({
    id: p.id, name: p.name, baseUrl: p.baseUrl,
    auth: envKeyAuth(`${p.name} API key`, p.id),
    models: p.models.map((id) => compatModel(p.id, p.baseUrl, 'openai', id, undefined, p.prices[id])),
    api: openAICompletionsApi(),
  });
}

export function customProvider(c: CustomProvider) {
  return createProvider({
    id: c.id, name: c.name, baseUrl: c.baseUrl,
    auth: envKeyAuth(`${c.name} API key`, c.id),
    models: c.models.map((id) => compatModel(c.id, c.baseUrl, c.api, id)),
    api: c.api === 'anthropic' ? anthropicMessagesApi() : openAICompletionsApi(),
  });
}

/** 向 OpenAI / Anthropic 兼容接口要模型列表 */
export async function fetchModelIds(baseUrl: string, api: 'openai' | 'anthropic', key: string, signal?: AbortSignal): Promise<string[]> {
  const url = `${baseUrl.replace(/\/+$/, '')}/models`;
  const headers: Record<string, string> = api === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${key}` };
  const res = await fetch(url, { headers, signal: signal ?? AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`获取模型列表失败（HTTP ${res.status}）`);
  const body = (await res.json()) as { data?: { id: string }[] };
  return (body.data ?? []).map((m) => m.id).filter(Boolean).sort();
}
