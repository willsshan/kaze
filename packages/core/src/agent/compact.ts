// 长对话压缩：上下文快满时，把较早的部分写成摘要，只保留最近一段原文。
// 什么时候压按模型的上下文窗口算（DeepSeek 有 100 万，用到六成才压）。以前固定 6.4 万就压，
// 模型很快就忘了读过的文件、命令输出和自己的推理，长任务做着做着就变笨。
// 摘要由对话正在用的模型来写：沿用对话本身的前缀（系统提示词、工具、原来的消息），末尾追加一条要求，
// 前缀能命中缓存，模型也看得到完整的原文和自己的推理。
// 压缩结果存进库里（sessions.compact_upto / compact_summary），之后每轮的前缀都固定不变，缓存照样命中；
// 界面上的聊天记录不受影响，仍然是完整的。
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { estimateTokens } from '../memory/memory.ts';
import { messageText } from '../store.ts';
import { describeTool } from './tools.ts';

/** 测试时可以用环境变量把阈值和保留量调小；不设就按模型的上下文窗口算 */
export const COMPACT = {
  triggerTokens: Number(process.env.KAZE_COMPACT_AT) || 0,
  keepTokens: Number(process.env.KAZE_COMPACT_KEEP) || 0,
};

/**
 * 这个模型什么时候压、压完留多少原文：上下文用到窗口的六成就压（同时给回答和这一轮的工具调用留够余量），
 * 压完保留最近约四分之一的原文。DeepSeek（100 万）是 60 万压、留 15 万；128K 的模型约 7.7 万压。
 */
export function compactLimits(model: { contextWindow: number; maxTokens: number }): { trigger: number; keep: number } {
  // 未知窗口不猜容量。
  const window = model.contextWindow;
  if (!(window > 0) && !COMPACT.triggerTokens) return { trigger: Infinity, keep: Infinity };
  // 有的目录把最大输出标为整个窗口。沿用压缩策略给回复和工具预留的空间，
  // 仅用于决定何时压缩，不传给模型。实际输出由模型上限及当次剩余窗口决定。
  const room = Math.min(model.maxTokens || 0, 64_000) + Math.min(window / 4, 16_000);
  const threshold = Math.max(window / 4, Math.min(window * 0.6, window - room));
  const trigger = COMPACT.triggerTokens || Math.max(1, Math.round(threshold));
  return { trigger, keep: COMPACT.keepTokens || Math.round(trigger / 4) };
}

const SUMMARY_HEAD = '【前面对话的摘要：较早的内容已压缩，以下是要点】\n';
const SUMMARY_TAIL = '\n【摘要结束，下面是用户接着说的话】\n\n';
const TOOL_RESULT_LIMIT = 800;
const SOURCE_LIMIT = 150_000;

/** 追加在对话末尾，让模型自己写摘要。不让它调用工具：用 tool_choice 关掉工具会让 DeepSeek 的前缀变掉、缓存不命中，所以先只在文字里要求 */
export const SUMMARY_REQUEST = `【Kaze 系统消息，不是用户说的】这个对话太长了，上面这部分马上要从上下文里删掉，只留下你现在写的摘要（之后的对话原文照常保留）。请把上面的对话整理成摘要，留给接下来的你自己看，让你不用翻原文也能接着做。

要求：
- 用对话里的语言写，分这几节，没有内容的节省略：
  ## 用户要什么（目标和背景，明确提过的要求和偏好照原话写）
  ## 已经做完的（做了什么、结果如何；改过的文件写出路径和改了什么）
  ## 关键事实（文件路径、命令、配置、数字、名字、日期、报错原文、查到的结论，原样保留）
  ## 定下来的决定和原因
  ## 试过但不行的（免得再走一遍）
  ## 涉及的笔记和链接（写出完整路径或网址）
  ## 还没做完的 / 下一步（做到哪一步了，接下来打算怎么做）
- 只写对话里真的出现过的内容，不要推测。如果开头已经有一份旧摘要，把它的内容合并进来，不要丢。
- 写具体：「改了 src/a.ts 的 parse()，空字符串现在返回 null」比「修了解析的问题」有用。
- 不超过 8000 字。这一步只写摘要：不要调用任何工具，也不要接着做事，只输出摘要本身。`;

