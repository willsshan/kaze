// SQLite FTS5 的默认分词器不会切中文：一整段汉字会被当成一个词。
// 这里把汉字、假名、韩文切成 2 字和 3 字片段，再和原文一起写进索引，
// 查询时用同样的方式切分，这样「记忆系统」能命中「Kaze 的记忆系统设计」。
// 做法参考 HanaAgent 的 fact-store。

export const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

export function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim();
}

export function cjkNgrams(text: string): string[] {
  const out: string[] = [];
  for (const run of normalize(text).match(CJK_RUN) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) out.push(run);
    for (const n of [2, 3]) {
      for (let i = 0; i + n <= chars.length; i++) out.push(chars.slice(i, i + n).join(''));
    }
  }
  return out;
}

/** 写进 FTS 索引的文本：原文 + 中文 n-gram。 */
export function indexText(text: string): string {
  const base = normalize(text);
  return [base, ...new Set(cjkNgrams(base))].join(' ');
}

/** 把用户的查询变成 FTS5 MATCH 表达式：词和 n-gram 之间用 OR，交给 BM25 排序。
 *  英文词用前缀匹配，搜「kaz」也能命中「Kaze」。 */
export function matchQuery(query: string): string {
  const base = normalize(query);
  const latin = base.replace(CJK_RUN, ' ').split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length > 1);
  const grams = cjkNgrams(base).filter((g) => Array.from(g).length >= 2);
  const quote = (t: string) => `"${t.replace(/"/g, '""')}"`;
  return [
    ...[...new Set(latin)].map((w) => (w.length >= 3 ? `${quote(w)}*` : quote(w))),
    ...[...new Set(grams)].map(quote),
  ].join(' OR ');
}
