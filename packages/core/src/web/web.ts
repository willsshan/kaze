// 网页搜索和网页抓取。v0.1 只接 Tavily 一家（有免费额度、返回结果自带正文摘要），
// v0.2 再做多家按顺序切换。抓取只允许公网 http(s) 地址。
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type SearchResult = { title: string; url: string; content: string };

export async function tavilySearch(apiKey: string, query: string, limit = 5, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, max_results: limit, search_depth: 'basic' }),
    signal,
  });
  if (!res.ok) throw new Error(`搜索服务返回 ${res.status}：${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { results?: SearchResult[] };
  return (data.results ?? []).map((r) => ({ title: r.title, url: r.url, content: r.content }));
}

const MAX_BYTES = 2_000_000;

/** 抓取网页并转成纯文本。拒绝本机和内网地址，重定向逐跳检查。 */
export async function fetchPage(url: string, signal?: AbortSignal): Promise<{ url: string; title: string; text: string }> {
  let current = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    await assertPublic(current);
    const res = await fetch(current, { redirect: 'manual', signal, headers: { 'user-agent': 'Mozilla/5.0 (Kaze personal agent)' } });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current);
      continue;
    }
    if (!res.ok) throw new Error(`网页返回 ${res.status}`);
    const type = res.headers.get('content-type') ?? '';
    if (!/text\/|json|xml/.test(type)) throw new Error(`不是文本网页（${type || '未知类型'}）`);
    const body = (await res.text()).slice(0, MAX_BYTES);
    if (!/html/.test(type)) return { url: current.href, title: '', text: body };
    return { url: current.href, ...htmlToText(body) };
  }
  throw new Error('重定向次数太多');
}

async function assertPublic(u: URL) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http 和 https 地址');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addrs.some(isPrivate)) throw new Error('不能访问本机或内网地址');
}

function isPrivate(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivate(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim();
  const main = html.match(/<(article|main)[^>]*>([\s\S]*?)<\/\1>/i)?.[2] ?? html;
  const text = decode(
    main
      .replace(/<(head|title|script|style|noscript|svg|nav|footer|header|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\f\v]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

function decode(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return named[e.toLowerCase()] ?? m;
  });
}
