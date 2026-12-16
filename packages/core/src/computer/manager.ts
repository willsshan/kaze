// 电脑控制管理器（Computer Use）：按配置在「原生驱动」和「DSH MCP」两个后端之间选择，
// 统一向 Agent 运行时提供工具、只读工具清单、界面步骤说明和设置页状态/测试。
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ComputerBackend, ComputerConfig } from '../config.ts';
import { DshComputerBackend, type DshBackendOptions, type DshState } from './dsh.ts';
import { NativeComputerDriver, type NativeDriverOptions, type NativeStatus } from './native.ts';
import { describeComputerTool, dshComputerTools, dshToolWrappers, nativeComputerTools, type ComputerToolContext } from './tools.ts';

export type { ComputerBackend, ComputerConfig };
export type { ComputerToolContext };

export type ComputerTestResult = { ok: boolean; detail: string };

export type ComputerStatus = {
  enabled: boolean;
  backend: ComputerBackend;
  /** 当前是否真的有可用的电脑工具 */
  ready: boolean;
  platform: string;
  native: {
    supported: boolean;
    accessibility: boolean | null;
    screen: { width: number; height: number; scale: number } | null;
    note?: string;
  };
  dsh: {
    state: DshState;
    error?: string;
    command: string | null;
    tools: string[];
  };
};

export type ComputerManagerDeps = {
  /** 工具可用性或连接状态变化时通知运行时重建 Agent */
  onChange?: () => void;
  driver?: NativeComputerDriver;
  dsh?: DshComputerBackend;
  driverOptions?: NativeDriverOptions;
  dshOptions?: DshBackendOptions;
};

export class ComputerUseManager {
  readonly native: NativeComputerDriver;
  readonly dsh: DshComputerBackend;
  private readonly onChange: () => void;

  constructor(private readonly getConfig: () => ComputerConfig, deps: ComputerManagerDeps = {}) {
    this.onChange = deps.onChange ?? (() => {});
    this.native = deps.driver ?? new NativeComputerDriver(deps.driverOptions);
    this.dsh = deps.dsh ?? new DshComputerBackend(getConfig, () => this.onChange(), deps.dshOptions);
  }

  /** 按当前配置启动 / 停止 DSH 连接（原生驱动按需调用，无需预热） */
  async refresh(): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled) await this.native.close?.();
    if (cfg.enabled && cfg.backend === 'dsh') await this.dsh.refresh();
    else await this.dsh.disconnect();
  }

  /** 给 Agent 运行时的工具；未开启、平台不支持或 DSH 还没连上时返回空 */
  tools(ctx: ComputerToolContext): AgentTool<any>[] {
    const cfg = this.getConfig();
    if (!cfg.enabled) return [];
    if (cfg.backend === 'native') return this.native.supported ? nativeComputerTools(this.native, ctx) : [];
    return dshComputerTools(this.dsh, ctx);
  }

  /** 只读工具名：只读模式下也保留（原生是 computer_inspect，DSH 是只读标注的工具） */
  readOnlyToolNames(): Set<string> {
    const cfg = this.getConfig();
    if (!cfg.enabled) return new Set();
    if (cfg.backend === 'native') return this.native.supported ? new Set(['computer_inspect']) : new Set();
    return new Set(dshToolWrappers(this.dsh.toolList()).filter((w) => w.tool.readOnly).map((w) => w.name));
  }

  describe(name: string, args: Record<string, unknown>): string | undefined {
    if (name === 'computer_inspect' || name === 'computer_act') return describeComputerTool(name, args) ?? undefined;
    if (!name.startsWith('computer_')) return undefined;
    const w = dshToolWrappers(this.dsh.toolList()).find((x) => x.name === name);
    if (w) {
      const d = w.tool.description || w.tool.name;
      return `操作电脑：${d.length > 40 ? `${d.slice(0, 40)}…` : d}`;
    }
    return describeComputerTool(name, args) ?? undefined;
  }

  async status(): Promise<ComputerStatus> {
    const cfg = this.getConfig();
    let native: ComputerStatus['native'];
    if (this.native.supported) {
      try {
        const s: NativeStatus = await this.native.status();
        native = { supported: true, accessibility: s.accessibility, screen: s.screen };
      } catch (e) {
        native = { supported: true, accessibility: null, screen: null, note: e instanceof Error ? e.message : String(e) };
      }
    } else {
      native = {
        supported: false, accessibility: null, screen: null,
        note: '原生电脑控制目前只支持 macOS 和 Windows；Linux 请改用 DSH MCP 后端。',
      };
    }
    const ds = this.dsh.status();
    const ready = cfg.enabled && (cfg.backend === 'native' ? this.native.supported : ds.state === 'connected');
    return {
      enabled: cfg.enabled,
      backend: cfg.backend,
      ready,
      platform: this.native.platform,
      native,
      dsh: {
        state: ds.state,
        ...(ds.error ? { error: ds.error } : {}),
        command: ds.command,
        tools: ds.tools.map((t) => t.name),
      },
    };
  }

  /** 设置页「测试」：测试当前选择的后端 */
  async test(): Promise<ComputerTestResult> {
    const cfg = this.getConfig();
    if (cfg.backend === 'dsh') return this.dsh.test();
    const r = await this.native.test();
    return { ok: r.ok, detail: r.detail };
  }

  async close(): Promise<void> {
    await Promise.all([this.dsh.close(), this.native.close?.()]);
  }
}
