// 用户设置：存在应用数据目录的 config.json。API Key 不在这里，见 secrets。
// MCP 服务的环境变量和请求头里常有 Token，存盘时用桌面端从系统钥匙串取出的密钥（KAZE_CONFIG_KEY）加密。
import { chmodSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { join } from 'node:path';

export type LogicalModel = 'kaze-main' | 'kaze-small';
export type ModelRef = { provider: string; model: string };
/** 思考强度。每个模型实际支持哪几档不一样（比如 DeepSeek 是 关 / 低 / 高 / 最高，Claude 5.5 / GPT-6 是 低 / 中 / 高 / 极高 / 最高），见 ModelGateway.thinkingLevels */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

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

export type ModelLimits = { contextWindow?: number; maxTokens?: number };
export type ModelLimitsMap = Record<string, ModelLimits>;

/** 用户自己加的接口：任意 OpenAI / Anthropic 兼容地址（包括本机的 magpie）。Key 在钥匙串里，按 id 存 */
export type CustomProvider = {
  id: string;
  name: string;
  api: 'openai' | 'anthropic';
  baseUrl: string;
  /** 要用的模型名 */
  models: string[];
  /** 按完整模型 ID 分开存放服务商返回值和手填值，刷新时只更新前者。 */
  limits?: ModelLimitsMap;
  manualLimits?: ModelLimitsMap;
  /** 不需要保密的固定 Key（比如 magpie 的就是 "magpie"）；真正的 Key 放钥匙串 */
  key?: string;
};

export type BrowserConfig = {
  /** 是否开启内置浏览器工具（Browser Use） */
  enabled: boolean;
  /** dedicated：Kaze 用本机 Chrome/Edge 启动独立专用资料目录；cdp：连接到已开启调试端口的浏览器 */
  mode: 'dedicated' | 'cdp';
  /** dedicated 模式下是否后台无头运行；false 会显示窗口方便用户手动登录 */
  headless: boolean;
  /** 手动指定的浏览器可执行文件路径；null 表示自动检测 */
  executablePath: string | null;
  /** cdp 模式下连接的调试地址 */
  cdpUrl: string;
};

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  enabled: true,
  mode: 'dedicated',
  headless: true,
  executablePath: null,
  cdpUrl: 'http://127.0.0.1:9222',
};

export type SandboxConfig = {
  /** 是否开启 OS 级命令沙箱（macOS Seatbelt / Linux Bubblewrap），将命令写入限制在工作文件夹内 */
  enabled: boolean;
};

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  enabled: true,
};

/** 电脑控制（Computer Use）后端：native 是 Kaze 自带驱动，dsh 是通过 DSH MCP 连接 */
export type ComputerBackend = 'native' | 'dsh';

export type ComputerConfig = {
  /** 是否开启电脑控制工具（操作桌面 GUI；网页仍优先用浏览器工具） */
  enabled: boolean;
  backend: ComputerBackend;
  /** DSH 可执行文件路径或命令；null 表示用 PATH 里的 dsh */
  dshCommand: string | null;
};

export const DEFAULT_COMPUTER_CONFIG: ComputerConfig = {
  enabled: false,
  backend: 'native',
  dshCommand: null,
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
  /** 轻量浏览器工具（Browser Use）配置 */
  browser: BrowserConfig;
  /** OS 级命令沙箱配置 */
  sandbox: SandboxConfig;
  /** 电脑控制（Computer Use）配置 */
  computer: ComputerConfig;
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
  browser: { ...DEFAULT_BROWSER_CONFIG },
  sandbox: { ...DEFAULT_SANDBOX_CONFIG },
  computer: { ...DEFAULT_COMPUTER_CONFIG },
};

export class ConfigStore {
  private readonly file: string;
  private value: Config;

  constructor(dir: string, private readonly key: Buffer | null = configKey()) {
    this.file = join(dir, 'config.json');
    const saved = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf-8')) as Partial<Config>) : {};
    this.value = {
      ...DEFAULT_CONFIG,
      ...saved,
      models: { ...DEFAULT_CONFIG.models, ...saved.models },
      browser: { ...DEFAULT_BROWSER_CONFIG, ...saved.browser },
      sandbox: { ...DEFAULT_SANDBOX_CONFIG, ...saved.sandbox },
      computer: { ...DEFAULT_COMPUTER_CONFIG, ...saved.computer },
    };
    this.value.mcp = this.value.mcp.map((m) => mapSecrets(m, (v) => this.open(v)));
    if (existsSync(this.file)) {
      chmodSync(this.file, 0o600);
      // 以前明文存的 Token，有了密钥就加密重存一遍
      if (this.key && this.value.mcp.some((m) => [m.env, m.headers].some((r) => r && Object.values(r).some((v) => !v.startsWith(SEALED))))) this.save();
    }
  }

  get(): Config {
    return structuredClone(this.value);
  }

  update(patch: Partial<Config>): Config {
    this.value = {
      ...this.value,
      ...patch,
      models: { ...this.value.models, ...patch.models },
      browser: { ...this.value.browser, ...patch.browser },
      sandbox: { ...this.value.sandbox, ...patch.sandbox },
      computer: { ...this.value.computer, ...patch.computer },
    };
    this.save();
    return this.get();
  }

  private save() {
    const onDisk = { ...this.value, mcp: this.value.mcp.map((m) => mapSecrets(m, (v) => this.seal(v))) };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(onDisk, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** 加密一个值：enc:v1:<base64(iv | tag | 密文)>，AES-256-GCM。没有密钥（单独跑 Core 时）就原样存 */
  private seal(v: string): string {
    if (!this.key || v.startsWith(SEALED)) return v;
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(v, 'utf8'), c.final()]);
    return SEALED + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }

  private open(v: string): string {
    if (!v.startsWith(SEALED)) return v;
    if (!this.key) return v;
    try {
      const raw = Buffer.from(v.slice(SEALED.length), 'base64');
      const d = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
    } catch {
      // 钥匙串里的密钥换了：解不开，保持原样，用户在「技能与工具」里重新填
      console.error('[kaze] MCP 配置里有一个值解密失败');
      return v;
    }
  }
}

const SEALED = 'enc:v1:';

/** 桌面端传进来的配置加密密钥（64 位十六进制） */
function configKey(): Buffer | null {
  const hex = process.env.KAZE_CONFIG_KEY;
  return hex && /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

/** 对 MCP 配置里的环境变量值和请求头值逐个做转换 */
function mapSecrets(m: McpServerConfig, f: (v: string) => string): McpServerConfig {
  const map = (r?: Record<string, string>) => (r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, f(v)])) : r);
  return { ...m, ...(m.env ? { env: map(m.env) } : {}), ...(m.headers ? { headers: map(m.headers) } : {}) };
}

/** API Key 由桌面端用系统钥匙串解密后通过环境变量传进来；开发时读项目根目录的 .env。 */
export function apiKeyFor(provider: string): string | undefined {
  return process.env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`];
}

/** 单独加密一个值（服务器密码用）。没有密钥时返回 null：宁可不存，也不明文存 */
export function sealSecret(v: string): string | null {
  const key = configKey();
  if (!key) return null;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return SEALED + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

/** 解开 sealSecret 加密的值；解不开返回 null */
export function openSecret(v: string): string | null {
  const key = configKey();
  if (!key || !v.startsWith(SEALED)) return null;
  try {
    const raw = Buffer.from(v.slice(SEALED.length), 'base64');
    const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
