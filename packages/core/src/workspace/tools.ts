import { withSuccessMarker } from './checks.ts';
// 看文件、改文件、跨文件补丁、删移文件、语义类型诊断、执行命令与管理后台进程的工具：
// 对话绑定了工作文件夹时限定在文件夹里，没绑定时用整台电脑。
// 改文件和执行命令先过审批（由审批方式决定问不问），改过/删除/移动的文件全部记进 workspace_changes，可以一键撤销或按轮次回退。
import { Type, type Static, type TSchema } from 'typebox';
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import { sha256, unifiedDiff } from '../vault/journal.ts';
import type { ApprovalRequest } from '../agent/approvals.ts';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { WorkspaceError, type Workspace } from './workspace.ts';
import { DOCUMENT_EXT, readDocument } from './documents.ts';
import { countDiff, type Changes } from './changes.ts';
import { commandPrefix, runCommand, shellFor } from './command.ts';
import { concurrentSearch, fastFind, fastGrep } from './search.ts';
import { quickDiagnose } from './diagnostics.ts';
import { sandboxInfo, type SandboxOptions } from './sandbox.ts';
import type { ProcessManager } from './processes.ts';
import type { LspManager } from './lsp.ts';
import { parseCodexPatch, planPatchOperations, type PatchOperation, type PlannedFileWrite } from './patch.ts';
import { discoverSubdirRules } from './rules.ts';
import { runPostEditHooks } from './hooks.ts';
import { prCiLogs, prCreate, prMerge, prReply, prStatus, type PrMergeMethod, type PushedBranch } from './forge.ts';

/** 界面上显示的一步：执行的命令、后台进程、改过的文件、多文件补丁、只读子 Agent、结构化问答等 */
export type Activity =
  | { kind: 'command'; id: string; command: string; output: string; exitCode: number | null;
      status: 'running' | 'done' | 'failed' | 'timeout' | 'stopped' | 'denied' | 'blocked'; cwd?: string; durationMs?: number;
      auto?: string;
      server?: string;
      readOnly?: boolean;
      note?: string;
      blocked?: 'readonly' | 'secret' | 'busy';
      sandboxed?: boolean;
      spillPath?: string }
  | { kind: 'file'; id: string; path: string; changeId: number; added: number; removed: number; isNew: boolean; isDeleted?: boolean;
      server?: string; backup?: string }
  | { kind: 'patch'; id: string; files: { path: string; changeId: number; action: 'add' | 'update' | 'delete'; added: number; removed: number }[] }
  | { kind: 'transfer'; direction: 'upload' | 'download'; id: string; server: string; local: string; localShow: string; remote: string; size: number | null; sent: number;
      status: 'running' | 'done' | 'failed' | 'stopped' | 'denied' | 'blocked'; durationMs?: number; backup?: string; note?: string; blocked?: 'readonly' | 'busy' }
  | { kind: 'todo'; id: string; items: TodoItem[] }
  | { kind: 'sql'; service?: 'redis' | 'kafka'; id: string; database: string; env: 'prod' | 'test'; sql: string;
      status: 'done' | 'failed' | 'timeout' | 'stopped' | 'denied' | 'blocked' | 'skipped';
      readOnly?: boolean; auto?: string; note?: string; error?: string; blocked?: 'readonly';
      columns?: string[]; rows?: (string | null)[][]; total?: number; truncated?: boolean;
      affected?: number | null; durationMs?: number }
  | import('./office.ts').OfficeFile
  | { kind: 'html'; id: string; title: string; html: string; height?: number }
  | { kind: 'browser'; id: string; action: string; url: string; title?: string;
      status: 'done' | 'failed' | 'denied'; steps?: string[]; note?: string;
      screenshot?: string; durationMs?: number }
  | { kind: 'computer'; id: string; action: string; backend?: 'native' | 'dsh';
      status: 'done' | 'failed' | 'denied'; steps?: string[]; note?: string;
      screenshot?: string; durationMs?: number }
  | { kind: 'process'; id: string; procId: string; command: string; cwd?: string;
      status: 'running' | 'exited' | 'stopped' | 'denied'; exitCode?: number | null;
      urls?: string[]; output?: string; sandboxed?: boolean; logPath?: string }
  | { kind: 'subagent'; id: string; mode: 'explore' | 'review'; task: string;
      status: 'done' | 'failed'; toolsCount: number; durationMs: number; summary: string }
  | { kind: 'question'; id: string; items: { question: string; answer: string }[]; skipped?: boolean }
  | { kind: 'pr'; id: string; action: 'create' | 'comment' | 'merge'; provider: 'github' | 'gitlab';
      number: number; title?: string; url: string; detail?: string };

export type TodoItem = { content: string; status: 'pending' | 'in_progress' | 'completed' };

export type FileDelta = Pick<PlannedFileWrite, 'abs' | 'rel' | 'before' | 'after'>;

export type WorkspaceToolContext = {
  sessionId: string;
  workspace: Workspace;
  changes: Changes;
  confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  /** 不许用改文件工具碰的文件（工作文件夹选的是笔记文件夹时，常驻记忆和技能说明）：返回拒绝的原因 */
  protect?: (abs: string) => string | null;
  /** 工作文件夹以外、但用户点名引用过的文件（或命令落盘日志）：返回能读的位置，不让读返回 null */
  readOutside?: (path: string) => { abs: string; rel: string } | null;
  /** 超长命令输出自动落盘目录 */
  spillDir?: string;
  /** OS 级命令沙箱选项（未启用或整台电脑模式下不传） */
  sandbox?: SandboxOptions;
  /** 后台常驻进程管理器 */
  processes?: ProcessManager;
  /** 跨文件语义类型诊断管理器 */
  lsp?: LspManager;
  traceCode?: () => boolean;
  /** 用户指定的单个 Markdown 排版目标 */
  formatPath?: () => string | undefined;
  /** 本会话已读文件的内容哈希（用于 edit_file 防止覆盖外部修改） */
  readHashes?: Map<string, string>;
  /** 本会话已注入过子目录规范（AGENTS.md / CLAUDE.md）的目录集合 */
  seenRuleDirs?: Set<string>;
  /** 本轮有文件被修改/新建/删除时触发（供 preStop Hook 判断是否需要跑门禁） */
  onFilesMutated?: (files: FileDelta[]) => void;
  allowRewrite?: () => boolean;
  restrictDeletion?: () => boolean;
  priorPush?: () => PushedBranch | undefined;
};

const READ_LINES = 2_000;
const READ_CHARS = 60_000;
const LONG_LINE = 2_000;
const DEFAULT_TIMEOUT = 120;
const MAX_TIMEOUT = 600;
const UI_OUTPUT = 20_000;
const READ_ONLY_DOC = 'Word、PPT、PDF、Excel 只能读、不能直接改（改了格式会坏）。可以按用户要求生成新附件，不要用文本工具改写原文件';

const text = (t: string, details: unknown = null): AgentToolResult<unknown> => ({ content: [{ type: 'text', text: t }], details });

function tool<P extends TSchema>(def: {
  name: string; label: string; description: string; parameters: P;
  executionMode?: 'parallel' | 'sequential';
  execute: (params: Static<P>, signal: AbortSignal | undefined, id: string, onUpdate?: AgentToolUpdateCallback<unknown>) => Promise<AgentToolResult<unknown>>;
}): AgentTool<P> {
  return { ...def, executionMode: def.executionMode ?? 'sequential', execute: (id, params, signal, onUpdate) => def.execute(params as Static<P>, signal, id, onUpdate) };
}

