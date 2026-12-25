import { Children, createContext, isValidElement, memo, useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { useDialogFocus } from './interaction.ts';
import type { OfficeFile } from '@kaze/core';
import { resolveDocument, type DocumentIndex } from './document-previews.ts';
import { localMarkdownPath, remarkDocumentLinks, remarkPresentation, safeMarkdownUrl, scopeDiagram, tableTsv } from './markdown-utils.ts';
import 'katex/dist/katex.min.css';
import './markdown.css';

type Context = { streaming: boolean; onOpenFile?: (path: string) => void };
const MarkdownContext = createContext<Context>({ streaming: false });
export const DocumentScope = createContext<{
  documents?: DocumentIndex;
  onPreviewFile?: (path: string) => void;
  onPreviewOffice?: (file: OfficeFile) => void;
}>({});
const plugins = [remarkGfm, remarkMath, remarkPresentation];
const previewPlugins = [...plugins, remarkDocumentLinks];
const rehypePlugins: ComponentProps<typeof Markdown>['rehypePlugins'] = [[rehypeKatex, { strict: false, throwOnError: false, trust: false, maxExpand: 1000 }]];

/** 最多每 80ms 更新一次 Markdown，结束时立即呈现最后的内容。 */
function useStreamText(text: string, streaming: boolean) {
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  latest.current = text;
  useEffect(() => {
    if (!streaming) { setShown(text); return; }
    const timer = setInterval(() => setShown(latest.current), 80);
    return () => clearInterval(timer);
  }, [streaming]);
  return streaming ? shown : text;
}

export const ChatMarkdown = memo(function ChatMarkdown({ children, streaming = false, onOpenFile }: {
  children: string; streaming?: boolean; onOpenFile?: (path: string) => void;
}) {
  const text = useStreamText(children, streaming);
  const context = useMemo(() => ({ streaming, onOpenFile }), [streaming, onOpenFile]);
  return <MarkdownContext.Provider value={context}><div className="md-content">
    <Markdown remarkPlugins={onOpenFile ? previewPlugins : plugins} rehypePlugins={rehypePlugins} components={components}
      urlTransform={(url, key) => safeMarkdownUrl(url, key === 'src')}>{text}</Markdown>
  </div></MarkdownContext.Provider>;
});

function MarkdownCopy({ value, label = '复制' }: { value: string | (() => string); label?: string }) {
  const [status, setStatus] = useState<'idle' | 'done' | 'error'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = async () => {
    const text = typeof value === 'function' ? value() : value;
    const previous = document.activeElement as HTMLElement | null;
    try {
      try { await navigator.clipboard.writeText(text); }
      catch {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.className = 'md-copy-buffer';
        document.body.appendChild(textarea);
        try { textarea.select(); if (!document.execCommand('copy')) throw new Error('copy failed'); }
        finally { textarea.remove(); previous?.focus({ preventScroll: true }); }
      }
      setStatus('done');
    } catch { setStatus('error'); }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus('idle'), 1800);
  };
  return <button type="button" className={`md-action ${status}`} onClick={() => void copy()} aria-label={label}>
    <span role="status">{status === 'done' ? '已复制' : status === 'error' ? '复制失败，重试' : label}</span>
  </button>;
}

function MarkdownModal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    const app = document.querySelector<HTMLElement>('.app, .quick-wrap');
    const inert = app?.inert ?? false;
    if (app) app.inert = true;
    return () => { if (app) app.inert = inert; };
  }, []);
  // 清理时先恢复背景的 inert，再把焦点还给入口按钮。
  useDialogFocus(ref, onClose);
  return createPortal(<div className="md-modal-layer" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="md-modal" role="dialog" aria-modal="true" aria-labelledby={id} ref={ref}>
      <div className="md-modal-head"><strong id={id}>{title}</strong><button type="button" className="md-action" onClick={onClose} autoFocus>关闭 <kbd>Esc</kbd></button></div>
      <div className="md-modal-body">{children}</div>
    </div>
  </div>, document.body);
}

function CodePre({ children }: { children?: ReactNode }) {
  const child = Children.toArray(children)[0];
  if (!isValidElement<{ children?: ReactNode; className?: string; 'data-filename'?: string }>(child)) return <pre>{children}</pre>;
  const language = /language-([^\s]+)/.exec(child.props.className ?? '')?.[1] ?? 'text';
  const source = String(child.props.children ?? '').replace(/\n$/, '');
  return <CodeBlock source={source} language={language} filename={child.props['data-filename']} />;
}

