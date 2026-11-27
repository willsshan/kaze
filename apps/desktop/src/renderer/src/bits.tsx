import { useState } from 'react';

// 几处都用得到的小部件：复制按钮、改名输入框、引用文件的标签。

/** 文件大小给人看 */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} 字节`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

/** 写进剪贴板；navigator.clipboard 不可用时退回老办法 */
async function writeClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/** 一键复制，点完显示「已复制」一会儿 */
export function CopyButton({ text, label = '复制', className = '' }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className={`copy-btn ${done ? 'done' : ''} ${className}`}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        void writeClipboard(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m3.5 8.5 3 3 6-7" /></svg>
      ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><rect x="5.25" y="5.25" width="8" height="8.5" rx="1.6" /><path d="M10.75 5.25V3.6a1.35 1.35 0 0 0-1.35-1.35H4.1A1.35 1.35 0 0 0 2.75 3.6v6.3a1.35 1.35 0 0 0 1.35 1.35h1.15" /></svg>
      )}
      <span>{done ? '已复制' : label}</span>
    </button>
  );
}

/** 原地改名：回车或点别处保存，Esc 取消。onDone(null) 表示取消 */
export function RenameInput({ value, className = '', onDone }: { value: string; className?: string; onDone: (title: string | null) => void }) {
  const [text, setText] = useState(value);
  const [finished, setFinished] = useState(false);
  const finish = (title: string | null) => {
    if (finished) return;
    setFinished(true);
    const t = title?.trim();
    onDone(t && t !== value ? t : null);
  };
  return (
    <input
      className={`rename-input ${className}`}
      value={text}
      autoFocus
      maxLength={60}
      aria-label="对话名字"
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(text)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); finish(text); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      }}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

export type ResourceRef = { kind: 'db' | 'server'; name: string };

/**
 * 输入框「+」引用的文件跟在消息末尾，格式和 Core 的 splitRefs 一致：
 *   用户的话\n\n引用的文件：\n- /路径/一\n- /路径/二
 */
export function splitRefs(text: string): { text: string; refs: string[] } {
  const m = /(?:^|\n\n)引用的文件：\n((?:- [^\n]+(?:\n|$))+)\s*$/.exec(text);
  if (!m) return { text, refs: [] };
  return { text: text.slice(0, m.index).trimEnd(), refs: m[1].split('\n').filter(Boolean).map((l) => l.slice(2).trim()) };
}

export function withRefs(text: string, refs: string[]): string {
  if (!refs.length) return text;
  return `${text}${text ? '\n\n' : ''}引用的文件：\n${refs.map((p) => `- ${p}`).join('\n')}`;
}

/** 拆出消息末尾用户通过 @ 或资源按钮选中的数据库 / 服务器，格式和 Core 的 splitResources 一致 */
export function splitResources(text: string): { text: string; resources: ResourceRef[] } {
  const m = /(?:^|\n\n)指定的资源：\n((?:- (?:数据库|服务器)：[^\n]+(?:\n|$))+)\s*$/.exec(text);
  if (!m) return { text, resources: [] };
  const resources: ResourceRef[] = [];
  for (const line of m[1].split('\n').filter(Boolean)) {
    if (line.startsWith('- 数据库：')) resources.push({ kind: 'db', name: line.slice(6).trim() });
    else if (line.startsWith('- 服务器：')) resources.push({ kind: 'server', name: line.slice(6).trim() });
  }
  return { text: text.slice(0, m.index).trimEnd(), resources };
}

export function withResources(text: string, resources: ResourceRef[]): string {
  if (!resources.length) return text;
  const lines = resources.map((r) => `- ${r.kind === 'db' ? '数据库' : '服务器'}：${r.name}`);
  return `${text}${text ? '\n\n' : ''}指定的资源：\n${lines.join('\n')}`;
}

/** 同时拆出消息末尾的「指定的资源」和「引用的文件」（顺序固定：指定的资源在前，引用的文件在后） */
export function splitAttachments(text: string): { text: string; refs: string[]; resources: ResourceRef[] } {
  const r1 = splitRefs(text);
  const r2 = splitResources(r1.text);
  return { text: r2.text, refs: r1.refs, resources: r2.resources };
}

export function withAttachments(text: string, refs: string[], resources: ResourceRef[] = []): string {
  return withRefs(withResources(text, resources), refs);
}

/** 输入框里没发出去的草稿：每个对话一份，切到别的对话、别的页面或关掉 Kaze 再回来都还在 */
export type Draft = { text: string; refs: string[]; resources?: ResourceRef[] };
const draftKey = (sessionId: string) => `kaze.draft.${sessionId}`;

export function loadDraft(sessionId: string): Draft {
  try {
    const d = JSON.parse(localStorage.getItem(draftKey(sessionId)) ?? 'null') as Partial<Draft> | null;
    const resources = Array.isArray(d?.resources)
      ? d.resources.filter((x): x is ResourceRef => !!x && (x.kind === 'db' || x.kind === 'server') && typeof x.name === 'string' && !!x.name.trim())
      : [];
    return { text: typeof d?.text === 'string' ? d.text : '', refs: Array.isArray(d?.refs) ? d.refs.filter((p) => typeof p === 'string') : [], resources };
  } catch {
    return { text: '', refs: [], resources: [] };
  }
}

export function saveDraft(sessionId: string, d: Draft): void {
  try {
    if (d.text.trim() || d.refs.length || d.resources?.length) localStorage.setItem(draftKey(sessionId), JSON.stringify(d));
    else localStorage.removeItem(draftKey(sessionId));
  } catch { /* 记不住也没关系 */ }
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** 选中的数据库 / 服务器芯片；支持传入 envLookup 显示「生产 / 测试」色标 */
export function ResourceChips({ resources, onRemove, envOf }: {
  resources: ResourceRef[];
  onRemove?: (r: ResourceRef) => void;
  envOf?: (r: ResourceRef) => 'prod' | 'test' | undefined;
}) {
  if (!resources.length) return null;
  return (
    <div className="ref-chips res-chips">
      {resources.map((r) => {
        const key = `${r.kind}:${r.name}`;
        const env = envOf?.(r);
        const kindLabel = r.kind === 'db' ? '数据库' : '服务器';
        return (
          <span key={key} className={`ref-chip res-chip res-${r.kind}`} title={`${kindLabel}「${r.name}」`}>
            {r.kind === 'db' ? (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
                <path d="M2.5 3.5v9c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2v-9" />
                <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="2" y="2.25" width="12" height="4.5" rx="1.2" />
                <rect x="2" y="9.25" width="12" height="4.5" rx="1.2" />
                <circle cx="4.5" cy="4.5" r=".75" fill="currentColor" stroke="none" />
                <circle cx="4.5" cy="11.5" r=".75" fill="currentColor" stroke="none" />
              </svg>
            )}
            <span className="res-kind">{kindLabel}</span>
            <span className="ref-name">{r.name}</span>
            {env && <span className={`res-env ${env}`}>{env === 'prod' ? '生产' : '测试'}</span>}
            {onRemove && (
              <button className="ref-x" title={`取消选中${kindLabel}「${r.name}」`} aria-label={`取消选中 ${r.name}`} onClick={(e) => { e.stopPropagation(); onRemove(r); }}>
                <svg width="9" height="9" viewBox="0 0 12 12" aria-hidden><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
              </button>
            )}
          </span>
        );
      })}
    </div>
  );
}

/** 引用的文件：显示文件名，鼠标停上去看完整路径；给了 onOpen 可点击直接预览，给了 onRemove 就能删掉 */
export function RefChips({ refs, onRemove, onOpen }: { refs: string[]; onRemove?: (path: string) => void; onOpen?: (path: string) => void }) {
  if (!refs.length) return null;
  return (
    <div className="ref-chips">
      {refs.map((p) => (
        <span key={p} className={`ref-chip ${onOpen ? 'clickable' : ''}`} title={onOpen ? `${p}\n点一下直接预览` : p}>
          {onOpen ? (
            <button type="button" className="ref-open" onClick={() => onOpen(p)}>
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
              <span className="ref-name">{baseName(p)}</span>
            </button>
          ) : (
            <>
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
              <span className="ref-name">{baseName(p)}</span>
            </>
          )}
          {onRemove && (
            <button className="ref-x" title="不引用这个文件" aria-label={`不引用 ${baseName(p)}`} onClick={(e) => { e.stopPropagation(); onRemove(p); }}>
              <svg width="9" height="9" viewBox="0 0 12 12" aria-hidden><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

/** 发过的话（所有对话），输入框里按 ↑ 翻出来用；只留最近 100 条，存在这台电脑上 */
const SENT_KEY = 'kaze.sent';
export function loadSent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(SENT_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
export function rememberSent(text: string): void {
  try {
    localStorage.setItem(SENT_KEY, JSON.stringify([text, ...loadSent().filter((t) => t !== text)].slice(0, 100)));
  } catch { /* 记不住也没关系 */ }
}
