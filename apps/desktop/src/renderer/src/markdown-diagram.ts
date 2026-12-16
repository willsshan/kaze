import mermaid from 'mermaid';
import DOMPurify from 'dompurify';

// Mermaid 的配置为全局状态，将异步绘制串行化，防止多个图和主题切换互相覆盖。
let queue: Promise<unknown> = Promise.resolve();
const cache = new Map<string, string>();
export function renderDiagram(source: string, dark: boolean): Promise<string> {
  const key = `${dark}\0${source}`;
  const saved = cache.get(key);
  if (saved) return Promise.resolve(saved);
  const job = queue.catch(() => {}).then(async () => {
    if (source.length > 50_000) throw new Error('图表内容过长，请查看源码');
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default',
      suppressErrorRendering: true, maxTextSize: 50_000, maxEdges: 500,
      fontFamily: 'system-ui, sans-serif', htmlLabels: false, themeCSS: '', themeVariables: {},
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels', 'themeCSS', 'themeVariables', 'fontFamily'] });
    const container = document.createElement('div');
    container.className = 'md-diagram-measure';
    document.body.appendChild(container);
    try {
      const { svg } = await mermaid.render(`md-diagram-${crypto.randomUUID()}`, source, container);
      const safe = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: ['foreignObject', 'a', 'image', 'script'], FORBID_ATTR: ['href', 'xlink:href'] });
      cache.set(key, safe);
      if (cache.size > 24) cache.delete(cache.keys().next().value!);
      return safe;
    } finally { container.remove(); }
  });
  queue = job;
  return job;
}
