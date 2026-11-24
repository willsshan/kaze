// 现代代码审查级 Diff 视图（借鉴 GitHub PR Files / VS Code / Cursor / T3 Code）：
// - 标准解析多文件 git diff 与单文件统一补丁（隐藏 --- / +++ / index 等原始噪音头）
// - 独立可折叠文件卡片 + 路径拆色 + GitHub 风格 5 格增删比例条 + 一键复制路径
// - 双列行号槽（旧行号 | 新行号）+ 保留函数/区块上下文的 Hunk 标题栏
// - 行内词级差异高亮（修改行精准标出变动的词/标识符）
// - 支持「单栏（Unified）」与「双栏对比（Split）」切换及自动换行切换
import { useMemo, useState } from 'react';

export type DiffLineKind = 'context' | 'add' | 'del';
export type WordSpan = { text: string; changed?: boolean };

export type DiffLine = {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
  spans?: WordSpan[];
};

export type DiffHunk = {
  header: string;
  range: string;
  context: string;
  lines: DiffLine[];
};

export type DiffFileStatus = 'M' | 'A' | 'D' | 'R';

export type DiffFile = {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  binary: boolean;
  added: number;
  removed: number;
  hunks: DiffHunk[];
};

type SplitRow = {
  left: DiffLine | null;
  right: DiffLine | null;
};

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;
const GIT_DIFF_RE = /^diff --git a\/(.+?) b\/(.+)$/;

/** 轻量级词级 LCS：为成对修改行标出具体发生增删的片段（超长行自动跳过避免卡顿） */
function computeWordDiff(oldStr: string, newStr: string): { oldSpans: WordSpan[]; newSpans: WordSpan[] } | null {
  if (oldStr === newStr) return null;
  if (oldStr.length > 600 || newStr.length > 600) return null;
  const tokenize = (s: string) => s.match(/[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]/g) ?? [];
  const a = tokenize(oldStr);
  const b = tokenize(newStr);
  if (a.length === 0 || b.length === 0 || a.length * b.length > 24_000) return null;

  // 先剥离共同前后缀，大幅缩小 DP 矩阵
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const m = midA.length;
  const n = midB.length;

  const dp = new Uint16Array((m + 1) * (n + 1));
  const cols = n + 1;
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * cols + j] = midA[i] === midB[j]
        ? dp[(i + 1) * cols + (j + 1)] + 1
        : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
    }
  }

  const oldSpans: WordSpan[] = [];
  const newSpans: WordSpan[] = [];
  const push = (arr: WordSpan[], text: string, changed: boolean) => {
    if (!text) return;
    const prev = arr.at(-1);
    if (prev && !!prev.changed === changed) prev.text += text;
    else arr.push(changed ? { text, changed: true } : { text });
  };

  if (start > 0) {
    const prefix = a.slice(0, start).join('');
    push(oldSpans, prefix, false);
    push(newSpans, prefix, false);
  }

  let i = 0;
  let j = 0;
  let commonTokens = start + (a.length - endA);
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      push(oldSpans, midA[i], false);
      push(newSpans, midB[j], false);
      commonTokens++;
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      push(oldSpans, midA[i], true);
      i++;
    } else {
      push(newSpans, midB[j], true);
      j++;
    }
  }
  while (i < m) push(oldSpans, midA[i++], true);
  while (j < n) push(newSpans, midB[j++], true);

  if (endA < a.length) {
    const suffix = a.slice(endA).join('');
    push(oldSpans, suffix, false);
    push(newSpans, suffix, false);
  }

  // 两行完全不相关时（共同比例太低），直接整行标红/标绿更清爽，不画花哨词块
  const ratio = commonTokens / Math.max(a.length, b.length);
  if (ratio < 0.25) return null;
  return { oldSpans, newSpans };
}