/** 解析路径末尾附带的行号区间，例如 src/app.ts:20-50、src/app.ts:20 或 src/app.ts#L20-L50（避开 Windows 盘符 C:\） */
export function parsePathWithRange(raw: string): { path: string; offset?: number; limit?: number } {
  const trimmed = (raw ?? '').trim();
  const hash = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (hash && hash[1]) {
    const start = Math.max(1, Number(hash[2]));
    const end = hash[3] ? Math.max(start, Number(hash[3])) : start + 80;
    return { path: hash[1], offset: start, limit: end - start + 1 };
  }
  const colon = /^(.*?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (colon && colon[1] && !/^[A-Za-z]$/.test(colon[1])) {
    const start = Math.max(1, Number(colon[2]));
    const end = colon[3] ? Math.max(start, Number(colon[3])) : start + 80;
    return { path: colon[1], offset: start, limit: end - start + 1 };
  }
  return { path: trimmed };
}

/** 读取一页文本，给出实际行段和可续读的位置。 */
export function numberLines(f: { rel: string; text: string }, offset?: number, limit?: number, column?: number, maxChars = READ_CHARS): string {
  if (!f.text) return `${f.rel}（空文件）`;
  const lines = f.text.split('\n');
  const start = Math.max(1, Math.floor(offset ?? 1));
  const count = Math.min(Math.max(1, Math.floor(limit ?? READ_LINES)), READ_LINES);
  if (start > lines.length) return `${f.rel} 只有 ${lines.length} 行。`;
  const firstColumn = Math.max(1, Math.floor(column ?? 1));
  if (firstColumn > 1 && firstColumn > lines[start - 1].length) {
    return `${f.rel} 第 ${start} 行只有 ${lines[start - 1].length} 列。`;
  }
  const out: string[] = [];
  let remaining = Math.min(READ_CHARS, Math.max(100, Math.floor(maxChars)));
  let end = start;
  for (let i = start - 1; i < Math.min(lines.length, start - 1 + count); i++) {
    const from = i === start - 1 ? firstColumn - 1 : 0;
    const line = lines[i].slice(from);
    const prefix = `${String(i + 1).padStart(5)}\t`;
    const width = Math.min(LONG_LINE, remaining - prefix.length - 1);
    if (width <= 0 || (line.length > width && width < LONG_LINE && out.length)) break;
    out.push(prefix + line.slice(0, width));
    remaining -= prefix.length + Math.min(line.length, width) + 1;
    end = i + 1;
    if (line.length > width) {
      const nextColumn = from + width + 1;
      return `${f.rel}（第 ${start}–${end} 行，共 ${lines.length} 行${firstColumn > 1 ? `，起始列 ${firstColumn}` : ''}）\n${out.join('\n')}\n…（第 ${end} 行尚未读完，续读用 offset: ${end}, column: ${nextColumn}）`;
    }
  }
  const rest = end < lines.length ? `\n…（接着读用 offset: ${end + 1}）` : '';
  return `${f.rel}（第 ${start}–${end} 行，共 ${lines.length} 行${firstColumn > 1 ? `，起始列 ${firstColumn}` : ''}）\n${out.join('\n')}${rest}`;
}

const withEol = (t: string, crlf: boolean) => (crlf ? t.replace(/\r?\n/g, '\r\n') : t);
const rtrimLine = (s: string) => s.replace(/[ \t]+$/, '');

/** 在文本中应用单次替换：优先精确匹配，失败时仅做行尾空白容错匹配 */
export function applyHunk(source: string, oldRaw: string, newRaw: string, replaceAll: boolean, rel: string): { next: string; fuzzy: boolean } {
  const oldText = oldRaw.replace(/\r\n?/g, '\n');
  const newText = newRaw.replace(/\r\n?/g, '\n');
  if (!oldText) throw new WorkspaceError('old_text 不能为空');
  if (oldText === newText) throw new WorkspaceError('old_text 和 new_text 一样，不用改');

  const exact = source.split(oldText).length - 1;
  if (exact === 1 || (exact > 1 && replaceAll)) {
    return {
      next: replaceAll ? source.split(oldText).join(newText) : source.replace(oldText, () => newText),
      fuzzy: false,
    };
  }
  if (exact > 1) {
    throw new WorkspaceError(`old_text 在 ${rel} 里出现了 ${exact} 次，多带几行上下文让它唯一，或者设 replace_all`);
  }

  const srcLines = source.split('\n');
  const oldLines = oldText.split('\n');
  const oldNorm = oldLines.map(rtrimLine);
  const hits: number[] = [];
  for (let i = 0; i <= srcLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (rtrimLine(srcLines[i + j]) !== oldNorm[j]) { ok = false; break; }
    }
    if (ok) {
      hits.push(i);
      i += oldLines.length - 1;
    }
  }
  if (hits.length === 0) {
    throw new WorkspaceError(`${rel} 里没找到 old_text。先用 read_file 看看现在的内容，原样复制（不要带行号）`);
  }
  if (hits.length > 1 && !replaceAll) {
    throw new WorkspaceError(`old_text（忽略行尾空白后）在 ${rel} 里出现了 ${hits.length} 次，多带几行上下文让它唯一，或者设 replace_all`);
  }
  const newLines = newText.split('\n');
  const out: string[] = [];
  let cursor = 0;
  for (const pos of hits) {
    out.push(...srcLines.slice(cursor, pos), ...newLines);
    cursor = pos + oldLines.length;
  }
  out.push(...srcLines.slice(cursor));
  return { next: out.join('\n'), fuzzy: true };
}

