// 跨会话搜索：在所有对话的提问和回答里找，按会话分组，每条命中带高亮片段和消息序号，界面据此跳到那一条。
//
// 全文索引（message_fts）用中文 2/3 字片段做 OR 匹配，召回宽但会带进很多只沾一点边的结果。
// 这里先用索引捞候选，再拿原文分三档：
//   3 档：包含完整的搜索词；2 档：每个词都出现（顺序不限）；1 档：只出现了一部分。
// 只要有 2 档以上的结果，就丢掉 1 档（精确模式）；一条都没有时才退回相近结果。
import type { DB } from '../sqlite.ts';
import { CJK_RUN, cjkNgrams, matchQuery, normalize } from './cjk.ts';

export type ChatSearchOptions = {
  role?: 'user' | 'assistant';
  /** 只搜这个时间之后的消息（毫秒） */
  since?: number;
  excludeSession?: string;
  /** 只搜这些 Agent（或群）的对话；不给就搜全部（群聊成员背后的对话从来不搜） */
  owners?: string[];
  /** 不搜不带记忆的对话：Agent 翻以前的对话时用，界面上的搜索照常能搜到 */
  skipMemoryOff?: boolean;
  /** 最多返回几个会话 */
  sessions?: number;
  /** 每个会话最多带几条片段 */
  perSession?: number;
  /** 片段左右各留多少字 */
  radius?: number;
};

export type Segment = { text: string; hit?: true };
export type ChatHit = { seq: number; role: 'user' | 'assistant'; createdAt: number; snippet: Segment[]; score: number };
export type ChatSearchSession = {
  id: string; title: string; titleSnippet: Segment[]; titleHit: boolean; updatedAt: number;
  /** 属于哪个 Agent（或群）的 id */
  owner: string;
  /** 这个会话里一共命中几条消息 */
  total: number;
  /** 所有命中消息的序号（从小到大），会话里上下翻找用 */
  seqs: number[];
  hits: ChatHit[];
};
export type ChatSearchResult = {
  query: string;
  /** false 表示没有完全匹配的结果，下面是相近的 */
  precise: boolean;
  /** 界面上要高亮的词 */
  highlight: string[];
  total: number;
  sessions: ChatSearchSession[];
};

type Row = { sessionId: string; seq: number; role: 'user' | 'assistant'; text: string; createdAt: number; bm: number };

const CANDIDATES = 600;
const DAY = 86_400_000;

/** 去掉 Markdown 记号和多余空白，片段和匹配都用它 */
export function plainText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 搜索词：按空白切开，统一大小写和全半角 */
export function searchTerms(query: string): string[] {
  return [...new Set(normalize(query).split(/\s+/).filter(Boolean))];
}

/**
 * 中文搜索不打空格，把一个词再切成小块：英文按单词，汉字两个一组（奇数时最后一组和前一组错开一个字）。
 * 「周报模板」→ 周报、模板，这样「周报就按这个模板写」也算每个词都出现了。
 */
export function pieces(term: string): string[] {
  // 纯英文 / 符号的词整个算一块，免得「c++」被切成单个字母
  if (!term.match(CJK_RUN)) return [term];
  const out = term.replace(CJK_RUN, ' ').split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
  for (const run of term.match(CJK_RUN) ?? []) {
    const chars = Array.from(run);
    if (chars.length <= 2) { out.push(run); continue; }
    for (let i = 0; i < chars.length; i += 2) out.push(chars.slice(Math.min(i, chars.length - 2), Math.min(i, chars.length - 2) + 2).join(''));
  }
  return [...new Set(out)];
}

/** 一段文字和搜索词的贴合程度：3 完整包含，2 每个词（或词的每一块）都在，1 部分，0 都不在 */
export function tier(text: string, terms: string[]): number {
  const t = normalize(text);
  if (!terms.length) return 0;
  if (t.includes(terms.join(' '))) return 3;
  let all = true;
  let some = false;
  for (const w of terms) {
    if (t.includes(w)) { some = true; continue; }
    const ps = pieces(w);
    const n = ps.filter((p) => t.includes(p)).length;
    if (n) some = true;
    if (!ps.length || n < ps.length) all = false;
  }
  return all ? 2 : some ? 1 : 0;
}

