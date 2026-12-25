import type { AssistantMessage } from '@earendil-works/pi-ai';

// 仅识别工具协议的保留前缀。它后面的参数可能不完整或包含私密内容，绝不解析为可执行调用。
const prefixes = ['｜', '|'].flatMap((bar) =>
  ['<', '</'].flatMap((open) => [open + bar + bar + 'DSML', open + bar + 'DSML', open + bar + 'tool▁call', open + bar + 'tool_call']),
);

export class ToolMarkupFilter {
  private pending = '';
  blocked = false;

  push(chunk: string) {
    if (this.blocked) return '';
    const text = this.pending + chunk;
    this.pending = '';
    if (!text.includes('<')) return text;
    let cut = text.length;
    for (const prefix of prefixes) {
      const i = text.indexOf(prefix);
      if (i !== -1) cut = Math.min(cut, i);
    }
    if (cut < text.length) {
      this.blocked = true;
      return text.slice(0, cut);
    }
    const start = text.lastIndexOf('<');
    const tail = text.slice(start);
    if (!prefixes.some((p) => p.startsWith(tail))) return text;
    this.pending = tail;
    return text.slice(0, start);
  }

  end() {
    const tail = this.pending;
    this.pending = '';
    // 流在保留前缀中间断开时也不展示残缺协议。
    if (/^<\/?[｜|]/.test(tail)) {
      this.blocked = true;
      return '';
    }
    return tail;
  }
}

// 同步清理最终消息，与实时过滤相互独立，覆盖只返回 done 的服务和旧会话。
export function cleanToolMarkup(message: AssistantMessage, stopped?: string) {
  return inspectToolMarkup(message, stopped).message;
}

export function inspectToolMarkup(message: AssistantMessage, stopped?: string) {
  const text = new ToolMarkupFilter();
  const thinking = new ToolMarkupFilter();
  const content = message.content.map((part) => {
    if (part.type === 'text') return { ...part, text: text.push(part.text) };
    if (part.type === 'thinking') return { ...part, thinking: thinking.push(part.thinking) };
    return part;
  });
  const last = content.findLast((c) => c.type === 'text');
  const thought = content.findLast((c) => c.type === 'thinking');
  const tail = text.end();
  const reasoning = thinking.end();
  if (!text.blocked && !thinking.blocked) return { message, markupOnly: false, interrupted: false };
  if (last) last.text += tail;
  if (thought) thought.thinking += reasoning;
  const interrupted = text.blocked && !content.some(c => c.type === 'toolCall');
  const markupOnly = interrupted && !content.some(c => c.type === 'text' && c.text.trim());
  if (markupOnly) {
    content.push({ type: 'text', text: stopped || '模型返回了无法识别的工具请求，该请求未执行。' });
  }
  return { message: { ...message, content }, markupOnly, interrupted };
}
