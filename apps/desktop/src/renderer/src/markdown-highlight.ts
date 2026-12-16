import hljs from 'highlight.js/lib/common';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import powershell from 'highlight.js/lib/languages/powershell';
import sql from 'highlight.js/lib/languages/sql';

hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('sql', sql);
const cache = new Map<string, string>();

export function highlightCode(code: string, language: string): string | null {
  if (code.length > 80_000 || !hljs.getLanguage(language)) return null;
  const key = `${language}\0${code}`;
  const saved = cache.get(key);
  if (saved !== undefined) { cache.delete(key); cache.set(key, saved); return saved; }
  const html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
  cache.set(key, html);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return html;
}