/** 在文字里找出所有词出现的位置，取第一处附近的一段，切成普通 / 高亮片段 */
export function snippet(text: string, words: string[], radius = 40): Segment[] {
  const flat = plainText(text);
  const lower = flat.toLowerCase();
  // 少数字符转小写后长度会变，那就不高亮，免得错位
  const ranges: [number, number][] = [];
  if (lower.length === flat.length) {
    for (const w of [...words].sort((a, b) => b.length - a.length)) {
      if (!w) continue;
      for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) ranges.push([i, i + w.length]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  const first = merged[0]?.[0] ?? 0;
  let start = Math.max(0, first - radius);
  const end = Math.min(flat.length, start + radius * 3 + (merged[0] ? merged[0][1] - merged[0][0] : 0));
  if (end === flat.length) start = Math.max(0, end - radius * 3);
  // 不要从一个英文单词中间切开
  while (start > 0 && start < first && /\w/.test(flat[start - 1]) && /\w/.test(flat[start])) start++;

  const out: Segment[] = [];
  const push = (s: string, hit?: boolean) => {
    if (!s) return;
    const last = out.at(-1);
    if (last && !!last.hit === !!hit) last.text += s;
    else out.push(hit ? { text: s, hit: true } : { text: s });
  };
  if (start > 0) push('…');
  let at = start;
  for (const [a, b] of merged) {
    if (b <= start || a >= end) continue;
    push(flat.slice(at, Math.max(at, a)));
    push(flat.slice(Math.max(at, a), Math.min(b, end)), true);
    at = Math.min(b, end);
  }
  push(flat.slice(at, end));
  if (end < flat.length) push('…');
  return out;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function searchChats(db: DB, query: string, opts: ChatSearchOptions = {}): ChatSearchResult {
  const terms = searchTerms(query);
  const empty: ChatSearchResult = { query, precise: true, highlight: terms, total: 0, sessions: [] };
  if (!terms.length) return empty;
  const since = opts.since ?? 0;
  const role = opts.role ?? null;
  const exclude = opts.excludeSession ?? null;

  // 1. 捞候选：全文索引，查不了的（单个汉字、符号）或者没结果时用 LIKE 兜底
  let rows: Row[] = [];
  const match = matchQuery(query);
  if (match) {
    rows = db.prepare(
      `SELECT i.session_id AS sessionId, i.seq, i.role, i.text, i.created_at AS createdAt, bm25(message_fts) AS bm
       FROM message_fts JOIN message_index i ON i.id = message_fts.rowid
       WHERE message_fts MATCH ? AND (? IS NULL OR i.role = ?) AND i.created_at >= ? AND i.session_id IS NOT ?
       ORDER BY bm LIMIT ${CANDIDATES}`,
    ).all(match, role, role, since, exclude) as Row[];
  }
  if (!rows.some((r) => tier(plainText(r.text), terms) >= 2)) {
    const parts = [...new Set(terms.flatMap((t) => { const p = pieces(t); return p.length ? p : [t]; }))];
    const like = parts.map(() => 'i.text LIKE ? ESCAPE \'\\\'').join(' AND ');
    const extra = db.prepare(
      `SELECT i.session_id AS sessionId, i.seq, i.role, i.text, i.created_at AS createdAt, 0 AS bm
       FROM message_index i WHERE ${like} AND (? IS NULL OR i.role = ?) AND i.created_at >= ? AND i.session_id IS NOT ?
       ORDER BY i.created_at DESC LIMIT ${CANDIDATES}`,
    ).all(...parts.map((t) => `%${escapeLike(t)}%`), role, role, since, exclude) as Row[];
    const seen = new Set(rows.map((r) => `${r.sessionId}:${r.seq}`));
    rows.push(...extra.filter((r) => !seen.has(`${r.sessionId}:${r.seq}`)));
  }

  // 2. 会话标题
  const owners = opts.owners;
  const sessions = (db.prepare(`SELECT id, agent_id AS owner, title, updated_at AS updatedAt FROM sessions WHERE parent_id IS NULL${opts.skipMemoryOff ? ' AND memory_off = 0' : ''}`).all() as { id: string; owner: string; title: string; updatedAt: number }[])
    .filter((s) => !owners || owners.includes(s.owner));
  const meta = new Map(sessions.map((s) => [s.id, s]));
  const titleHits = new Set(
    role ? [] : sessions.filter((s) => s.id !== exclude && s.updatedAt >= since && tier(s.title, terms) >= 2).map((s) => s.id),
  );

  // 3. 分档打分
  const now = Date.now();
  // 相近模式下看覆盖了搜索词的多少块：「怎么学口语」里，命中「口语」比命中「怎么」更说明问题
  const units = [...new Set([...terms.flatMap(pieces), ...terms.flatMap((t) => cjkNgrams(t).filter((g) => Array.from(g).length === 2))])];
  const scored = rows.flatMap((r) => {
    if (!meta.has(r.sessionId)) return [];
    const flat = normalize(plainText(r.text));
    const t = tier(flat, terms);
    if (!t) return [];
    const covered = units.filter((u) => flat.includes(u));
    const recency = 1 / (1 + (now - r.createdAt) / (30 * DAY));
    const score = t * 100 + (t === 1 ? (covered.length / units.length) * 60 : 0) + Math.min(20, -r.bm) * 0.5 + recency * 10 + (r.role === 'user' ? 1 : 0);
    return [{ ...r, tier: t, covered, score }];
  });
  const precise = titleHits.size > 0 || scored.some((r) => r.tier >= 2);
  const kept = precise ? scored.filter((r) => r.tier >= 2) : scored;
  // 相近模式下高亮中文片段和英文词，精确模式下只高亮搜索词
  const highlight = [...new Set(precise
    ? [...terms, ...terms.flatMap(pieces)]
    : [...terms, ...terms.flatMap((t) => [...pieces(t), ...cjkNgrams(t).filter((g) => Array.from(g).length === 2)])])];

  // 4. 按会话分组
  const groups = new Map<string, typeof kept>();
  for (const r of kept) groups.set(r.sessionId, [...(groups.get(r.sessionId) ?? []), r]);
  for (const id of titleHits) if (!groups.has(id)) groups.set(id, []);
  const perSession = opts.perSession ?? 3;
  const radius = opts.radius ?? 40;
  const out = [...groups.entries()].map(([id, hits]) => {
    const s = meta.get(id)!;
    const titleHit = titleHits.has(id);
    const best = Math.max(0, ...hits.map((h) => h.score));
    const recency = 1 / (1 + (now - s.updatedAt) / (30 * DAY));
    // 相近模式下，整个会话合起来覆盖的词越多越靠前
    const coverage = precise ? 0 : new Set(hits.flatMap((h) => h.covered)).size / units.length;
    const score = Math.max(best, titleHit ? 260 + recency * 10 : 0) + Math.min(hits.length, 5) + coverage * 80;
    const top = [...hits].sort((a, b) => b.score - a.score).slice(0, perSession).sort((a, b) => a.seq - b.seq);
    return {
      score,
      session: {
        id, title: s.title, titleHit, updatedAt: s.updatedAt, owner: s.owner,
        titleSnippet: titleHit ? snippet(s.title, highlight, 100) : [{ text: s.title }],
        total: hits.length,
        seqs: hits.map((h) => h.seq).sort((a, b) => a - b),
        hits: top.map((h) => ({ seq: h.seq, role: h.role, createdAt: h.createdAt, score: h.score, snippet: snippet(h.text, highlight, radius) })),
      } satisfies ChatSearchSession,
    };
  });
  out.sort((a, b) => b.score - a.score);
  return {
    query, precise, highlight,
    total: kept.length,
    sessions: out.slice(0, opts.sessions ?? 30).map((o) => o.session),
  };
}
