import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { api, type Activity, type ChangeSummary, type Database, type GitStatusInfo, type PrCheckItem, type PrMergeMethod, type PullRequestInfo, type PullRequestOverview, type QuestionAnswers, type QuestionEvent, type Server } from './api.ts';
import type { ResourceRef } from './bits.tsx';
import { DB_KIND } from './databases.tsx';
import { DiffViewer } from './diff.tsx';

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
export function PatchCard({ a, changes, onView, onRevert, onPreview }: {
  a: Extract<Activity, { kind: 'patch' }>;
  changes: Map<number, ChangeSummary>;
  onView: (changeId: number) => void;
  onRevert: (changeId: number) => void;
  onPreview?: (path: string) => void;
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
            {onPreview && f.action !== 'delete' ? (
              <button className="file-path-btn" title={`${f.path}\n点一下直接预览全文`} onClick={() => onPreview(f.path)}>
                <code className="file-path">{f.path}</code>
              </button>
            ) : (
              <code className="file-path" title={f.path}>{f.path}</code>
            )}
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

type MentionItem =
  | { kind: 'db'; key: string; db: Database }
  | { kind: 'server'; key: string; server: Server }
  | { kind: 'file'; key: string; path: string };

const matchResourceQuery = (q: string, fields: (string | null | undefined)[]): boolean => {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return fields.some((f) => !!f && f.toLowerCase().includes(s));
};

/**
 * 单聊 @ 统一模糊补全：
 * - 支持在通用会话和工程会话里通过 @ 直接选中已添加的数据库、服务器，以及工作文件夹内的项目文件；
 * - 上下键选、Enter/Tab 确认，自动插入语义文本并挂上对应的引用芯片。
 */
export function useFileMentions(
  sessionId: string,
  workspaceRoot: string | null | undefined,
  input: string,
  setInput: (v: string) => void,
  setRefs: (fn: (prev: string[]) => string[]) => void,
  inputRef: RefObject<HTMLTextAreaElement | null>,
  opts?: {
    databases?: Database[];
    servers?: Server[];
    setResources?: (fn: (prev: ResourceRef[]) => ResourceRef[]) => void;
    onOpen?: () => void;
  },
) {
  const databases = opts?.databases ?? [];
  const servers = opts?.servers ?? [];
  const hasAny = !!workspaceRoot || databases.length > 0 || servers.length > 0;
  const [state, setState] = useState<{ start: number; query: string; sel: number } | null>(null);
  const [files, setFiles] = useState<string[]>([]);

  const sync = () => {
    const el = inputRef.current;
    if (!el || !hasAny) { setState(null); return; }
    const before = el.value.slice(0, el.selectionStart ?? el.value.length);
    const m = /(?:^|\s)[@＠]([^\s@＠]*)$/.exec(before);
    if (!m) { setState(null); return; }
    const atPos = before.lastIndexOf(m[0].includes('@') ? '@' : '＠');
    setState((prev) => {
      if (!prev) opts?.onOpen?.();
      return { start: atPos, query: m[1], sel: prev?.query === m[1] ? prev.sel : 0 };
    });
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

  const query = state?.query ?? '';
  const matchedDbs = state
    ? databases.filter((d) => matchResourceQuery(query, [d.name, d.database, d.host, DB_KIND[d.kind].label, d.kind, d.env === 'prod' ? '生产 prod' : '测试 test', 'db database 数据库 中间件']))
    : [];
  const matchedServers = state
    ? servers.filter((s) => matchResourceQuery(query, [s.name, s.host, s.alias, s.user, s.env === 'prod' ? '生产 prod' : '测试 test', 'ssh server srv 服务器']))
    : [];

  const items: MentionItem[] = [
    ...matchedDbs.map((db): MentionItem => ({ kind: 'db', key: `db:${db.id}`, db })),
    ...matchedServers.map((server): MentionItem => ({ kind: 'server', key: `server:${server.id}`, server })),
    ...files.map((path): MentionItem => ({ kind: 'file', key: `file:${path}`, path })),
  ];
  const activeSel = items.length ? Math.min(state?.sel ?? 0, items.length - 1) : 0;

  const choose = (idx: number) => {
    const el = inputRef.current;
    const item = items[idx];
    if (!el || !state || !item) return;
    const end = el.selectionStart ?? input.length;
    if (item.kind === 'file') {
      if (!workspaceRoot) return;
      const picked = item.path;
      const sep = workspaceRoot.includes('\\') ? '\\' : '/';
      const absRef = `${workspaceRoot.replace(/[\\/]+$/, '')}${sep}${picked.replace(/\//g, sep)}`;
      const next = `${input.slice(0, state.start)}\`${picked}\` ${input.slice(end)}`;
      setInput(next);
      setRefs((prev) => (prev.includes(absRef) ? prev : [...prev, absRef]));
      setState(null);
      const pos = state.start + picked.length + 3;
      requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); });
      return;
    }
    const label = item.kind === 'db' ? `${DB_KIND[item.db.kind].label}「${item.db.name}」` : `服务器「${item.server.name}」`;
    const ref: ResourceRef = item.kind === 'db' ? { kind: 'db', name: item.db.name } : { kind: 'server', name: item.server.name };
    const next = `${input.slice(0, state.start)}${label} ${input.slice(end)}`;
    setInput(next);
    opts?.setResources?.((prev) => (prev.some((x) => x.kind === ref.kind && x.name === ref.name) ? prev : [...prev, ref]));
    setState(null);
    const pos = state.start + label.length + 1;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!state || !items.length || e.nativeEvent.isComposing) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setState({ ...state, sel: (activeSel + d + items.length) % items.length });
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      choose(activeSel);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setState(null);
      return true;
    }
    return false;
  };

  const sectionCount = Number(matchedDbs.length > 0) + Number(matchedServers.length > 0) + Number(files.length > 0);
  let cursor = 0;
  const popup: ReactNode = state && items.length ? (
    <div className="mention-pop file-mention-pop" role="listbox" aria-label="选择连接、服务器或文件">
      {matchedDbs.length > 0 && (
        <>
          {sectionCount > 1 && <div className="mention-section">数据库与中间件</div>}
          {matchedDbs.map((db) => {
            const i = cursor++;
            return (
              <button key={`db:${db.id}`} role="option" aria-selected={i === activeSel} className={i === activeSel ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); choose(i); }}>
                <svg className="mention-ico db" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
                  <path d="M2.5 3.5v9c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2v-9" />
                  <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" />
                </svg>
                <span className="file-mention-text">
                  <span className="file-mention-base">{db.name}</span>
                  <span className={`mention-env ${db.env}`}>{db.env === 'prod' ? '生产' : '测试'}</span>
                  <span className="muted small mention-meta">{DB_KIND[db.kind].label}{db.database ? ` · ${db.database}` : ''}</span>
                </span>
              </button>
            );
          })}
        </>
      )}
      {matchedServers.length > 0 && (
        <>
          {sectionCount > 1 && <div className="mention-section">服务器</div>}
          {matchedServers.map((s) => {
            const i = cursor++;
            return (
              <button key={`server:${s.id}`} role="option" aria-selected={i === activeSel} className={i === activeSel ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); choose(i); }}>
                <svg className="mention-ico srv" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <rect x="2" y="2.25" width="12" height="4.5" rx="1.2" />
                  <rect x="2" y="9.25" width="12" height="4.5" rx="1.2" />
                  <circle cx="4.5" cy="4.5" r=".75" fill="currentColor" stroke="none" />
                  <circle cx="4.5" cy="11.5" r=".75" fill="currentColor" stroke="none" />
                </svg>
                <span className="file-mention-text">
                  <span className="file-mention-base">{s.name}</span>
                  <span className={`mention-env ${s.env}`}>{s.env === 'prod' ? '生产' : '测试'}</span>
                  <span className="muted small mention-meta">{s.user ? `${s.user}@` : ''}{s.host}</span>
                </span>
              </button>
            );
          })}
        </>
      )}
      {files.length > 0 && (
        <>
          {sectionCount > 1 && <div className="mention-section">项目文件</div>}
          {files.map((f) => {
            const i = cursor++;
            const parts = f.split('/');
            const base = parts.pop()!;
            const dir = parts.join('/');
            return (
              <button key={`file:${f}`} role="option" aria-selected={i === activeSel} className={i === activeSel ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); choose(i); }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
                <span className="file-mention-text">
                  <span className="file-mention-base">{base}</span>
                  {dir && <span className="muted small">{dir}/</span>}
                </span>
              </button>
            );
          })}
        </>
      )}
    </div>
  ) : null;

  return { popup, onKeyDown, sync, close: () => setState(null) };
}