const CodeBlock = memo(function CodeBlock({ source, language, filename }: { source: string; language: string; filename?: string }) {
  const { streaming } = useContext(MarkdownContext);
  const [wrap, setWrap] = useState(false);
  const [numbers, setNumbers] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [html, setHtml] = useState<{ source: string; html: string } | null>(null);
  const [viewSource, setViewSource] = useState(false);
  const diagram = language.toLowerCase() === 'mermaid';
  const lineCount = source.split('\n').length;
  useEffect(() => {
    if (diagram || language === 'text') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void import('./markdown-highlight.ts').then(({ highlightCode }) => {
        const highlighted = highlightCode(source, language);
        if (!cancelled) setHtml(highlighted === null ? null : { source, html: highlighted });
      }).catch(() => {});
    }, streaming ? 180 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [source, language, diagram, streaming]);
  const renderCode = (full = false) => <div className={`md-code-scroll ${wrap ? 'wrap' : ''} ${full ? 'expanded' : ''}`} tabIndex={0} role="region" aria-label={`${filename ?? language} 代码内容`}>
    {numbers && !wrap && <div className="md-line-numbers" aria-hidden="true">{Array.from({ length: lineCount }, (_, i) => <span key={i}>{i + 1}</span>)}</div>}
    <pre>{html?.source === source
      ? <code className="hljs" dangerouslySetInnerHTML={{ __html: html.html }} />
      : <code>{source || '\u00a0'}</code>}</pre>
  </div>;
  return <section className={`md-code-card ${diagram ? 'is-diagram' : ''}`} aria-label={diagram ? 'Mermaid 图表' : `${language} 代码块`}>
    <div className="md-code-head">
      <span className="md-window-dots" aria-hidden="true"><i /><i /><i /></span>
      <span className="md-code-language">{diagram ? 'Mermaid' : language}</span>
      {filename && <span className="md-code-filename" title={filename}>{filename}</span>}
      <div className="md-code-actions">
        {diagram ? <button type="button" className="md-action" aria-pressed={viewSource} onClick={() => setViewSource(!viewSource)}>{viewSource ? '图表' : '源码'}</button> : <>
          <button type="button" className="md-action" aria-pressed={wrap} onClick={() => { setWrap(!wrap); if (!wrap) setNumbers(false); }}>换行</button>
          <button type="button" className="md-action md-number-toggle" disabled={wrap} aria-pressed={numbers} title={wrap ? '关闭自动换行后可显示行号' : '显示行号'} onClick={() => setNumbers(!numbers)}>行号</button>
        </>}
        <MarkdownCopy value={source} label={diagram ? '复制源码' : '复制代码'} />
        <button type="button" className="md-action" onClick={() => setExpanded(true)}>放大</button>
      </div>
    </div>
    {diagram && !viewSource ? <Diagram source={source} streaming={streaming} /> : renderCode()}
    {lineCount > 18 && !diagram && <div className="md-code-foot">{lineCount} 行 · 可滚动查看完整代码</div>}
    {expanded && <MarkdownModal title={filename ?? (diagram ? 'Mermaid 图表' : `${language} 代码`)} onClose={() => setExpanded(false)}>
      <div className="md-expanded-tools">{(!diagram || viewSource) && <button type="button" className="md-action" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>自动换行</button>}<MarkdownCopy value={source} label={diagram ? '复制源码' : '复制代码'} /></div>
      {diagram && !viewSource ? <Diagram source={source} streaming={streaming} /> : renderCode(true)}
    </MarkdownModal>}
  </section>;
});

