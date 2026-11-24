import { useEffect, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { api, type Activity, type ChangeSummary, type GitStatusInfo, type QuestionAnswers, type QuestionEvent } from './api.ts';
import { Diff } from './pages.tsx';

/** 输入框底部「执行 / 规划」模式切换胶囊（支持 Shift+Tab 切换） */
export function ModeToggle({ mode, disabled, onChange }: {
  mode: 'chat' | 'plan';
  disabled?: boolean;
  onChange: (next: 'chat' | 'plan') => void;
}) {
  const isPlan = mode === 'plan';
  return (
    <button
      className={`ap-pill mode-pill ${isPlan ? 'plan' : 'exec'}`}
      disabled={disabled}
      title={isPlan
        ? '当前为「规划模式」（Shift+Tab 切换）：只读调研、澄清问题并输出方案，不直接改文件或跑命令'
        : '当前为「执行模式」（Shift+Tab 切到规划模式）：正常读写文件与执行命令'}
      onClick={() => onChange(isPlan ? 'chat' : 'plan')}
    >
      {isPlan ? (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M3 3.5h10M3 8h6.5M3 12.5h8" />
          <circle cx="12.5" cy="8" r="1.6" />
        </svg>
      ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m5 3.5 7 4.5-7 4.5Z" />
        </svg>
      )}
      <span>{isPlan ? '规划' : '执行'}</span>
    </button>
  );
}

/** 结构化提问弹窗（ask_user）：支持单选/多选 + 自定义补充说明 */
export function QuestionDialog({ req, who = 'Kaze', onAnswer }: {
  req: QuestionEvent;
  who?: string;
  onAnswer: (answers: QuestionAnswers | null) => void;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>(() => {
    const init: Record<string, string[]> = {};
    for (const q of req.questions) init[q.question] = [q.options[0]];
    return init;
  });
  const [custom, setCustom] = useState<Record<string, string>>({});

  const toggle = (question: string, opt: string, multi?: boolean) => {
    setSelected((prev) => {
      const cur = prev[question] ?? [];
      if (!multi) return { ...prev, [question]: [opt] };
      return { ...prev, [question]: cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt] };
    });
  };

  const submit = () => {
    const out: QuestionAnswers = {};
    for (const q of req.questions) {
      const extra = (custom[q.question] ?? '').trim();
      const base = selected[q.question] ?? [];
      out[q.question] = extra ? (q.multiSelect ? [...base, extra] : [extra]) : base;
    }
    onAnswer(out);
  };

  return (
    <div className="overlay">
      <div className="dialog question-dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon tool">
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="6.2" /><path d="M6.5 6.2a1.6 1.6 0 1 1 2.2 1.48c-.45.2-.7.55-.7 1.02v.2M8 11.3v.05" /></svg>
          </div>
          <div>
            <div className="dialog-title">{who} 想先和你确认几个关键选择</div>
            <div className="muted small">确认后即按你的偏好继续推进；也可以点「跳过」由 {who} 按推荐项决定</div>
          </div>
        </div>

        <div className="q-list">
          {req.questions.map((q, idx) => {
            const cur = selected[q.question] ?? [];
            const customVal = custom[q.question] ?? '';
            return (
              <div key={idx} className="q-block">
                <div className="q-title">
                  <span>{req.questions.length > 1 ? `${idx + 1}. ` : ''}{q.question}</span>
                  {q.multiSelect && <span className="muted small">（可多选）</span>}
                </div>
                <div className="q-options">
                  {q.options.map((opt) => {
                    const on = !customVal.trim() || q.multiSelect ? cur.includes(opt) : false;
                    return (
                      <button
                        key={opt}
                        type="button"
                        className={`q-opt ${on ? 'on' : ''}`}
                        onClick={() => {
                          if (!q.multiSelect) setCustom((c) => ({ ...c, [q.question]: '' }));
                          toggle(q.question, opt, q.multiSelect);
                        }}
                      >
                        <span className="q-check">{on ? '✓' : ''}</span>
                        <span>{opt}</span>
                      </button>
                    );
                  })}
                </div>
                <input
                  className="q-custom"
                  placeholder="其他想法或补充说明（可选）…"
                  value={customVal}
                  onChange={(e) => setCustom((c) => ({ ...c, [q.question]: e.target.value }))}
                />
              </div>
            );
          })}
        </div>

        <div className="dialog-foot">
          <span className="muted small">提交后将记录在本次对话中</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={() => onAnswer(null)}>跳过</button>
            <button className="btn-primary" autoFocus onClick={submit}>确认继续</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 对话流中保留的结构化问答记录卡片 */
export function QuestionHistoryCard({ a }: { a: Extract<Activity, { kind: 'question' }> }) {
  return (
    <div className="todo-card q-history">
      <div className="todo-head">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="8" cy="8" r="6.2" /><path d="m5.5 8.2 1.7 1.7 3.3-3.5" /></svg>
        <b>方案确认</b>
        {a.skipped && <span>已跳过</span>}
      </div>
      <ul className="todo-list">
        {a.items.map((it, i) => (
          <li key={i} className="completed">
            <span className="q-hist-q muted">{it.question}：</span>
            <span className="q-hist-a">{it.answer}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 跨文件原子补丁活动行（apply_patch / move_file） */
export function PatchCard({ a, changes, onView, onRevert }: {
  a: Extract<Activity, { kind: 'patch' }>;
  changes: Map<number, ChangeSummary>;
  onView: (changeId: number) => void;
  onRevert: (changeId: number) => void;
}) {
  return (
    <div className="patch-group">
      {a.files.map((f) => {
        const change = changes.get(f.changeId);
        const reverted = change?.reverted;
        const verb = f.action === 'add' ? '新建' : f.action === 'delete' ? '删除' : '修改';
        return (
          <div key={f.changeId} className={`file-row ${reverted ? 'reverted' : ''}`}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
            <span className="file-verb">{verb}</span>
            <code className="file-path" title={f.path}>{f.path}</code>
            <span className="file-stat"><span className="add">+{f.added}</span> <span className="del">−{f.removed}</span></span>
            <span className="spacer" />
            <button className="link" onClick={() => onView(f.changeId)}>查看</button>
            {reverted
              ? <span className="muted small">已撤销</span>
              : <button className="link" disabled={change ? !change.canRevert : false} title={change && !change.canRevert ? '这个文件之后又被改过了' : '恢复成改之前的样子'} onClick={() => onRevert(f.changeId)}>撤销</button>}
          </div>
        );
      })}
    </div>
  );
}

/**
 * 单聊工作文件夹 @ 文件模糊补全：
 * 输入 @ 弹出项目文件候选（支持 @src/app.ts:10-40 带行号），上下键选、Enter/Tab 确认并自动加入引用芯片。
 */
export function useFileMentions(
  sessionId: string,
  workspaceRoot: string | null | undefined,
  input: string,
  setInput: (v: string) => void,
  setRefs: (fn: (prev: string[]) => string[]) => void,
  inputRef: RefObject<HTMLTextAreaElement | null>,
) {
  const [state, setState] = useState<{ start: number; query: string; sel: number } | null>(null);
  const [files, setFiles] = useState<string[]>([]);

  const sync = () => {
    const el = inputRef.current;
    if (!el || !workspaceRoot) { setState(null); return; }
    const before = el.value.slice(0, el.selectionStart ?? el.value.length);
    const m = /(?:^|\s)[@＠]([^\s@＠]*)$/.exec(before);
    if (!m) { setState(null); return; }
    const atPos = before.lastIndexOf(m[0].includes('@') ? '@' : '＠');
    setState((prev) => ({ start: atPos, query: m[1], sel: prev?.query === m[1] ? prev.sel : 0 }));
  };

  useEffect(() => {
    if (!state || !workspaceRoot) { setFiles([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      void api.workspaceFiles(sessionId, state.query, 16)
        .then((r) => { if (!cancelled) setFiles(r.files); })
        .catch(() => { if (!cancelled) setFiles([]); });
    }, 40);
    return () => { cancelled = true; clearTimeout(t); };
  }, [sessionId, workspaceRoot, state?.query]);

  const choose = (idx: number) => {
    const el = inputRef.current;
    const picked = files[idx];
    if (!el || !state || !picked || !workspaceRoot) return;
    const end = el.selectionStart ?? input.length;
    const sep = workspaceRoot.includes('\\') ? '\\' : '/';
    const absRef = `${workspaceRoot.replace(/[\\/]+$/, '')}${sep}${picked.replace(/\//g, sep)}`;
    const next = `${input.slice(0, state.start)}\`${picked}\` ${input.slice(end)}`;
    setInput(next);
    setRefs((prev) => (prev.includes(absRef) ? prev : [...prev, absRef]));
    setState(null);
    const pos = state.start + picked.length + 3;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!state || !files.length || e.nativeEvent.isComposing) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setState({ ...state, sel: (state.sel + d + files.length) % files.length });
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      choose(state.sel);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setState(null);
      return true;
    }
    return false;
  };

  const popup: ReactNode = state && files.length ? (
    <div className="mention-pop file-mention-pop" role="listbox" aria-label="引用项目文件">
      {files.map((f, i) => {
        const parts = f.split('/');
        const base = parts.pop()!;
        const dir = parts.join('/');
        return (
          <button key={f} role="option" aria-selected={i === state.sel} className={i === state.sel ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); choose(i); }}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
            <span className="file-mention-text">
              <span className="file-mention-base">{base}</span>
              {dir && <span className="muted small">{dir}/</span>}
            </span>
          </button>
        );
      })}
    </div>
  ) : null;

  return { popup, onKeyDown, sync, close: () => setState(null) };
}

/** 标题栏 Git 分支与变更状态胶囊 */
export function GitChip({ git, onClick }: { git: GitStatusInfo; onClick: () => void }) {
  if (!git.isRepo) return null;
  const count = git.files.length;
  return (
    <button
      className={`chip-btn git-chip ${git.isWorktree ? 'wt' : ''}`}
      title={`${git.isWorktree ? '独立 Git Worktree 分支' : 'Git 分支'}：${git.branch ?? 'HEAD'}\n点击查看工作区 Diff 并提交`}
      onClick={onClick}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <circle cx="4.5" cy="4" r="1.75" />
        <circle cx="4.5" cy="12" r="1.75" />
        <circle cx="11.5" cy="6" r="1.75" />
        <path d="M4.5 5.75v4.5M11.5 7.75c0 2.2-2 2.5-7 2.5" />
      </svg>
      <span>{git.branch ?? 'HEAD'}</span>
      {git.isWorktree && <span className="git-wt-tag">Worktree</span>}
      {count > 0 && <span className="git-dirty-tag">{count}</span>}
    </button>
  );
}

/** Git 状态、Diff 审阅与一键提交弹窗 */
export function GitDialog({ sessionId, git, onCommitted, onClose }: {
  sessionId: string;
  git: GitStatusInfo;
  onCommitted: () => void;
  onClose: () => void;
}) {
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined);
  const [diffText, setDiffText] = useState<string>('');
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [msg, setMsg] = useState('');
  const [committing, setCommitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [okNotice, setOkNotice] = useState<string | null>(null);

  useEffect(() => {
    if (git.clean) { setDiffText(''); return; }
    setLoadingDiff(true);
    void api.gitDiff(sessionId, selectedPath)
      .then((r) => setDiffText(r.diff))
      .catch((e: Error) => setErr(e.message))
      .finally(() => setLoadingDiff(false));
  }, [sessionId, selectedPath, git.clean, git.files.length]);

  const doCommit = async () => {
    if (!msg.trim() || committing) return;
    setCommitting(true);
    setErr(null);
    try {
      const r = await api.gitCommit(sessionId, msg.trim());
      setMsg('');
      setOkNotice(`已提交 ${r.sha}：${r.summary}`);
      onCommitted();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog git-dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon file">
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="4.5" cy="4" r="1.75" /><circle cx="4.5" cy="12" r="1.75" /><circle cx="11.5" cy="6" r="1.75" /><path d="M4.5 5.75v4.5M11.5 7.75c0 2.2-2 2.5-7 2.5" /></svg>
          </div>
          <div>
            <div className="dialog-title">
              Git 分支：<code>{git.branch ?? 'HEAD'}</code>
              {git.isWorktree && <span className="cmd-sb" style={{ marginLeft: 8 }}>独立 Worktree</span>}
            </div>
            <div className="muted small">
              {git.clean
                ? '工作区干净，没有未提交改动'
                : `共 ${git.files.length} 个变更文件（修改 ${git.modified} · 暂存 ${git.staged} · 未追踪 ${git.untracked}）`}
              {(git.ahead > 0 || git.behind > 0) && ` · 领先远程 ${git.ahead} / 落后 ${git.behind}`}
            </div>
          </div>
        </div>

        {err && <div className="error">{err}</div>}
        {okNotice && <div className="dsh-result"><span>{okNotice}</span></div>}

        {!git.clean && (
          <>
            <div className="git-files">
              <button className={`git-file-pill ${selectedPath === undefined ? 'on' : ''}`} onClick={() => setSelectedPath(undefined)}>
                全部变更 ({git.files.length})
              </button>
              {git.files.map((f) => (
                <button key={f.path} className={`git-file-pill ${selectedPath === f.path ? 'on' : ''}`} onClick={() => setSelectedPath(f.path)} title={f.path}>
                  <span className={`git-st st-${f.status === '?' ? 'U' : f.status}`}>{f.status}</span>
                  <span>{f.path.split('/').pop()}</span>
                </button>
              ))}
            </div>
            <div className="git-diff-box">
              {loadingDiff ? <div className="muted small">正在加载 Diff…</div> : diffText ? <Diff text={diffText} /> : <div className="muted small">（无可展示的文本 Diff）</div>}
            </div>
            <div className="git-commit-bar">
              <input
                className="input"
                placeholder="输入提交说明（git add -A && git commit -m …）"
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doCommit(); }}
              />
              <button className="btn-primary" disabled={!msg.trim() || committing} onClick={() => void doCommit()}>
                {committing ? '提交中…' : '提交到本地分支'}
              </button>
            </div>
          </>
        )}

        <div className="dialog-foot">
          <span className="muted small">推送到远程（git push）请在对话里让 Kaze 执行或确认</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={onClose}>关闭</button>
          </div>
        </div>
      </div>
    </div>
  );
}
