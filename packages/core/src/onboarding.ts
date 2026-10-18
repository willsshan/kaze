// 首次引导用到的两件事：测试模型能不能连上；「认识一下」时把用户的回答整理成一句写进「关于我」。
import type { ModelGateway } from './llm/gateway.ts';
import type { MemoryService } from './memory/memory.ts';

export type IntroKind = 'name' | 'doing' | 'style';

const INTRO: Record<IntroKind, { section: string; prompt: string; fallback: (t: string) => string }> = {
  name: {
    section: '基本',
    prompt: '用户在回答「我该怎么称呼你」。只输出用户希望被叫的称呼本身，不要任何其他字。看不出来就原样输出用户的话。',
    fallback: (t) => t,
  },
  doing: {
    section: '长期情况',
    prompt: '用户在回答「最近主要在忙什么」。改写成一条简洁的记录，不超过 40 字，以「最近在」开头，只保留用户说过的内容。只输出这一句。',
    fallback: (t) => `最近在：${t}`,
  },
  style: {
    section: '偏好',
    prompt: '用户在回答「希望助理注意哪些习惯（比如回答的长短、语气）」。改写成一条对助理的要求，不超过 40 字，只保留用户说过的内容。只输出这一句。',
    fallback: (t) => t,
  },
};

/** 发一句极短的请求，确认 Key 和网络都没问题。不指定服务商时测默认的小模型 */
export async function testModel(gateway: ModelGateway, provider?: string): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
  let model;
  try {
    model = provider ? gateway.smallOf(provider) : gateway.resolve('kaze-small');
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  if (!gateway.apiKey(model.provider)) return { ok: false, error: '还没有填 API Key' };
  try {
    const res = await gateway.models.completeSimple(
      model,
      { systemPrompt: '只回复 OK', messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] },
      { apiKey: gateway.apiKey(model.provider), maxTokens: 8 },
    );
    gateway.record(res, 'test', 'kaze-small', null);
    if (res.stopReason === 'error') return { ok: false, error: explainModelError(res.errorMessage ?? '') };
    return { ok: true, model: model.name };
  } catch (e) {
    return { ok: false, error: explainModelError(e instanceof Error ? e.message : String(e)) };
  }
}

export function explainModelError(msg: string): string {
  if (/401|unauthori[sz]ed|invalid.*(api|key)|authentication/i.test(msg)) return 'Key 不对：请检查是不是完整复制了，前后有没有多余的空格';
  if (/402|insufficient|balance|余额/i.test(msg)) return '账户余额不足，请先到服务商的网站充值';
  if (/429|rate limit/i.test(msg)) return '请求太频繁了，稍等一会儿再试';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network/i.test(msg)) return '连不上服务商，请检查网络（如果开了代理，确认代理正常）';
  return `连接失败：${msg.slice(0, 200)}`;
}

/** 把「认识一下」里的一条回答整理后写进「关于我」，返回写进去的那句和最新的文件内容 */
export async function introAnswer(gateway: ModelGateway, memory: MemoryService, kind: IntroKind, text: string) {
  const spec = INTRO[kind];
  const raw = text.trim().slice(0, 300);
  let line = spec.fallback(raw);
  try {
    const model = gateway.resolve('kaze-small');
    const res = await gateway.models.completeSimple(
      model,
      { systemPrompt: spec.prompt, messages: [{ role: 'user', content: raw, timestamp: Date.now() }] },
      { apiKey: gateway.apiKey(model.provider), maxTokens: 80 },
    );
    gateway.record(res, 'onboarding', 'kaze-small', null);
    const out = res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('').trim().replace(/^[-*]\s*/, '').replace(/^["“「]|["”」]$/g, '');
    if (out && res.stopReason !== 'error') line = out.slice(0, 60);
  } catch {
    // 整理失败就原样记
  }
  const name = kind === 'name' ? line : undefined;
  const entry = kind === 'name' ? `称呼：${line}` : line;
  memory.apply('about', [{ op: 'add', section: spec.section, text: entry }], { reason: '首次引导「认识一下」', tool: 'panel', actor: 'user', summary: `关于我：${entry}` });
  return { line: entry, name, about: memory.read('about') };
}
