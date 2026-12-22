import { useEffect, useRef, useState } from 'react';
import { CopyButton, formatBytes as bytes } from './bits.tsx';
import { api, type Activity, type ApprovalEvent, type ApprovalMode, type ChangeSummary } from './api.ts';
import { Diff } from './pages.tsx';
import { Masked, ServerIcon } from './servers.tsx';
import { SqlBlock } from './databases.tsx';
import { BrowserCard, HtmlCard } from './rich.tsx';
import { OfficeCard } from './office.tsx';
import type { OfficeFile } from '@kaze/core';
import { ComputerCard } from './computer.tsx';
import { QuestionHistoryCard } from './question-history.tsx';
import { PatchCard, PrCard } from './coding.tsx';
import { isMac } from './platform.ts';
import { usePopover } from './interaction.ts';

// 在文件夹里干活：审批方式选择、执行过的命令、改过的文件（能查看、撤销）、改文件和执行命令的确认弹窗。数据库上执行的 SQL 见 databases.tsx。

export const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export const APPROVAL: Record<ApprovalMode, { label: string; hint: string }> = {
  ask: { label: '每次问我', hint: '只有看文件不问；改文件、执行命令、改你的笔记、用外部工具之前都先问你' },
  auto: { label: '替我审批', hint: 'Kaze 先替你判断：不危险的命令直接执行，在你选的文件夹里改文件也不问；删除文件、改系统设置、往网上发东西、碰密码钥匙这类才问你。改文件夹以外的文件和你的笔记照旧先问' },
  full: { label: '完全放行', hint: '什么都不问，Kaze 可以直接执行任何命令。只在你信任这次任务时用' },
};
const MODES: ApprovalMode[] = ['ask', 'auto', 'full'];

function ShieldIcon({ mode }: { mode: ApprovalMode }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M8 1.75 13 3.6v4.1c0 3.1-2.1 5.6-5 6.55-2.9-.95-5-3.45-5-6.55V3.6Z" />
      {mode === 'ask' && <path d="M6.6 6.4a1.45 1.45 0 1 1 2 1.35c-.4.17-.6.5-.6.9v.2M8 10.9v.05" />}
      {mode === 'auto' && <path d="m5.8 8.1 1.5 1.5 2.9-3.1" />}
      {mode === 'full' && <path d="M8.7 4.9 6.6 8.4h2.8l-2.1 3.5" />}
    </svg>
  );
}

/** 输入框下面的审批方式：一个胶囊按钮，点开向上弹出三档 */
export function ApprovalPicker({ mode, disabled, local, onChange }: { mode: ApprovalMode; disabled?: boolean; local?: boolean; onChange: (m: ApprovalMode) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  usePopover(open, ref, '.ap-pop', () => setOpen(false));
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  return (
    <div className="ap" ref={ref}>
      <button className={`ap-pill ${mode}`} disabled={disabled} aria-expanded={open} aria-haspopup="dialog" title={`${local ? '本机审批' : '审批方式'}：${APPROVAL[mode].label}`} onClick={() => setOpen(!open)}>
        <ShieldIcon mode={mode} />
        <span>{local && '本机 · '}{APPROVAL[mode].label}</span>
        <svg className="mp-caret" width="10" height="10" viewBox="0 0 10 10"><path d="M2 6.5 5 3.5 8 6.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <div className="ap-pop" role="dialog" aria-label="审批方式">
          <div className="mp-section">{local ? '本机审批方式' : '审批方式 · 哪些事要先问你'}</div>
          {MODES.map((m) => (
            <button key={m} className={`ap-item ${m} ${m === mode ? 'on' : ''}`} onClick={() => { onChange(m); setOpen(false); }}>
              <span className="ap-icon"><ShieldIcon mode={m} /></span>
              <span className="ap-text">
                <span className="ap-name">{APPROVAL[m].label}{m === 'auto' && <span className="ap-tag">推荐</span>}</span>
                <span className="ap-hint">{APPROVAL[m].hint}</span>
              </span>
              {m === mode && <svg className="mp-check" viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
            </button>
          ))}
          <div className="ap-foot muted small">只对这个对话生效；新对话的默认值在「设置」里改</div>
        </div>
      )}
    </div>
  );
}