function Diagram({ source, streaming }: { source: string; streaming: boolean }) {
  const id = useId().replace(/[^a-z\d_-]/gi, '');
  const [dark, setDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const [result, setResult] = useState<{ key: string; svg?: string; error?: string } | null>(null);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setDark(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  const key = `${dark}\0${source}`;
  useEffect(() => {
    if (streaming) return;
    let cancelled = false;
    void import('./markdown-diagram.ts').then(async ({ renderDiagram }) => scopeDiagram(await renderDiagram(source, dark), id))
      .then((svg) => { if (!cancelled) setResult({ key, svg }); })
      .catch(() => { if (!cancelled) setResult({ key, error: '图表暂时无法绘制，可切换「源码」检查或复制内容。' }); });
    return () => { cancelled = true; };
  }, [key, source, dark, streaming, id]);
  if (streaming) return <div className="md-diagram-message" role="status">正在接收图表，完成后自动绘制…</div>;
  if (result?.key !== key) return <div className="md-diagram-message" role="status">正在绘制图表…</div>;
  if (result.error) return <div className="md-diagram-message"><span role="status">{result.error}</span><pre>{source}</pre></div>;
  return <div className="md-diagram" role="img" aria-label="Mermaid 图表" tabIndex={0} dangerouslySetInnerHTML={{ __html: result.svg! }} />;
}

function MarkdownTable({ children, ...props }: ComponentProps<'table'>) {
  const ref = useRef<HTMLTableElement>(null);
  return <div className="md-table-card"><div className="md-table-head"><span>表格</span><MarkdownCopy label="复制表格" value={() => ref.current ? tableTsv(ref.current) : ''} /></div>
    <div className="md-table-scroll" tabIndex={0} role="region" aria-label="表格内容，可横向滚动"><table {...props} ref={ref}>{children}</table></div>
  </div>;
}

function MarkdownImage({ src, alt, title }: ComponentProps<'img'>) {
  const { onOpenFile } = useContext(MarkdownContext);
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const remote = typeof src === 'string' && /^https?:\/\//i.test(src);
  const url = typeof src === 'string' ? src : '';
  const local = localMarkdownPath(url);
  useEffect(() => { setLoaded(false); setReady(false); setError(false); setExpanded(false); }, [url]);
  if (!url) return <span className="md-image-unavailable">{alt || '图片'} · 图片地址不可用{title && `（${title}）`}</span>;
  if (local) return <span className="md-image-placeholder"><span>{alt || '本地图片'}</span>{onOpenFile
    ? <button type="button" className="md-action" onClick={() => onOpenFile(local)}>预览图片</button>
    : <span className="muted small">请在主窗口中打开本地图片</span>}</span>;
  if (remote && !loaded) return <span className="md-image-placeholder"><span>{alt || '外部图片'}</span><button className="md-action" type="button" onClick={() => setLoaded(true)}>加载图片</button></span>;
  if (error) return <span className="md-image-placeholder"><span>{alt || '图片'} · 加载失败</span><button type="button" className="md-action" onClick={() => { setError(false); setReady(false); setLoaded(true); }}>重试</button></span>;
  return <span className="md-image">{!ready && <span className="md-image-loading" role="status">正在加载图片…</span>}<button type="button" disabled={!ready} title="点击放大图片" onClick={() => setExpanded(true)}><img src={url} alt={alt ?? ''} title={title} loading="lazy" referrerPolicy="no-referrer" onLoad={() => setReady(true)} onError={() => setError(true)} /></button>
    {alt && <span className="md-image-caption">{alt}</span>}
    {expanded && <MarkdownModal title={alt || '图片预览'} onClose={() => setExpanded(false)}><img className="md-full-image" src={url} alt={alt ?? ''} referrerPolicy="no-referrer" /></MarkdownModal>}
  </span>;
}

function DocumentName({ name, directory, children }: { name: string; directory?: string; children: ReactNode }) {
  const { onOpenFile, streaming } = useContext(MarkdownContext);
  const { documents, onPreviewFile, onPreviewOffice } = useContext(DocumentScope);
  const target = resolveDocument(documents, name, directory);
  if (streaming || !target) return children;
  const openFile = onPreviewFile ?? onOpenFile;
  const open = typeof target === 'string'
    ? openFile && (() => openFile(target))
    : onPreviewOffice && (() => onPreviewOffice(target));
  if (!open) return children;
  return <button type="button" className="md-file-link" title={'预览 ' + (typeof target === 'string' ? target : target.filename)}
    onClick={open}>{children}<span className="md-preview-label">预览</span></button>;
}

function MarkdownLink({ href, children, title, ...props }: ComponentProps<'a'>) {
  const { onOpenFile } = useContext(MarkdownContext);
  const path = href ? localMarkdownPath(href) : null;
  if (path && onOpenFile) return <button type="button" className="md-file-link" title={`预览 ${path}`} onClick={() => onOpenFile(path)}>{children}</button>;
  if (!href || path) return <span title={title}>{children}</span>;
  return <a {...props} href={href} title={title ?? href} target={href.startsWith('#') ? undefined : '_blank'} rel="noreferrer noopener">{children}</a>;
}

// 自定义组件定义在模块级，流式更新时保留代码块的换行、行号与弹窗状态。
const components: Components = {
  pre: CodePre,
  table: ({ node: _node, ...props }) => <MarkdownTable {...props} />,
  img: ({ node: _node, ...props }) => <MarkdownImage {...props} />,
  a: ({ node, ...props }) => {
    const name = node?.properties['data-document-name'];
    const dir = node?.properties['data-document-directory'];
    return typeof name === 'string'
      ? <DocumentName name={name} directory={typeof dir === 'string' ? dir : undefined}>{props.children}</DocumentName>
      : <MarkdownLink {...props} />;
  },
};
