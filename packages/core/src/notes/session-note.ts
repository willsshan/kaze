// 把一次对话整理成一篇笔记，存进用户的笔记库。
// 典型场景：用一个对话排查完一个线上 bug，一键把来龙去脉写成复盘，以后遇到类似问题能搜到。
//
// 流程：渲染对话（含工具调用和截断后的工具结果）→ 主模型按类型套结构写成 Markdown → 隐去像密钥的内容
// → 界面里预览、可改 → 用户点保存才写入（走写入日志，可撤销）。同一个对话再整理时默认更新原来那篇。
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { describeTool } from '../agent/tools.ts';
import { messageText, type Store } from '../store.ts';
import { VaultError, type Vault } from '../vault/vault.ts';
import type { Journal } from '../vault/journal.ts';
import type { Notes } from '../vault/notes.ts';
import type { ModelGateway } from '../llm/gateway.ts';
import type { ConfigStore } from '../config.ts';
import { dayKey } from '../memory/memory.ts';

export const NOTE_KINDS = {
  auto: '自动判断',
  bug: '排错复盘',
  howto: '操作步骤',
  decision: '方案决策',
  learn: '知识总结',
} as const;
export type NoteKind = keyof typeof NOTE_KINDS;

/** 每类笔记的小节：[标题, 这一节写什么] */
const SECTIONS: Record<Exclude<NoteKind, 'auto'>, [string, string][]> = {
  bug: [
    ['问题现象', '报错原文、影响范围、什么时候开始的'],
    ['环境与背景', '涉及的系统、版本、最近的变更'],
    ['排查过程', '按时间顺序；排除了哪些可能、为什么排除，也要写'],
    ['根因', '真正的原因'],
    ['解决方法', '具体的命令、代码改动、配置，放进代码块'],
    ['怎么确认修好了', '验证方法和结果'],
    ['经验与预防', '下次怎么更快定位、怎么避免再发生'],
  ],
  howto: [
    ['目标', '要做成什么'],
    ['前提条件', '需要先准备好什么'],
    ['步骤', '编号列表，命令和配置放进代码块'],
    ['注意事项', '常见的坑'],
  ],
  decision: [
    ['背景', '要解决什么问题'],
    ['考虑过的方案', '每个方案的优缺点'],
    ['结论与理由', '选了什么、为什么'],
    ['后续', '接下来要做的事'],
  ],
  learn: [
    ['一句话总结', '最核心的结论'],
    ['要点', '关键知识点'],
    ['细节与例子', '具体说明和例子'],
    ['还没弄清楚的', '留下的疑问'],
  ],
};
const KIND_LABEL = { bug: '排错复盘', howto: '操作步骤', decision: '方案决策', learn: '知识总结' } as const;
const structure = (k: Exclude<NoteKind, 'auto'>) =>
  `「${KIND_LABEL[k]}」用这些小节（标题照抄「##」后面的名字；破折号后面是写作提示，不要写进笔记）：\n` +
  SECTIONS[k].map(([h, hint]) => `## ${h} —— ${hint}`).join('\n');
const SECTION_NAMES = Object.values(SECTIONS).flatMap((s) => s.map(([h]) => h));

export const NOTE_PROMPT = (kind: NoteKind, focus: string | null, related: string[]) => [
  '你是一个笔记整理助手。下面是用户和助理 Kaze 的一段对话记录，请把它整理成一篇以后能直接复用的笔记。',
  '',
  '## 结构',
  kind === 'auto'
    ? `先判断这段对话属于哪一类，再用对应的结构：\n\n${(Object.keys(SECTIONS) as Exclude<NoteKind, 'auto'>[]).map(structure).join('\n\n')}\n\n都不太合适时，按内容自己分几个小节。`
    : structure(kind),
  '',
  '## 要求',
  '- 第一行是「# 标题」：具体、能被搜到，写出关键对象和结论，比如「Nginx 502：上游 keepalive 超时导致」，不要写「对话总结」这种。',
  '- 第二行是「标签：」后面跟 2～5 个标签，用逗号分开，比如「标签：排错, nginx, 线上故障」。',
  '- 然后空一行写正文。正文开头用一两句话说清楚结论，方便以后扫一眼就知道。',
  '- 只写对话里出现过的事实，不要补充对话里没有的内容，不要编造命令、版本号或数据。',
  '- 关键的报错原文、命令、代码、配置、文件路径原样保留，放进代码块。',
  '- 去掉寒暄、重复和来回确认；走过的弯路只保留「排除了什么、为什么」。',
  '- 对话里没解决或者没确认的事，放在「## 待确认」里，没有就不写这一节。',
  '- 密码、密钥、token、带凭据的连接串一律写成 ***。',
  '- 用对话里用户使用的语言写。不要写「本笔记」「以上就是」之类的套话。',
  related.length ? `- 下面是笔记库里可能相关的笔记。确实相关的，在文末「## 相关笔记」里用 [[笔记名]] 链接；都不相关就不写这一节：\n${related.map((r) => `  - [[${r}]]`).join('\n')}` : '',
  focus ? `\n## 用户特别交代\n${focus}` : '',
  '',
  '只输出笔记本身，不要任何解释。',
].filter((l) => l !== '').join('\n');