export function workspaceTools(ctx: WorkspaceToolContext): AgentTool<any>[] {
  const ws = ctx.workspace;
  const pc = ws.computer;
  const PLACE = pc ? '电脑上' : '工作文件夹里';
  const PATH = pc ? '文件路径：~/…、绝对路径，或相对主目录的路径' : '相对工作文件夹的路径';
  const DIR = pc ? '目录：~/…、绝对路径，或相对主目录的路径；不填是主目录（范围很大，尽量指定）' : '相对工作文件夹的子目录，不填是根目录';
  const readHashes = ctx.readHashes ?? new Map<string, string>();
  function checkFormatTarget(abs: string, write = false) {
    const path = ctx.formatPath?.();
    if (!path) return;
    if (ws.resolve(path).abs !== abs) throw new WorkspaceError('只允许处理用户指定的 Markdown 文件。');
    if (write && !readHashes.has(abs)) throw new WorkspaceError('排版前请先读取原文件。');
    if (write && !(statSync(abs).mode & 0o222)) throw new WorkspaceError('文件只读，未修改。请确认是否另存副本。');
  }
  const seenRuleDirs = ctx.seenRuleDirs ?? new Set<string>();
  const findOnce = concurrentSearch<Awaited<ReturnType<typeof fastFind>>>();
  const grepOnce = concurrentSearch<Awaited<ReturnType<typeof fastGrep>>>();
  const sbAvailable = !!(ctx.sandbox && sandboxInfo().available);

  /** 对刚写入的文件运行 postEdit Hooks + 语法检查 + 语义类型诊断 */
  const postWriteChecks = async (written: { rel: string; abs: string; after: string }[], signal?: AbortSignal): Promise<string> => {
    if (!written.length) return '';
    const notes: string[] = [];
    const formatted = new Set<string>();
    const hookRes = await runPostEditHooks(ws, written.map((w) => w.rel), {
      onSuccess: rel => formatted.add(rel),
      confirm: ctx.confirm,
      sandbox: ctx.sandbox,
      spillDir: ctx.spillDir,
      signal,
    });
    if (hookRes.notes.length) notes.push(...hookRes.notes);

    const latestFiles: { rel: string; abs: string; content: string }[] = [];
    for (const w of written) {
      if (!existsSync(w.abs)) continue;
      try {
        const target = ws.resolve(w.rel);
        if (target.abs !== w.abs) continue;
        const disk = ws.read(w.rel, target)?.raw;
        if (disk === undefined) continue;
        if (disk !== w.after && formatted.has(w.rel)) {
          readHashes.set(w.abs, sha256(disk));
          ctx.onFilesMutated?.([{ ...w, before: w.after, after: disk }]);
        }
        latestFiles.push({ rel: w.rel, abs: w.abs, content: disk });
      } catch { /* ignore */ }
    }

    for (const f of latestFiles) {
      const diag = await quickDiagnose(f.abs, f.content);
      if (!diag.ok && diag.error) {
        notes.push(`⚠️ ${f.rel} 快速语法检查（${diag.tool}）发现问题：\n${diag.error}`);
      }
    }

    if (ctx.lsp && !pc) {
      const sem = await ctx.lsp.checkFiles(
        ws.root,
        latestFiles.map((f) => ({ absPath: f.abs, content: f.content })),
        { sandbox: ctx.sandbox },
      );
      if (sem.diagnostics.length) {
        const lines = sem.diagnostics.slice(0, 10).map((d) => `  - ${d.file}:${d.line}:${d.col} TS${d.code}: ${d.message}`);
        notes.push(`⚠️ TypeScript 类型检查发现 ${sem.diagnostics.length} 处错误：\n${lines.join('\n')}`);
      }
    }
    return notes.length ? `\n${notes.join('\n')}\n请立即检查并修复。` : '';
  };

  // 审批前检查已有读快照；审批后重新解析路径并核对原文，批量修改先全部复核再落盘。
  const inspect = (files: FileDelta[]) => {
    for (const f of files) {
      const previous = readHashes.get(f.abs);
      if (previous && (f.before === null || previous !== sha256(f.before)))
        throw new WorkspaceError(f.rel + ' 在上次读取后已变化，请重新读取，再做局部修改。');
      if (f.after === null && ctx.restrictDeletion?.()) throw new WorkspaceError('本轮仅允许局部修改，不允许删除或移动文件。');
      if (f.before === null || f.after === null) continue;
      const lines = f.before.split('\n').length;
      if (lines < 60 && f.before.length < 4096) continue;
      const removed = countDiff(unifiedDiff(f.rel, f.before, f.after)).removed;
      if (removed < lines * 0.65 && f.after.length >= f.before.length * 0.35) continue;
      if (!previous || !ctx.allowRewrite?.())
        throw new WorkspaceError(f.rel + ' 这次会替换大部分原文。请先读文件并改用局部编辑，只有用户明确要求重写时才整体替换。');
    }
  };
  const recheck = (files: FileDelta[], signal?: AbortSignal) => {
    if (signal?.aborted) throw new WorkspaceError('操作已停止。');
    for (const {abs, rel, before} of files) {
      const current = ws.resolve(rel);
      if (current.abs !== abs || (ws.read(rel,current)?.raw ?? null)!==before)
        throw new WorkspaceError(rel + ' 在审批期间已变化，本次没有写入，请重新读取。');
    }
  };

  /** 改/写单文件的公共部分：审批 → 写入 → 记改动 → Hooks & 诊断 */
  const save = async (
    id: string, rel: string, abs: string, before: string | null, after: string, summary: string, signal?: AbortSignal, extraNote?: string,
  ): Promise<AgentToolResult<unknown>> => {
    const blocked = ctx.protect?.(abs);
    if (blocked) return text(blocked, {approved:false});
    if (before === after) return text(`${rel} 的内容没有变化，没有写入。`);
    const files = [{abs,rel,before,after}];
    inspect(files);
    const diff = unifiedDiff(rel, before, after);
    const ok = await ctx.confirm({ kind: 'file_write', path: rel, summary, diff, isNew: before === null, outside: pc }, signal);
    if (!ok) return text(`用户没有同意修改 ${rel}，这次没有改。停下来告诉用户你本来打算怎么改，不要换别的办法绕过去。`, { approved: false });
    recheck(files, signal);
    ws.writeRaw(abs, after);
    readHashes.set(abs, sha256(after));
    ctx.onFilesMutated?.(files);
    const changeId = ctx.changes.record({ sessionId: ctx.sessionId, root: ws.root, path: rel, before, after });
    const { added, removed } = countDiff(diff);
    const activity: Activity = { kind: 'file', id, path: rel, changeId, added, removed, isNew: before === null };
    const warn = await postWriteChecks([{ rel, abs, after }], signal);
    return text(`已${before === null ? '新建' : '修改'} ${rel}（+${added} −${removed}）。${extraNote ?? ''}用户可以在界面上撤销这次改动。${warn}`, { activity });
  };

  const tools: AgentTool<any>[] = [
    tool({
      name: 'list_files',
      label: '浏览文件夹',
      executionMode: 'parallel',
      description: pc
        ? '列出电脑上某个目录里的文件和子目录，子目录以 / 结尾。会跳过隐藏文件、node_modules 这类依赖和系统数据目录。'
        : '列出工作文件夹（或其中某个子目录）里的文件和子目录，子目录以 / 结尾。会跳过 node_modules、.git 和各级 .gitignore 里忽略的内容。',
      parameters: Type.Object({
        dir: Type.Optional(Type.String({ description: DIR })),
        depth: Type.Optional(Type.Number({ description: '往下看几层，默认 2，最多 6' })),
      }),
      execute: async ({ dir, depth }) => {
        const sub = dir ? discoverSubdirRules(ws, dir, seenRuleDirs, true) : '';
        return text(ws.list(dir ?? '', depth ?? 2) + sub);
      },
    }),
    tool({
      name: 'find_files',
      label: '找文件',
      executionMode: 'parallel',
      description: pc
        ? '按通配符在电脑上找文件。不带 / 的模式只比文件名、匹配所有层级（比如 *.pdf、*发票*）；带 / 的比相对 dir 的路径。用户说的是某类文件时，先猜可能在的目录（文稿、桌面、下载）再找，比从主目录全找快。'
        : '按通配符找文件，返回相对路径（自动遵守各级 .gitignore）。不带 / 的模式只比文件名、匹配所有层级（比如 *.ts、*config*）；带 / 的比相对路径（比如 src/**/*.test.ts）。',
      parameters: Type.Object({
        pattern: Type.String({ description: '通配符，支持 * ? ** {a,b}' }),
        dir: Type.Optional(Type.String({ description: pc ? `只在这个目录里找。${DIR}` : '只在这个子目录里找' })),
      }),
      execute: async ({ pattern, dir }, signal) => {
        const { files, more, partial } = await findOnce([pattern, dir ?? ''], signal,
          () => fastFind(ws, pattern, dir ?? '', 200, { signal }));
        const note = partial ? '\n…范围太大，只看了一部分。指定一个更具体的目录再找' : '';
        if (!files.length) return text(`没有找到匹配 ${pattern} 的文件。${note}`);
        return text(files.join('\n') + (more ? `\n…还有 ${more} 个，换个更具体的模式` : '') + note);
      },
    }),
    tool({
      name: 'grep',
      label: '搜索内容',
      executionMode: 'parallel',
      description: `在${PLACE}的文本文件里高速搜索（正则表达式，自动遵守各级 .gitignore）。默认返回「路径:行号: 内容」；支持 context 显示匹配前后上下文行，或 files_only 只列命中文件。只搜纯文本文件，Word、PPT、PDF、Excel 用 read_file 读。${pc ? '尽量指定目录，从主目录全搜很慢。' : ''}`,
      parameters: Type.Object({
        pattern: Type.String({ description: '正则表达式，比如 function\\s+login 或 TODO' }),
        path: Type.Optional(Type.String({ description: pc ? `只搜这个目录或文件。${DIR}` : '只搜这个子目录或文件' })),
        glob: Type.Optional(Type.String({ description: '只搜匹配的文件，比如 *.py' })),
        ignore_case: Type.Optional(Type.Boolean({ description: '不区分大小写' })),
        context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: '匹配行前后的上下文行数（0-5，追踪代码时默认 2，其他默认 0）' })),
        files_only: Type.Optional(Type.Boolean({ description: '只返回命中文件路径，不输出具体匹配行' })),
      }),
      execute: async ({ pattern, path, glob, ignore_case, context, files_only }, signal) => {
        const lines = context ?? (!pc && ctx.traceCode?.() && !files_only ? 2 : 0);
        const { hits, files, more, partial, literal } = await grepOnce(
          [pattern, path ?? '', glob ?? '', !!ignore_case, lines, !!files_only], signal,
          () => fastGrep(ws, pattern, { path, glob, ignoreCase: ignore_case, context: lines, filesOnly: files_only, signal }));
        const note = `${partial ? '\n…搜索未完成，只返回已扫描部分的结果。可缩小目录或文件范围重试。' : ''}${literal ? '\n此表达式不受支持，已按字面文本搜索。' : ''}`;
        if (!hits.length) return text(`${partial ? '已扫描部分未找到' : '没有搜到'} ${pattern}。${note}`);
        const header = files_only
          ? `共 ${files}${more ? '+' : ''} 个文件命中：`
          : `${files} 个文件里搜到结果${more ? '（已达上限）' : ''}：`;
        return text(`${header}\n${hits.join('\n')}${more ? '\n…结果太多，只列了前面的，可以缩小范围' : ''}${note}`);
      },
    }),
    tool({
      name: 'read_file',
      label: '读文件',
      executionMode: 'parallel',
      description:
        `读${PLACE}的文件，每行前面带行号（行号不是文件内容）。文本附字节数、换行和末尾换行信息，不必再用命令核对格式。支持在路径末尾带 :起始-结束（如 src/a.ts:20-60），也支持用 offset / limit 分段读，一次最多 ${READ_LINES} 行。输出截断时按末尾给出的行列续读。` +
        'Word（.docx）、PPT（.pptx）、PDF、Excel（.xlsx / .xls / .ods）也能读，会转成文字，只能读、不能改。',
      parameters: Type.Object({
        path: Type.String({ description: `${PATH}（可选带 :20-60 行段）` }),
        offset: Type.Optional(Type.Number({ description: '从第几行开始（从 1 数），默认 1' })),
        limit: Type.Optional(Type.Number({ description: `读多少行，默认 ${READ_LINES}` })),
        column: Type.Optional(Type.Integer({ minimum: 1, description: '起始行从第几列开始，默认 1，用于续读超长行' })),
        max_chars: Type.Optional(Type.Integer({ minimum: 100, maximum: READ_CHARS, description: '本页正文字符上限' })),
      }),
      execute: async ({ path, offset, limit, column, max_chars }) => {
        let parsed = parsePathWithRange(path);
        if (parsed.offset !== undefined) {
          try {
            if (existsSync(ws.resolve(path).abs)) parsed = { path };
          } catch { /* 按去掉行段的路径继续解析访问权限 */ }
        }
        const cleanPath = parsed.path;
        const effOffset = offset ?? parsed.offset;
        const effLimit = limit ?? parsed.limit;
        let target: { abs: string; rel: string };
        try {
          target = ws.resolve(cleanPath);
        } catch (e) {
          const outside = ctx.readOutside?.(cleanPath);
          if (!outside) throw e;
          target = outside;
        }
        checkFormatTarget(target.abs);
        let f: { rel: string; text: string; abs?: string; raw?: string } | null;
        if (DOCUMENT_EXT.test(cleanPath)) f = existsSync(target.abs) ? { rel: target.rel, text: await readDocument(target.abs) } : null;
        else f = ws.read(cleanPath, target);
        if (!f) throw new WorkspaceError(`没有这个文件：${cleanPath}`);
        if (f.abs && f.raw !== undefined) readHashes.set(f.abs, sha256(f.raw));
        const subRules = discoverSubdirRules(ws, f.rel, seenRuleDirs, false);
        let format = '';
        if (f.raw !== undefined) {
          const crlf = f.raw.includes('\r\n');
          const lf = /(?<!\r)\n/.test(f.raw);
          const eol = crlf && lf ? '混合换行' : crlf ? 'CRLF' : lf ? 'LF' : '无 LF';
          format = '\n[文件格式：' + Buffer.byteLength(f.raw) + ' 字节，' + eol + '，末尾' +
            (f.raw.endsWith('\n') ? '有' : '无') + '换行' + (f.raw.startsWith('\uFEFF') ? '，含 BOM' : '') + ']';
        }
        if (ctx.formatPath?.() && !(statSync(target.abs).mode & 0o222))
          return text('文件只读，未修改。请确认是否另存副本。' + format, { readOnlyFile: true });
        return text(numberLines(f, effOffset, effLimit, column, max_chars) + format + subRules);
      },
    }),
    tool({
      name: 'edit_file',
      label: '改文件',
      description:
        `修改${PLACE}的文件：支持单处替换（old_text + new_text），也支持用 edits 数组在同一个文件里一次原子替换多处（全部命中才写入）。` +
        'old_text 要从文件里原样复制（不带行号），而且在文件里只出现一次——不唯一就多带几行上下文，要全部替换就设 replace_all。改之前先用 read_file 读过（若文件在读后被外部改过会拒绝写入以防覆盖）。' +
        '改完后会自动运行语法与 TypeScript 类型诊断。跨多个文件同时增删改移时可用 apply_patch。' +
        `${pc ? '每次都会先请用户确认。' : ''}`,
      parameters: Type.Object({
        path: Type.String({ description: PATH }),
        old_text: Type.Optional(Type.String({ description: '单处替换：要被替换的原文' })),
        new_text: Type.Optional(Type.String({ description: '单处替换：替换成的新内容' })),
        replace_all: Type.Optional(Type.Boolean({ description: '单处替换：替换所有出现的地方' })),
        edits: Type.Optional(Type.Array(
          Type.Object({
            old_text: Type.String({ description: '要被替换的原文' }),
            new_text: Type.String({ description: '替换成的新内容' }),
            replace_all: Type.Optional(Type.Boolean({ description: '替换所有出现的地方' })),
          }),
          { minItems: 1, description: '多处原子替换列表：按顺序逐项校验并应用，任意一项失败则整次不写入' },
        )),
      }),
      execute: async ({ path, old_text, new_text, replace_all, edits }, signal, id) => {
        if (DOCUMENT_EXT.test(path)) throw new WorkspaceError(READ_ONLY_DOC);
        const target = ws.resolve(path);
        checkFormatTarget(target.abs, true);
        const f = ws.read(path, target);
        if (!f) throw new WorkspaceError(`没有这个文件：${path}。新建文件用 write_file`);
        const expectedHash = readHashes.get(f.abs);
        if (expectedHash && sha256(f.raw) !== expectedHash) {
          throw new WorkspaceError(`${f.rel} 在你上次读取之后已被外部修改，请先重新 read_file 查看最新内容后再编辑，避免覆盖外部改动。`);
        }
        const hunks = edits?.length
          ? edits
          : old_text !== undefined && new_text !== undefined
            ? [{ old_text, new_text, replace_all }]
            : null;
        if (!hunks) throw new WorkspaceError('需要传 old_text + new_text，或者传 edits 数组');
        let cur = f.text;
        let usedFuzzy = false;
        for (let i = 0; i < hunks.length; i++) {
          const h = hunks[i];
          try {
            const res = applyHunk(cur, h.old_text, h.new_text, !!h.replace_all, f.rel);
            cur = res.next;
            if (res.fuzzy) usedFuzzy = true;
          } catch (e) {
            if (hunks.length > 1) {
              throw new WorkspaceError(`第 ${i + 1}/${hunks.length} 处替换失败（整次未写入）：${(e as Error).message}`);
            }
            throw e;
          }
        }
        const note = usedFuzzy ? '（已自动兼容行尾空白差异。）' : undefined;
        return save(id, f.rel, f.abs, f.raw, withEol(cur, f.crlf), `修改 ${f.rel}`, signal, note);
      },
    }),
    tool({
      name: 'write_file',
      label: '写文件',
      description: `新建文件，或者用新内容整篇覆盖已有文件（需要的上层目录会自动建好），写完后会自动做语法与类型诊断。只改一部分时用 edit_file。${pc ? '每次都会先请用户确认。' : ''}`,
      parameters: Type.Object({
        path: Type.String({ description: PATH }),
        content: Type.String({ description: '文件的完整内容' }),
      }),
      execute: async ({ path, content }, signal, id) => {
        if (DOCUMENT_EXT.test(path)) throw new WorkspaceError(READ_ONLY_DOC);
        const { abs, rel } = ws.resolve(path);
        checkFormatTarget(abs, true);
        const f = ws.read(path, { abs, rel });
        const after = withEol(content.replace(/\r\n?/g, '\n'), f?.crlf ?? false);
        return save(id, rel, abs, f?.raw ?? null, after, `${f ? '重写' : '新建'} ${rel}`, signal);
      },
    }),
    tool({
      name: 'delete_file',
      label: '删除文件',
      description: `删除${PLACE}的一个文本文件（记入改动记录，用户可在界面上一键撤销恢复，无需调 rm 命令）。`,
      parameters: Type.Object({
        path: Type.String({ description: PATH }),
      }),
      execute: async ({ path }, signal, id) => {
        if (DOCUMENT_EXT.test(path)) throw new WorkspaceError(READ_ONLY_DOC);
        const f = ws.read(path);
        if (!f) throw new WorkspaceError(`没有这个文件：${path}`);
        const blocked = ctx.protect?.(f.abs);
        if (blocked) return text(blocked, {approved:false});
        const files = [{abs:f.abs,rel:f.rel,before:f.raw,after:null}];
        inspect(files);
        const diff = unifiedDiff(f.rel, f.raw, null);
        const ok = await ctx.confirm({ kind: 'file_write', path: f.rel, summary: `删除 ${f.rel}`, diff, isNew: false, outside: pc }, signal);
        if (!ok) return text(`用户没有同意删除 ${f.rel}。停下来说明原因，不要用命令绕过。`, { approved: false });
        recheck(files, signal);
        unlinkSync(f.abs);
        readHashes.delete(f.abs);
        ctx.onFilesMutated?.(files);
        const changeId = ctx.changes.record({ sessionId: ctx.sessionId, root: ws.root, path: f.rel, before: f.raw, after: null });
        const { removed } = countDiff(diff);
        const activity: Activity = { kind: 'file', id, path: f.rel, changeId, added: 0, removed, isNew: false, isDeleted: true };
        return text(`已删除 ${f.rel}（−${removed} 行）。用户可以在界面上撤销恢复该文件。`, { activity });
      },
    }),
    tool({
      name: 'move_file',
      label: '移动/重命名文件',
      description: `在${PLACE}移动或重命名文本文件（自动创建目标目录并记入改动记录，可撤销，无需调 mv 命令）。`,
      parameters: Type.Object({
        from_path: Type.String({ description: `原路径（${PATH}）` }),
        to_path: Type.String({ description: `新路径（${PATH}）` }),
      }),
      execute: async ({ from_path, to_path }, signal, id) => {
        const planned = planPatchOperations(ws, [{ action: 'move', path: from_path, to_path }], ctx.protect);
        inspect(planned);
        const combinedDiff = planned.map((p) => `# ${p.rel}\n${unifiedDiff(p.rel, p.before, p.after)}`).join('\n\n');
        const ok = await ctx.confirm({
          kind: 'file_write',
          path: `${from_path} → ${to_path}`,
          summary: `重命名/移动 ${from_path} → ${to_path}`,
          diff: combinedDiff,
          isNew: false,
          outside: pc,
        }, signal);
        if (!ok) return text(`用户没有同意移动 ${from_path}。`, { approved: false });

        recheck(planned, signal);
        const patchFiles: Extract<Activity, { kind: 'patch' }>['files'] = [];
        const written: { rel: string; abs: string; after: string }[] = [];
        for (const p of planned) {
          if (p.after === null) {
            if (existsSync(p.abs)) unlinkSync(p.abs);
            readHashes.delete(p.abs);
          } else {
            ws.writeRaw(p.abs, p.after);
            readHashes.set(p.abs, sha256(p.after));
            written.push({ rel: p.rel, abs: p.abs, after: p.after });
          }
          const changeId = ctx.changes.record({ sessionId: ctx.sessionId, root: ws.root, path: p.rel, before: p.before, after: p.after });
          const { added, removed } = countDiff(unifiedDiff(p.rel, p.before, p.after));
          patchFiles.push({ path: p.rel, changeId, action: p.action, added, removed });
        }
        ctx.onFilesMutated?.(planned);
        const warn = await postWriteChecks(written, signal);
        return text(`已将 ${from_path} 移动到 ${to_path}（可在界面上撤销）。${warn}`, {
          activity: { kind: 'patch', id, files: patchFiles },
        });
      },
    }),
    tool({
      name: 'apply_patch',
      label: '批量应用补丁',
      description:
        `在${PLACE}一次原子执行跨多个文件的新增、修改、删除或重命名（任一文件校验失败则整批不落盘）。` +
        '既支持传结构化 operations 数组，也支持传 Codex 风格的 "*** Begin Patch ... *** End Patch" 补丁文本。所有改动均进入改动记录可撤销，并自动运行语法与类型诊断。',
      parameters: Type.Object({
        patch: Type.Optional(Type.String({ description: 'Codex 风格的 *** Begin Patch ... *** End Patch 补丁文本' })),
        operations: Type.Optional(Type.Array(
          Type.Object({
            action: Type.Union([Type.Literal('add'), Type.Literal('update'), Type.Literal('delete'), Type.Literal('move')]),
            path: Type.String({ description: PATH }),
            to_path: Type.Optional(Type.String({ description: 'move 时的目标路径' })),
            content: Type.Optional(Type.String({ description: 'add 或整篇覆盖时的完整内容' })),
            edits: Type.Optional(Type.Array(Type.Object({
              old_text: Type.String(),
              new_text: Type.String(),
              replace_all: Type.Optional(Type.Boolean()),
            }))),
          }),
          { minItems: 1, description: '结构化跨文件操作列表（与 patch 二选一）' },
        )),
      }),
      execute: async ({ patch, operations }, signal, id) => {
        const ops: PatchOperation[] = operations?.length
          ? (operations as PatchOperation[])
          : patch?.trim()
            ? parseCodexPatch(patch)
            : [];
        if (!ops.length) throw new WorkspaceError('apply_patch 需要提供 operations 数组或 patch 文本');

        const planned = planPatchOperations(ws, ops, ctx.protect);
        inspect(planned);
        const combinedDiff = planned.map((p) => `--- ${p.rel} (${p.action})\n${unifiedDiff(p.rel, p.before, p.after)}`).join('\n\n');
        const labelPaths = planned.length <= 2 ? planned.map((p) => p.rel).join('、') : `${planned[0].rel} 等 ${planned.length} 个文件`;
        const ok = await ctx.confirm({
          kind: 'file_write',
          path: labelPaths,
          summary: `批量修改 ${labelPaths}`,
          diff: combinedDiff,
          isNew: planned.every((p) => p.action === 'add'),
          outside: pc,
        }, signal);
        if (!ok) return text('用户没有同意应用这批补丁，未写入任何文件。', { approved: false });

        recheck(planned, signal);
        const patchFiles: Extract<Activity, { kind: 'patch' }>['files'] = [];
        const written: { rel: string; abs: string; after: string }[] = [];
        for (const p of planned) {
          if (p.after === null) {
            if (existsSync(p.abs)) unlinkSync(p.abs);
            readHashes.delete(p.abs);
          } else {
            ws.writeRaw(p.abs, p.after);
            readHashes.set(p.abs, sha256(p.after));
            written.push({ rel: p.rel, abs: p.abs, after: p.after });
          }
          const changeId = ctx.changes.record({ sessionId: ctx.sessionId, root: ws.root, path: p.rel, before: p.before, after: p.after });
          const { added, removed } = countDiff(unifiedDiff(p.rel, p.before, p.after));
          patchFiles.push({ path: p.rel, changeId, action: p.action, added, removed });
        }
        ctx.onFilesMutated?.(planned);
        const warn = await postWriteChecks(written, signal);
        const summary = patchFiles.map((f) => `${f.action === 'add' ? '新建' : f.action === 'delete' ? '删除' : '修改'} ${f.path} (+${f.added} −${f.removed})`).join('；');
        return text(`已原子应用补丁（共 ${patchFiles.length} 个文件：${summary}）。${warn}`, {
          activity: { kind: 'patch', id, files: patchFiles },
        });
      },
    }),
    tool({
      name: 'run_command',
      label: '执行命令',
      description:
        `${pc ? '在电脑上' : '在工作文件夹里'}执行一条命令（${shellFor('').name}），返回输出和退出码。没有输入（不能交互），默认 ${DEFAULT_TIMEOUT} 秒超时，最长 ${MAX_TIMEOUT} 秒。` +
        '测试请单独运行原始检查命令，无需拼接 echo 或文件查看命令。适合跑测试、构建、git 查看、执行脚本；需要启动开发服务器等常驻服务请改用 start_background。超长输出会自动保存到日志文件，可用 read_file 查阅。',
      parameters: Type.Object({
        command: Type.String({ description: '要执行的命令' }),
        reason: Type.String({ description: '一句话说明为什么要执行，用户确认时会看到' }),
        cwd: Type.Optional(Type.String({ description: pc ? `在哪个目录执行。${DIR.replace('（范围很大，尽量指定）', '')}` : '在哪个子目录执行，不填是工作文件夹根目录' })),
        timeout_seconds: Type.Optional(Type.Number({ description: `超时秒数，默认 ${DEFAULT_TIMEOUT}` })),
      }),
      execute: async ({ command, reason, cwd, timeout_seconds }, signal, id, onUpdate) => {
        const dir = ws.resolve(cwd ?? '', true);
        const where = dir.rel || '.';
        const check = withSuccessMarker(command);
        const executable = check?.command ?? command;
        const req: Extract<ApprovalRequest, { kind: 'command' }> = {
          kind: 'command', command: executable, cwd: where, reason: reason ?? '', prefix: commandPrefix(executable),
          ...(check ? { once: 'check' as const, originalCommand: command } : {}),
          ...(sbAvailable ? { sandboxed: true } : {}),
        };
        const ok = await ctx.confirm(req, signal);
        if (!ok && req.denial) {
          const stopped = req.denial === 'cancelled';
          const note = stopped ? '操作已停止。' : '当前审批策略未授权此命令。不要重试或绕行。可继续其他已允许的独立步骤，不要声称用户拒绝。';
          return text(note, { activity: { kind: 'command', id, command, cwd: where, output: '', exitCode: null, status: stopped ? 'stopped' : 'blocked', note } });
        }
        if (!ok) {
          const activity: Activity = { kind: 'command', id, command, output: '', exitCode: null, status: 'denied' };
          return text('用户没有同意执行这条命令。停下来告诉用户你本来打算做什么，不要换别的命令绕过去。', { activity });
        }
        let pending = '';
        let shown = '';
        let timer: NodeJS.Timeout | null = null;
        const flush = () => {
          timer = null;
          if (!pending) return;
          shown = (shown + pending).slice(-UI_OUTPUT);
          onUpdate?.({ content: [], details: { output: pending } });
          pending = '';
        };
        const timeoutMs = Math.min(Math.max(timeout_seconds ?? DEFAULT_TIMEOUT, 1), MAX_TIMEOUT) * 1000;
        const r = await runCommand({
          command: executable, cwd: dir.abs, timeoutMs, signal,
          spillDir: ctx.spillDir,
          sandbox: ctx.sandbox,
          onOutput: (t) => { pending += t; timer ??= setTimeout(flush, 120); },
        });
        if (check && r.status === 'done' && r.exitCode === 0) {
          const marker = (r.output && !r.output.endsWith('\n') ? '\n' : '') + check.marker + '\n';
          r.output += marker;
          pending += marker;
        }
        if (timer) clearTimeout(timer);
        flush();
        const activity: Activity = {
          kind: 'command', id, command, output: shown, exitCode: r.exitCode, status: r.status,
          cwd: where, durationMs: r.durationMs,
          ...(req.auto ? { auto: req.auto } : {}),
          ...(r.sandboxed ? { sandboxed: true } : {}),
          ...(r.spillPath ? { spillPath: r.spillPath } : {}),
        };
        const head =
          r.status === 'timeout' ? `命令超过 ${timeoutMs / 1000} 秒没结束，已经停掉了。` :
          r.status === 'stopped' ? '用户停止了这条命令。' :
          `退出码 ${r.exitCode ?? '未知'}，用时 ${(r.durationMs / 1000).toFixed(1)} 秒${r.sandboxed ? '（OS 沙箱）' : ''}。`;
        return text(`${head}\n${r.output.trim() ? r.output : '（没有输出）'}`, { activity });
      },
    }),
  ];

  if (ctx.lsp && !pc) {
    const lsp = ctx.lsp;
    tools.push(
      tool({
        name: 'lsp_diagnostics',
        label: '语义类型检查',
        executionMode: 'parallel',
        description: '对指定的 TypeScript (.ts / .tsx) 文件快速执行跨文件语义与类型检查（复用常驻语言服务，无需全量冷启动 tsc），返回精确行列与错误码。',
        parameters: Type.Object({
          paths: Type.Array(Type.String({ description: '相对工作文件夹的 .ts / .tsx 文件路径' }), { minItems: 1, maxItems: 20 }),
        }),
        execute: async ({ paths }) => {
          const targets = paths.map((p) => {
            const { abs } = ws.resolve(p);
            return { absPath: abs };
          });
          const res = await lsp.checkFiles(ws.root, targets, { timeoutMs: 5_000, sandbox: ctx.sandbox });
          if (!res.available) return text('当前工作文件夹未检测到可用的 TypeScript 项目配置（tsconfig.json + typescript）。');
          if (!res.diagnostics.length) return text('类型检查通过，未发现错误。');
          return text(`发现 ${res.diagnostics.length} 处类型错误：\n` + res.diagnostics.map((d) => `- ${d.file}:${d.line}:${d.col} TS${d.code}: ${d.message}`).join('\n'));
        },
      }),
    );
  }

  if (!pc) {
    tools.push(
      tool({
        name: 'pr_view',
        label: '查看 PR 与评论',
        executionMode: 'parallel',
        description: '查看当前分支（或指定编号）关联的 GitHub PR / GitLab MR 状态、可合并性、CI 检查结果汇总以及代码审查（Review）评论。',
        parameters: Type.Object({
          pr_number: Type.Optional(Type.Integer({ minimum: 1, description: '可选 PR / MR 编号；不填则自动查当前分支关联的 PR' })),
        }),
        execute: async ({ pr_number }) => {
          const ov = await prStatus(ws.root, pr_number);
          if (ov.forge.provider === 'unknown' || !ov.forge.cliAvailable || !ov.forge.authOk) {
            return text(ov.forge.hint ?? '当前仓库未配置可用的 GitHub（gh）或 GitLab（glab）CLI。');
          }
          const prefix = ov.forge.provider === 'gitlab' ? '!' : '#';
          if (!ov.pr) {
            return text(`当前分支「${ov.branch ?? 'HEAD'}」（默认主干 ${ov.defaultBranch}，未推送提交 ${ov.ahead}）尚未关联打开的 PR / MR。可用 pr_create 一键推送并创建。`);
          }
          const p = ov.pr;
          const lines = [
            `${ov.forge.provider === 'gitlab' ? 'MR' : 'PR'} ${prefix}${p.number}：${p.title}`,
            `状态：${p.state}${p.isDraft ? '（草稿 Draft）' : ''}｜分支：${p.headBranch} → ${p.baseBranch}｜可合并性：${p.mergeable}`,
            `链接：${p.url}`,
            `CI 检查：共 ${p.checksSummary.total} 项（通过 ${p.checksSummary.passed} · 失败 ${p.checksSummary.failed} · 进行中 ${p.checksSummary.pending}）`,
          ];
          if (p.checks.length) {
            lines.push('', '### CI 检查明细');
            for (const c of p.checks.slice(0, 25)) {
              const mark = c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : c.status === 'skipped' ? '-' : '…';
              lines.push(`- [${mark}] ${c.workflow ? `${c.workflow} / ` : ''}${c.name}${c.jobId ? ` (job_id=${c.jobId})` : c.runId ? ` (run_id=${c.runId})` : ''}`);
            }
          }
          if (p.body.trim()) {
            lines.push('', '### PR 描述', p.body.trim().slice(0, 3_000));
          }
          if (p.comments.length) {
            lines.push('', `### Review 评论（共 ${p.comments.length} 条）`);
            for (const c of p.comments.slice(-25)) {
              const loc = c.path ? ` [${c.path}${c.line ? `:${c.line}` : ''}]` : '';
              lines.push(`- [comment_id=${c.id}] @${c.author}${loc} (${c.kind}):\n  ${c.body.replace(/\n/g, '\n  ').slice(0, 1_200)}`);
            }
          }
          return text(lines.join('\n'));
        },
      }),
      tool({
        name: 'ci_logs',
        label: '拉取失败 CI 日志',
        executionMode: 'parallel',
        description: '拉取当前分支或 PR 中失败的 GitHub Actions / GitLab CI 任务日志（自动清洗颜色控制符并提取关键报错栈），用于快速定位远端构建或测试失败原因。',
        parameters: Type.Object({
          pr_number: Type.Optional(Type.Integer({ minimum: 1, description: '可选 PR / MR 编号' })),
          job_id: Type.Optional(Type.String({ description: 'pr_view 中显示的失败检查项 job_id' })),
          run_id: Type.Optional(Type.String({ description: '可选运行编号 run_id' })),
          check_name: Type.Optional(Type.String({ description: '按检查项名称模糊筛选，例如 build (windows-latest)' })),
          tail_lines: Type.Optional(Type.Integer({ minimum: 30, maximum: 600, description: '返回末尾行数（默认 200）' })),
        }),
        execute: async ({ pr_number, job_id, run_id, check_name, tail_lines }) => {
          const res = await prCiLogs(ws.root, {
            prNumber: pr_number,
            jobId: job_id,
            runId: run_id,
            checkName: check_name,
            tailLines: tail_lines,
            spillDir: ctx.spillDir,
          });
          const spillNote = res.spillPath ? `\n（完整 CI 日志已保存至 ${res.spillPath}，如需查看更早内容可用 read_file 分段读取）` : '';
          return text(`【${res.checkName}】失败日志${res.truncated ? '（尾部节选）' : ''}：${spillNote}\n\n${res.log}`);
        },
      }),
      tool({
        name: 'pr_create',
        label: '推送并创建 PR',
        description: '将当前功能分支（或独立 Worktree 分支）自动推送到远端，并创建 GitHub Pull Request 或 GitLab Merge Request。',
        parameters: Type.Object({
          title: Type.String({ description: 'PR / MR 标题' }),
          body: Type.String({ description: 'PR / MR 变更摘要、改动点与验证情况（支持 Markdown）' }),
          base: Type.Optional(Type.String({ description: '目标基础分支（不填自动用远端默认主干如 main）' })),
          draft: Type.Optional(Type.Boolean({ description: '是否创建为草稿（Draft）' })),
        }),
        execute: async ({ title, body, base, draft }, signal, id) => {
          const priorPush = ctx.priorPush?.();
          const cmdLabel = `${priorPush ? '' : 'git push & '}create PR "${title}"${base ? ` -> ${base}` : ''}${draft ? ' (draft)' : ''}`;
          const ok = await ctx.confirm({
            kind: 'command',
            command: cmdLabel,
            cwd: '.',
            reason: priorPush ? '在本轮已推送的分支上创建 PR，不再推送' : `推送当前分支并创建远端 PR：${title}`,
            prefix: priorPush ? 'create PR' : 'git push',
            once: 'git',
          }, signal);
          if (!ok) return text('用户取消了推送与创建 PR。', { approved: false });
          const created = await prCreate(ws.root, { title, body, base, draft }, priorPush);
          const prefix = created.provider === 'gitlab' ? '!' : '#';
          const activity: Activity = {
            kind: 'pr',
            id,
            action: 'create',
            provider: created.provider,
            number: created.number,
            title: created.title,
            url: created.url,
            detail: `${created.isDraft ? '草稿 ' : ''}${created.pushed ? '已推送分支并创建' : '已关联创建'}`,
          };
          return text(`已就绪 ${created.provider === 'gitlab' ? 'MR' : 'PR'} ${prefix}${created.number}：${created.title}\n链接：${created.url}`, { activity });
        },
      }),
      tool({
        name: 'pr_comment',
        label: '回复 PR 评论',
        description: '在当前分支（或指定编号）的 PR / MR 下发表总结说明，或传入 comment_id 直接回复某条行级代码 Review 评论线程。',
        parameters: Type.Object({
          body: Type.String({ description: '要发送的评论或修改回复正文（支持 Markdown）' }),
          pr_number: Type.Optional(Type.Integer({ minimum: 1, description: '可选 PR / MR 编号；不填默认当前分支关联的 PR' })),
          comment_id: Type.Optional(Type.String({ description: 'pr_view 中行级评论的 comment_id（传入则直接挂在该代码行线程下回复）' })),
        }),
        execute: async ({ body, pr_number, comment_id }, signal, id) => {
          const cmdLabel = `pr comment${pr_number ? ` #${pr_number}` : ''}${comment_id ? ` (reply ${comment_id})` : ''}`;
          const ok = await ctx.confirm({
            kind: 'command',
            command: cmdLabel,
            cwd: '.',
            reason: `向远端 PR 发送回复：${body.slice(0, 80)}`,
            prefix: 'gh pr comment',
          }, signal);
          if (!ok) return text('用户取消了发送 PR 评论。', { approved: false });
          const r = await prReply(ws.root, { prNumber: pr_number, body, commentId: comment_id });
          const prefix = r.provider === 'gitlab' ? '!' : '#';
          const activity: Activity = {
            kind: 'pr',
            id,
            action: 'comment',
            provider: r.provider,
            number: r.number,
            url: r.url,
            detail: r.repliedInline ? `已回复行级 Review (#${comment_id})` : '已发表 PR 评论',
          };
          return text(`已在 ${prefix}${r.number} 发送回复${r.url ? `（${r.url}）` : ''}。`, { activity });
        },
      }),
      tool({
        name: 'pr_merge',
        label: '合并远端 PR',
        description: '合并当前分支（或指定编号）的 GitHub PR / GitLab MR（直接调用远端合并接口，在独立 Git Worktree 会话中也安全可用）。合并前务必确认 CI 已通过。',
        parameters: Type.Object({
          pr_number: Type.Optional(Type.Integer({ minimum: 1, description: '可选 PR / MR 编号' })),
          method: Type.Optional(Type.Union([Type.Literal('squash'), Type.Literal('merge'), Type.Literal('rebase')], { description: '合并策略，默认 squash' })),
          delete_remote_branch: Type.Optional(Type.Boolean({ description: '合并后是否顺带删除远端源分支' })),
        }),
        execute: async ({ pr_number, method, delete_remote_branch }, signal, id) => {
          const mergeMethod: PrMergeMethod = method ?? 'squash';
          const cmdLabel = `pr merge${pr_number ? ` #${pr_number}` : ''} --${mergeMethod}`;
          const ok = await ctx.confirm({
            kind: 'command',
            command: cmdLabel,
            cwd: '.',
            reason: `按 ${mergeMethod} 方式合并远端 PR`,
            prefix: 'gh pr merge',
            why: '合并 PR 会直接修改远端主干分支，请确认后再合并',
          }, signal);
          if (!ok) return text('用户取消了合并 PR。', { approved: false });
          const r = await prMerge(ws.root, { prNumber: pr_number, method: mergeMethod, deleteRemoteBranch: delete_remote_branch });
          const prefix = r.provider === 'gitlab' ? '!' : '#';
          const activity: Activity = {
            kind: 'pr',
            id,
            action: 'merge',
            provider: r.provider,
            number: r.number,
            url: r.url,
            detail: `已通过 ${r.method} 合并上线`,
          };
          return text(`已成功合并 ${prefix}${r.number}（方式：${r.method}）。`, { activity });
        },
      }),
    );
  }

  if (ctx.processes) {
    const pm = ctx.processes;
    tools.push(
      tool({
        name: 'start_background',
        label: '启动后台服务',
        description:
          `在${PLACE}后台启动常驻进程（如开发服务器 npm run dev、vite、python -m http.server、本地 API 服务等）。` +
          '会等待几秒收集初始输出并自动提取监听的本地 URL（如 http://localhost:3000），随后你可以用 browser_open 验证页面或用 read_process 看日志；验证结束后务必用 stop_process 停掉。',
        parameters: Type.Object({
          command: Type.String({ description: '要后台运行的命令，例如 npm run dev' }),
          reason: Type.String({ description: '一句话说明为什么要启动这个后台服务' }),
          cwd: Type.Optional(Type.String({ description: pc ? `在哪个目录执行。${DIR.replace('（范围很大，尽量指定）', '')}` : '在哪个子目录执行，不填是工作文件夹根目录' })),
          wait_seconds: Type.Optional(Type.Number({ minimum: 0.2, maximum: 15, description: '启动后等待收集初始输出的秒数（默认 2，最多 15；检测到 localhost 地址会提前返回）' })),
        }),
        execute: async ({ command, reason, cwd, wait_seconds }, signal, id) => {
          const dir = ws.resolve(cwd ?? '', true);
          const where = dir.rel || '.';
          const req: Extract<ApprovalRequest, { kind: 'command' }> = {
            kind: 'command', command, cwd: where, reason: reason ?? '', prefix: commandPrefix(command),
            ...(sbAvailable ? { sandboxed: true } : {}),
          };
          const ok = await ctx.confirm(req, signal);
          if (!ok) {
            const activity: Activity = { kind: 'process', id, procId: '', command, cwd: where, status: 'denied' };
            return text('用户没有同意启动这个后台进程。停下来告诉用户你本来打算做什么。', { activity });
          }
          const { info, output, nextOffset } = await pm.start({
            sessionId: ctx.sessionId,
            command,
            cwd: dir.abs,
            waitMs: Math.round((wait_seconds ?? 2) * 1000),
            sandbox: ctx.sandbox,
            signal,
          });
          const activity: Activity = {
            kind: 'process',
            id,
            procId: info.id,
            command,
            cwd: where,
            status: info.status,
            exitCode: info.exitCode,
            urls: info.urls,
            output: output.slice(-4_000),
            ...(info.sandboxed ? { sandboxed: true } : {}),
            ...(info.logPath ? { logPath: info.logPath } : {}),
          };
          const urlLine = info.urls.length ? `\n检测到的本地地址：${info.urls.join('、')}` : '';
          const statusLine = info.status === 'running'
            ? `后台进程已启动（id: ${info.id}${info.sandboxed ? '，OS 沙箱' : ''}，当前运行中）。后续可用 read_process(id="${info.id}", offset=${nextOffset}) 查看新日志，用 stop_process(id="${info.id}") 停止。`
            : `进程很快就退出了（id: ${info.id}，退出码 ${info.exitCode ?? '未知'}）。`;
          return text(`${statusLine}${urlLine}\n\n初始输出：\n${output.trim() || '（暂无输出）'}`, { activity });
        },
      }),
      tool({
        name: 'read_process',
        label: '查看后台日志',
        executionMode: 'parallel',
        description: '读取由 start_background 启动的后台进程的状态和输出日志（支持传 offset 增量读取，或 tail_lines 只看最后几行）。',
        parameters: Type.Object({
          id: Type.String({ description: 'start_background 返回的进程 id' }),
          offset: Type.Optional(Type.Integer({ minimum: 0, description: '从上次返回的 nextOffset 开始增量读取' })),
          tail_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: '只返回最后多少行' })),
        }),
        execute: async ({ id, offset, tail_lines }) => {
          const { info, output, nextOffset } = pm.read(ctx.sessionId, id, { offset, tailLines: tail_lines });
          const urlLine = info.urls.length ? `｜本地地址：${info.urls.join('、')}` : '';
          const head = `进程 ${info.id}｜状态：${info.status}${info.exitCode !== null ? `（退出码 ${info.exitCode}）` : ''}${urlLine}｜nextOffset=${nextOffset}${info.logPath ? `｜完整日志：${info.logPath}` : ''}`;
          return text(`${head}\n\n${output.trim() || '（没有新输出）'}`);
        },
      }),
      tool({
        name: 'list_processes',
        label: '列出后台进程',
        executionMode: 'parallel',
        description: '列出当前对话启动的所有后台进程及其运行状态和本地地址。',
        parameters: Type.Object({}),
        execute: async () => {
          const list = pm.list(ctx.sessionId);
          if (!list.length) return text('当前对话没有后台进程。');
          return text(list.map((p) => `- [${p.id}] ${p.status}${p.exitCode !== null ? `(exit=${p.exitCode})` : ''}｜${p.command}${p.urls.length ? `｜${p.urls.join(', ')}` : ''}`).join('\n'));
        },
      }),
      tool({
        name: 'stop_process',
        label: '停止后台服务',
        description: '停止由 start_background 启动的后台进程（连同其子进程树一起结束）。',
        parameters: Type.Object({
          id: Type.String({ description: 'start_background 返回的进程 id' }),
        }),
        execute: async ({ id }, _signal, toolCallId) => {
          const info = pm.stop(ctx.sessionId, id);
          const activity: Activity = {
            kind: 'process',
            id: toolCallId,
            procId: info.id,
            command: info.command,
            status: 'stopped',
            exitCode: info.exitCode,
            urls: info.urls,
          };
          return text(`已停止后台进程 ${info.id}（${info.command}）。`, { activity });
        },
      }),
    );
  }

  return tools;
}

