// 用户设置：存在应用数据目录的 config.json。API Key 不在这里，见 secrets。
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export type LogicalModel = 'kaze-main' | 'kaze-small';
export type ModelRef = { provider: string; model: string };
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';
export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'low', 'medium', 'high'];

/** 一个 MCP 服务的配置。stdio 用 command/args/env，http 用 url/headers */
export type McpServerConfig = {
  id: string;
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** 每次调用这个服务的工具前先问用户 */
  confirm: boolean;
  /** 单独关掉的工具，不进提示词 */
  disabledTools?: string[];
};

/** 用户自己加的接口：任意 OpenAI / Anthropic 兼容地址（包括本机的 magpie）。Key 在钥匙串里，按 id 存 */
export type CustomProvider = {
  id: string;
  name: string;
  api: 'openai' | 'anthropic';
  baseUrl: string;
  /** 要用的模型名 */
  models: string[];
  /** 不需要保密的固定 Key（比如 magpie 的就是 "magpie"）；真正的 Key 放钥匙串 */
  key?: string;
};

export type Config = {
  models: Record<LogicalModel, ModelRef>;
  /** 笔记文件夹的绝对路径；null 表示还没连接 */
  vault: string | null;
  /** 新对话默认的思考强度（off 表示不思考） */
  thinking: ThinkingLevel;
  /** 界面显示的币种。模型目录按美元计价，人民币按 usdToCny 换算 */
  currency: { code: 'CNY' | 'USD'; usdToCny: number };
  /** 技能默认启用，这里只记被关掉的（技能目录名） */
  skills: { disabled: string[] };
  mcp: McpServerConfig[];
  providers: CustomProvider[];
  /** 首次引导走完（或跳过）了 */
  onboarded: boolean;
  /** 「整理成笔记」上次保存到的文件夹（相对笔记库） */
  noteFolder: string;
  /** 新对话默认的审批方式：ask 每次问我 / auto 自动 / full 完全放行 */
  approval: 'ask' | 'auto' | 'full';
};

export const DEFAULT_CONFIG: Config = {
  models: {
    'kaze-main': { provider: 'deepseek', model: 'deepseek-v4-pro' },
    'kaze-small': { provider: 'deepseek', model: 'deepseek-flash' },
  },
  vault: null,
  thinking: 'off',
  currency: { code: 'CNY', usdToCny: 7.2 },
  skills: { disabled: [] },
  mcp: [],
  onboarded: false,
  providers: [],
  noteFolder: 'Kaze/对话笔记',
  approval: 'auto',
};

export class ConfigStore {
  private readonly file: string;
  private value: Config;

  constructor(dir: string) {
    this.file = join(dir, 'config.json');
    const saved = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf-8')) as Partial<Config>) : {};
    this.value = { ...DEFAULT_CONFIG, ...saved, models: { ...DEFAULT_CONFIG.models, ...saved.models } };
  }

  get(): Config {
    return structuredClone(this.value);
  }

  update(patch: Partial<Config>): Config {
    this.value = { ...this.value, ...patch, models: { ...this.value.models, ...patch.models } };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.value, null, 2));
    renameSync(tmp, this.file);
    return this.get();
  }
}

/** API Key 由桌面端用系统钥匙串解密后通过环境变量传进来；开发时读项目根目录的 .env。 */
export function apiKeyFor(provider: string): string | undefined {
  return process.env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`];
}
