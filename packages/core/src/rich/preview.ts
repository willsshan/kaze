// 富交互 HTML 预览服务：把模型生成的 HTML/图表存进内存 LRU，经本机 127.0.0.1 的专用路由返回，
// 带独立严格 CSP（default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'），
// 既不削弱主界面的 CSP，又能让沙箱 iframe 里的图表/交互脚本离线流畅运行且无法联网或读任何本地数据。
import { randomBytes } from 'node:crypto';

export const PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
export const MAX_HTML_BYTES = 200_000;
const MAX_ENTRIES = 200;

export type ThemeVars = Record<string, string>;

const DEFAULT_VARS: ThemeVars = {
  '--bg': '#f7f2ea',
  '--surface': '#f0e9df',
  '--card': '#fcfaf6',
  '--border': 'rgba(122, 92, 66, 0.16)',
  '--border-strong': 'rgba(122, 92, 66, 0.26)',
  '--text': '#3a3530',
  '--muted': '#8c8378',
  '--accent': '#c0673e',
  '--accent-soft': 'rgba(192, 103, 62, 0.1)',
  '--sage': '#7e9c82',
  '--warn': '#a8691b',
  '--danger': '#a3402f',
  '--chart-1': '#c0673e',
  '--chart-2': '#5a8f7b',
  '--chart-3': '#5b76a8',
  '--chart-4': '#d49a3a',
  '--chart-5': '#9b6b9e',
  '--chart-6': '#4d9aa6',
};

const SAFE_VAR_NAME = /^--[a-z0-9-]+$/i;
const SAFE_VAR_VAL = /^[^;<>{}\r\n]{1,120}$/;

function cssVarsBlock(vars: ThemeVars | undefined, dark: boolean): string {
  const merged: ThemeVars = { ...DEFAULT_VARS };
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      if (SAFE_VAR_NAME.test(k) && typeof v === 'string' && SAFE_VAR_VAL.test(v.trim())) {
        merged[k] = v.trim();
      }
    }
  }
  const lines = Object.entries(merged).map(([k, v]) => `  ${k}: ${v};`);
  lines.push(`  color-scheme: ${dark ? 'dark' : 'light'};`);
  return `:root {\n${lines.join('\n')}\n}`;
}

/**
 * 给模型生成的 HTML 注入 Kaze 主题变量、基础排版和自动高度同步脚本。
 * 既支持传完整 <!doctype html> 文档，也支持传局部 HTML 片段。
 */
export function wrapPreviewHtml(rawHtml: string, id: string, vars?: ThemeVars, dark = false): string {
  const headInject = `<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style id="kaze-theme">
${cssVarsBlock(vars, dark)}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
  font-size: 14px;
  line-height: 1.55;
  overflow-x: auto;
}
body { padding: 14px 16px; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid var(--border); padding: 6px 8px; text-align: left; }
</style>`;

  const bridgeScript = `<script>
(function(){
  var ID = ${JSON.stringify(id)};
  function reportHeight() {
    var b = document.body, d = document.documentElement;
    var h = Math.max(b ? b.scrollHeight : 0, b ? b.offsetHeight : 0, d ? d.scrollHeight : 0);
    if (h > 0 && window.parent) {
      window.parent.postMessage({ type: 'kaze-preview-height', id: ID, height: Math.ceil(h) }, '*');
    }
  }
  window.addEventListener('message', function(ev) {
    var msg = ev.data;
    if (!msg || msg.type !== 'kaze-preview-theme' || !msg.vars) return;
    var root = document.documentElement;
    for (var k in msg.vars) {
      if (/^--[a-z0-9-]+$/i.test(k) && typeof msg.vars[k] === 'string') root.style.setProperty(k, msg.vars[k]);
    }
    if (typeof msg.dark === 'boolean') root.style.colorScheme = msg.dark ? 'dark' : 'light';
  });
  if (typeof ResizeObserver !== 'undefined') {
    var ro = new ResizeObserver(reportHeight);
    if (document.body) ro.observe(document.body);
    ro.observe(document.documentElement);
  }
  window.addEventListener('load', reportHeight);
  setTimeout(reportHeight, 60);
  setTimeout(reportHeight, 250);
})();
</script>`;

  const trimmed = rawHtml.trim();
  const isDoc = /<!doctype\s+html|<html[\s>]/i.test(trimmed);
  if (!isDoc) {
    return `<!doctype html><html><head>${headInject}</head><body>${trimmed}${bridgeScript}</body></html>`;
  }
  let doc = trimmed;
  if (/<head[\s>]/i.test(doc)) {
    doc = doc.replace(/<head([^>]*)>/i, `<head$1>${headInject}`);
  } else if (/<html[^>]*>/i.test(doc)) {
    doc = doc.replace(/<html([^>]*)>/i, `<html$1><head>${headInject}</head>`);
  } else {
    doc = `${headInject}${doc}`;
  }
  if (/<\/body>/i.test(doc)) {
    doc = doc.replace(/<\/body>/i, `${bridgeScript}</body>`);
  } else {
    doc += bridgeScript;
  }
  return doc;
}

export class PreviewStore {
  private readonly items = new Map<string, string>();

  put(rawHtml: string, vars?: ThemeVars, dark = false): { id: string } {
    if (Buffer.byteLength(rawHtml, 'utf-8') > MAX_HTML_BYTES) {
      throw new Error(`HTML 内容超过上限（最多 ${Math.round(MAX_HTML_BYTES / 1024)} KB）`);
    }
    const id = randomBytes(16).toString('hex');
    const html = wrapPreviewHtml(rawHtml, id, vars, dark);
    this.items.set(id, html);
    if (this.items.size > MAX_ENTRIES) {
      const oldest = this.items.keys().next().value;
      if (oldest) this.items.delete(oldest);
    }
    return { id };
  }

  get(id: string): string | null {
    const html = this.items.get(id);
    if (!html) return null;
    // 移到末尾保持 LRU
    this.items.delete(id);
    this.items.set(id, html);
    return html;
  }
}
