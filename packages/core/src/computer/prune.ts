// 电脑控制的长任务里，每次操作都会带一张全屏截图；历史里只保留最近几张，
// 更早的截图在发给模型前换成一句说明（会话记录里的原图不动），避免上下文越滚越大、请求越来越慢。
export const KEEP_SCREENSHOTS = 2;
const PLACEHOLDER = '（较早的屏幕截图已省略；需要时用 computer_inspect 重新查看）';

type Part = { type?: string; [k: string]: unknown };
type AnyMessage = { role?: string; toolName?: string; content?: unknown };

export function pruneOldComputerScreenshots<T>(messages: T[], keep = KEEP_SCREENSHOTS): T[] {
  let kept = 0;
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i] as AnyMessage;
    if (!m || m.role !== 'toolResult' || typeof m.toolName !== 'string' || !m.toolName.startsWith('computer_')) continue;
    if (!Array.isArray(m.content)) continue;
    const content = m.content as Part[];
    if (!content.some((c) => c && c.type === 'image')) continue;
    if (kept < keep) {
      kept++;
      continue;
    }
    out[i] = { ...m, content: content.map((c) => (c && c.type === 'image' ? { type: 'text', text: PLACEHOLDER } : c)) } as T;
  }
  return out;
}
