// 服务商预设：用户只要选一家、填 Key。
// - builtin：Pi 自带目录（模型和价格随 Pi 升级更新），这里只挑几个推荐的放进模型选择器；
// - compat：OpenAI 兼容接口，Pi 没有按量计费的目录（通义千问、智谱），模型名在这里写好，价格借 OpenRouter 目录估算；
// - 自定义接口（任意 OpenAI / Anthropic 兼容地址，包括本机的 magpie）由用户在设置里添加，存在 config.providers。
import { createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import { MINIMAX_CN_MODELS } from '@earendil-works/pi-ai/providers/minimax-cn.models';
import { moonshotaiCnProvider } from '@earendil-works/pi-ai/providers/moonshotai-cn';
import { MOONSHOTAI_CN_MODELS } from '@earendil-works/pi-ai/providers/moonshotai-cn.models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import { OPENROUTER_MODELS } from '@earendil-works/pi-ai/providers/openrouter.models';
import { QWEN_TOKEN_PLAN_CN_MODELS } from '@earendil-works/pi-ai/providers/qwen-token-plan-cn.models';
import { XAI_MODELS } from '@earendil-works/pi-ai/providers/xai.models';
import { ZAI_CODING_CN_MODELS } from '@earendil-works/pi-ai/providers/zai-coding-cn.models';
import { ZAI_MODELS } from '@earendil-works/pi-ai/providers/zai.models';
import type { CustomProvider, ModelLimits, ModelLimitsMap } from '../config.ts';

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
    prices: { 'qwen-max': 'qwen/qwen3.7-max', 'qwen-plus': 'qwen/qwen3.7-plus', 'qwen-flash': 'qwen/qwen3.7-flash' },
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

// 按官方目录 + OpenRouter 目录建立只读索引，供兼容预设（千问、智谱）和自定义接口自动匹配模型的真实思考能力、档位、上下文窗口和参考价格
let catalogIndex: { official: Map<string, Model<any>>; openrouter: Map<string, Model<any>> } | null = null;
function getCatalogIndex() {
  if (catalogIndex) return catalogIndex;
  const official = new Map<string, Model<any>>();
  const addOfficial = (dict: Record<string, Model<any>>, transform?: (m: Model<any>) => Model<any>) => {
    for (const raw of Object.values(dict)) {
      const m = transform ? transform(raw) : raw;
      const key = m.id.toLowerCase();
      if (!official.has(key)) official.set(key, m);
    }
  };
  addOfficial(ANTHROPIC_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(OPENAI_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(GOOGLE_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(DEEPSEEK_MODELS as unknown as Record<string, Model<any>>, (m) => ({ ...m, thinkingLevelMap: { ...DEEPSEEK_EFFORT } }));
  addOfficial(MOONSHOTAI_CN_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(ZAI_CODING_CN_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(ZAI_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(QWEN_TOKEN_PLAN_CN_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(XAI_MODELS as unknown as Record<string, Model<any>>);
  addOfficial(MINIMAX_CN_MODELS as unknown as Record<string, Model<any>>);

  const openrouter = new Map<string, Model<any>>();
  for (const m of Object.values(OPENROUTER)) {
    const key = m.id.toLowerCase();
    if (!openrouter.has(key)) openrouter.set(key, m);
    // 去掉 vendor/ 前缀做次级索引（跳过 :batch / :nitro 等路由变体）
    if (!key.includes(':') && key.includes('/')) {
      const short = key.slice(key.lastIndexOf('/') + 1);
      if (!openrouter.has(short)) openrouter.set(short, m);
    }
  }
  catalogIndex = { official, openrouter };
  return catalogIndex;
}

/** 构造模型名归一化候选（去掉 vendor/、:free 标签、日期后缀、dot/dash 版本号互转） */
function modelLookupKeys(raw: string): string[] {
  const seen = new Set<string>();
  const add = (s: string) => {
    const v = s.trim().toLowerCase();
    if (v && !seen.has(v)) seen.add(v);
  };
  const base = raw.trim().toLowerCase();
  const variants = [base];
  const noTag = base.replace(/:[^/]+$/, '');
  if (noTag !== base) variants.push(noTag);
  for (const v of [...variants]) {
    if (v.includes('/')) variants.push(v.slice(v.lastIndexOf('/') + 1));
  }
  for (const v of variants) {
    add(v);
    // 去掉常见日期后缀或 thinking 后缀再匹配一次
    const stripped = v.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|thinking)$/, '');
    add(stripped);
    // Claude 等模型在 OpenRouter 用点号（4.6），在官方用连字符（4-6）
    for (const s of [v, stripped]) {
      const toDash = s.replace(/(claude-(?:opus|sonnet|haiku|fable)-)(\d+)\.(\d+)/g, '$1$2-$3');
      const toDot = s.replace(/(claude-(?:opus|sonnet|haiku|fable)-)(\d+)-(\d+)/g, '$1$2.$3');
      add(toDash);
      add(toDot);
    }
  }
  return [...seen];
}

/** 查已知目录里的模型元信息；按「官方目录优先，OpenRouter 兜底」解析思考档位与上下文上限 */
function lookupCatalogModel(id: string, priceRef?: string): { spec?: Model<any>; price?: Model<any> } {
  const { official, openrouter } = getCatalogIndex();
  const findIn = (map: Map<string, Model<any>>, raw: string) => {
    for (const k of modelLookupKeys(raw)) {
      const hit = map.get(k);
      if (hit) return hit;
    }
    return undefined;
  };
  const price = priceRef ? openrouterModel(priceRef) : undefined;
  const spec = findIn(official, id)
    ?? (priceRef ? findIn(official, priceRef) : undefined)
    ?? price
    ?? findIn(openrouter, id);
  return { spec, price: price ?? (spec?.cost?.input || spec?.cost?.output ? spec : undefined) };
}

/** 目录里没收录的私有/本地模型名：识别常见支持思考的家族（如 deepseek-r1 / deepseek-reasoner / qwen3:32b / qwq / *-thinking） */
const REASONING_NAME_RE = /(?:^|\/)(?:deepseek-(?:r1|reasoner|v4)|qwq|qwen3(?:\.\d+)?|o[134](?:-|$)|gpt-[56](?:-|\.|$)|claude-(?:3[.-]7|4|5|(?:opus|sonnet|haiku|fable)-[45])|gemini-(?:2\.5|3|4)|glm-[45]|kimi-k[23]|grok-4|minimax-m[23])|(?:^|[-_:/])(?:thinking|reasoner)(?:$|[-_:/])/i;
const DEFAULT_CUSTOM_THINKING_MAP = { minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null } as const;

/** 根据兼容接口地址和参考模型构造安全的 compat 配置，避免向非 OpenAI / 非 Anthropic 中转站发不兼容字段 */
function buildCompatForEndpoint(api: 'openai' | 'anthropic', baseUrl: string, spec: Model<any> | undefined, reasoning: boolean): { compat?: Record<string, unknown>; thinkingLevelMap?: Record<string, string | null> } {
  const url = baseUrl.toLowerCase();
  const rawMap = spec?.thinkingLevelMap ? { ...spec.thinkingLevelMap } as Record<string, string | null> : undefined;
  const specCompat = spec?.compat as Record<string, unknown> | undefined;

  if (api === 'anthropic') {
    if (url.includes('api.anthropic.com') && spec?.api === 'anthropic-messages') {
      return { compat: specCompat ? { ...specCompat } : undefined, thinkingLevelMap: rawMap };
    }
    // 第三方 Anthropic 兼容代理：只保留自适应思考开关，不发送 Anthropic 私有 beta 头与 mid-convo system effort 块
    const compat = specCompat?.forceAdaptiveThinking === true
      ? { forceAdaptiveThinking: true, supportsTemperature: false }
      : undefined;
    return { compat, thinkingLevelMap: rawMap };
  }

  // OpenAI 兼容接口（openai-completions）
  if (url.includes('openrouter.ai')) {
    return { compat: { thinkingFormat: 'openrouter', supportsDeveloperRole: false, supportsStore: false }, thinkingLevelMap: rawMap };
  }
  if (url.includes('deepseek.com')) {
    return {
      compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek', supportsReasoningEffort: true },
      thinkingLevelMap: rawMap ?? { ...DEEPSEEK_EFFORT },
    };
  }
  if (url.includes('open.bigmodel.cn') || url.includes('api.z.ai')) {
    const supportsEffort = typeof specCompat?.supportsReasoningEffort === 'boolean' ? specCompat.supportsReasoningEffort : !!rawMap;
    return {
      compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'zai', supportsReasoningEffort: supportsEffort, supportsStrictMode: true },
      thinkingLevelMap: rawMap,
    };
  }
  if (url.includes('dashscope.aliyuncs.com') || url.includes('aliyuncs.com')) {
    const supportsEffort = specCompat?.thinkingFormat === 'qwen' ? !!specCompat.supportsReasoningEffort : false;
    return {
      compat: { supportsStore: false, supportsDeveloperRole: false, thinkingFormat: 'qwen', supportsReasoningEffort: supportsEffort, supportsStrictMode: true },
      thinkingLevelMap: supportsEffort ? rawMap : undefined,
    };
  }
  if (url.includes('api.openai.com')) {
    return { compat: { thinkingFormat: 'openai', supportsReasoningEffort: true }, thinkingLevelMap: rawMap };
  }
  // 其他通用 OpenAI 兼容中转（OneAPI / NewAPI / LiteLLM / magpie / Ollama / vLLM 等）：
  // 关键：supportsDeveloperRole: false 避免 reasoning=true 时发出 role:"developer" 被不兼容网关 400 拒掉；
  // 并且把 off:'none' 去掉，关思考时直接不带 reasoning_effort，兼容性最好。
  const safeMap = rawMap ? { ...rawMap } : undefined;
  if (safeMap && safeMap.off === 'none') delete safeMap.off;
  return {
    compat: reasoning ? { supportsStore: false, supportsDeveloperRole: false, thinkingFormat: 'openai', supportsReasoningEffort: true } : undefined,
    thinkingLevelMap: safeMap,
  };
}

export function catalogLimits(ids: string[]): ModelLimitsMap {
  return Object.fromEntries(ids.map(id => {
    const { spec } = lookupCatalogModel(id);
    return [id, spec ? { contextWindow: spec.contextWindow, maxTokens: spec.maxTokens } : {}];
  }));
}

/** OpenAI / Anthropic 兼容接口的一个模型。自动对齐已知模型的思考档位、上下文窗口和参考价格；价格未知时为 0 */
function compatModel(provider: string, baseUrl: string, api: 'openai' | 'anthropic', id: string, limits?: ModelLimits, priceRef?: string): Model<any> {
  const { spec, price } = lookupCatalogModel(id, priceRef);
  const inferredReasoning = !spec && REASONING_NAME_RE.test(id);
  const reasoning = spec ? !!spec.reasoning : inferredReasoning;
  const { compat, thinkingLevelMap } = buildCompatForEndpoint(
    api,
    baseUrl,
    spec,
    reasoning,
  );
  const finalMap = thinkingLevelMap ?? (inferredReasoning && !compat?.thinkingFormat?.toString().match(/^qwen$/) ? { ...DEFAULT_CUSTOM_THINKING_MAP } : undefined);
  return {
    id, name: id, provider, baseUrl,
    api: api === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    reasoning,
    ...(finalMap ? { thinkingLevelMap: finalMap } : {}),
    ...(compat ? { compat } : {}),
    input: ['text'],
    cost: price?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Pi 的类型要求数字，0 表示未知。未知窗口不触发压缩，未知输出由下面的适配层处理。
    contextWindow: limits?.contextWindow ?? spec?.contextWindow ?? price?.contextWindow ?? 0,
    maxTokens: limits?.maxTokens ?? spec?.maxTokens ?? price?.maxTokens ?? 0,
  } as Model<any>;
}

/** Pi 在没有上限时会把 0 调整为 1。OpenAI 兼容接口可省略输出参数，Anthropic 则必须显式设置。 */
function compatApi(api: CustomProvider['api']) {
  const impl = api === 'anthropic' ? anthropicMessagesApi() : openAICompletionsApi();
  const streamSimple: typeof impl.streamSimple = (model, context, options) => {
    if (model.maxTokens > 0) {
      const maxTokens = Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens);
      return impl.streamSimple(model, context, { ...options, maxTokens });
    }
    if (options?.maxTokens) return impl.streamSimple({ ...model, maxTokens: options.maxTokens }, context, options);
    if (api === 'anthropic') throw new Error(`${model.id} 未提供最大输出长度，请在「设置 → 模型服务」中手动填写`);
    return impl.streamSimple(model, context, {
      ...options,
      onPayload(payload, m) {
        const params = payload as Record<string, unknown>;
        delete params.max_tokens;
        delete params.max_completion_tokens;
        return options?.onPayload?.(params, m);
      },
    });
  };
  return { ...impl, streamSimple };
}

export function compatProvider(p: Extract<Preset, { kind: 'compat' }>) {
  return createProvider({
    id: p.id, name: p.name, baseUrl: p.baseUrl,
    auth: envKeyAuth(`${p.name} API key`, p.id),
    models: p.models.map((id) => compatModel(p.id, p.baseUrl, 'openai', id, undefined, p.prices[id])),
    api: compatApi('openai'),
  });
}

export function customProvider(c: CustomProvider) {
  return createProvider({
    id: c.id, name: c.name, baseUrl: c.baseUrl,
    auth: envKeyAuth(`${c.name} API key`, c.id),
    models: c.models.map((id) => compatModel(c.id, c.baseUrl, c.api, id, {
      ...c.manualLimits?.[id], ...c.limits?.[id],
    })),
    api: compatApi(c.api),
  });
}
