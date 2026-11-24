import { useCallback, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, formatCost, formatTokens, type ChangeSummary, type FilePreviewResult, type TreeEntry } from './api.ts';
import { CopyButton, formatBytes } from './bits.tsx';
import { isMac } from './platform.ts';

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** 顶部会话栏右侧的「⋯」收纳菜单：把用量、改动记录、项目记忆、整理笔记、访达打开与群设置整合到一处，避免顶栏图标过密 */
export function SessionMenu({
  isGroup,
  tokens,
  costUsd,
  memoryOff,
  workspace,
  workspaceMissing,
  project,
  changesCount,
  canNote,
  onOpenChanges,
  onOpenProjectMemory,
  onOpenNote,
  onOpenFolder,
  onOpenGroupSettings,
}: {
  isGroup: boolean;
  tokens: number;
  costUsd: number;
  memoryOff?: boolean;
  workspace?: string | null;
  workspaceMissing?: boolean;
  project?: { root: string; path: string; items: number } | null;
  changesCount: number;
  canNote: boolean;
  onOpenChanges?: () => void;
  onOpenProjectMemory?: () => void;
  onOpenNote?: () => void;
  onOpenFolder?: () => void;
  onOpenGroupSettings?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="session-menu-wrap" ref={boxRef}>
      <button
        className={`chip-btn icon-only session-more-btn ${open ? 'on' : ''}`}
        title="更多会话操作与用量信息"
        aria-label="更多会话操作"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
          <circle cx="3.2" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.8" cy="8" r="1.25" />
        </svg>
        {changesCount > 0 && <span className="session-more-dot" />}
      </button>
      {open && (
        <div className="session-menu" role="menu">
          <div className="session-menu-stat">
            <span className="muted small">{isGroup ? '本话题' : '本会话'}用量</span>
            <span className="session-menu-stat-val">
              {formatTokens(tokens)} token · {formatCost(costUsd)}
            </span>
            {memoryOff && <span className="session-menu-pill">不带记忆</span>}
          </div>

          <div className="session-menu-sep" />

          {onOpenChanges && (
            <button role="menuitem" className="session-menu-item" onClick={() => { setOpen(false); onOpenChanges(); }}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
              <span>对话改动记录</span>
              <span className="spacer" />
              <span className="muted small">{changesCount} 个文件</span>
            </button>
          )}

          {!isGroup && onOpenNote && (
            <button role="menuitem" className="session-menu-item" disabled={!canNote} onClick={() => { setOpen(false); onOpenNote(); }}>
              <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 2.75h7.5L16 6.25v11H5Z" /><path d="M12.5 2.75v3.5H16M7.75 10h5.5M7.75 13h3.5" /></svg>
              <span>整理成笔记</span>
            </button>
          )}

          {project && onOpenProjectMemory && (
            <button role="menuitem" className="session-menu-item" onClick={() => { setOpen(false); onOpenProjectMemory(); }}>
              <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 3.5h8.5A1.5 1.5 0 0 1 15 5v11.5H6.5A1.5 1.5 0 0 1 5 15Z" /><path d="M5 15a1.5 1.5 0 0 1 1.5-1.5H15M8 7h4" /></svg>
              <span>项目记忆</span>
              <span className="spacer" />
              <span className="muted small">{project.items ? `${project.items} 条` : '暂无'}</span>
            </button>
          )}

          {workspace && !workspaceMissing && onOpenFolder && (
            <button role="menuitem" className="session-menu-item" onClick={() => { setOpen(false); onOpenFolder(); }}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.6h5.95a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /></svg>
              <span>在{isMac ? '访达' : '资源管理器'}中打开</span>
            </button>
          )}

          {isGroup && onOpenGroupSettings && (
            <button role="menuitem" className="session-menu-item" onClick={() => { setOpen(false); onOpenGroupSettings(); }}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6" strokeLinecap="round" /></svg>
              <span>群设置与公告</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 右侧工作区文件浏览与直接预览面板（支持目录树、模糊搜索、代码行号高亮、Markdown 渲染、图片与 PDF/Word/Excel 预览） */
export function FileDrawer({
  sessionId,
  workspace,
  changes,
  activePath,
  onSelectPath,
  onAttachRef,
  onViewDiff,
  onClose,
}: {
  sessionId: string;
  workspace?: string | null;
  changes: ChangeSummary[];
  /** 当前要直接预览的文件路径（可带 :start-end / #Lstart-Lend）；null 表示展示目录浏览视图 */
  activePath: string | null;
  onSelectPath: (path: string | null) => void;
  onAttachRef?: (absPath: string) => void;
  onViewDiff?: (changeId: number) => void;
  onClose: () => void;
}) {
  const [browseTab, setBrowseTab] = useState<'tree' | 'changes'>('tree');
  const [query, setQuery] = useState('');
  const [searchHits, setSearchHits] = useState<string[] | null>(null);
  const [treeMap, setTreeMap] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));
  const [loadingTree, setLoadingTree] = useState(false);

  const [preview, setPreview] = useState<FilePreviewResult | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const [mdRendered, setMdRendered] = useState(true);
  const codeBoxRef = useRef<HTMLDivElement>(null);

  const loadDir = useCallback(async (dir: string) => {
    if (!workspace) return;
    if (dir === '') setLoadingTree(true);
    try {
      const r = await api.workspaceTree(sessionId, dir);
      setTreeMap((m) => ({ ...m, [dir]: r.entries }));
    } catch {
      setTreeMap((m) => ({ ...m, [dir]: [] }));
    } finally {
      if (dir === '') setLoadingTree(false);
    }
  }, [sessionId, workspace]);

  useEffect(() => {
    if (workspace) void loadDir('');
  }, [workspace, loadDir]);

  useEffect(() => {
    if (!workspace || !query.trim()) {
      setSearchHits(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void api.workspaceFiles(sessionId, query.trim(), 40)
        .then((r) => { if (!cancelled) setSearchHits(r.files); })
        .catch(() => { if (!cancelled) setSearchHits([]); });
    }, 90);
    return () => { cancelled = true; clearTimeout(t); };
  }, [sessionId, workspace, query]);

  useEffect(() => {
    if (!activePath) {
      setPreview(null);
      setFileErr(null);
      return;
    }
    let cancelled = false;
    setLoadingFile(true);
    setFileErr(null);
    setMdRendered(true);
    void api.workspaceFilePreview(sessionId, activePath)
      .then((res) => { if (!cancelled) setPreview(res); })
      .catch((e: Error) => { if (!cancelled) { setPreview(null); setFileErr(e.message); } })
      .finally(() => { if (!cancelled) setLoadingFile(false); });
    return () => { cancelled = true; };
  }, [sessionId, activePath]);

  // 文本文件若带行号高亮区间，自动滚动定位到起始行
  useEffect(() => {
    if (preview?.kind !== 'text' || !preview.highlightStart) return;
    requestAnimationFrame(() => {
      const el = codeBoxRef.current?.querySelector(`[data-line="${preview.highlightStart}"]`);
      el?.scrollIntoView({ block: 'center' });
    });
  }, [preview]);

  const toggleDir = (dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else {
        next.add(dirPath);
        if (!treeMap[dirPath]) void loadDir(dirPath);
      }
      return next;
    });
  };

  const renderTree = (dirPath: string, depth: number) => {
    const list = treeMap[dirPath] ?? [];
    return list.map((entry) => {
      const isOpen = entry.isDir && expanded.has(entry.path);
      return (
        <div key={entry.path}>
          <button
            className={`ft-row ${entry.isDir ? 'dir' : 'file'}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            title={entry.path}
            onClick={() => (entry.isDir ? toggleDir(entry.path) : onSelectPath(entry.path))}
          >
            {entry.isDir ? (
              <svg className={`ft-caret ${isOpen ? 'open' : ''}`} width="9" height="9" viewBox="0 0 10 10" aria-hidden>
                <path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : (
              <span className="ft-caret-gap" />
            )}
            {entry.isDir ? (
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.6h5.95a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /></svg>
            ) : (
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
            )}
            <span className="ft-name">{entry.name}</span>
            {!entry.isDir && <span className="ft-size muted">{formatBytes(entry.size)}</span>}
          </button>
          {isOpen && renderTree(entry.path, depth + 1)}
        </div>
      );
    });
  };

  const liveChanges = changes.filter((c) => !c.reverted);
  const matchedChange = preview ? [...liveChanges].reverse().find((c) => c.path === preview.path) : undefined;
  const isMarkdown = preview?.kind === 'text' && (preview.ext === '.md' || preview.ext === '.mdx');

  return (
    <aside className="file-drawer" aria-label="文件浏览与预览">
      {activePath ? (
        <>
          <div className="fd-head">
            {workspace && (
              <button className="fd-icon-btn" title="返回文件列表" onClick={() => onSelectPath(null)}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3.5 5.5 8 10 12.5" /></svg>
              </button>
            )}
            <div className="fd-title-wrap" title={preview?.path ?? activePath}>
              <span className="fd-title">{baseName(preview?.path ?? activePath)}</span>
              <span className="fd-sub muted small">
                {preview?.path ?? activePath}
                {preview && ` · ${formatBytes(preview.size)}`}
                {preview && (preview.kind === 'text' || preview.kind === 'document') && ` · ${preview.totalLines} 行`}
              </span>
            </div>
            <button className="fd-icon-btn" title="关闭预览" onClick={onClose}>
              <svg width="13" height="13" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </div>

          {preview && (
            <div className="fd-toolbar">
              {isMarkdown && (
                <div className="fd-seg">
                  <button className={mdRendered ? 'on' : ''} onClick={() => setMdRendered(true)}>渲染</button>
                  <button className={!mdRendered ? 'on' : ''} onClick={() => setMdRendered(false)}>源码</button>
                </div>
              )}
              {onAttachRef && (
                <button className="fd-act-btn" title="添加到输入框引用，方便让 Kaze 阅读或修改" onClick={() => onAttachRef(preview.abs)}>
                  @ 引用
                </button>
              )}
              {(preview.kind === 'text' || preview.kind === 'document') && (
                <CopyButton text={preview.content} label="复制" className="fd-copy-btn" />
              )}
              {matchedChange && onViewDiff && (
                <button className="fd-act-btn" onClick={() => onViewDiff(matchedChange.id)}>Diff</button>
              )}
              <span className="spacer" />
              <button className="fd-act-btn muted" title={`在${isMac ? '访达' : '文件夹'}中定位`} onClick={() => void window.kaze.showFile(preview.abs)}>
                {isMac ? '访达' : '文件夹'}
              </button>
            </div>
          )}

          <div className="fd-body" ref={codeBoxRef}>
            {loadingFile ? (
              <div className="fd-empty muted small">正在加载文件预览…</div>
            ) : fileErr ? (
              <div className="fd-empty error">{fileErr}</div>
            ) : !preview ? null : preview.kind === 'image' ? (
              <div className="fd-img-wrap">
                <img src={preview.dataUrl} alt={preview.path} className="fd-img" />
                <div className="muted small">{preview.mimeType} · {formatBytes(preview.size)}</div>
              </div>
            ) : preview.kind === 'binary' ? (
              <div className="fd-empty">
                <div style={{ fontWeight: 600, marginBottom: 6 }}>{baseName(preview.path)}</div>
                <div className="muted small" style={{ marginBottom: 12 }}>{preview.reason}（{formatBytes(preview.size)}）</div>
                <button className="btn-outline small" onClick={() => void window.kaze.showFile(preview.abs)}>
                  在{isMac ? '访达' : '资源管理器'}中查看
                </button>
              </div>
            ) : preview.kind === 'document' ? (
              <div className="fd-doc">
                <div className="fd-doc-badge">文档提取预览（{preview.ext.replace('.', '').toUpperCase()}）{preview.truncated ? ' · 仅显示前段' : ''}</div>
                <pre className="fd-doc-pre">{preview.content}</pre>
              </div>
            ) : isMarkdown && mdRendered ? (
              <div className="fd-md answer">
                <Markdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a> }}>
                  {preview.content}
                </Markdown>
                {preview.truncated && <div className="muted small" style={{ marginTop: 12 }}>（文件较长，已截断显示前段内容）</div>}
              </div>
            ) : (
              <div className="fd-code">
                {preview.content.split('\n').map((line, i) => {
                  const num = i + 1;
                  const hi = !!(preview.highlightStart && num >= preview.highlightStart && num <= (preview.highlightEnd ?? preview.highlightStart));
                  return (
                    <div key={num} data-line={num} className={`fd-line ${hi ? 'hi' : ''}`}>
                      <span className="fd-ln">{num}</span>
                      <span className="fd-lc">{line || ' '}</span>
                    </div>
                  );
                })}
                {preview.truncated && <div className="fd-trunc muted small">… 文件较长，已展示前 {preview.content.split('\n').length} 行（共 {preview.totalLines} 行）</div>}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="fd-head">
            <div className="fd-seg">
              <button className={browseTab === 'tree' ? 'on' : ''} onClick={() => setBrowseTab('tree')}>文件</button>
              {changes.length > 0 && (
                <button className={browseTab === 'changes' ? 'on' : ''} onClick={() => setBrowseTab('changes')}>
                  改动 ({liveChanges.length})
                </button>
              )}
            </div>
            <span className="spacer" />
            {workspace && (
              <>
                <button className="fd-icon-btn" title="刷新目录" onClick={() => { setTreeMap({}); setExpanded(new Set([''])); void loadDir(''); }}>
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.7h-2.7" /></svg>
                </button>
                <button className="fd-icon-btn" title={`在${isMac ? '访达' : '资源管理器'}中打开`} onClick={() => void window.kaze.openFolder(workspace)}>
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3M9.5 2.5h4v4M13.5 2.5 7.5 8.5" /></svg>
                </button>
              </>
            )}
            <button className="fd-icon-btn" title="关闭文件栏" onClick={onClose}>
              <svg width="13" height="13" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          </div>

          {browseTab === 'tree' ? (
            <>
              <div className="fd-search">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
                <input
                  value={query}
                  placeholder="搜索工作区文件…"
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button className="fd-clear" aria-label="清空搜索" onClick={() => setQuery('')}>×</button>
                )}
              </div>
              <div className="fd-body fd-tree">
                {searchHits !== null ? (
                  searchHits.length ? (
                    searchHits.map((f) => {
                      const parts = f.split('/');
                      const name = parts.pop()!;
                      const dir = parts.join('/');
                      return (
                        <button key={f} className="ft-row file" style={{ paddingLeft: 12 }} title={f} onClick={() => onSelectPath(f)}>
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
                          <span className="ft-name">{name}</span>
                          {dir && <span className="ft-dir muted small">{dir}/</span>}
                        </button>
                      );
                    })
                  ) : (
                    <div className="fd-empty muted small">没有找到匹配的文件</div>
                  )
                ) : loadingTree ? (
                  <div className="fd-empty muted small">正在加载目录…</div>
                ) : (treeMap['']?.length ?? 0) === 0 ? (
                  <div className="fd-empty muted small">文件夹是空的</div>
                ) : (
                  renderTree('', 0)
                )}
              </div>
            </>
          ) : (
            <div className="fd-body fd-changes">
              {changes.map((c) => (
                <div key={c.id} className={`fd-change-item ${c.reverted ? 'reverted' : ''}`}>
                  <button className="fd-change-name" title={c.path} onClick={() => !c.isDeleted && onSelectPath(c.path)}>
                    <span className="file-verb">{c.isDeleted ? '删' : c.isNew ? '新' : '改'}</span>
                    <span className="ft-name">{baseName(c.path)}</span>
                    <span className="file-stat"><span className="add">+{c.added}</span> <span className="del">−{c.removed}</span></span>
                  </button>
                  {onViewDiff && <button className="link small" onClick={() => onViewDiff(c.id)}>Diff</button>}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