const STATUS: Record<Extract<Activity, { kind: 'command' }>['status'], string> = {
  running: '运行中…', done: '完成', failed: '失败', timeout: '超时，已停止', stopped: '已停止', denied: '你没有同意，没有执行', blocked: '已拦下，没有执行',
};

const seconds = (ms?: number) => (ms == null ? '' : ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`);

/**
 * 一条命令，像 Codex 那样：收起时一行（命令 + 状态），点开看完整的命令和全部输出，都能复制。
 * 正在跑的命令自动展开、输出滚到底；跑完自动收起（用户自己点开过就不动）。
 */
function CommandBlock({ a, showLocalScope, onAllowWrite }: { a: Extract<Activity, { kind: 'command' }>; showLocalScope?: boolean; onAllowWrite?: () => void }) {
  const running = a.status === 'running';
  const [open, setOpen] = useState(running);
  const [touched, setTouched] = useState(false);
  const outRef = useRef<HTMLPreElement>(null);
  const output = a.output.replace(/\s+$/, '');
  const lineCount = output ? output.split('\n').length : 0;
  const firstLine = a.command.split('\n')[0];
  const failed = a.status === 'failed' || a.status === 'timeout';
  useEffect(() => {
    if (!running && !touched) setOpen(false);
  }, [running, touched]);
  useEffect(() => {
    if (running) outRef.current?.scrollTo({ top: outRef.current.scrollHeight });
  }, [a.output, running]);
  const status = failed && a.exitCode != null ? `退出码 ${a.exitCode}` : STATUS[a.status];
  return (
    <div className={`cmd ${a.status} ${open ? 'open' : ''}`}>
      <button className="cmd-head" aria-expanded={open} onClick={() => { setOpen(!open); setTouched(true); }}>
        <svg className="cmd-caret" width="9" height="9" viewBox="0 0 10 10" aria-hidden><path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {a.server && <span className="cmd-server" title={`在服务器 ${a.server} 上`}><ServerIcon size={12} />{a.server}</span>}
        {!a.server && showLocalScope && <span className="cmd-server">本机</span>}
        <span className="cmd-verb">{running ? '正在执行' : a.status === 'blocked' ? '拦下了' : a.status === 'denied' ? '没有执行' : '执行了'}</span>
        <code className="cmd-text">{firstLine}{a.command.includes('\n') ? ' …' : ''}</code>
        <span className={`cmd-status ${a.status}`}>
          {running && <span className="cmd-spin" />}
          {status}
          {!running && a.durationMs != null && a.status !== 'denied' && <span className="cmd-time"> · {seconds(a.durationMs)}</span>}
        </span>
        {a.sandboxed && <span className="cmd-sb" title="命令在 OS 级沙箱内执行：仅允许写入工作文件夹与临时缓存">沙箱</span>}
        {a.auto && <span className="cmd-auto" title={`Kaze 替你批准了：${a.auto}`}>已替你批准</span>}
        {a.readOnly && <span className="cmd-ro" title="只是查看，不改东西，没问你直接执行">只看</span>}
      </button>
      {a.status === 'blocked' && (
        <div className="cmd-blocked">
          <span>{a.note}</span>
          {a.blocked === 'readonly' && onAllowWrite && <button className="link" onClick={onAllowWrite}>这个对话改成「每步问我」</button>}
        </div>
      )}
      {open && (
        <div className="cmd-body">
          <div className="cmd-section">
            <div className="cmd-label">
              <span>命令{a.server ? <span className="muted">　在服务器 <code>{a.server}</code> 上</span> : a.cwd ? <span className="muted">　在 <code>{a.cwd}</code></span> : null}</span>
              <CopyButton text={a.command} label="复制命令" />
            </div>
            <pre className="cmd-input"><span className="cmd-prompt">$ </span>{a.command}</pre>
            {a.auto && <div className="cmd-auto-why">没有问你，Kaze 替你批准了：{a.auto}</div>}
          </div>
          {a.status !== 'denied' && a.status !== 'blocked' && (
            <div className="cmd-section">
              <div className="cmd-label">
                <span>输出{lineCount ? `（${lineCount} 行${a.output.length >= 20_000 ? '，只保留了最后一部分' : ''}）` : ''}</span>
                {!!output && <CopyButton text={output} label="复制输出" />}
              </div>
              <pre className="cmd-out" ref={outRef}>{output ? <Masked text={output} /> : running ? '等待输出…' : '（没有输出）'}</pre>
              {a.spillPath && <div className="cmd-spill muted small">完整输出已自动保存到 <code>{a.spillPath}</code></div>}
              {a.note && <div className="cmd-note">{a.note}</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 一个改过的文件：路径、增删行数、查看改动、撤销；点路径可直接预览全文 */
function FileRow({ a, change, onView, onRevert, onPreview }: {
  a: Extract<Activity, { kind: 'file' }>; change?: ChangeSummary;
  onView: () => void; onRevert: () => void; onPreview?: (path: string) => void;
}) {
  const reverted = change?.reverted;
  const canPreview = !!onPreview && !a.server && !a.isDeleted;
  return (
    <div className={`file-row ${reverted ? 'reverted' : ''}`}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
      <span className="file-verb">{a.isDeleted ? '删除' : a.isNew ? '新建' : '修改'}</span>
      {a.server && <span className="cmd-server" title={`服务器 ${a.server} 上的文件${a.backup ? `；改之前备份在 ${a.backup}` : ''}`}><ServerIcon size={12} />{a.server}</span>}
      {canPreview ? (
        <button className="file-path-btn" title={`${a.path}\n点一下直接预览全文`} onClick={() => onPreview(a.path)}>
          <code className="file-path">{a.path}</code>
        </button>
      ) : (
        <code className="file-path" title={a.backup ? `${a.path}\n改之前备份在 ${a.backup}` : a.path}>{a.path}</code>
      )}
      <span className="file-stat"><span className="add">+{a.added}</span> <span className="del">−{a.removed}</span></span>
      <span className="spacer" />
      {canPreview && <button className="link" onClick={() => onPreview(a.path)}>预览</button>}
      <button className="link" onClick={onView}>查看改动</button>
      {reverted ? <span className="muted small">已撤销</span> : <button className="link" disabled={change ? !change.canRevert : false} title={change && !change.canRevert ? '这个文件之后又被改过了' : '恢复成改之前的样子'} onClick={onRevert}>撤销</button>}
    </div>
  );
}

const TRANSFER_STATUS: Record<Extract<Activity, { kind: 'transfer' }>['status'], string> = {
  running: '正在传', done: '完成', failed: '没有成功', stopped: '已停止', denied: '你没有同意，没有传', blocked: '已拦下，没有传',
};

/** 电脑和服务器之间传的一个文件：一行（从哪 → 到哪），传的时候下面一条进度；下载好的能在访达里找到 */
function TransferRow({ a, onAllowWrite }: { a: Extract<Activity, { kind: 'transfer' }>; onAllowWrite?: () => void }) {
  const running = a.status === 'running';
  const up = a.direction === 'upload';
  const pct = a.size ? Math.min(100, Math.floor((a.sent / a.size) * 100)) : null;
  const note = a.status === 'done' ? (a.backup ? `服务器上原来的同名文件备份在 ${a.backup}` : '') : a.note;
  const verb = running ? (up ? '正在上传' : '正在下载') : a.status === 'done' ? (up ? '上传了' : '下载了') : a.status === 'blocked' ? '拦下了' : up ? '没有上传' : '没有下载';
  const name = (p: string) => p.split(/[\\/]/).pop();
  return (
    <div className={`transfer-row ${a.status}`}>
      <div className="transfer-line">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          {up ? <path d="M8 10.5V2.5M4.75 5.5 8 2.25l3.25 3.25" /> : <path d="M8 2.5v8M4.75 7.5 8 10.75l3.25-3.25" />}
          <path d="M2.75 10v2.25c0 .83.67 1.5 1.5 1.5h7.5c.83 0 1.5-.67 1.5-1.5V10" />
        </svg>
        <span className="cmd-server" title={`${up ? '传到' : '来自'}服务器 ${a.server}`}><ServerIcon size={12} />{a.server}</span>
        <span className="file-verb">{verb}</span>
        <code className="file-path" title={`电脑上：${a.localShow}\n服务器上：${a.remote}`}>{up ? `${name(a.localShow)} → ${a.remote}` : `${a.remote} → ${a.localShow}`}</code>
        <span className="spacer" />
        <span className={`cmd-status ${a.status}`}>
          {running && <span className="cmd-spin" />}
          {running ? (a.size != null ? `${bytes(a.sent)} / ${bytes(a.size)} · ${pct}%` : bytes(a.sent)) : a.status === 'done' && a.size != null ? bytes(a.size) : TRANSFER_STATUS[a.status]}
          {a.status === 'done' && a.durationMs != null && <span className="cmd-time"> · {seconds(a.durationMs)}</span>}
        </span>
        {!up && a.status === 'done' && <button className="link" onClick={() => void window.kaze.showFile(a.local)}>{isMac ? '在访达中显示' : '在文件夹中显示'}</button>}
      </div>
      {running && <div className="transfer-bar"><span style={{ width: `${pct ?? 0}%` }} /></div>}
      {!running && note && (
        <div className="transfer-note">
          <span>{note}</span>
          {a.blocked === 'readonly' && onAllowWrite && <button className="link" onClick={onAllowWrite}>这个对话改成「每步问我」</button>}
        </div>
      )}
    </div>
  );
}

const TODO_STATUS = { pending: '还没开始', in_progress: '正在做', completed: '做完了' } as const;

/** Kaze 列的步骤清单：做完的打勾，正在做的那一步加粗 */
function TodoCard({ a }: { a: Extract<Activity, { kind: 'todo' }> }) {
  if (!a.items.length) return null;
  const done = a.items.filter((t) => t.status === 'completed').length;
  return (
    <div className="todo-card">
      <div className="todo-head">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6.5 4h7M6.5 8h7M6.5 12h7" /><path d="m2.5 4 .9.9 1.6-1.8M2.5 8h2.5M2.5 12h2.5" /></svg>
        <b>计划</b>
        <span>做完 {done}/{a.items.length}</span>
      </div>
      <ul className="todo-list">
        {a.items.map((t, i) => (
          <li key={i} className={t.status} title={TODO_STATUS[t.status]}>
            <span className="todo-mark" aria-label={TODO_STATUS[t.status]}>
              {t.status === 'completed' && <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m2 5.2 2 2 4-4.4" /></svg>}
            </span>
            <span className="todo-text">{t.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const PROC_STATUS: Record<Extract<Activity, { kind: 'process' }>['status'], string> = {
  running: '运行中', exited: '已退出', stopped: '已停止', denied: '未启动',
};

/** 后台常驻进程卡片（start_background / stop_process） */
function ProcessCard({ a }: { a: Extract<Activity, { kind: 'process' }> }) {
  const [open, setOpen] = useState(false);
  const firstLine = a.command.split('\n')[0];
  return (
    <div className={`cmd proc ${a.status} ${open ? 'open' : ''}`}>
      <button className="cmd-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg className="cmd-caret" width="9" height="9" viewBox="0 0 10 10" aria-hidden><path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className="cmd-verb">{a.status === 'stopped' ? '停止后台' : '后台服务'}</span>
        <code className="cmd-text">{firstLine}</code>
        {a.procId && <span className="muted small">#{a.procId}</span>}
        <span className={`cmd-status ${a.status === 'running' ? 'done' : a.status === 'exited' ? 'failed' : 'stopped'}`}>
          {PROC_STATUS[a.status]}
          {a.status === 'exited' && a.exitCode != null ? ` (${a.exitCode})` : ''}
        </span>
        {a.sandboxed && <span className="cmd-sb" title="后台进程在 OS 级沙箱内执行">沙箱</span>}
      </button>
      {!!a.urls?.length && (
        <div className="proc-urls">
          {a.urls.map((u) => (
            <a key={u} className="proc-url" href={u} target="_blank" rel="noreferrer">{u}</a>
          ))}
        </div>
      )}
      {open && a.output && (
        <div className="cmd-body">
          <div className="cmd-section">
            <div className="cmd-label">
              <span>初始输出{a.cwd ? <span className="muted">　在 <code>{a.cwd}</code></span> : null}</span>
              <CopyButton text={a.output} label="复制输出" />
            </div>
            <pre className="cmd-out"><Masked text={a.output.trim()} /></pre>
          </div>
        </div>
      )}
    </div>
  );
}

/** 单会话只读子 Agent 卡片（spawn_subagent） */
function SubagentCard({ a }: { a: Extract<Activity, { kind: 'subagent' }> }) {
  const [open, setOpen] = useState(false);
  const badge = a.mode === 'review' ? '独立审查' : '只读调研';
  return (
    <div className={`cmd subagent ${a.status} ${open ? 'open' : ''}`}>
      <button className="cmd-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg className="cmd-caret" width="9" height="9" viewBox="0 0 10 10" aria-hidden><path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span className={`subagent-badge ${a.mode}`}>{badge}</span>
        <span className="cmd-text">{a.task}</span>
        <span className={`cmd-status ${a.status === 'done' ? 'done' : 'failed'}`}>
          {a.status === 'done' ? `完成 · ${a.toolsCount} 次工具` : '失败'}
          <span className="cmd-time"> · {seconds(a.durationMs)}</span>
        </span>
      </button>
      {open && (
        <div className="cmd-body">
          <div className="cmd-section">
            <div className="cmd-label">
              <span>子代理结论</span>
              <CopyButton text={a.summary} label="复制结论" />
            </div>
            <pre className="cmd-out subagent-out">{a.summary}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

/** 一轮回答里执行的命令、改过的文件和步骤清单 */
export function ActivityList({ items, changes, onView, onRevert, onPreviewFile, onPreviewOffice, onAllowWrite, showLocalScope }: {
  items: Activity[]; changes: Map<number, ChangeSummary>;
  onView: (changeId: number) => void; onRevert: (changeId: number) => void;
  onPreviewFile?: (path: string) => void;
  onPreviewOffice?: (file: OfficeFile) => void;
  showLocalScope?: boolean;
  /** 服务器、数据库「只看」拦下了命令或 SQL：把这个对话改成「每步问我」（已经不是只看就不给） */
  onAllowWrite?: () => void;
}) {
  return (
    <div className="activity">
      {items.map((a) => a.kind === 'word' || a.kind === 'pdf' || a.kind === 'ppt' || a.kind === 'excel'
        ? <OfficeCard key={a.id} file={a} onPreview={onPreviewOffice} />
        : a.kind === 'command'
        ? <CommandBlock key={a.id} a={a} onAllowWrite={onAllowWrite} showLocalScope={showLocalScope} />
        : a.kind === 'todo'
          ? <TodoCard key="todo" a={a} />
          : a.kind === 'sql'
            ? <SqlBlock key={a.id} a={a} onAllowWrite={onAllowWrite} />
            : a.kind === 'transfer'
              ? <TransferRow key={a.id} a={a} onAllowWrite={onAllowWrite} />
              : a.kind === 'html'
                ? <HtmlCard key={a.id} a={a} />
                : a.kind === 'browser'
                  ? <BrowserCard key={a.id} a={a} />
                  : a.kind === 'computer'
                    ? <ComputerCard key={a.id} a={a} />
                  : a.kind === 'process'
                    ? <ProcessCard key={a.id} a={a} />
                    : a.kind === 'subagent'
                      ? <SubagentCard key={a.id} a={a} />
                      : a.kind === 'patch'
                        ? <PatchCard key={a.id} a={a} changes={changes} onView={onView} onRevert={onRevert} onPreview={onPreviewFile} />
                        : a.kind === 'question'
                          ? <QuestionHistoryCard key={a.id} items={a.items} skipped={a.skipped} />
                          : a.kind === 'pr'
                            ? <PrCard key={a.id} a={a} />
                            : <FileRow key={a.id} a={a} change={changes.get(a.changeId)} onView={() => onView(a.changeId)} onRevert={() => onRevert(a.changeId)} onPreview={onPreviewFile} />)}
    </div>
  );
}

/** 查看一个文件改了什么，可以直接撤销 */
export function DiffDialog({ changeId, change, onClose, onRevert }: { changeId: number; change?: ChangeSummary; onClose: () => void; onRevert: () => void }) {
  const [d, setD] = useState<{ path: string; diff: string; isNew: boolean; isDeleted?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void api.changeDiff(changeId).then(setD).catch((e: Error) => setError(e.message)); }, [changeId]);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon file">
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
          </div>
          <div>
            <div className="dialog-title">{d?.isDeleted ? 'Kaze 删除了这个文件' : d?.isNew ? 'Kaze 新建了这个文件' : 'Kaze 改了这个文件'}</div>
            <div className="muted"><code>{d?.path ?? ''}</code></div>
          </div>
        </div>
        {error ? <div className="error">{error}</div> : d ? <Diff text={d.diff} /> : <div className="muted">加载中…</div>}
        <div className="dialog-foot">
          <span className="muted small">{change?.reverted ? '这次改动已经撤销了' : change && !change.canRevert ? '这个文件之后又被改过，不能直接撤销' : d?.isDeleted ? '撤销会恢复这个被删掉的文件' : d?.isNew ? '撤销会删掉这个文件' : '撤销会把文件恢复成改之前的样子'}</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={onClose}>关闭</button>
            {change && !change.reverted && <button className="btn-primary" disabled={!change.canRevert} onClick={onRevert}>撤销这次改动</button>}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 这个对话里改过的所有文件 */
export function ChangesDialog({ changes, onClose, onView, onRevert }: {
  changes: ChangeSummary[]; onClose: () => void; onView: (id: number) => void; onRevert: (id: number) => void;
}) {
  const live = changes.filter((c) => !c.reverted);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon file">
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
          </div>
          <div>
            <div className="dialog-title">这个对话改过的文件</div>
            <div className="muted small">按时间顺序；同一个文件改过几次，要从最后一次开始撤销</div>
          </div>
        </div>
        <div className="changes-list">
          {changes.map((c) => (
            <div key={c.id} className={`file-row ${c.reverted ? 'reverted' : ''}`}>
              <span className="file-verb">{c.isDeleted ? '删除' : c.isNew ? '新建' : '修改'}</span>
              {c.server && <span className="cmd-server" title="服务器上的文件"><ServerIcon size={12} />服务器</span>}
              <code className="file-path" title={c.path}>{c.path}</code>
              <span className="file-stat"><span className="add">+{c.added}</span> <span className="del">−{c.removed}</span></span>
              <span className="muted small">{new Date(c.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
              <span className="spacer" />
              <button className="link" onClick={() => onView(c.id)}>查看</button>
              {c.reverted ? <span className="muted small">已撤销</span> : <button className="link" disabled={!c.canRevert} title={c.canRevert ? '' : '这个文件之后又被改过了'} onClick={() => onRevert(c.id)}>撤销</button>}
            </div>
          ))}
        </div>
        <div className="dialog-foot">
          <span className="muted small">{live.length} 处改动还在 · 执行过的命令的效果没法在这里撤销</span>
          <div className="dialog-actions"><button className="btn-primary" onClick={onClose}>完成</button></div>
        </div>
      </div>
    </div>
  );
}

/** 改文件、执行命令的确认弹窗 */
export function WorkspaceApproval({ req, folder, who = 'Kaze', onAnswer }: {
  /** folder：对话绑定的文件夹名；null 是没有绑定文件夹（直接用电脑）；who：谁要做（群聊里是哪个成员） */
  req: Extract<ApprovalEvent, { kind: 'file_write' | 'command' }>; folder: string | null; who?: string;
  onAnswer: (approve: boolean, remember: boolean) => void;
}) {
  const [remember, setRemember] = useState(false);
  if (req.kind === 'command') {
    const compound = /[;&|<>`$\n\r]/.test(req.command);
    return (
      <div className="overlay">
        <div className="dialog" role="dialog" aria-modal="true">
          <div className="dialog-head">
            <div className="dialog-icon cmd-icon">
              <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m3 4.5 3.5 3.5L3 11.5M8.5 12h4.5" /></svg>
            </div>
            <div>
              <div className="dialog-title">{who} {req.once === 'review' ? '需要你确认操作范围' : req.once === 'git' ? '想执行 Git 操作' : '想在本机执行一条命令'}</div>
              {req.once !== 'review' && <div className="muted small">在 <code>{folder === null ? req.cwd : `${folder}${req.cwd !== '.' ? `/${req.cwd}` : ''}`}</code> 里执行</div>}
            </div>
          </div>
          {req.why && (
            <div className="approval-why">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M8 1.75 13 3.6v4.1c0 3.1-2.1 5.6-5 6.55-2.9-.95-5-3.45-5-6.55V3.6Z" /><path d="M8 5.5v3M8 10.75v.05" /></svg>
              <span>这条要你确认：{req.why}</span>
            </div>
          )}
          {req.reason && <p className="approval-reason">{req.reason}</p>}
          <pre className="args cmd-preview">{!req.once && <span className="cmd-prompt">$ </span>}{req.command}</pre>
          {req.once ? <div className="muted small">仅限本次操作</div> : compound ? (
            <div className="muted small">这条命令连着好几步，每次都会问你</div>
          ) : (
            <label className="check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              本次对话内「{req.prefix}」开头的命令都不再询问
            </label>
          )}
          <div className="dialog-foot">
            <span className="muted small">命令的效果没法撤销，看清楚再允许</span>
            <div className="dialog-actions">
              <button className="btn-outline" onClick={() => onAnswer(false, false)}>不要执行</button>
              <button className="btn-primary" autoFocus onClick={() => onAnswer(true, remember)}>执行</button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon file">
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"><path d="M4 1.75h5.5L12.5 4.75v9.5H4Z" /><path d="M9.5 1.75v3h3" /></svg>
          </div>
          <div>
            <div className="dialog-title">{req.isNew ? `${who} 想${req.outside ? '在你的电脑上' : ''}新建一个文件` : `${who} 想修改${req.outside ? '你电脑上的' : '一个'}文件`}</div>
            <div className="muted"><code>{req.path}</code></div>
          </div>
        </div>
        <Diff text={req.diff} />
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          {req.outside ? '本次对话内改这个文件不再询问' : '本次对话内改这个文件夹里的文件都不再询问'}
        </label>
        <div className="dialog-foot">
          <span className="muted small">允许后也能在对话里撤销</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={() => onAnswer(false, false)}>不要改</button>
            <button className="btn-primary" autoFocus onClick={() => onAnswer(true, remember)}>允许修改</button>
          </div>
        </div>
      </div>
    </div>
  );
}