/** 为 hunk 中紧邻的删除块与新增块配对并标注行内词级高亮 */
function annotateIntraline(lines: DiffLine[]) {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'del') { i++; continue; }
    const delStart = i;
    while (i < lines.length && lines[i].kind === 'del') i++;
    const addStart = i;
    while (i < lines.length && lines[i].kind === 'add') i++;
    const dels = lines.slice(delStart, addStart);
    const adds = lines.slice(addStart, i);
    const pairs = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairs; k++) {
      const wd = computeWordDiff(dels[k].text, adds[k].text);
      if (wd) {
        dels[k].spans = wd.oldSpans;
        adds[k].spans = wd.newSpans;
      }
    }
  }
}

/** 将 hunk 展平成双栏（Split）对齐行：连续的删除块与新增块左右并排，其余用空占位补齐 */
function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.kind === 'context') {
      rows.push({ left: cur, right: cur });
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++]);
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++]);
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}

/** 解析 git diff（多文件）或单文件 unified diff（无文件头） */
export function parseUnifiedDiff(raw: string): { files: DiffFile[]; truncated: boolean } {
  const text = (raw ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return { files: [], truncated: false };

  const allLines = text.split('\n');
  let truncated = false;
  if (allLines.at(-1)?.startsWith('…（Diff 过长已截断')) {
    truncated = true;
    allLines.pop();
  }

  const files: DiffFile[] = [];
  let curFile: DiffFile | null = null;
  let curHunk: DiffHunk | null = null;
  let oldLn = 0;
  let newLn = 0;

  const ensureFile = (path = '') => {
    if (!curFile) {
      curFile = { path, status: 'M', binary: false, added: 0, removed: 0, hunks: [] };
      files.push(curFile);
    }
    return curFile;
  };

  const unquote = (s: string) => s.replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');

  for (const line of allLines) {
    const gitMatch = GIT_DIFF_RE.exec(line);
    if (gitMatch) {
      curHunk = null;
      const oldP = unquote(gitMatch[1]);
      const newP = unquote(gitMatch[2]);
      curFile = {
        path: newP,
        ...(oldP !== newP ? { oldPath: oldP } : {}),
        status: oldP !== newP ? 'R' : 'M',
        binary: false,
        added: 0,
        removed: 0,
        hunks: [],
      };
      files.push(curFile);
      continue;
    }

    if (curFile && !curHunk) {
      if (line.startsWith('new file mode')) { curFile.status = 'A'; continue; }
      if (line.startsWith('deleted file mode')) { curFile.status = 'D'; continue; }
      if (line.startsWith('rename from ')) { curFile.oldPath = line.slice('rename from '.length).trim(); curFile.status = 'R'; continue; }
      if (line.startsWith('rename to ')) { curFile.path = line.slice('rename to '.length).trim(); curFile.status = 'R'; continue; }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') { curFile.binary = true; continue; }
      if (line.startsWith('--- ')) {
        if (line.trim() === '--- /dev/null') curFile.status = 'A';
        continue;
      }
      if (line.startsWith('+++ ')) {
        if (line.trim() === '+++ /dev/null') curFile.status = 'D';
        else if (!curFile.path) curFile.path = unquote(line.slice(4).trim());
        continue;
      }
      if (line.startsWith('index ') || line.startsWith('old mode ') || line.startsWith('new mode ') || line.startsWith('similarity index ') || line.startsWith('dissimilarity index ')) {
        continue;
      }
    }

    const hunkMatch = HUNK_RE.exec(line);
    if (hunkMatch) {
      const f = ensureFile();
      oldLn = Number(hunkMatch[1]);
      newLn = Number(hunkMatch[2]);
      const rangeEnd = line.indexOf('@@', 2);
      const range = rangeEnd > 0 ? line.slice(0, rangeEnd + 2) : line;
      curHunk = { header: line, range, context: hunkMatch[3].trim(), lines: [] };
      f.hunks.push(curHunk);
      continue;
    }

    if (line.startsWith('\\ No newline at end of file')) continue;

    if (curHunk && curFile) {
      if (line.startsWith('+')) {
        curHunk.lines.push({ kind: 'add', oldLine: null, newLine: newLn++, text: line.slice(1) });
        curFile.added++;
      } else if (line.startsWith('-')) {
        curHunk.lines.push({ kind: 'del', oldLine: oldLn++, newLine: null, text: line.slice(1) });
        curFile.removed++;
      } else if (line.startsWith(' ') || line === '') {
        // 末尾空行不误算为真实上下文行
        if (line === '' && curHunk.lines.length > 0) continue;
        curHunk.lines.push({ kind: 'context', oldLine: oldLn++, newLine: newLn++, text: line.startsWith(' ') ? line.slice(1) : line });
      }
    }
  }

  for (const f of files) {
    for (const h of f.hunks) annotateIntraline(h.lines);
  }
  return { files, truncated };
}

/** GitHub 风格 5 格增删比例条 + +N -M 计数 */
export function DiffStatBar({ added, removed, showPips = true }: { added: number; removed: number; showPips?: boolean }) {
  const total = added + removed;
  const pips = 5;
  const addPips = total === 0 ? 0 : added > 0 ? Math.max(1, Math.round((added / total) * pips)) : 0;
  const delPips = total === 0 ? 0 : removed > 0 ? Math.max(1, Math.min(pips - addPips, Math.round((removed / total) * pips))) : 0;
  const clampedAdd = addPips + delPips > pips ? pips - delPips : addPips;
  return (
    <span className="dv-stat" title={`新增 ${added} 行，删除 ${removed} 行`}>
      {added > 0 && <span className="dv-stat-add">+{added}</span>}
      {removed > 0 && <span className="dv-stat-del">−{removed}</span>}
      {showPips && total > 0 && (
        <span className="dv-pips" aria-hidden>
          {Array.from({ length: pips }, (_, idx) => (
            <i key={idx} className={idx < clampedAdd ? 'add' : idx < clampedAdd + delPips ? 'del' : 'eq'} />
          ))}
        </span>
      )}
    </span>
  );
}

function CodeText({ line }: { line: DiffLine }) {
  if (!line.spans) return <>{line.text || '\u00A0'}</>;
  return (
    <>
      {line.spans.map((s, idx) =>
        s.changed ? (
          <mark key={idx} className={line.kind === 'add' ? 'dv-w-add' : 'dv-w-del'}>{s.text}</mark>
        ) : (
          <span key={idx}>{s.text}</span>
        ),
      )}
    </>
  );
}

const STATUS_LABEL: Record<DiffFileStatus, string> = { M: '修改', A: '新增', D: '删除', R: '重命名' };

function splitDirBase(p: string): { dir: string; base: string } {
  const i = p.lastIndexOf('/');
  return i < 0 ? { dir: '', base: p } : { dir: p.slice(0, i + 1), base: p.slice(i + 1) };
}

export function DiffViewer({
  text,
  showToolbar = false,
  showFileHeaders,
  compact = false,
  onOpenFile,
}: {
  text: string;
  showToolbar?: boolean;
  showFileHeaders?: boolean;
  compact?: boolean;
  onOpenFile?: (path: string) => void;
}) {
  const [mode, setMode] = useState<'unified' | 'split'>(() => {
    if (compact) return 'unified';
    try { return localStorage.getItem('kaze.diffMode') === 'split' ? 'split' : 'unified'; } catch { return 'unified'; }
  });
  const [wrap, setWrap] = useState<boolean>(() => compact);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const parsed = useMemo(() => parseUnifiedDiff(text), [text]);
  const { files, truncated } = parsed;
  const totalAdded = useMemo(() => files.reduce((s, f) => s + f.added, 0), [files]);
  const totalRemoved = useMemo(() => files.reduce((s, f) => s + f.removed, 0), [files]);

  const changeMode = (next: 'unified' | 'split') => {
    setMode(next);
    if (!compact) {
      try { localStorage.setItem('kaze.diffMode', next); } catch { /* ignore */ }
    }
  };

  const toggleFile = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allCollapsed = files.length > 0 && files.every((f, idx) => collapsed.has(f.path || String(idx)));
  const toggleAll = () => {
    if (allCollapsed) setCollapsed(new Set());
    else setCollapsed(new Set(files.map((f, idx) => f.path || String(idx))));
  };

  const copyPath = (p: string) => {
    void navigator.clipboard.writeText(p);
    setCopiedPath(p);
    setTimeout(() => setCopiedPath((cur) => (cur === p ? null : cur)), 1200);
  };

  if (!files.length || (!files.some((f) => f.hunks.length > 0 || f.binary || f.status === 'R' || f.status === 'A' || f.status === 'D'))) {
    return <div className={`dv-root ${compact ? 'compact' : ''}`}><div className="dv-empty muted small">（没有文字变化）</div></div>;
  }

  const effectiveHeaders = showFileHeaders ?? (files.length > 1 || !!files[0]?.path);

  return (
    <div className={`dv-root ${compact ? 'compact' : ''} ${wrap ? 'wrap' : 'nowrap'}`}>
      {showToolbar && (
        <div className="dv-toolbar">
          <div className="dv-toolbar-left">
            <span className="dv-toolbar-count">{files.length} 个文件变更</span>
            <DiffStatBar added={totalAdded} removed={totalRemoved} />
          </div>
          <div className="dv-toolbar-right">
            <div className="fd-seg" role="tablist" aria-label="Diff 视图模式">
              <button type="button" className={mode === 'unified' ? 'on' : ''} onClick={() => changeMode('unified')}>单栏</button>
              <button type="button" className={mode === 'split' ? 'on' : ''} onClick={() => changeMode('split')}>双栏对比</button>
            </div>
            <button type="button" className={`dv-tool-btn ${wrap ? 'on' : ''}`} title="切换自动换行" onClick={() => setWrap((v) => !v)}>
              换行
            </button>
            {files.length > 1 && (
              <button type="button" className="dv-tool-btn" onClick={toggleAll}>
                {allCollapsed ? '展开全部' : '折叠全部'}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="dv-files">
        {files.map((f, fIdx) => {
          const key = f.path || String(fIdx);
          const isShut = collapsed.has(key);
          const { dir, base } = splitDirBase(f.path || '变更详情');
          return (
            <section key={key} className={`dv-file ${effectiveHeaders ? 'carded' : 'bare'}`}>
              {effectiveHeaders && (
                <div className="dv-file-head">
                  <button type="button" className="dv-file-toggle" onClick={() => toggleFile(key)}>
                    <svg className={`dv-caret ${isShut ? '' : 'open'}`} width="10" height="10" viewBox="0 0 10 10" aria-hidden>
                      <path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    <span className={`dv-badge st-${f.status}`} title={STATUS_LABEL[f.status]}>{f.status}</span>
                    <span className="dv-path" title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
                      {f.oldPath && <><span className="dv-dir">{f.oldPath} → </span></>}
                      {dir && <span className="dv-dir">{dir}</span>}
                      <span className="dv-base">{base}</span>
                    </span>
                  </button>
                  <div className="dv-file-actions">
                    <DiffStatBar added={f.added} removed={f.removed} />
                    {f.path && (
                      <button type="button" className="dv-mini-btn" title="复制相对路径" onClick={() => copyPath(f.path)}>
                        {copiedPath === f.path ? '已复制' : '复制路径'}
                      </button>
                    )}
                    {f.path && f.status !== 'D' && onOpenFile && (
                      <button type="button" className="dv-mini-btn" title="在右侧预览文件全文" onClick={() => onOpenFile(f.path)}>
                        预览
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!isShut && (
                f.binary ? (
                  <div className="dv-empty muted small">二进制文件已变动，暂不支持文本 Diff 展示</div>
                ) : f.hunks.length === 0 ? (
                  <div className="dv-empty muted small">
                    {f.status === 'R' ? '仅重命名文件，内容未修改' : f.status === 'A' ? '新建空白文件' : '文件内容无变化'}
                  </div>
                ) : (
                  <div className="dv-scroll">
                    {mode === 'split' && !compact ? (
                      <table className="dv-table split">
                        <colgroup>
                          <col className="dv-col-ln" />
                          <col className="dv-col-sign" />
                          <col className="dv-col-half" />
                          <col className="dv-col-ln" />
                          <col className="dv-col-sign" />
                          <col className="dv-col-half" />
                        </colgroup>
                        <tbody>
                          {f.hunks.map((h, hIdx) => {
                            const rows = buildSplitRows(h.lines);
                            return [
                              <tr key={`h-${hIdx}`} className="dv-hunk-row">
                                <td className="dv-ln dv-hunk-ln" colSpan={2}>⋯</td>
                                <td className="dv-hunk-cell" colSpan={4}>
                                  <span className="dv-hunk-range">{h.range}</span>
                                  {h.context && <span className="dv-hunk-ctx">{h.context}</span>}
                                </td>
                              </tr>,
                              ...rows.map((r, rIdx) => (
                                <tr key={`r-${hIdx}-${rIdx}`} className="dv-code-row">
                                  <td className={`dv-ln ${r.left ? `ln-${r.left.kind}` : 'dv-empty-cell'}`}>{r.left?.oldLine ?? ''}</td>
                                  <td className={`dv-sign ${r.left ? `sg-${r.left.kind}` : 'dv-empty-cell'}`}>{r.left?.kind === 'del' ? '−' : ''}</td>
                                  <td className={`dv-code dv-split-left ${r.left ? `cd-${r.left.kind}` : 'dv-empty-cell'}`}>
                                    {r.left ? <CodeText line={r.left} /> : '\u00A0'}
                                  </td>
                                  <td className={`dv-ln ${r.right ? `ln-${r.right.kind}` : 'dv-empty-cell'}`}>{r.right?.newLine ?? ''}</td>
                                  <td className={`dv-sign ${r.right ? `sg-${r.right.kind}` : 'dv-empty-cell'}`}>{r.right?.kind === 'add' ? '+' : ''}</td>
                                  <td className={`dv-code ${r.right ? `cd-${r.right.kind}` : 'dv-empty-cell'}`}>
                                    {r.right ? <CodeText line={r.right} /> : '\u00A0'}
                                  </td>
                                </tr>
                              )),
                            ];
                          })}
                        </tbody>
                      </table>
                    ) : (
                      <table className="dv-table unified">
                        <colgroup>
                          <col className="dv-col-ln" />
                          <col className="dv-col-ln" />
                          <col className="dv-col-sign" />
                          <col />
                        </colgroup>
                        <tbody>
                          {f.hunks.map((h, hIdx) => [
                            <tr key={`h-${hIdx}`} className="dv-hunk-row">
                              <td className="dv-ln dv-hunk-ln" colSpan={2}>⋯</td>
                              <td className="dv-hunk-cell" colSpan={2}>
                                <span className="dv-hunk-range">{h.range}</span>
                                {h.context && <span className="dv-hunk-ctx">{h.context}</span>}
                              </td>
                            </tr>,
                            ...h.lines.map((l, lIdx) => (
                              <tr key={`l-${hIdx}-${lIdx}`} className={`dv-code-row row-${l.kind}`}>
                                <td className={`dv-ln ln-${l.kind}`}>{l.oldLine ?? ''}</td>
                                <td className={`dv-ln ln-${l.kind}`}>{l.newLine ?? ''}</td>
                                <td className={`dv-sign sg-${l.kind}`}>{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}</td>
                                <td className={`dv-code cd-${l.kind}`}><CodeText line={l} /></td>
                              </tr>
                            )),
                          ])}
                        </tbody>
                      </table>
                    )}
                  </div>
                )
              )}
            </section>
          );
        })}
      </div>

      {truncated && (
        <div className="dv-trunc muted small">Diff 内容较长，已截断尾部；可在左侧选择单个文件查看完整变更。</div>
      )}
    </div>
  );
}
