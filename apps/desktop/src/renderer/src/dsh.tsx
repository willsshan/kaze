// 一键导入 DeepSeek Harness (dsh) 会话的弹窗：自动扫描 ~/.dsh/sessions，支持一键导入全部新会话或勾选导入。
import { useCallback, useEffect, useState } from 'react';
import { api, type DshImportResult, type DshScanResult } from './api.ts';
import { folderName } from './workspace.tsx';

function shortTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleString('zh-CN', {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function shortHome(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, '~').replace(/^[A-Z]:\\Users\\[^\\]+/i, '~');
}

export function DshImportDialog({ agentId, agentName, onImported, onOpenSession, onClose }: {
  agentId: string;
  agentName: string;
  onImported: () => Promise<void>;
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
}) {
  const [root, setRoot] = useState<string>('');
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [bindWorkspace, setBindWorkspace] = useState(true);
  const [scan, setScan] = useState<DshScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DshImportResult | null>(null);

  const runScan = useCallback(async (targetRoot: string, sub: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const r = await api.scanDsh({ root: targetRoot || undefined, includeSubagents: sub });
      setScan(r);
      setSelected(new Set(r.sessions.filter((s) => !s.importedSessionId).map((s) => s.dshId)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runScan(root, includeSubagents);
  }, [root, includeSubagents, runScan]);

  const pickDir = async () => {
    const picked = await window.kaze.pickFolder('选择 DSH 会话目录（如 ~/.dsh 或 ~/.dsh/sessions）');
    if (picked) {
      setResult(null);
      setRoot(picked);
    }
  };

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const unimported = scan?.sessions.filter((s) => !s.importedSessionId) ?? [];
  const allNewSelected = unimported.length > 0 && unimported.every((s) => selected.has(s.dshId));
  const toggleAllNew = () => {
    if (allNewSelected) setSelected(new Set());
    else setSelected(new Set(unimported.map((s) => s.dshId)));
  };

  const doImport = async (onlySelected: boolean) => {
    if (!scan) return;
    const ids = onlySelected ? [...selected] : undefined;
    if (onlySelected && !ids?.length) return;
    setImporting(true);
    setError(null);
    try {
      const r = await api.importDsh({
        root: root || undefined,
        ids,
        agent: agentId,
        bindWorkspace,
        includeSubagents,
      });
      setResult(r);
      await onImported();
      await runScan(root, includeSubagents);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !importing) onClose(); }}>
      <div className="dialog dsh-dialog" role="dialog" aria-modal="true" aria-label="导入 DSH 会话">
        <div className="dialog-head">
          <div className="dialog-icon tool">
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 3.5v9M6.5 9.5 10 13l3.5-3.5" />
              <path d="M3.5 13v2a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5v-2" />
            </svg>
          </div>
          <div>
            <div className="dialog-title">一键导入 DSH 会话</div>
            <div className="muted small">从 DeepSeek Harness（<code>~/.dsh/sessions</code>）导入历史对话到「{agentName}」，支持 `.jsonl` 与 `.jsonl.zstd`</div>
          </div>
        </div>

        <div className="dsh-bar">
          <div className="dsh-path" title={scan?.root ?? root}>
            <span className="muted small">目录：</span>
            <code>{shortHome(scan?.root ?? (root || '~/.dsh/sessions'))}</code>
          </div>
          <div className="choices">
            <button className="btn-outline" disabled={loading || importing} onClick={() => void pickDir()}>换目录…</button>
            {root && <button className="btn-outline" disabled={loading || importing} onClick={() => setRoot('')}>默认位置</button>}
            <button className="btn-outline" disabled={loading || importing} onClick={() => void runScan(root, includeSubagents)}>刷新</button>
          </div>
        </div>

        <div className="dsh-opts">
          <label className="check">
            <input type="checkbox" checked={bindWorkspace} onChange={(e) => setBindWorkspace(e.target.checked)} />
            保留原项目文件夹绑定（目录仍在本机时）
          </label>
          <label className="check">
            <input type="checkbox" checked={includeSubagents} onChange={(e) => setIncludeSubagents(e.target.checked)} />
            包含子 Agent 会话{scan && scan.subagentSkipped > 0 ? `（已隐藏 ${scan.subagentSkipped} 条）` : ''}
          </label>
        </div>

        {error && <div className="error">{error}</div>}

        {result && (
          <div className="dsh-result">
            <span>
              已导入 <b>{result.imported.length}</b> 个会话
              {result.skipped > 0 ? `，跳过 ${result.skipped} 个已导入` : ''}
              {result.failed.length > 0 ? `，失败 ${result.failed.length} 个` : ''}。导入后支持 ⌘K 全局搜索和直接继续对话。
            </span>
            {result.imported.length > 0 && (
              <button className="link" onClick={() => { onOpenSession(result.imported[result.imported.length - 1].sessionId); onClose(); }}>
                打开最新导入的会话 →
              </button>
            )}
          </div>
        )}

        <div className="dsh-list">
          {loading ? (
            <div className="dsh-empty muted">正在扫描 DSH 会话…</div>
          ) : !scan?.exists ? (
            <div className="dsh-empty">
              <div>没有找到 DSH 会话目录</div>
              <div className="muted small" style={{ marginTop: 4 }}>默认查找 <code>{shortHome(scan?.defaultRoot ?? '~/.dsh/sessions')}</code>（或环境变量 <code>$DSH_HOME</code>），也可以点上方「换目录…」手动选择。</div>
            </div>
          ) : !scan.sessions.length ? (
            <div className="dsh-empty muted">这个目录里没有找到可导入的 DSH 会话记录。</div>
          ) : (
            <>
              <div className="dsh-list-head">
                <label className="check">
                  <input type="checkbox" disabled={!unimported.length} checked={allNewSelected} onChange={toggleAllNew} />
                  共 {scan.total} 个会话（{scan.newCount} 个未导入）
                </label>
                {selected.size > 0 && <span className="muted small">已选 {selected.size} 个</span>}
              </div>
              {scan.sessions.map((s) => {
                const done = !!s.importedSessionId;
                return (
                  <div key={s.dshId} className={`dsh-item ${done ? 'done' : ''}`}>
                    <input
                      type="checkbox"
                      disabled={done || importing}
                      checked={!done && selected.has(s.dshId)}
                      onChange={() => toggle(s.dshId)}
                    />
                    <div className="dsh-item-body">
                      <div className="dsh-item-top">
                        <span className="dsh-item-title">{s.title}</span>
                        {s.isSubagent && <span className="dsh-tag">子会话</span>}
                        {s.cwd && (
                          <span className="dsh-tag" title={s.cwdExists ? s.cwd : `${s.cwd}（目录已不存在，将导入为普通对话）`}>
                            {folderName(s.cwd)}{!s.cwdExists ? ' · 不存在' : ''}
                          </span>
                        )}
                        <span className="spacer" />
                        <span className="muted small">{s.turns} 轮 · {shortTime(s.updatedAt)}</span>
                      </div>
                      {s.preview && <div className="dsh-item-preview muted small">{s.preview}</div>}
                    </div>
                    {done && (
                      <button className="link" onClick={() => { onOpenSession(s.importedSessionId!); onClose(); }}>已导入 · 打开</button>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>

        <div className="dialog-foot">
          <span className="muted small">不会改动或删除 DSH 原始文件；已导入的会话会自动去重</span>
          <div className="dialog-actions">
            <button className="btn-outline" disabled={importing} onClick={onClose}>关闭</button>
            {selected.size > 0 && selected.size < unimported.length && (
              <button className="btn-outline" disabled={importing} onClick={() => void doImport(true)}>
                {importing ? '导入中…' : `导入选中的 ${selected.size} 个`}
              </button>
            )}
            <button
              className="btn-primary"
              disabled={importing || loading || !unimported.length}
              onClick={() => void doImport(false)}
            >
              {importing ? '正在导入…' : unimported.length ? `一键导入全部新会话（${unimported.length}）` : '已全部导入'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
