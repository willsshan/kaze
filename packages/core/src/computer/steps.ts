// Computer Use 的通用步骤模型：工具层（校验、审批、界面日志）和原生驱动共用。
// 坐标统一是屏幕像素坐标，原点在屏幕左上角，和 computer_inspect 返回的截图一致。
export type ComputerButton = 'left' | 'right' | 'middle';

export type ComputerStep =
  | { action: 'move'; x: number; y: number }
  | { action: 'click'; x: number; y: number; button?: ComputerButton; double?: boolean }
  | { action: 'drag'; x: number; y: number; to_x: number; to_y: number; button?: ComputerButton }
  | { action: 'scroll'; x?: number; y?: number; delta_y?: number; delta_x?: number }
  | { action: 'type'; text: string }
  | { action: 'press'; key: string }
  | { action: 'wait'; ms: number }
  | { action: 'focus'; app: string };

const ACTIONS = new Set(['move', 'click', 'drag', 'scroll', 'type', 'press', 'wait', 'focus']);

function coord(v: unknown, field: string): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw new Error(`缺少或无效的坐标 ${field}`);
  if (Math.abs(n) > 100_000) throw new Error(`坐标 ${field} 超出范围`);
  return Math.round(n);
}

function optionalCoord(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return coord(v, field);
}

function button(v: unknown): ComputerButton | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === 'left' || v === 'right' || v === 'middle') return v;
  throw new Error(`不支持的鼠标按键：${String(v)}`);
}

/** 校验并整理模型传来的步骤：最多 12 步，坐标必须是数字，文字和等待时间有上限 */
export function normalizeSteps(raw: unknown[]): ComputerStep[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('请提供 step 或 steps');
  if (raw.length > 12) throw new Error('一次最多执行 12 步，请拆开执行');
  return raw.map((item, i) => {
    const r = (item ?? {}) as Record<string, unknown>;
    const action = String(r.action ?? '');
    if (!ACTIONS.has(action)) throw new Error(`第 ${i + 1} 步：不支持的动作「${action}」`);
    switch (action) {
      case 'move':
        return { action: 'move' as const, x: coord(r.x, 'x'), y: coord(r.y, 'y') };
      case 'click':
        return { action: 'click' as const, x: coord(r.x, 'x'), y: coord(r.y, 'y'), ...(button(r.button) ? { button: button(r.button) } : {}), ...(r.double === true ? { double: true } : {}) };
      case 'drag': {
        const b = button(r.button);
        if (b === 'middle') throw new Error('drag 只支持 left 或 right 键');
        return { action: 'drag' as const, x: coord(r.x, 'x'), y: coord(r.y, 'y'), to_x: coord(r.to_x, 'to_x'), to_y: coord(r.to_y, 'to_y'), ...(b ? { button: b } : {}) };
      }
      case 'scroll': {
        const x = optionalCoord(r.x, 'x');
        const y = optionalCoord(r.y, 'y');
        if ((x === undefined) !== (y === undefined)) throw new Error('scroll 的 x 和 y 要么都给，要么都不给');
        const delta_y = optionalCoord(r.delta_y, 'delta_y') ?? 0;
        const delta_x = optionalCoord(r.delta_x, 'delta_x') ?? 0;
        if (!delta_x && !delta_y) throw new Error('scroll 需要 delta_y 或 delta_x');
        if (Math.abs(delta_y) > 200 || Math.abs(delta_x) > 200) throw new Error('scroll 一次滚动量过大（最大 ±200）');
        return { action: 'scroll' as const, ...(x !== undefined && y !== undefined ? { x, y } : {}), delta_y, delta_x };
      }
      case 'type': {
        const text = typeof r.text === 'string' ? r.text : '';
        if (!text) throw new Error('type 需要 text');
        if (text.length > 20_000) throw new Error('一次输入的文字太长（最多 20000 个字符）');
        return { action: 'type' as const, text };
      }
      case 'press': {
        const key = String(r.key ?? '').trim();
        if (!key) throw new Error('press 需要 key，例如 Enter、Tab、cmd+c、ctrl+v');
        return { action: 'press' as const, key };
      }
      case 'wait': {
        const ms = Math.round(Number(r.ms ?? 500));
        if (!Number.isFinite(ms)) throw new Error('wait 需要毫秒数 ms');
        return { action: 'wait' as const, ms: Math.min(10_000, Math.max(50, ms)) };
      }
      default: {
        const app = String(r.app ?? '').trim();
        if (!app) throw new Error('focus 需要应用名 app');
        return { action: 'focus' as const, app };
      }
    }
  });
}

/** 给模型和界面看的一行步骤说明 */
export function formatStep(s: ComputerStep): string {
  switch (s.action) {
    case 'move': return `移动鼠标到 (${s.x}, ${s.y})`;
    case 'click': return `${s.double ? '双击' : s.button === 'right' ? '右键点击' : s.button === 'middle' ? '中键点击' : '点击'} (${s.x}, ${s.y})`;
    case 'drag': return `从 (${s.x}, ${s.y}) 拖到 (${s.to_x}, ${s.to_y})`;
    case 'scroll': return `滚动屏幕（纵向 ${s.delta_y ?? 0}${s.delta_x ? `，横向 ${s.delta_x}` : ''}）`;
    case 'type': return `输入文字「${s.text.length > 30 ? `${s.text.slice(0, 30)}…` : s.text}」`;
    case 'press': return `按下 ${s.key}`;
    case 'wait': return `等待 ${s.ms} 毫秒`;
    case 'focus': return `切换到窗口「${s.app}」`;
  }
}

/** 审批弹窗里的步骤说明：输入的文字是敏感内容，不展示原文 */
export function approvalDetail(steps: ComputerStep[]): string {
  return steps.map((s, i) => `${i + 1}. ${s.action === 'type' ? `输入文字（内容已隐藏，共 ${s.text.length} 个字符）` : formatStep(s)}`).join('\n');
}

/** 输入文字和按键可能触发提交、删除或执行命令：即使「替我审批」也要问用户，且不能记住 */
export function stepIsSensitive(s: ComputerStep): boolean {
  return s.action === 'type' || s.action === 'press';
}

/** 只移动鼠标、滚动和等待不算交互操作，不需要确认（和浏览器工具的滚动/等待一致） */
export function stepNeedsApproval(s: ComputerStep): boolean {
  return s.action === 'click' || s.action === 'drag' || s.action === 'type' || s.action === 'press' || s.action === 'focus';
}
