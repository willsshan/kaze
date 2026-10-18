// 长对话压缩：上下文超过阈值时，把较早的部分交给小模型写成摘要，只保留最近几轮原文。
// 压缩结果存进库里（sessions.compact_upto / compact_summary），之后每轮的前缀都固定不变，缓存照样命中；
// 界面上的聊天记录不受影响，仍然是完整的。
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { estimateTokens } from '../memory/memory.ts';
import { messageText } from '../store.ts';
import { describeTool } from './tools.ts';

export const COMPACT = {
  /** 估算的上下文超过这么多 token 就压缩（同时不超过模型上下文的 60%）。测试时可以用环境变量调小 */
  triggerTokens: Number(process.env.KAZE_COMPACT_AT ?? 64_000),
  /** 压缩后保留最近大约这么多 token 的原文 */
  keepTokens: Number(process.env.KAZE_COMPACT_KEEP ?? 12_000),
};

const SUMMARY_HEAD = '【前面对话的摘要：较早的内容已压缩，以下是要点】\n';
const SUMMARY_TAIL = '\n【摘要结束，下面是用户接着说的话】\n\n';
const TOOL_RESULT_LIMIT = 800;
const SOURCE_LIMIT = 150_000;

export const SUMMARY_PROMPT = `你在帮一个私人助理压缩它和用户的长对话。把下面这段较早的对话整理成摘要，供助理接着聊时参考。

要求：
- 用中文，分这几节，没有内容的节省略：
  ## 用户在做什么（目标和背景）
  ## 已经完成的
  ## 关键事实和决定（数字、名字、日期、用户的偏好和明确要求，原样保留）
  ## 涉及的笔记和链接（写出完整路径或网址）
  ## 还没做完的 / 约好下一步要做的
- 只写对话里真的出现过的内容，不要推测。
- 如果开头已经有一份旧摘要，把它的内容合并进来，不要丢。
- 总长度不超过 1200 字。只输出摘要本身。`;

/** 粗略估算一组消息占多少 token（含工具调用参数和结果） */
export function estimateMessages(msgs: AgentMessage[]): number {
  let n = 0;
  for (const m of msgs) n += estimateTokens(flatten(m)) + 4;
  return n;
}

function flatten(m: AgentMessage): string {
  if (m.role === 'assistant') {
    const a = m as AssistantMessage;
    return a.content.map((c) => (c.type === 'text' ? c.text : c.type === 'toolCall' ? `${c.name} ${JSON.stringify(c.arguments)}` : '')).join('\n');
  }
  return messageText(m);
}

/**
 * 选压缩的切点：返回第一条要保留的消息下标。
 * messages[0] 是系统消息；切点必须落在用户消息上，工具调用和结果才不会被拆开。
 * 前面至少要有一轮可压缩的内容，否则返回 null。
 */
export function planCut(messages: AgentMessage[], keepTokens = COMPACT.keepTokens): number | null {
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

/** 给小模型看的原文：用户和 Kaze 的话、工具调用、截断后的工具结果 */
export function renderForSummary(msgs: AgentMessage[]): string {
  const lines: string[] = [];
  for (const m of msgs) {
    if (m.role === 'user') lines.push(`用户：${messageText(m)}`);
    else if (m.role === 'assistant') {
      const a = m as AssistantMessage;
      for (const c of a.content) if (c.type === 'toolCall') lines.push(`（Kaze ${describeTool(c.name, c.arguments as Record<string, unknown>)}）`);
      const t = a.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
      if (t.trim()) lines.push(`Kaze：${t}`);
    } else if (m.role === 'toolResult') {
      const t = messageText(m as ToolResultMessage).replace(/\s+/g, ' ');
      lines.push(`（工具结果：${t.length > TOOL_RESULT_LIMIT ? `${t.slice(0, TOOL_RESULT_LIMIT)}…` : t}）`);
    }
  }
  const all = lines.join('\n');
  // 太长时保留开头（可能有旧摘要）和结尾
  return all.length > SOURCE_LIMIT ? `${all.slice(0, SOURCE_LIMIT / 3)}\n…（中间省略）…\n${all.slice(-SOURCE_LIMIT * 2 / 3)}` : all;
}

/** 把摘要放进保留下来的第一条用户消息开头 */
export function injectSummary(m: AgentMessage, summary: string): AgentMessage {
  const u = m as UserMessage;
  const head = `${SUMMARY_HEAD}${summary.trim()}${SUMMARY_TAIL}`;
  if (typeof u.content === 'string') return { ...u, content: head + u.content };
  return { ...u, content: [{ type: 'text', text: head }, ...u.content] };
}