/** 粗略估算一组消息占多少 token（含推理、工具调用参数和结果：带工具的请求里，以前的推理也会传回给模型） */
export function estimateMessages(msgs: AgentMessage[]): number {
  let n = 0;
  for (const m of msgs) n += estimateTokens(flatten(m)) + 4;
  return n;
}

function flatten(m: AgentMessage): string {
  if (m.role === 'assistant') {
    const a = m as AssistantMessage;
    return a.content.map((c) => (c.type === 'text' ? c.text : c.type === 'thinking' ? c.thinking : c.type === 'toolCall' ? `${c.name} ${JSON.stringify(c.arguments)}` : '')).join('\n');
  }
  return messageText(m);
}

/**
 * 现在的上下文有多大：最近一条回复的用量是模型服务报的实数（含系统提示词、工具说明和传回去的推理），
 * 再加上它之后新增的消息；还没有回复时整段估算（2000 是工具说明的大概）。
 */
export function contextTokens(msgs: AgentMessage[], systemPrompt: string): number {
  for (let i = msgs.length - 1; i >= 1; i--) {
    if (msgs[i].role !== 'assistant') continue;
    const u = (msgs[i] as AssistantMessage).usage;
    const used = u ? u.input + u.cacheRead + u.cacheWrite + u.output : 0;
    // 出错或停掉的回复没有用量，接着往前找
    if (used > 0) return used + estimateMessages(msgs.slice(i + 1));
  }
  return estimateTokens(systemPrompt) + estimateMessages(msgs.slice(1)) + 2_000;
}

/**
 * 选压缩的切点：返回第一条要保留的消息下标。
 * messages[0] 是系统消息；切点必须落在用户消息上，工具调用和结果才不会被拆开。
 * 前面至少要有一轮可压缩的内容，否则返回 null。
 */
export function planCut(messages: AgentMessage[], keepTokens: number): number | null {
  let kept = 0;
  let cut: number | null = null;
  // 从后往前数，保留的原文不超过 keepTokens，但至少保留最后一轮
  for (let i = messages.length - 1; i >= 1; i--) {
    kept += estimateMessages([messages[i]]);
    if (kept > keepTokens && cut !== null) break;
    if (messages[i].role === 'user') cut = i;
  }
  // 只剩最后一轮（cut 落在第一条用户消息上）时没有东西可压
  return cut !== null && cut > 1 ? cut : null;
}

/**
 * 原文压成纯文字：用户和助理的话、工具调用、截断后的工具结果。
 * 对话中途换了上下文窗口小的模型、原来的前缀装不下时，用它代替原文让模型写摘要。
 */
export function renderForSummary(msgs: AgentMessage[], limit = SOURCE_LIMIT): string {
  const lines: string[] = [];
  for (const m of msgs) {
    if (m.role === 'user') lines.push(`用户：${messageText(m)}`);
    else if (m.role === 'assistant') {
      const a = m as AssistantMessage;
      for (const c of a.content) if (c.type === 'toolCall') lines.push(`（助理 ${describeTool(c.name, c.arguments as Record<string, unknown>)}）`);
      const t = a.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
      if (t.trim()) lines.push(`助理：${t}`);
    } else if (m.role === 'toolResult') {
      const t = messageText(m as ToolResultMessage).replace(/\s+/g, ' ');
      lines.push(`（工具结果：${t.length > TOOL_RESULT_LIMIT ? `${t.slice(0, TOOL_RESULT_LIMIT)}…` : t}）`);
    }
  }
  const all = lines.join('\n');
  // 太长时保留开头（可能有旧摘要）和结尾
  return all.length > limit ? `${all.slice(0, limit / 3)}\n…（中间省略）…\n${all.slice(-limit * 2 / 3)}` : all;
}

/** 把摘要放进保留下来的第一条用户消息开头 */
export function injectSummary(m: AgentMessage, summary: string): AgentMessage {
  const u = m as UserMessage;
  const head = `${SUMMARY_HEAD}${summary.trim()}${SUMMARY_TAIL}`;
  if (typeof u.content === 'string') return { ...u, content: head + u.content };
  return { ...u, content: [{ type: 'text', text: head }, ...u.content] };
}