const RESULT_LIMIT = 600;
const TRANSCRIPT_LIMIT = 90_000;

/** 对话记录：用户和 Kaze 的话、用过的工具，以及截断后的工具结果（排错时日志和报错很关键） */
export function renderForNote(msgs: AgentMessage[], resultLimit = RESULT_LIMIT): string {
  const lines: string[] = [];
  for (const m of msgs) {
    if (m.role === 'user') {
      const t = messageText(m).trim();
      if (t) lines.push(`【用户】${t}`);
    } else if (m.role === 'assistant') {
      const a = m as AssistantMessage;
      const t = messageText(m).trim();
      if (t) lines.push(`【Kaze】${t}`);
      for (const c of a.content) if (c.type === 'toolCall') lines.push(`【Kaze ${describeTool(c.name, c.arguments as Record<string, unknown>)}】`);
    } else if (m.role === 'toolResult') {
      const r = m as ToolResultMessage;
      const t = r.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('').trim();
      if (t && resultLimit > 0) lines.push(`【工具结果${r.isError ? '（出错）' : ''}】${t.length > resultLimit ? `${t.slice(0, resultLimit)}…` : t}`);
    }
  }
  return lines.join('\n\n');
}

/** 太长时先缩短工具结果，再去掉中间部分（开头交代问题、结尾是结论，都要留着） */
export function fitTranscript(msgs: AgentMessage[], limit = TRANSCRIPT_LIMIT): string {
  for (const r of [RESULT_LIMIT, 200, 0]) {
    const t = renderForNote(msgs, r);
    if (t.length <= limit) return t;
  }
  const t = renderForNote(msgs, 0);
  const head = Math.floor(limit * 0.25);
  return `${t.slice(0, head)}\n\n……（中间较长，已省略）……\n\n${t.slice(t.length - (limit - head))}`;
}

