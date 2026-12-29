// Model Gateway：Kaze 只认 kaze-main / kaze-small 两个逻辑模型名，这里把它们解析成具体模型，
// 并且是唯一和 Pi 的模型层打交道的地方。以后要换掉 Pi，只改这个文件和 agent/runtime.ts。
import { clampThinkingLevel, createModels, getSupportedThinkingLevels, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { apiKeyFor, THINKING_LEVELS, type ConfigStore, type ModelLimitsMap, type LogicalModel, type ThinkingLevel } from '../config.ts';
import type { Store, UsageRecord } from '../store.ts';
import { catalogLimits, compatProvider, customProvider, PRESETS } from './providers.ts';

export type ProviderInfo = {
  id: string; name: string; hint: string; kind: 'builtin' | 'compat' | 'custom';
  keyUrl?: string; keyPlaceholder?: string; region?: 'cn' | 'global';
  limits?: ModelLimitsMap; manualLimits?: ModelLimitsMap; catalogLimits?: ModelLimitsMap;
  hasKey: boolean; isDefault: boolean; baseUrl?: string; api?: 'openai' | 'anthropic'; models: string[];
};

export class ModelGateway {
  readonly models = createModels();
  private registered = new Set<string>();

  constructor(private readonly config: ConfigStore, private readonly store: Store) {
    for (const p of PRESETS) this.models.setProvider(p.kind === 'builtin' ? p.create() : compatProvider(p));
    this.refreshCustom();
  }

  /** 自定义接口改了之后重新注册 */
  refreshCustom() {
    for (const c of this.config.get().providers ?? []) {
      this.models.setProvider(customProvider(c));
      this.registered.add(c.id);
    }
  }

  resolve(logical: LogicalModel): Model<any> {
    const ref = this.config.get().models[logical];
    const model = this.models.getModel(ref.provider, ref.model);
    if (!model) throw new Error(`找不到模型 ${ref.provider}/${ref.model}，请在「设置 → 模型服务」里重新选一个`);
    return model;
  }

  /** 「服务商/模型」形式的引用解析成具体模型；找不到（比如服务商被删了）就用默认主模型 */
  resolveRef(ref: string | null): Model<any> {
    if (ref) {
      const [provider, ...rest] = ref.split('/');
      const model = this.models.getModel(provider, rest.join('/'));
      if (model) return model;
    }
    return this.resolve('kaze-main');
  }

  /** 这个模型真正支持的思考强度（按服务商官方的档位），不支持思考的只有「关」 */
  thinkingLevels(model: Model<any>): ThinkingLevel[] {
    if (!model.reasoning) return ['off'];
    // OpenAI 兼容接口里只有思考开关（不支持 reasoning_effort 也没有 thinking_budget）且无自定义档位映射的模型（如 kimi-k2.6、通义千问 3.7），
    // 实际上只区分「关」和「开」，避免列出多档发出完全相同请求的伪选项。
    const compat = model.compat as Record<string, unknown> | undefined;
    if (
      model.api === 'openai-completions' &&
      !model.thinkingLevelMap &&
      compat?.supportsReasoningEffort === false &&
      !compat?.supportsThinkingTokenBudget &&
      !compat?.thinkingTokenBudgetField &&
      (!compat?.chatTemplateKwargs || !Object.keys(compat.chatTemplateKwargs as Record<string, unknown>).length)
    ) {
      return ['off', 'high'];
    }
    const supported = getSupportedThinkingLevels(model) as string[];
    const levels = THINKING_LEVELS.filter((l) => supported.includes(l));
    return levels.length ? levels : ['off'];
  }

  /** 选的强度这个模型没有时，换成它支持的最接近的一档（往高找，没有再往低找），和实际发出去的请求一致 */
  clampThinking(model: Model<any>, level: ThinkingLevel): ThinkingLevel {
    const levels = this.thinkingLevels(model);
    if (levels.includes(level)) return level;
    const c = clampThinkingLevel(model, level) as ThinkingLevel;
    return levels.includes(c) ? c : levels.find((l) => THINKING_LEVELS.indexOf(l) > THINKING_LEVELS.indexOf(level)) ?? levels.at(-1)!;
  }

  /** 输入框里可选的模型：每家推荐的几个；没填 Key 的标成不可用（自定义接口允许无 Key） */
  listModels() {
    const out: { ref: string; provider: string; providerName: string; id: string; name: string; reasoning: boolean; levels: ThinkingLevel[]; contextWindow: number; maxTokens: number; cost: Model<any>['cost']; available: boolean }[] = [];
    const push = (provider: string, providerName: string, ids: string[], forceAvailable = false) => {
      const available = forceAvailable || !!this.apiKey(provider);
      for (const id of ids) {
        const m = this.models.getModel(provider, id);
        if (m) out.push({ ref: `${provider}/${m.id}`, provider, providerName, id: m.id, name: m.name, reasoning: !!m.reasoning, levels: this.thinkingLevels(m), contextWindow: m.contextWindow, maxTokens: m.maxTokens, cost: m.cost, available });
      }
    };
    for (const p of PRESETS) if (this.apiKey(p.id)) push(p.id, p.name, p.models);
    for (const c of this.config.get().providers ?? []) push(c.id, c.name, c.models, true);
    // 一个 Key 都没有时至少把默认的列出来，界面能提示去填 Key
    if (!out.length) push('deepseek', 'DeepSeek', PRESETS[0].models);
    return out;
  }

  /** 设置页和首次引导用的服务商列表 */
  providers(): ProviderInfo[] {
    const main = this.config.get().models['kaze-main'].provider;
    return [
      ...PRESETS.map((p) => ({
        id: p.id, name: p.name, hint: p.hint, kind: p.kind, keyUrl: p.keyUrl, keyPlaceholder: p.keyPlaceholder, region: p.region,
        hasKey: !!this.apiKey(p.id), isDefault: main === p.id, models: p.models,
      })),
      ...(this.config.get().providers ?? []).map((c) => ({
        id: c.id, name: c.name, hint: c.api === 'anthropic' ? 'Anthropic 兼容接口' : 'OpenAI 兼容接口', kind: 'custom' as const,
        limits: c.limits, manualLimits: c.manualLimits, catalogLimits: catalogLimits(c.models),
        hasKey: true, isDefault: main === c.id, baseUrl: c.baseUrl, api: c.api, models: c.models,
      })),
    ];
  }

  /** 把某家设为默认：对话用它的主模型，后台杂活用它的小模型，并同步把默认思考强度对齐到新主模型支持的档位 */
  setDefault(providerId: string) {
    const preset = PRESETS.find((p) => p.id === providerId);
    const custom = (this.config.get().providers ?? []).find((c) => c.id === providerId);
    const main = preset?.main ?? custom?.models[0];
    const small = preset?.small ?? custom?.models.at(-1);
    if (!main || !small) throw new Error('这个服务商还没有可用的模型');
    const nextModel = this.models.getModel(providerId, main);
    const nextThinking = nextModel ? this.clampThinking(nextModel, this.config.get().thinking) : this.config.get().thinking;
    this.config.update({
      models: { 'kaze-main': { provider: providerId, model: main }, 'kaze-small': { provider: providerId, model: small } },
      thinking: nextThinking,
    });
  }

  /** 某家用来做后台杂活的小模型（测试连接也用它，便宜） */
  smallOf(providerId: string): Model<any> {
    const preset = PRESETS.find((p) => p.id === providerId);
    const custom = (this.config.get().providers ?? []).find((c) => c.id === providerId);
    const id = preset?.small ?? custom?.models.at(-1);
    const m = id ? this.models.getModel(providerId, id) : undefined;
    if (!m) throw new Error('这个服务商还没有可用的模型');
    return m;
  }

  apiKey(provider: string): string | undefined {
    const envKey = apiKeyFor(provider);
    if (envKey) return envKey;
    const custom = (this.config.get().providers ?? []).find((c) => c.id === provider);
    if (custom) return custom.key || 'not-needed';
    return undefined;
  }

  /** 给 Pi Agent 用的流式调用函数。 */
  get streamFn() {
    return this.models.streamSimple.bind(this.models);
  }

  record(msg: AssistantMessage, purpose: UsageRecord['purpose'], logicalModel: LogicalModel, sessionId: string | null) {
    const u = msg.usage;
    this.store.recordUsage({
      sessionId,
      purpose,
      logicalModel,
      provider: String(msg.provider),
      model: msg.responseModel ?? msg.model,
      input: u.input,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      output: u.output,
      reasoning: u.reasoning ?? 0,
      costUsd: u.cost.total,
    });
  }
}
