// 看图：用户发的图片原样存在对话里。当前模型能看图就直接给它看；看不了（比如 DeepSeek V4 Pro），
// 先让一个能看图的模型（优先同一家，比如 DeepSeek V4.1 Flash）把图仔细看一遍、把图里的字全抄下来，
// 主模型读这段文字回答——不让看不了图的模型对着看不见的图瞎编。看过的图按内容记下来，同一张不看第二遍。
import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, Message, Model, TextContent } from '@earendil-works/pi-ai';
import type { ModelGateway } from '../llm/gateway.ts';
import type { DB } from '../sqlite.ts';

export const VISION_MIGRATION = `CREATE TABLE image_notes (hash TEXT PRIMARY KEY, model TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);`;

export const canSeeImages = (m: Model<any>) => (m.input ?? []).includes('image');
export const imageHash = (img: ImageContent) => createHash('sha256').update(img.data).digest('hex');

const PROMPT = `用户给 AI 助理发了一张图片，但助理自己看不到图，只能读你写的文字来回答用户。请把这张图转述给它：
1. 第一句说这是什么图（手机截图、网页截图、照片、表格、图表、代码、报错弹窗……）。
2. 按从上到下、从左到右的顺序描述内容和布局，哪些地方是选中的、高亮的、报错的、被圈出来的，都要写清楚。
3. 把图里所有文字一字不差地抄出来，保留原来的换行和层级；表格用 Markdown 表格，代码和命令原样放进代码块。
4. 照片和插图写清楚画面里有什么、颜色、位置、数量。
5. 看不清的地方写「看不清」，不要猜，不要编。
只写转述本身，不要加开场白，也不要回答用户的问题。`;

/** 转述的结果太长时截断，免得一张图把上下文撑满 */
const NOTE_LIMIT = 12_000;

export class Vision {
  constructor(private readonly db: DB, private readonly gateway: ModelGateway) {}

  /**
   * 替看不了图的主模型看图用的模型：同一家里能看图的（先看这家做杂活的小模型），
   * 没有再找别家（有 Key 的）。都没有返回 null。
   */
  helperFor(main: Model<any>): Model<any> | null {
    const usable = this.gateway.listModels().filter((m) => m.available).map((m) => this.gateway.models.getModel(m.provider, m.id)).filter((m): m is Model<any> => !!m && canSeeImages(m));
    const small = (provider: string) => {
      try {
        const m = this.gateway.smallOf(provider);
        return canSeeImages(m) && this.gateway.apiKey(provider) ? m : undefined;
      } catch {
        return undefined;
      }
    };
    return small(main.provider) ?? usable.find((m) => m.provider === main.provider) ?? usable.find((m) => small(m.provider)?.id === m.id) ?? usable[0] ?? null;
  }

  /** 以前看过的：转述和是谁看的 */
  cached(hash: string): { text: string; model: string } | null {
    return (this.db.prepare('SELECT text, model FROM image_notes WHERE hash = ?').get(hash) as { text: string; model: string } | undefined) ?? null;
  }

  /** 让 helper 看一张图，写出转述（question：用户这次问的话，和问题有关的细节会写得更细） */
  async describe(img: ImageContent, helper: Model<any>, question: string, sessionId: string | null, signal?: AbortSignal): Promise<{ text: string; model: string }> {
    const hash = imageHash(img);
    const hit = this.cached(hash);
    if (hit) return hit;
    const res = await this.gateway.models.completeSimple(
      helper,
      {
        systemPrompt: PROMPT,
        messages: [{ role: 'user', content: [{ type: 'text', text: question.trim() ? `用户这次说的话（只用来判断哪些细节要写得更细）：\n${question.slice(0, 1_500)}` : '用户没有说别的。' }, img], timestamp: Date.now() }],
      },
      { apiKey: this.gateway.apiKey(helper.provider), maxTokens: 4_000, signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]) },
    );
    this.gateway.record(res, 'vision', 'kaze-small', sessionId);
    if (res.stopReason === 'error' || res.stopReason === 'aborted') throw new Error(res.errorMessage ?? '看图出错了');
    let text = res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('').trim();
    if (!text) throw new Error('看图的模型没有返回内容');
    if (text.length > NOTE_LIMIT) text = `${text.slice(0, NOTE_LIMIT)}\n…（后面太长，省略了）`;
    const note = { text, model: helper.name };
    this.db.prepare('INSERT OR REPLACE INTO image_notes (hash, model, text, created_at) VALUES (?, ?, ?, ?)').run(hash, note.model, note.text, Date.now());
    return note;
  }

  /**
   * 发给看不了图的模型之前：消息里的每张图换成转述。还没看过的图现在看（onLook 通知界面「正在看图」）。
   * 找不到能看图的模型时，换成一句说明，让模型如实告诉用户看不了。
   */
  async replaceImages(messages: Message[], main: Model<any>, sessionId: string, signal?: AbortSignal, onLook?: (state: 'start' | 'end', model: string, count: number) => void): Promise<Message[]> {
    const todo: { img: ImageContent; question: string }[] = [];
    const seen = new Set<string>();
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      const question = (m.content as { type: string; text?: string }[]).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n');
      for (const c of m.content) {
        if (c.type !== 'image') continue;
        const h = imageHash(c);
        if (!seen.has(h) && !this.cached(h)) todo.push({ img: c, question });
        seen.add(h);
      }
    }
    const helper = todo.length ? this.helperFor(main) : null;
    if (todo.length && helper) {
      onLook?.('start', helper.name, todo.length);
      try {
        await Promise.all(todo.map((t) => this.describe(t.img, helper, t.question, sessionId, signal)));
      } finally {
        onLook?.('end', helper.name, todo.length);
      }
    }
    return messages.map((m) => {
      if (!Array.isArray(m.content) || !m.content.some((c) => c.type === 'image')) return m;
      let n = 0;
      const content = (m.content as (TextContent | ImageContent)[]).map((c): TextContent => {
        if (c.type !== 'image') return c;
        n++;
        const note = this.cached(imageHash(c));
        return {
          type: 'text',
          text: note
            ? `\n\n[图片 ${n}：你看不到原图，下面是 ${note.model} 看过之后的转述]\n${note.text}\n[图片 ${n} 的转述结束]`
            : `\n\n[图片 ${n}：用户发了一张图片，但现在的模型看不了图，连接的模型服务里也没有能看图的模型。如实告诉用户你看不到这张图，请用户换一个能看图的模型，或者用文字描述，不要猜图里有什么]`,
        };
      });
      return { ...m, content } as Message;
    });
  }
}

/** 消息里的图片（显示用） */
export function imagesOf(m: AgentMessage): ImageContent[] {
  const c = (m as { content?: unknown }).content;
  return Array.isArray(c) ? (c as { type: string }[]).filter((x): x is ImageContent => x.type === 'image') : [];
}