/** 输入框底栏快速选择数据库 / 服务器的弹出按钮（不打 @ 也能一键勾选/取消） */
export function ResourcePickerButton({ databases, servers, selected, disabled, onOpen, onToggle }: {
  databases: Database[];
  servers: Server[];
  selected: ResourceRef[];
  disabled?: boolean;
  onOpen?: () => void;
  onToggle: (r: ResourceRef) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const total = databases.length + servers.length;

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!wrapRef.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent | globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  if (!total) return null;
  const has = (kind: 'db' | 'server', name: string) => selected.some((x) => x.kind === kind && x.name === name);
  const count = selected.length;
  const label = servers.length && !databases.length ? '选择服务器（也可在输入框打 @）' : '选择连接（也可在输入框打 @）';

  return (
    <div className="res-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`composer-plus res-btn ${open || count > 0 ? 'on' : ''}`}
        disabled={disabled}
        title={label}
        aria-label={label}
        onClick={() => {
          if (open) setOpen(false);
          else {
            onOpen?.();
            setOpen(true);
          }
        }}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
          <path d="M2.5 3.5v9c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2v-9" />
          <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" />
        </svg>
        {count > 0 && <span className="res-btn-count">{count}</span>}
      </button>
      {open && (
        <div className="res-pop" role="dialog" aria-label={label}>
          {databases.length > 0 && (
            <div className="res-group">
              <div className="mp-section">数据库与中间件</div>
              {databases.map((db) => {
                const on = has('db', db.name);
                return (
                  <button key={db.id} type="button" className={`res-item ${on ? 'on' : ''}`} onClick={() => onToggle({ kind: 'db', name: db.name })}>
                    <svg className="mention-ico db" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
                      <path d="M2.5 3.5v9c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2v-9" />
                      <path d="M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" />
                    </svg>
                    <span className="res-item-main">
                      <span className="res-item-name">
                        <span>{db.name}</span>
                        <span className={`mention-env ${db.env}`}>{db.env === 'prod' ? '生产' : '测试'}</span>
                      </span>
                      <span className="muted small">{DB_KIND[db.kind].label}{db.database ? ` · ${db.database}` : ''} · {db.host}</span>
                    </span>
                    {on && <svg className="mp-check" viewBox="0 0 16 16" width="15" height="15"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                  </button>
                );
              })}
            </div>
          )}
          {servers.length > 0 && (
            <div className="res-group">
              <div className="mp-section">服务器</div>
              {servers.map((s) => {
                const on = has('server', s.name);
                return (
                  <button key={s.id} type="button" className={`res-item ${on ? 'on' : ''}`} onClick={() => onToggle({ kind: 'server', name: s.name })}>
                    <svg className="mention-ico srv" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <rect x="2" y="2.25" width="12" height="4.5" rx="1.2" />
                      <rect x="2" y="9.25" width="12" height="4.5" rx="1.2" />
                      <circle cx="4.5" cy="4.5" r=".75" fill="currentColor" stroke="none" />
                      <circle cx="4.5" cy="11.5" r=".75" fill="currentColor" stroke="none" />
                    </svg>
                    <span className="res-item-main">
                      <span className="res-item-name">
                        <span>{s.name}</span>
                        <span className={`mention-env ${s.env}`}>{s.env === 'prod' ? '生产' : '测试'}</span>
                      </span>
                      <span className="muted small">{s.user ? `${s.user}@` : ''}{s.host}{s.port !== 22 ? `:${s.port}` : ''}</span>
                    </span>
                    {on && <svg className="mp-check" viewBox="0 0 16 16" width="15" height="15"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                  </button>
                );
              })}
            </div>
          )}
          <div className="res-pop-tip muted small">提示：在输入框里打 <code>@</code> 也能直接搜索并选中</div>
        </div>
      )}
    </div>
  );
}

/** 对话流中的 PR / MR 操作记录卡片（创建 PR、回复 Review、合并上线） */
export function PrCard({ a }: { a: Extract<Activity, { kind: 'pr' }> }) {
  const prefix = a.provider === 'gitlab' ? '!' : '#';
  const kindLabel = a.provider === 'gitlab' ? 'MR' : 'PR';
  const verb = a.action === 'create' ? `创建 ${kindLabel}` : a.action === 'merge' ? `合并 ${kindLabel}` : `回复 ${kindLabel}`;
  return (
    <div className="file-row pr-act-row">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <circle cx="4.5" cy="4" r="1.75" />
        <circle cx="4.5" cy="12" r="1.75" />
        <circle cx="11.5" cy="12" r="1.75" />
        <path d="M4.5 5.75v4.5M11.5 10.25V6a2 2 0 0 0-2-2H7.5" />
      </svg>
      <span className="file-verb">{verb}</span>
      <code className="file-path">{prefix}{a.number}{a.title ? ` ${a.title}` : ''}</code>
      {a.detail && <span className="muted small">{a.detail}</span>}
      <span className="spacer" />
      {a.url && (
        <a className="proc-url" href={a.url} target="_blank" rel="noreferrer">
          打开 ↗
        </a>
      )}
    </div>
  );
}

/** 标题栏 Git 分支、PR 编号与实时 CI 状态胶囊 */
export function GitChip({ git, pr, onClick }: { git: GitStatusInfo; pr?: PullRequestInfo | null; onClick: () => void }) {
  if (!git.isRepo) return null;
  const count = git.files.length;
  const ciState = pr && pr.checksSummary.total > 0
    ? pr.checksSummary.failed > 0 ? 'fail' : pr.checksSummary.pending > 0 ? 'pending' : 'pass'
    : null;
  const prSummary = pr ? `\n关联 PR #${pr.number}（${pr.state}${ciState === 'fail' ? ' · CI 失败' : ciState === 'pass' ? ' · CI 通过' : ciState === 'pending' ? ' · CI 运行中' : ''}）` : '';
  return (
    <button
      className={`chip-btn git-chip ${git.isWorktree ? 'wt' : ''}`}
      title={`${git.isWorktree ? '独立 Git Worktree 分支' : 'Git 分支'}：${git.branch ?? 'HEAD'}${prSummary}\n点击打开 Git · PR · CI 工作台`}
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
      {pr && (
        <span className={`git-pr-tag st-${pr.state.toLowerCase()}`}>
          #{pr.number}
          {ciState && <span className={`git-ci-dot ${ciState}`} />}
        </span>
      )}
    </button>
  );
}

/** Git 本地变更、分支推送与 GitHub / GitLab PR · CI · Review 全链路工作台 */
export function GitDialog({ sessionId, git, initialPr, onCommitted, onAskAgent, onPreviewFile, onClose }: {
  sessionId: string;
  git: GitStatusInfo;
  initialPr?: PullRequestOverview | null;
  onCommitted: (status?: GitStatusInfo) => void;
  onAskAgent?: (prompt: string) => void;
  onPreviewFile?: (path: string) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'local' | 'pr'>('local');
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined);
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(() => new Set());
  const [fileFilter, setFileFilter] = useState('');
  const [diffText, setDiffText] = useState<string>('');
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [msg, setMsg] = useState('');
  const [operation, setOperation] = useState<'pull' | 'commit' | 'message' | 'push' | 'create' | 'merge' | 'refresh' | null>(null);
  const actionLock = useRef(false);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const prRequest = useRef(0);

  const [prOv, setPrOv] = useState<PullRequestOverview | null>(initialPr ?? null);
  const [loadingPr, setLoadingPr] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [prTitle, setPrTitle] = useState(() => {
    const b = git.branch ?? '';
    return b && b !== 'main' && b !== 'master' ? b.replace(/^kaze\//, '').replace(/[-_/]+/g, ' ').trim() : '';
  });
  const [prBody, setPrBody] = useState('');
  const [prBase, setPrBase] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [newRequest, setNewRequest] = useState(false);

  const [expandedLogKey, setExpandedLogKey] = useState<string | null>(null);
  const [ciLogsMap, setCiLogsMap] = useState<Record<string, { loading: boolean; text: string }>>({});

  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [newComment, setNewComment] = useState('');
  const [sendingReply, setSendingReply] = useState(false);

  const [mergeMethod, setMergeMethod] = useState<PrMergeMethod>('squash');
  const [deleteRemoteBranch, setDeleteRemoteBranch] = useState(true);

  const [err, setErr] = useState<string | null>(null);
  const [okNotice, setOkNotice] = useState<string | null>(null);
  const branch = git.branch && git.branch !== 'HEAD' ? git.branch : null;
  const targetBranch = prBase.trim() || prOv?.defaultBranch || 'main';
  const selectedFiles = git.files.filter((file) => checkedPaths.has(file.path));
  const visibleFiles = git.files.filter((file) => file.path.toLowerCase().includes(fileFilter.trim().toLowerCase()));
  const visibleSelected = visibleFiles.filter((file) => checkedPaths.has(file.path)).length;
  const allVisibleSelected = visibleFiles.length > 0 && visibleSelected === visibleFiles.length;
  const blockedCommit = git.files.some((file) => file.status === 'U');
  const diffPath = git.files.some((file) => file.path === selectedPath) ? selectedPath : undefined;
  const isCommitReady = !!msg.trim() && selectedFiles.length > 0 && !blockedCommit;
  const query = fileFilter.trim();

  useEffect(() => {
    setCheckedPaths(new Set());
    setSelectedPath(undefined);
  }, [sessionId, branch]);

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = visibleSelected > 0 && !allVisibleSelected;
  }, [visibleSelected, allVisibleSelected, tab, git.clean]);

  useEffect(() => {
    const paths = new Set(git.files.map((file) => file.path));
    setCheckedPaths((prior) => {
      const retained = [...prior].filter((path) => paths.has(path));
      return retained.length === prior.size ? prior : new Set(retained);
    });
    if (!diffPath && selectedPath) setSelectedPath(undefined);
  }, [git.files, selectedPath, diffPath]);

  const refreshPr = async (forceRefresh = false) => {
    const request = ++prRequest.current;
    setLoadingPr(true);
    if (forceRefresh) setErr(null);
    try {
      const ov = await api.gitPr(sessionId, undefined, forceRefresh);
      if (request !== prRequest.current) return;
      setPrOv(ov);
      setCheckedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      if (forceRefresh && ov.forge.authOk) {
        setOkNotice(`已连接 ${ov.forge.provider === 'gitlab' ? 'GitLab' : 'GitHub'}（${ov.forge.host}）`);
        onCommitted();
      }
    } catch (e) {
      if (request === prRequest.current) setErr((e as Error).message);
    } finally {
      if (request === prRequest.current) setLoadingPr(false);
    }
  };

  useEffect(() => {
    void refreshPr();
  }, [sessionId, branch]);

  useEffect(() => {
    if (tab !== 'local' || git.clean) { setDiffText(''); return; }
    let cancelled = false;
    setLoadingDiff(true);
    void api.gitDiff(sessionId, diffPath)
      .then((r) => { if (!cancelled) setDiffText(r.diff); })
      .catch((e: Error) => { if (!cancelled) { setDiffText(''); setErr(e.message); } })
      .finally(() => { if (!cancelled) setLoadingDiff(false); });
    return () => { cancelled = true; };
  }, [sessionId, tab, diffPath, git]);

  const toggleFiles = (paths: string[], checked: boolean) => {
    setCheckedPaths((prior) => {
      const next = new Set(prior);
      for (const path of paths) {
        if (checked) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  };

  const runAction = async (action: NonNullable<typeof operation>, work: () => Promise<string>) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setOperation(action);
    setErr(null);
    setOkNotice(null);
    try {
      setOkNotice(await work());
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      if (action !== 'message') {
        try { onCommitted(await api.gitStatus(sessionId)); }
        catch { onCommitted(); }
      }
      setOperation(null);
      actionLock.current = false;
    }
  };

  const doCommit = async () => {
    if (!isCommitReady) return;
    await runAction('commit', async () => {
      const r = await api.gitCommit(sessionId, msg.trim(), selectedFiles.map((file) => file.path));
      setMsg('');
      setCheckedPaths(new Set());
      return `已提交 ${selectedFiles.length} 个文件 · ${r.sha}`;
    });
  };

  const generateCommitMessage = async () => {
    if (!selectedFiles.length || blockedCommit) return;
    await runAction('message', async () => {
      const { message } = await api.gitCommitMessage(sessionId, selectedFiles.map((file) => file.path));
      setMsg(message);
      return '已生成提交消息，可以编辑后提交';
    });
  };

  const doPull = () => runAction('pull', async () => {
    const result = await api.gitPull(sessionId);
    return result.updated ? `已从 ${result.upstream} 拉取最新代码` : `当前分支已包含 ${result.upstream} 的最新提交`;
  });

  const doPush = () => runAction('push', async () => {
    const r = await api.gitPush(sessionId);
    void refreshPr();
    return `已推送至 ${r.remote}/${r.branch}`;
  });

  const doCreatePr = async () => {
    if (!prTitle.trim() || !branch || branch === targetBranch) return;
    await runAction('create', async () => {
      const r = await api.gitPrCreate(sessionId, {
        title: prTitle.trim(),
        body: prBody.trim(),
        base: targetBranch,
        draft: prDraft,
      });
      setNewRequest(false);
      await refreshPr();
      return `已创建 ${r.provider === 'gitlab' ? 'MR !' : 'PR #'}${r.number} · ${r.title}`;
    });
  };

  const toggleCiLog = async (c: PrCheckItem, idx: number) => {
    const key = c.jobId ?? `${c.name}-${idx}`;
    if (expandedLogKey === key) {
      setExpandedLogKey(null);
      return;
    }
    setExpandedLogKey(key);
    if (ciLogsMap[key] && !ciLogsMap[key].loading) return;
    setCiLogsMap((m) => ({ ...m, [key]: { loading: true, text: '' } }));
    try {
      const r = await api.gitCiLogs(sessionId, {
        prNumber: prOv?.pr?.number,
        jobId: c.jobId,
        runId: c.runId,
        checkName: c.name,
        tailLines: 160,
      });
      setCiLogsMap((m) => ({ ...m, [key]: { loading: false, text: r.log } }));
    } catch (e) {
      setCiLogsMap((m) => ({ ...m, [key]: { loading: false, text: `读取日志失败：${(e as Error).message}` } }));
    }
  };

  const doReply = async (body: string, commentId?: string) => {
    if (!body.trim() || sendingReply) return;
    setSendingReply(true);
    setErr(null);
    try {
      await api.gitPrReply(sessionId, { prNumber: prOv?.pr?.number, body: body.trim(), commentId });
      if (commentId) {
        setReplyTargetId(null);
        setReplyText('');
      } else {
        setNewComment('');
      }
      setOkNotice('回复已发送');
      await refreshPr();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSendingReply(false);
    }
  };

  const doMerge = async () => {
    const pr = prOv?.pr;
    if (!pr || pr.state !== 'OPEN' || actionLock.current) return;
    const prefix = prOv?.forge.provider === 'gitlab' ? '!' : '#';
    if (!confirm(`确认以 ${mergeMethod} 方式合并 ${prefix}${pr.number}（${pr.headBranch} → ${pr.baseBranch}）？`)) return;
    await runAction('merge', async () => {
      await api.gitPrMerge(sessionId, { prNumber: pr.number, method: mergeMethod, deleteRemoteBranch });
      await refreshPr();
      return `已将 ${prefix}${pr.number} 合并到 ${pr.baseBranch}`;
    });
  };

  const pr = prOv?.pr ?? null;
  const forge = prOv?.forge;
  const isGitlab = forge?.provider === 'gitlab';
  const prNoun = isGitlab ? 'MR' : 'PR';
  const prPrefix = isGitlab ? '!' : '#';

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !operation) onClose(); }}>
      <div className="dialog git-dialog" role="dialog" aria-modal="true" aria-label="Git 工作台">
        <header className="git-workbench-head">
          <div className="dialog-icon file" aria-hidden="true">
            <svg width="21" height="21" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><circle cx="4.5" cy="4" r="1.75" /><circle cx="4.5" cy="12" r="1.75" /><circle cx="11.5" cy="6" r="1.75" /><path d="M4.5 5.75v4.5M11.5 7.75c0 2.2-2 2.5-7 2.5" /></svg>
          </div>
          <div className="git-workbench-title">
            <div className="dialog-title">Git 工作台</div>
            <span className="muted small">{forge?.repoSlug ?? git.repoRoot?.split(/[\\/]/).at(-1)}</span>
          </div>
          <div className="git-tabs" aria-label="工作台视图">
            <button className={`git-tab ${tab === 'local' ? 'on' : ''}`} aria-pressed={tab === 'local'} onClick={() => setTab('local')}>
              本地变更{git.files.length > 0 ? ` · ${git.files.length}` : ''}
            </button>
            <button className={`git-tab ${tab === 'pr' ? 'on' : ''}`} aria-pressed={tab === 'pr'} onClick={() => setTab('pr')}>
              {pr ? `${prNoun} ${prPrefix}${pr.number}` : `创建 ${prNoun}`}
            </button>
          </div>
          <button type="button" className="git-workbench-close" aria-label="关闭 Git 工作台" disabled={!!operation} onClick={onClose}>×</button>
        </header>

        <div className="git-sync-bar">
          <div className="git-sync-branch">
            <div className="git-sync-branch-name"><code title={branch ?? '游离 HEAD'}>{branch ?? '游离 HEAD'}</code>{git.isWorktree && <span className="git-wt-tag">Worktree</span>}</div>
            <div className="git-sync-meta">
              <span title={git.upstream}>{git.upstream || (git.remote ? '尚未关联上游分支' : '尚未配置远端')}</span>
              {git.upstream && <span className="git-sync-counts"><span title="待拉取的提交">↓ {git.behind}</span><span title="待推送的提交">↑ {git.ahead}</span></span>}
            </div>
          </div>
          <div className="git-sync-actions">
            <button className="btn-outline git-sync-action" disabled={!!operation || !branch || !git.upstream} title={!git.upstream ? '首次推送后可以拉取上游' : `拉取 ${git.upstream} 的最新提交`} onClick={() => void doPull()}>
              <span aria-hidden="true">↓</span>{operation === 'pull' ? '正在拉取…' : '拉取最新'}
            </button>
            <button className="btn-outline git-sync-action" disabled={!!operation || !branch || !git.remote} title={git.upstream ? `推送至 ${git.upstream}` : '推送当前分支并关联上游'} onClick={() => void doPush()}>
              <span aria-hidden="true">↑</span>{operation === 'push' ? '正在推送…' : git.upstream ? '推送' : '首次推送'}
            </button>
            <button className="btn-outline git-sync-action git-refresh" aria-label="刷新 Git 状态" title="刷新 Git 状态" disabled={!!operation} onClick={() => void runAction('refresh', async () => { if (tab === 'pr') await refreshPr(); return '已刷新仓库状态'; })}>↻</button>
          </div>
        </div>

        {err && <div className="git-feedback error" role="alert">{err}</div>}
        {okNotice && !err && <div className="git-feedback success" role="status">{okNotice}</div>}

        {tab === 'local' ? (
          git.clean ? (
            <div className="git-clean-box">
              <div className="git-clean-mark" aria-hidden="true">✓</div>
              <strong>工作区干净</strong>
              <button className="btn-outline" onClick={() => setTab('pr')}>
                {pr ? `查看 ${prNoun} ${prPrefix}${pr.number}` : `创建 ${prNoun}`}
              </button>
            </div>
          ) : (
            <div className="git-local-wrap">
              <div className="git-local-split">
                <aside className="git-file-sidebar">
                  <div className="git-fs-head">
                    <span className="git-fs-title">变更文件 ({git.files.length})</span>
                    {(() => {
                      const totAdd = git.files.reduce((s, f) => s + (f.added ?? 0), 0);
                      const totDel = git.files.reduce((s, f) => s + (f.removed ?? 0), 0);
                      return (totAdd > 0 || totDel > 0) ? (
                        <span className="git-fs-stat">
                          {totAdd > 0 && <span className="dv-stat-add">+{totAdd}</span>}
                          {totDel > 0 && <span className="dv-stat-del">−{totDel}</span>}
                        </span>
                      ) : null;
                    })()}
                  </div>
                  <div className="git-fs-search">
                    <input className="git-fs-input" aria-label="筛选变更文件" placeholder="筛选文件…" value={fileFilter} onChange={(e) => setFileFilter(e.target.value)} />
                    {fileFilter && <button type="button" className="fd-clear" aria-label="清除筛选" onClick={() => setFileFilter('')}>×</button>}
                  </div>
                  <label className="git-select-all">
                    <input ref={selectAllRef} type="checkbox" checked={allVisibleSelected} disabled={!!operation || !visibleFiles.length} onChange={(e) => toggleFiles(visibleFiles.map((file) => file.path), e.target.checked)} />
                    <span>{query ? '选择筛选结果' : '选择全部文件'}</span>
                    <span className="git-selected-count">{selectedFiles.length} 项已选</span>
                  </label>
                  <div className="git-fs-list">
                    <button
                      type="button"
                      className={`git-fs-item all ${selectedPath === undefined ? 'on' : ''}`}
                      onClick={() => setSelectedPath(undefined)}
                    >
                      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                        <path d="M2.5 4h11M2.5 8h11M2.5 12h7" />
                      </svg>
                      <span className="git-fs-name">全部变更</span>
                      <span className="git-fs-badge-num">{git.files.length}</span>
                    </button>
                    {visibleFiles.map((f) => {
                        const slash = f.path.lastIndexOf('/');
                        const base = slash >= 0 ? f.path.slice(slash + 1) : f.path;
                        const dir = slash >= 0 ? f.path.slice(0, slash) : '';
                        return (
                          <div key={f.path} className={`git-file-choice ${selectedPath === f.path ? 'on' : ''}`}>
                            <input type="checkbox" aria-label={`选择 ${f.path}`} checked={checkedPaths.has(f.path)} disabled={!!operation} onChange={(e) => toggleFiles([f.path], e.target.checked)} />
                            <button
                              type="button"
                              className={`git-fs-item ${selectedPath === f.path ? 'on' : ''}`}
                              onClick={() => setSelectedPath(f.path)}
                              title={f.previousPath ? `${f.previousPath} → ${f.path}` : f.path}
                            >
                              <span className={`dv-badge st-${f.status === '?' ? 'A' : f.status}`} title={f.status === 'U' ? '冲突' : f.staged ? '已暂存' : undefined}>{f.status}</span>
                              <span className="git-fs-text">
                                <span className="git-fs-base">{base}</span>
                                {dir && <span className="git-fs-dir">{dir}</span>}
                              </span>
                              {(f.added !== undefined || f.removed !== undefined) && (
                                <span className="git-fs-counts">
                                  {(f.added ?? 0) > 0 && <span className="dv-stat-add">+{f.added}</span>}
                                  {(f.removed ?? 0) > 0 && <span className="dv-stat-del">−{f.removed}</span>}
                                </span>
                              )}
                            </button>
                          </div>
                        );
                      })}
                    {query && !visibleFiles.length && <span className="git-search-empty muted small">没有匹配的文件</span>}
                  </div>
                </aside>
                <div className="git-diff-pane">
                  {loadingDiff ? (
                    <div className="dv-empty muted small">正在加载 Diff…</div>
                  ) : diffText ? (
                    <DiffViewer text={diffText} showToolbar showFileHeaders onOpenFile={onPreviewFile} />
                  ) : (
                    <div className="dv-empty muted small">（无可展示的文本 Diff）</div>
                  )}
                </div>
              </div>
              <form className="git-commit-bar" onSubmit={(e) => { e.preventDefault(); if (!operation) void doCommit(); }}>
                <div className="git-commit-text">
                  <strong>提交变更</strong>
                  <span className="muted small">{blockedCommit ? '请先处理冲突文件' : selectedFiles.length ? `将 ${selectedFiles.length} 个文件提交到 ${branch ?? '当前 HEAD'}` : '勾选左侧要提交的文件'}</span>
                </div>
                <input className="input" aria-label="提交说明" placeholder="输入提交说明" disabled={!!operation} value={msg} onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault(); }} />
                <button type="button" className="btn-outline git-commit-review" disabled={!!operation || !selectedFiles.length || blockedCommit} title="用后台小模型总结已勾选文件的改动" onClick={() => void generateCommitMessage()}>
                  {operation === 'message' ? '正在生成…' : 'AI 生成提交消息'}
                </button>
                {onAskAgent && <button type="button" className="btn-outline git-commit-review" disabled={!!operation} onClick={() => onAskAgent('请审查当前工作区的未提交改动，给出改动摘要和建议的提交说明。')}>Kaze 审查</button>}
                <button type="submit" className="btn-primary" disabled={!isCommitReady || !!operation}>
                  {operation === 'commit' ? '正在提交…' : selectedFiles.length ? `提交 ${selectedFiles.length} 个文件` : '提交文件'}
                </button>
              </form>
            </div>
          )
        ) : (
          <div className="git-pr-pane">
            {loadingPr && !prOv ? (
              <div className="muted small" style={{ padding: '18px 4px' }}>正在读取远端仓库与 {prNoun} 状态…</div>
            ) : !forge || forge.provider === 'unknown' || !forge.cliAvailable || !forge.authOk ? (
              <div className="git-forge-hint">
                <div style={{ fontWeight: 600, marginBottom: 4 }}>尚未就绪远端 {prNoun} / CI 工具连接</div>
                <div className="muted small" style={{ lineHeight: 1.6 }}>{forge?.hint ?? '请配置 Git 远端仓库并安装登录 GitHub CLI（gh）或 GitLab CLI（glab）。'}</div>
                <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
                  <button className="btn-outline small" disabled={loadingPr} onClick={() => void refreshPr(true)}>
                    {loadingPr ? '正在重新检测…' : '重新检测'}
                  </button>
                  {checkedAt && !loadingPr && <span className="muted small">上次检测：{checkedAt}</span>}
                </div>
              </div>
            ) : !pr || newRequest ? (
              <div className="git-pr-create">
                <div className="git-sec-head">
                  <b>创建{isGitlab ? '合并请求' : '拉取请求'}</b>
                  {pr && <button className="link small" disabled={!!operation} onClick={() => setNewRequest(false)}>返回 {prNoun} {prPrefix}{pr.number}</button>}
                  {onAskAgent && (
                    <button
                      className="btn-outline small"
                      disabled={!!operation || !branch || branch === targetBranch}
                      onClick={() => onAskAgent(`请检查当前分支相对于 ${targetBranch} 的全部代码改动，总结清晰的标题与变更说明，并用 pr_create 工具推送分支创建 ${prNoun}。`)}
                    >
                      ✨ 让 Kaze 总结并提 {prNoun}
                    </button>
                  )}
                </div>
                {!git.clean && (
                  <div className="muted small" style={{ color: 'var(--warn)' }}>
                    还有 {git.files.length} 个未提交文件。{prNoun} 只包含已提交的改动。
                  </div>
                )}
                <div className="git-pr-route">
                  <div className="git-pr-field">
                    <span>源分支</span>
                    <code title={branch ?? undefined}>{branch ?? '游离 HEAD'}</code>
                  </div>
                  <span className="git-pr-arrow" aria-hidden="true">→</span>
                  <label className="git-pr-field">
                    <span>目标分支</span>
                    <input className="input" placeholder={prOv?.defaultBranch ?? 'main'} value={prBase} disabled={!!operation} onChange={(e) => setPrBase(e.target.value)} />
                  </label>
                </div>
                <label className="git-pr-field">
                  <span>{prNoun} 标题</span>
                  <input
                    className="input"
                    placeholder="用一句话说明改动"
                    value={prTitle}
                    disabled={!!operation}
                    onChange={(e) => setPrTitle(e.target.value)}
                  />
                </label>
                <label className="git-pr-field">
                  <span>变更说明</span>
                  <textarea className="input git-pr-body" rows={4} placeholder="说明改了什么、为什么改、如何验证" value={prBody} disabled={!!operation} onChange={(e) => setPrBody(e.target.value)} />
                </label>
                <div className="git-pr-create-foot">
                  <label className="check small">
                    <input type="checkbox" checked={prDraft} disabled={!!operation} onChange={(e) => setPrDraft(e.target.checked)} />
                    创建为草稿（Draft）
                  </label>
                  <button
                    className="btn-primary"
                    disabled={!prTitle.trim() || !!operation || !branch || branch === targetBranch}
                    onClick={() => void doCreatePr()}
                  >
                    {operation === 'create' ? '正在推送并创建…' : `推送并创建 ${prNoun}`}
                  </button>
                </div>
                {(!branch || branch === targetBranch) && (
                  <div className="muted small" style={{ color: 'var(--warn)' }}>
                    请选择不同的源分支和目标分支。
                  </div>
                )}
              </div>
            ) : (
              <div className="git-pr-detail">
                {/* 1. PR 概览头 */}
                <div className="git-pr-banner">
                  <div className="git-pr-banner-main">
                    <span className={`git-pr-state st-${pr.state.toLowerCase()}`}>
                      {pr.isDraft ? 'DRAFT' : pr.state}
                    </span>
                    <b className="git-pr-title">{prPrefix}{pr.number} {pr.title}</b>
                    {pr.state !== 'OPEN' && branch && <button className="btn-outline small" disabled={!!operation} onClick={() => setNewRequest(true)}>新建 {prNoun}</button>}
                    {pr.mergeable === 'CONFLICTING' && <span className="git-pr-state st-closed">存在冲突</span>}
                  </div>
                  <div className="git-pr-banner-sub muted small">
                    <span><code>{pr.headBranch}</code> → <code>{pr.baseBranch}</code></span>
                    <span>·</span>
                    <button className="link" onClick={() => void refreshPr()}>{loadingPr ? '刷新中…' : '刷新状态'}</button>
                    {pr.url && (
                      <>
                        <span>·</span>
                        <a className="link" href={pr.url} target="_blank" rel="noreferrer">在浏览器打开 ↗</a>
                      </>
                    )}
                  </div>
                </div>

                {/* 2. CI 检查列表与失败日志定位闭环 */}
                <div className="git-sec">
                  <div className="git-sec-head">
                    <b>CI 流水线检查（{pr.checksSummary.total}）</b>
                    <span className="muted small">
                      通过 {pr.checksSummary.passed} · 失败 {pr.checksSummary.failed} · 进行中 {pr.checksSummary.pending}
                    </span>
                  </div>
                  {pr.checks.length === 0 ? (
                    <div className="muted small">暂无关联的 CI 检查记录</div>
                  ) : (
                    <div className="git-checks-list">
                      {pr.checks.map((c, idx) => {
                        const key = c.jobId ?? `${c.name}-${idx}`;
                        const logEntry = ciLogsMap[key];
                        return (
                          <div key={key} className={`git-check-item ${c.status}`}>
                            <div className="git-check-row">
                              <span className={`git-ci-dot ${c.status}`} />
                              <span className="git-check-name">{c.workflow ? `${c.workflow} / ` : ''}{c.name}</span>
                              <span className="spacer" />
                              {c.status === 'fail' && (
                                <>
                                  <button className="link small" onClick={() => void toggleCiLog(c, idx)}>
                                    {expandedLogKey === key ? '收起日志' : '失败日志'}
                                  </button>
                                  {onAskAgent && (
                                    <button
                                      className="btn-outline small git-fix-btn"
                                      onClick={() => onAskAgent(`当前 ${prNoun} ${prPrefix}${pr.number} 的 CI 检查「${c.name}」失败了${c.jobId ? `（job_id=${c.jobId}）` : ''}。请先用 ci_logs 工具拉取失败日志定位根因，修改代码并在本地验证通过后告诉我。`)}
                                    >
                                      🔧 让 Kaze 定位修复
                                    </button>
                                  )}
                                </>
                              )}
                              {c.detailsUrl && (
                                <a className="link muted small" href={c.detailsUrl} target="_blank" rel="noreferrer">详情 ↗</a>
                              )}
                            </div>
                            {expandedLogKey === key && (
                              <pre className="git-ci-log">
                                {logEntry?.loading ? '正在拉取失败步骤日志…' : (logEntry?.text || '（无日志输出）')}
                              </pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 3. Review 评论与行级一键修复回复 */}
                <div className="git-sec">
                  <div className="git-sec-head">
                    <b>代码审查与评论（{pr.comments.length}）</b>
                  </div>
                  {pr.comments.length > 0 && (
                    <div className="git-comments-list">
                      {pr.comments.map((cm) => {
                        const loc = cm.path ? `${cm.path}${cm.line ? `:${cm.line}` : ''}` : null;
                        const replying = replyTargetId === cm.id;
                        return (
                          <div key={cm.id} className="git-comment-card">
                            <div className="git-comment-head">
                              <b>@{cm.author}</b>
                              {loc && <code className="git-comment-loc">{loc}</code>}
                              <span className="spacer" />
                              {cm.kind === 'inline' && (
                                <button className="link small" onClick={() => { setReplyTargetId(replying ? null : cm.id); setReplyText(''); }}>
                                  {replying ? '取消回复' : '回复线程'}
                                </button>
                              )}
                              {onAskAgent && (
                                <button
                                  className="link small"
                                  onClick={() => onAskAgent(
                                    `请处理 ${prNoun} ${prPrefix}${pr.number} 中 @${cm.author}${loc ? ` 在 \`${loc}\`` : ''} 提出的审查意见（comment_id=${cm.id}）：\n\n> ${cm.body.slice(0, 500)}\n\n请阅读相关代码完成修改与验证，并用 pr_comment 回复处理结果。`,
                                  )}
                                >
                                  ✨ 让 Kaze 修改并回复
                                </button>
                              )}
                            </div>
                            <div className="git-comment-body">{cm.body}</div>
                            {replying && (
                              <div className="git-reply-inline">
                                <input
                                  className="input"
                                  placeholder={`回复 @${cm.author} 的行级评论…`}
                                  value={replyText}
                                  onChange={(e) => setReplyText(e.target.value)}
                                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doReply(replyText, cm.id); }}
                                />
                                <button className="btn-primary small" disabled={!replyText.trim() || sendingReply} onClick={() => void doReply(replyText, cm.id)}>
                                  发送
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="git-reply-inline">
                    <input
                      className="input"
                      placeholder={`在 ${prNoun} ${prPrefix}${pr.number} 下发表新评论…`}
                      value={newComment}
                      onChange={(e) => setNewComment(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doReply(newComment); }}
                    />
                    <button className="btn-outline small" disabled={!newComment.trim() || sendingReply} onClick={() => void doReply(newComment)}>
                      发表评论
                    </button>
                  </div>
                </div>

                {/* 4. 合并上线栏（独立 Worktree 同样安全合并） */}
                {pr.state === 'OPEN' && !pr.isDraft && (
                  <div className="git-merge-bar">
                    <select className="input git-merge-select" value={mergeMethod} onChange={(e) => setMergeMethod(e.target.value as PrMergeMethod)}>
                      <option value="squash">Squash 合并（推荐）</option>
                      <option value="merge">普通 Merge 提交</option>
                      <option value="rebase">Rebase 变基合并</option>
                    </select>
                    <label className="check small">
                      <input type="checkbox" checked={deleteRemoteBranch} onChange={(e) => setDeleteRemoteBranch(e.target.checked)} />
                      合并后删除远端分支
                    </label>
                    <span className="spacer" />
                    <button
                      className="btn-primary"
                      disabled={!!operation || pr.mergeable === 'CONFLICTING'}
                      onClick={() => void doMerge()}
                    >
                      {operation === 'merge' ? '合并中…' : `合并 ${prNoun} 上线`}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

      </div>
    </div>
  );
}

/** 新建独立 Git Worktree 弹窗：可自定义分支名与基于分支（留空自动生成），创建后可在同一 Worktree 下开多个会话 */
export function NewWorktreeDialog({ projectPath, projectName, onCreate, onClose }: {
  projectPath: string;
  projectName: string;
  onCreate: (opts: { branch?: string; baseRef?: string }) => Promise<void>;
  onClose: () => void;
}) {
  const [branch, setBranch] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [notRepo, setNotRepo] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void api.gitBranches(projectPath).then((res) => {
      if (!alive) return;
      setLoading(false);
      if (!res.isRepo) {
        setNotRepo(true);
        return;
      }
      setCurrentBranch(res.current);
      setBranches(res.branches);
      if (res.current) setBaseRef(res.current);
    }).catch(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [projectPath]);

  const submit = async () => {
    if (submitting || notRepo) return;
    setSubmitting(true);
    setErr(null);
    try {
      await onCreate({
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
      });
    } catch (e) {
      setErr((e as Error).message);
      setSubmitting(false);
    }
  };

  return (
    <div className="overlay" onClick={(e) => { if (e.target === e.currentTarget && !submitting) onClose(); }}>
      <div className="dialog wt-dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon tool">
            <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="4.5" cy="4" r="1.7" /><circle cx="4.5" cy="12" r="1.7" /><circle cx="11.5" cy="6" r="1.7" />
              <path d="M4.5 5.7v4.6M11.5 7.7c0 2.1-2 2.4-7 2.4" />
            </svg>
          </div>
          <div>
            <div className="dialog-title">新建独立 Worktree</div>
            <div className="muted small">在「{projectName}」下创建一个隔离目录与分支，后续可在这个 Worktree 里开多个对话</div>
          </div>
        </div>

        {notRepo ? (
          <div className="pr-warn">
            <strong>当前文件夹不是 Git 仓库</strong>
            <div className="muted small">请先在项目目录初始化 Git 并至少提交一次（HEAD），再创建独立 Worktree。</div>
          </div>
        ) : (
          <div className="wt-form">
            <label className="wt-field">
              <span className="wt-label">分支名称 <span className="muted">（选填，留空自动生成 kaze/work-xxxxxx）</span></span>
              <input
                className="input"
                autoFocus
                placeholder="例如 feat/login、fix/auth-timeout"
                value={branch}
                disabled={submitting}
                onChange={(e) => setBranch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); void submit(); }
                  else if (e.key === 'Escape' && !submitting) onClose();
                }}
              />
            </label>
            <label className="wt-field">
              <span className="wt-label">基于分支</span>
              <select
                className="input"
                value={baseRef}
                disabled={loading || submitting || branches.length === 0}
                onChange={(e) => setBaseRef(e.target.value)}
              >
                {branches.length === 0 ? (
                  <option value="">{loading ? '正在读取本地分支…' : '当前 HEAD'}</option>
                ) : (
                  branches.map((b) => (
                    <option key={b} value={b}>{b === currentBranch ? `${b}（当前分支）` : b}</option>
                  ))
                )}
              </select>
            </label>
          </div>
        )}

        {err && <div className="err">{err}</div>}

        <div className="dialog-foot">
          <span className="muted small">与主目录代码完全隔离，互不干扰</span>
          <div className="dialog-actions">
            <button className="btn-outline" disabled={submitting} onClick={onClose}>取消</button>
            {!notRepo && (
              <button className="btn-primary" disabled={submitting} onClick={() => void submit()}>
                {submitting ? '正在创建…' : '创建 Worktree'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