/** 给界面显示的一句话 */
export function describeWorkspaceTool(name: string, args: Record<string, unknown>): string | undefined {
  const a = (k: string) => String(args?.[k] ?? '');
  switch (name) {
    case 'list_files': return `浏览 ${a('dir') || '文件夹'}`;
    case 'find_files': return `找文件 ${a('pattern')}`;
    case 'grep': return `搜索「${a('pattern')}」`;
    case 'read_file': return `读了 ${a('path')}`;
    case 'edit_file': return `修改 ${a('path')}`;
    case 'write_file': return `写入 ${a('path')}`;
    case 'delete_file': return `删除 ${a('path')}`;
    case 'move_file': return `移动 ${a('from_path')} → ${a('to_path')}`;
    case 'apply_patch': return '批量应用跨文件补丁';
    case 'lsp_diagnostics': return '运行 TypeScript 类型检查';
    case 'pr_view': return `查看 PR${args?.pr_number ? ` #${a('pr_number')}` : ' 状态与评论'}`;
    case 'ci_logs': return `拉取失败 CI 日志${args?.check_name ? `（${a('check_name')}）` : ''}`;
    case 'pr_create': return `创建 PR「${a('title').slice(0, 40)}」`;
    case 'pr_comment': return `回复 PR${args?.pr_number ? ` #${a('pr_number')}` : ''} 评论`;
    case 'pr_merge': return `合并 PR${args?.pr_number ? ` #${a('pr_number')}` : ''}`;
    case 'run_command': return `执行 ${a('command').split('\n')[0].slice(0, 80)}`;
    case 'start_background': return `后台启动 ${a('command').split('\n')[0].slice(0, 70)}`;
    case 'read_process': return `查看后台进程 ${a('id')}`;
    case 'list_processes': return '查看后台进程列表';
    case 'stop_process': return `停止后台进程 ${a('id')}`;
    default: return undefined;
  }
}