const SECRETS: RegExp[] = [
  /\b(sk|tvly|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(ghp|gho|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
const LABELED = /((?:密码|口令|password|passwd|pwd|token|secret|api[_-]?key)\s*[:：=]\s*)(["']?)([^\s"'`,;]{4,})\2/gi;
const URL_CRED = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi;

/** 把像密钥、密码的内容换成 ***，返回换了几处 */
export function redact(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const r of SECRETS) out = out.replace(r, () => { count++; return '***'; });
  out = out.replace(LABELED, (m, k: string, q: string, v: string) => (v === '***' ? m : (count++, `${k}${q}***${q}`)));
  out = out.replace(URL_CRED, (m, a: string, v: string, b: string) => (v === '***' ? m : (count++, `${a}***${b}`)));
  return { text: out, count };
}

export type ParsedNote = { title: string; tags: string[]; body: string };

/** 模型输出：第一行标题，第二行标签，后面正文 */
export function parseNote(raw: string): ParsedNote {
  let text = raw.trim().replace(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/, '$1').trim();
  let title = '';
  const h = text.match(/^#\s+(.+)\n?/);
  if (h) { title = h[1].trim(); text = text.slice(h[0].length).trimStart(); }
  let tags: string[] = [];
  const t = text.match(/^(?:标签|tags)\s*[:：]\s*(.+)\n?/i);
  if (t) {
    tags = t[1].split(/[,，、\s]+/).map((x) => x.replace(/^#/, '').trim()).filter(Boolean).slice(0, 6);
    text = text.slice(t[0].length).trimStart();
  }
  // 模型偶尔会把写作提示抄进小节标题，比如「## 解决方法（具体的命令…）」，去掉
  const names = SECTION_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  text = text.replace(new RegExp(`^(##\\s+(?:${names}))\\s*(?:（[^）\\n]*）|\\([^)\\n]*\\)|——.*|--.*)\\s*$`, 'gm'), '$1');
  return { title, tags, body: text };
}

/** 文件名：去掉文件系统不认的字符，限制长度 */
export function fileName(title: string): string {
  const name = title.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return `${name || '对话笔记'}.md`;
}

const yamlStr = (s: string) => (/^[\w\u4e00-\u9fff][^:#\n"']*$/.test(s) && !/\s$/.test(s) ? s : JSON.stringify(s));

/** 组装成最终的笔记文件：YAML 头（标题、日期、标签、来源） + 标题 + 正文 */
export function renderNote(n: ParsedNote & { date: string; source: string }): string {
  const head = [
    '---',
    `title: ${yamlStr(n.title)}`,
    `date: ${n.date}`,
    ...(n.tags.length ? [`tags: [${n.tags.map(yamlStr).join(', ')}]`] : []),
    `source: ${yamlStr(n.source)}`,
    '---',
  ].join('\n');
  return `${head}\n\n# ${n.title}\n\n${n.body.trim()}\n`;
}

export const DEFAULT_NOTE_FOLDER = 'Kaze/对话笔记';
const kvKey = (sessionId: string) => `session-note:${sessionId}`;

/** 这个对话之前整理成的笔记（文件还在才算） */
export function linkedNote(store: Store, vault: Vault | null, sessionId: string): string | null {
  const path = store.kvGet(kvKey(sessionId));
  if (!path || !vault) return null;
  try {
    return vault.read(path) ? path : null;
  } catch {
    return null;
  }
}

export function linkNote(store: Store, sessionId: string, path: string) {
  store.kvSet(kvKey(sessionId), path);
}

/** 笔记库里的文件夹（两层以内），给保存位置的下拉框用 */
export function noteFolders(vault: Vault, max = 200): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= max) return;
    let dirs: string[];
    try {
      dirs = vault.list(dir).dirs;
    } catch {
      return;
    }
    for (const d of dirs) {
      const rel = d.replace(/\/$/, '');
      if (/^(Kaze\/(Skills|Agents)|attachments?|assets?)(\/|$)/i.test(rel)) continue;
      out.push(rel);
      if (depth < 2) walk(rel, depth + 1);
      if (out.length >= max) return;
    }
  };
  walk('', 1);
  return out;
}

/** 文件夹里不重名的路径：同名就加「 2」「 3」 */
export function freePath(vault: Vault, folder: string, name: string, keep?: string | null): string {
  const dir = folder.replace(/^\/+|\/+$/g, '');
  const base = name.replace(/\.md$/, '');
  for (let i = 1; i < 100; i++) {
    const p = `${dir ? `${dir}/` : ''}${base}${i > 1 ? ` ${i}` : ''}.md`;
    if (p === keep) return p;
    try {
      if (!vault.read(p)) return p;
    } catch {
      return p;
    }
  }
  return `${dir}/${base} ${Date.now()}.md`;
}

export type NoteDraft = {
  title: string; tags: string[]; body: string;
  /** 组装好的完整文件内容 */
  content: string;
  /** 建议保存的路径：整理过就是原来那篇，否则是默认文件夹里不重名的新文件 */
  path: string;
  /** 这个对话之前整理成的笔记 */
  existing: string | null;
  /** 隐去了几处像密钥的内容 */
  redacted: number;
};

export type NoteDeps = { gateway: ModelGateway; store: Store; notes: Notes; config: ConfigStore };

/** 生成笔记草稿，onDelta 收到模型逐段写出的文字。不写入任何文件 */
export async function draftNote(
  deps: NoteDeps, sessionId: string, opts: { kind: NoteKind; focus?: string | null; signal?: AbortSignal },
  onDelta: (text: string) => void,
): Promise<NoteDraft> {
  const { gateway, store, notes, config } = deps;
  const vault = notes.vault;
  if (!vault) throw new VaultError('还没有连接笔记文件夹，请先在「设置 → 笔记文件夹」里选一个');
  const session = store.getSession(sessionId);
  if (!session) throw new VaultError('找不到这个对话');
  const msgs = (store.loadMessages(sessionId) as AgentMessage[]).filter((m) => m.role !== ('system' as string));
  if (!msgs.some((m) => m.role === 'user')) throw new VaultError('这个对话还是空的，聊几句再整理吧');

  const existing = linkedNote(store, vault, sessionId);
  // 笔记库里可能相关的笔记，让模型决定要不要加双链
  const firstAsk = msgs.find((m) => m.role === 'user');
  const related = [...new Set((notes.index?.search(`${session.title} ${firstAsk ? messageText(firstAsk).slice(0, 200) : ''}`, 10) ?? [])
    .map((h) => h.path)
    .filter((p) => p !== existing && !p.startsWith('Kaze/Agents/') && !p.startsWith('Kaze/Skills/'))
    .map((p) => p.replace(/^.*\//, '').replace(/\.md$/i, '')))].slice(0, 5);

  const model = gateway.resolveRef(session.model);
  const stream = gateway.models.streamSimple(
    model,
    {
      systemPrompt: NOTE_PROMPT(opts.kind, opts.focus?.trim() || null, related),
      messages: [{ role: 'user', content: `对话标题：${session.title}\n\n${fitTranscript(msgs)}`, timestamp: Date.now() }],
    },
    { apiKey: gateway.apiKey(model.provider), maxTokens: 8000, signal: opts.signal },
  );
  for await (const e of stream) if (e.type === 'text_delta') onDelta(e.delta);
  const res = await stream.result();
  gateway.record(res, 'note', 'kaze-main', sessionId);
  if (res.stopReason === 'error' || res.stopReason === 'aborted') throw new Error(res.errorMessage || '整理失败了，请再试一次');
  const raw = res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');

  const parsed = parseNote(raw);
  const title = redact(parsed.title || session.title).text;
  const body = redact(parsed.body);
  const content = renderNote({ title, tags: parsed.tags, body: body.text, date: dayKey(new Date(session.createdAt)), source: `Kaze 对话「${session.title}」` });
  const path = existing ?? freePath(vault, config.get().noteFolder || DEFAULT_NOTE_FOLDER, fileName(title));
  return { title, tags: parsed.tags, body: body.text, content, path, existing, redacted: body.count };
}

/**
 * 保存：用户点了保存才写。只能覆盖这个对话自己整理出来的那篇，别的同名笔记一律不碰。
 * 写入走日志，在「改动记录」里能看到、能撤销。
 */
export function saveNote(
  deps: NoteDeps & { journal: Journal }, sessionId: string, w: { path: string; content: string },
): { path: string; abs: string; updated: boolean } {
  const { store, notes, config, journal } = deps;
  const vault = notes.vault;
  if (!vault) throw new VaultError('还没有连接笔记文件夹');
  const session = store.getSession(sessionId);
  if (!session) throw new VaultError('找不到这个对话');
  const path = w.path.trim().replace(/^\/+/, '');
  if (!/\.md$/i.test(path)) throw new VaultError('笔记文件名要以 .md 结尾');
  const { abs, rel } = vault.resolve(path);
  const existing = linkedNote(store, vault, sessionId);
  const there = vault.read(rel);
  if (there && rel !== existing) throw new VaultError(`「${rel}」已经有一篇笔记了，换个名字或者文件夹吧`);
  const title = w.content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? rel;
  if (!there || there.text !== w.content) {
    journal.write(vault, {
      path: rel, after: w.content, actor: 'user', sessionId, tool: 'session-note',
      summary: there ? `更新对话笔记《${title}》` : `把对话整理成笔记《${title}》`,
      reason: `来自对话「${session.title}」`,
    });
  }
  linkNote(store, sessionId, rel);
  const folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  if (folder !== config.get().noteFolder) config.update({ noteFolder: folder });
  notes.reindexSoon(300);
  return { path: rel, abs, updated: !!there };
}
