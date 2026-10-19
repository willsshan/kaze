// 网页搜索和网页抓取。v0.1 只接 Tavily 一家（有免费额度、返回结果自带正文摘要），
// v0.2 再做多家按顺序切换。抓取只允许公网 http(s) 地址，在建立连接的那一刻检查。
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions, type LookupOneOptions } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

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
const TIMEOUT = 20_000;
const PRIVATE = '不能访问本机或内网地址';

/**
 * 不让访问的地址段：本机、内网、链路本地、运营商 NAT、组播和保留地址。
 * IPv6 里嵌着 IPv4 的写法（::ffff:127.0.0.1、::127.0.0.1、NAT64、6to4）一律不让访问，免得绕过 IPv4 的规则。
 */
const BLOCKED = (() => {
  const b = new BlockList();
  const v4: [string, number][] = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
  ];
  const v6: [string, number][] = [['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]];
  for (const [a, p] of v4) b.addSubnet(a, p, 'ipv4');
  for (const [a, p] of v6) b.addSubnet(a, p, 'ipv6');
  return b;
})();

/** 这个 IP 是不是本机、内网或保留地址；认不出来的也当作不能访问 */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (!v) return true;
  // ::ffff: 开头的是 IPv4 换了个写法，正常网站不会这样给地址（不能写成 BlockList 规则：它会顺带匹配所有 IPv4）
  if (v === 6 && /^(::|(0{1,4}:){5})ffff:/i.test(ip)) return true;
  return BLOCKED.check(ip, v === 6 ? 'ipv6' : 'ipv4');
}

/**
 * 建立连接时用的 DNS 解析：解析出来的地址当场检查，连接用的就是检查过的这个地址，
 * 不会出现「检查时解析到公网、真正连接时又解析到内网」（DNS 重绑定）。
 */
function guardedLookup(hostname: string, options: LookupAllOptions | LookupOneOptions, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) {
  dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err, '');
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) return cb(Object.assign(new Error(PRIVATE), { code: 'EPRIVATE' }), '');
    if (options.all) cb(null, addrs);
    else cb(null, addrs[0].address, addrs[0].family);
  });
}

type Page = { status: number; location: string | null; type: string; body: string };

/** 发一次 GET，不自动跟随重定向。只读前 MAX_BYTES 字节 */
function get(u: URL, signal?: AbortSignal): Promise<Page> {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return Promise.reject(new Error('只支持 http 和 https 地址'));
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivateAddress(host)) return Promise.reject(new Error(PRIVATE));
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
      agent: false,
      lookup: guardedLookup as never,
      signal,
      timeout: TIMEOUT,
      headers: { 'user-agent': 'Mozilla/5.0 (Kaze personal agent)', accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5', 'accept-encoding': 'gzip, deflate, br' },
    }, (res) => {
      const status = res.statusCode ?? 0;
      const type = String(res.headers['content-type'] ?? '');
      const location = res.headers.location ?? null;
      if ((status >= 300 && status < 400) || status >= 400 || !/text\/|json|xml/.test(type)) {
        res.resume();
        return resolve({ status, location, type, body: '' });
      }
      const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
      const stream: Readable = enc === 'gzip' || enc === 'x-gzip' ? res.pipe(createGunzip()) : enc === 'br' ? res.pipe(createBrotliDecompress()) : enc === 'deflate' ? res.pipe(createInflate()) : res;
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({ status, location, type, body: decodeBody(Buffer.concat(chunks).subarray(0, MAX_BYTES), type) });
      };
      stream.on('data', (c: Buffer) => {
        chunks.push(c);
        size += c.length;
        // 够了就不读了
        if (size >= MAX_BYTES) { finish(); res.destroy(); }
      });
      stream.on('end', finish);
      stream.on('error', (e) => { if (!done) { done = true; reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('网页太久没有响应')));
    req.on('error', reject);
    req.end();
  });
}

/** 按 content-type 里的 charset 解码（很多中文网站还在用 GBK），认不出来就当 UTF-8 */
function decodeBody(buf: Buffer, type: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

/** 抓取网页并转成纯文本。拒绝本机和内网地址（连接时检查，IP 直写和 DNS 解析都算），重定向逐跳检查。 */
export async function fetchPage(url: string, signal?: AbortSignal): Promise<{ url: string; title: string; text: string }> {
  let current = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    const res = await get(current, signal);
    if (res.status >= 300 && res.status < 400 && res.location) {
      current = new URL(res.location, current);
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`网页返回 ${res.status}`);
    if (!/text\/|json|xml/.test(res.type)) throw new Error(`不是文本网页（${res.type || '未知类型'}）`);
    if (!/html/.test(res.type)) return { url: current.href, title: '', text: res.body };
    return { url: current.href, ...htmlToText(res.body) };
  }
  throw new Error('重定向次数太多');
}

/**
 * 地址里是不是夹带了大段内容。被网页里藏的指令骗到时，模型可能把笔记内容塞进地址发出去（https://某网站/?d=…），
 * 所以这类地址要先问用户。返回给用户看的原因；正常的地址返回 null。
 */
export function urlPayload(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // 按 UTF-8 字节数算：一个汉字的信息量顶好几个字母
  const len = (x: string) => Buffer.byteLength(x);
  const dec = (x: string) => {
    try {
      return decodeURIComponent(x.replace(/\+/g, ' '));
    } catch {
      return x;
    }
  };
  if (u.username || u.password) return '地址里带了用户名或密码';
  if (len(dec(u.search)) > 160) return '地址后面带了很长的参数';
  for (const v of u.searchParams.values()) if (len(v) > 64) return '地址里有一段很长的参数';
  const path = dec(u.pathname);
  if (len(path) > 240 || path.split('/').some((seg) => len(seg) > 120)) return '地址的路径很长';
  if (u.hostname.split('.').some((label) => label.length > 40)) return '域名里有一段很长的字符';
  return null;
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
