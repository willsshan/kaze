// 看文件、改文件、执行命令的工具：对话绑定了工作文件夹时限定在文件夹里，没绑定时用整台电脑。
// 浏览、找文件、搜内容、读（Word、PDF、Excel 转成文字读）、改、执行命令。
// 改文件和执行命令先过审批（由审批方式决定问不问），改过的文件记进 workspace_changes，可以撤销。
import { Type, type Static, type TSchema } from '@earendil-works/pi-ai';
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import { unifiedDiff } from '../vault/journal.ts';
import type { ApprovalRequest } from '../agent/approvals.ts';
import { existsSync } from 'node:fs';
import { WorkspaceError, type Workspace } from './workspace.ts';
import { DOCUMENT_EXT, readDocument } from './documents.ts';
import { countDiff, type Changes } from './changes.ts';
import { commandPrefix, runCommand, shellFor } from './command.ts';

/** 界面上显示的一步：执行的命令（带输出），或者改过的文件（能查看、撤销） */
export type Activity =
  | { kind: 'command'; id: string; command: string; output: string; exitCode: number | null;
      /** blocked：Kaze 按规则拦下，没有执行（服务器「只看」、碰私钥之类） */
      status: 'running' | 'done' | 'failed' | 'timeout' | 'stopped' | 'denied' | 'blocked'; cwd?: string; durationMs?: number;
      /** 「替我审批」没问用户就放行了：理由 */
      auto?: string;
      /** 在哪台服务器上执行的（服务器名）；电脑上的命令没有 */
      server?: string;
      /** 只看的命令，没问用户直接执行 */
      readOnly?: boolean;
      /** 拦下的原因，或者其他要显示的一句话（比如输出里打了几处码） */
      note?: string;
      /** 为什么拦下：服务器是「只看」/ 碰了私钥、密码文件 / 别的对话正在改这台服务器 */
      blocked?: 'readonly' | 'secret' | 'busy' }
  | { kind: 'file'; id: string; path: string; changeId: number; added: number; removed: number; isNew: boolean;
      /** 改的是哪台服务器上的文件（服务器名）；backup：改之前备份到了哪里 */
      server?: string; backup?: string }
  /**
   * 在电脑和服务器之间传文件：upload 把电脑上的文件传上去，download 把服务器上的文件下载到电脑。
   * local 是电脑上的完整路径（localShow 是给人看的 ~/… 写法），remote 是服务器上的完整路径；
   * size 是文件大小（下载时开始前还不知道是 null），sent 是已经传了多少字节。
   * backup：上传时服务器上原来的同名文件备份到了哪里；blocked 和命令的一样
   */
  | { kind: 'transfer'; direction: 'upload' | 'download'; id: string; server: string; local: string; localShow: string; remote: string; size: number | null; sent: number;
      status: 'running' | 'done' | 'failed' | 'stopped' | 'denied' | 'blocked'; durationMs?: number; backup?: string; note?: string; blocked?: 'readonly' | 'busy' }
  /** 模型列的步骤清单（todo_write）：一轮里只显示最新的那份 */
  | { kind: 'todo'; id: string; items: TodoItem[] }
  /**
   * 在数据库上执行的一条 SQL：查到的行（界面上最多显示一百行，打过码）、改了几行。
   * skipped：试跑一行都不改，没执行；error：没成功的原因
   */
  | { kind: 'sql'; id: string; database: string; env: 'prod' | 'test'; sql: string;
      status: 'done' | 'failed' | 'timeout' | 'stopped' | 'denied' | 'blocked' | 'skipped';
      readOnly?: boolean; auto?: string; note?: string; error?: string; blocked?: 'readonly';
      columns?: string[]; rows?: (string | null)[][]; total?: number; truncated?: boolean;
      affected?: number | null; durationMs?: number }
  /** 富交互 HTML / 图表预览卡片（render_html） */
  | { kind: 'html'; id: string; title: string; html: string; height?: number }
  /** 浏览器操作与截图记录（Browser Use） */
  | { kind: 'browser'; id: string; action: string; url: string; title?: string;
      status: 'done' | 'failed' | 'denied'; steps?: string[]; note?: string;
      screenshot?: string; durationMs?: number };

export type TodoItem = { content: string; status: 'pending' | 'in_progress' | 'completed' };

export type WorkspaceToolContext = {
  sessionId: string;
  workspace: Workspace;
  changes: Changes;
  confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  /** 不许用改文件工具碰的文件（工作文件夹选的是笔记文件夹时，常驻记忆和技能说明）：返回拒绝的原因 */
  protect?: (abs: string) => string | null;
  /** 工作文件夹以外、但用户点名引用过的文件：返回能读的位置，不让读返回 null */
  readOutside?: (path: string) => { abs: string; rel: string } | null;
};

const READ_LINES = 2_000;
const READ_CHARS = 60_000;
const LONG_LINE = 2_000;
const DEFAULT_TIMEOUT = 120;
const MAX_TIMEOUT = 600;
/** 界面上的命令输出只留最后这么多 */
const UI_OUTPUT = 20_000;
const READ_ONLY_DOC = 'Word、PDF、Excel 只能读、不能直接改（改了格式会坏）。可以把整理好的内容写成新的 .md 或 .csv 文件，或者告诉用户怎么改';

const text = (t: string, details: unknown = null): AgentToolResult<unknown> => ({ content: [{ type: 'text', text: t }], details });

function tool<P extends TSchema>(def: {
  name: string; label: string; description: string; parameters: P;
  execute: (params: Static<P>, signal: AbortSignal | undefined, id: string, onUpdate?: AgentToolUpdateCallback<unknown>) => Promise<AgentToolResult<unknown>>;
}): AgentTool<P> {
  return { ...def, executionMode: 'sequential', execute: (id, params, signal, onUpdate) => def.execute(params, signal, id, onUpdate) };
}

/** 读到的文件交给模型：每行前面带行号，从 offset 行开始最多 limit 行，太长的行和太多的字截掉 */
export function numberLines(f: { rel: string; text: string }, offset?: number, limit?: number): string {
  const lines = f.text.split('\n');
  const start = Math.max(1, Math.floor(offset ?? 1));
  const count = Math.min(Math.max(1, Math.floor(limit ?? READ_LINES)), READ_LINES);
  if (start > lines.length) return `${f.rel} 只有 ${lines.length} 行。`;
  const out: string[] = [];
  let chars = 0;
  let end = start - 1;
  for (let i = start - 1; i < Math.min(lines.length, start - 1 + count); i++) {
    const line = lines[i].length > LONG_LINE ? `${lines[i].slice(0, LONG_LINE)}…（这一行太长，后面省略）` : lines[i];
    if (chars + line.length > READ_CHARS && out.length) break;
    out.push(`${String(i + 1).padStart(5)}\t${line}`);
    chars += line.length;
    end = i + 1;
  }
  const rest = end < lines.length ? `\n…（共 ${lines.length} 行，读到第 ${end} 行；接着读用 offset: ${end + 1}）` : '';
  return (out.join('\n') || '（空文件）') + rest;
}

/** 换行跟原文件一致：原来是 CRLF 就写回 CRLF */
const withEol = (text: string, crlf: boolean) => (crlf ? text.replace(/\r?\n/g, '\r\n') : text);

export function workspaceTools(ctx: WorkspaceToolContext): AgentTool<any>[] {
  const ws = ctx.workspace;
  // 整台电脑模式（没有绑定文件夹的对话）和文件夹模式，工具一样，说明不一样
  const pc = ws.computer;
  const PLACE = pc ? '电脑上' : '工作文件夹里';
  const PATH = pc ? '文件路径：~/…、绝对路径，或相对主目录的路径' : '相对工作文件夹的路径';
  const DIR = pc ? '目录：~/…、绝对路径，或相对主目录的路径；不填是主目录（范围很大，尽量指定）' : '相对工作文件夹的子目录，不填是根目录';

  /** 改文件的公共部分：审批 → 写入 → 记改动 */
  const save = async (
    id: string, rel: string, abs: string, before: string | null, after: string, summary: string, signal?: AbortSignal,
  ): Promise<AgentToolResult<unknown>> => {
    const blocked = ctx.protect?.(abs);
    if (blocked) return text(blocked);
    if (before === after) return text(`${rel} 的内容没有变化，没有写入。`);
    const diff = unifiedDiff(rel, before, after);
    const ok = await ctx.confirm({ kind: 'file_write', path: rel, summary, diff, isNew: before === null, outside: pc }, signal);
    if (!ok) return text(`用户没有同意修改 ${rel}，这次没有改。停下来告诉用户你本来打算怎么改，不要换别的办法绕过去。`, { approved: false });
    ws.writeRaw(abs, after);
    const changeId = ctx.changes.record({ sessionId: ctx.sessionId, root: ws.root, path: rel, before, after });
    const { added, removed } = countDiff(diff);
    const activity: Activity = { kind: 'file', id, path: rel, changeId, added, removed, isNew: before === null };
    return text(`已${before === null ? '新建' : '修改'} ${rel}（+${added} −${removed}）。用户可以在界面上撤销这次改动。`, { activity });
  };

  return [
    tool({
      name: 'list_files',
      label: '浏览文件夹',
      description: pc
        ? '列出电脑上某个目录里的文件和子目录，子目录以 / 结尾。会跳过隐藏文件、node_modules 这类依赖和系统数据目录。'
        : '列出工作文件夹（或其中某个子目录）里的文件和子目录，子目录以 / 结尾。会跳过 node_modules、.git 和 .gitignore 里忽略的内容。',
      parameters: Type.Object({
        dir: Type.Optional(Type.String({ description: DIR })),
        depth: Type.Optional(Type.Number({ description: '往下看几层，默认 2，最多 6' })),
      }),
      execute: async ({ dir, depth }) => text(ws.list(dir ?? '', depth ?? 2)),
    }),
    tool({
      name: 'find_files',
      label: '找文件',
      description: pc
        ? '按通配符在电脑上找文件。不带 / 的模式只比文件名、匹配所有层级（比如 *.pdf、*发票*）；带 / 的比相对 dir 的路径。用户说的是某类文件时，先猜可能在的目录（文稿、桌面、下载）再找，比从主目录全找快。'
        : '按通配符找文件，返回相对路径。不带 / 的模式只比文件名、匹配所有层级（比如 *.ts、*config*）；带 / 的比相对路径（比如 src/**/*.test.ts）。',
      parameters: Type.Object({
        pattern: Type.String({ description: '通配符，支持 * ? ** {a,b}' }),
        dir: Type.Optional(Type.String({ description: pc ? `只在这个目录里找。${DIR}` : '只在这个子目录里找' })),
      }),
      execute: async ({ pattern, dir }) => {
        const { files, more, partial } = ws.find(pattern, dir ?? '');
        const note = partial ? '\n…范围太大，只看了一部分。指定一个更具体的目录再找' : '';
        if (!files.length) return text(`没有找到匹配 ${pattern} 的文件。${note}`);
        return text(files.join('\n') + (more ? `\n…还有 ${more} 个，换个更具体的模式` : '') + note);
      },
    }),
    tool({
      name: 'grep',
      label: '搜索内容',
      description: `在${PLACE}的文本文件里搜索（正则表达式），返回「路径:行号: 这一行」。可以限定目录或文件，或者用通配符筛文件。只搜纯文本文件，Word、PDF、Excel 里的内容要用 read_file 读。${pc ? '尽量指定目录，从主目录全搜很慢。' : ''}`,
      parameters: Type.Object({
        pattern: Type.String({ description: '正则表达式，比如 function\\s+login 或 TODO' }),
        path: Type.Optional(Type.String({ description: pc ? `只搜这个目录或文件。${DIR}` : '只搜这个子目录或文件' })),
        glob: Type.Optional(Type.String({ description: '只搜匹配的文件，比如 *.py' })),
        ignore_case: Type.Optional(Type.Boolean({ description: '不区分大小写' })),
      }),
      execute: async ({ pattern, path, glob, ignore_case }) => {
        const { hits, files, more, partial } = ws.grep(pattern, { path, glob, ignoreCase: ignore_case });
        const note = partial ? '\n…范围太大，只搜了一部分文件。指定一个更具体的目录再搜' : '';
        if (!hits.length) return text(`没有搜到 ${pattern}。${note}`);
        return text(`${files} 个文件里搜到 ${hits.length}${more ? '+' : ''} 处：\n${hits.join('\n')}${more ? '\n…结果太多，只列了前面的，可以缩小范围' : ''}${note}`);
      },
    }),
    tool({
      name: 'read_file',
      label: '读文件',
      description:
        `读${PLACE}的文件，每行前面带行号（行号不是文件内容）。大文件用 offset / limit 分段读，一次最多 ${READ_LINES} 行。` +
        'Word（.docx）、PDF、Excel（.xlsx / .xls / .ods）也能读，会转成文字：Word 保留标题、列表和表格，PDF 按页分开，Excel 每个工作表一节、每行逗号分隔。这些格式只能读、不能改。',
      parameters: Type.Object({
        path: Type.String({ description: PATH }),
        offset: Type.Optional(Type.Number({ description: '从第几行开始（从 1 数），默认 1' })),
        limit: Type.Optional(Type.Number({ description: `读多少行，默认 ${READ_LINES}` })),
      }),
      execute: async ({ path, offset, limit }) => {
        let target: { abs: string; rel: string };
        try {
          target = ws.resolve(path);
        } catch (e) {
          const outside = ctx.readOutside?.(path);
          if (!outside) throw e;
          target = outside;
        }
        let f: { rel: string; text: string } | null;
        if (DOCUMENT_EXT.test(path)) f = existsSync(target.abs) ? { rel: target.rel, text: await readDocument(target.abs) } : null;
        else f = ws.read(path, target);
        if (!f) throw new WorkspaceError(`没有这个文件：${path}`);
        return text(numberLines(f, offset, limit));
      },
    }),
    tool({
      name: 'edit_file',
      label: '改文件',
      description:
        `修改${PLACE}的文件：把 old_text 换成 new_text。old_text 要从文件里原样复制（不带行号），而且在文件里只出现一次——不唯一就多带几行上下文；` +
        `要全部替换就设 replace_all。改之前先用 read_file 读过。${pc ? '每次都会先请用户确认。' : ''}`,
      parameters: Type.Object({
        path: Type.String({ description: PATH }),
        old_text: Type.String({ description: '要被替换的原文' }),
        new_text: Type.String({ description: '替换成的新内容' }),
        replace_all: Type.Optional(Type.Boolean({ description: '替换所有出现的地方' })),
      }),
      execute: async ({ path, old_text, new_text, replace_all }, signal, id) => {
        if (DOCUMENT_EXT.test(path)) throw new WorkspaceError(READ_ONLY_DOC);
        const f = ws.read(path);
        if (!f) throw new WorkspaceError(`没有这个文件：${path}。新建文件用 write_file`);
        const oldText = old_text.replace(/\r\n?/g, '\n');
        if (!oldText) throw new WorkspaceError('old_text 不能为空');
        if (oldText === new_text.replace(/\r\n?/g, '\n')) throw new WorkspaceError('old_text 和 new_text 一样，不用改');
        const n = f.text.split(oldText).length - 1;
        if (n === 0) throw new WorkspaceError(`${f.rel} 里没找到 old_text。先用 read_file 看看现在的内容，原样复制（不要带行号）`);
        if (n > 1 && !replace_all) throw new WorkspaceError(`old_text 在 ${f.rel} 里出现了 ${n} 次，多带几行上下文让它唯一，或者设 replace_all`);
        const next = replace_all ? f.text.split(oldText).join(new_text.replace(/\r\n?/g, '\n')) : f.text.replace(oldText, () => new_text.replace(/\r\n?/g, '\n'));
        return save(id, f.rel, f.abs, f.raw, withEol(next, f.crlf), `修改 ${f.rel}`, signal);
      },
    }),
    tool({
      name: 'write_file',
      label: '写文件',
      description: `新建文件，或者用新内容整篇覆盖已有文件（需要的上层目录会自动建好）。只改一部分时用 edit_file。${pc ? '每次都会先请用户确认。' : ''}`,
      parameters: Type.Object({
        path: Type.String({ description: PATH }),
        content: Type.String({ description: '文件的完整内容' }),
      }),
      execute: async ({ path, content }, signal, id) => {
        if (DOCUMENT_EXT.test(path)) throw new WorkspaceError(READ_ONLY_DOC);
        const { abs, rel } = ws.resolve(path);
        const f = ws.read(path);
        const after = withEol(content.replace(/\r\n?/g, '\n'), f?.crlf ?? false);
        return save(id, rel, abs, f?.raw ?? null, after, `${f ? '重写' : '新建'} ${rel}`, signal);
      },
    }),
    tool({
      name: 'run_command',
      label: '执行命令',
      description:
        `${pc ? '在电脑上' : '在工作文件夹里'}执行一条命令（${shellFor('').name}），返回输出和退出码。没有输入（不能交互），默认 ${DEFAULT_TIMEOUT} 秒超时，最长 ${MAX_TIMEOUT} 秒。` +
        '适合跑测试、构建、git 查看、执行脚本；不要启动一直运行的服务（开发服务器、watch 模式）。',
      parameters: Type.Object({
        command: Type.String({ description: '要执行的命令' }),
        reason: Type.String({ description: '一句话说明为什么要执行，用户确认时会看到' }),
        cwd: Type.Optional(Type.String({ description: pc ? `在哪个目录执行。${DIR.replace('（范围很大，尽量指定）', '')}` : '在哪个子目录执行，不填是工作文件夹根目录' })),
        timeout_seconds: Type.Optional(Type.Number({ description: `超时秒数，默认 ${DEFAULT_TIMEOUT}` })),
      }),
      execute: async ({ command, reason, cwd, timeout_seconds }, signal, id, onUpdate) => {
        const dir = ws.resolve(cwd ?? '', true);
        const where = dir.rel || '.';
        const req: Extract<ApprovalRequest, { kind: 'command' }> = { kind: 'command', command, cwd: where, reason: reason ?? '', prefix: commandPrefix(command) };
        const ok = await ctx.confirm(req, signal);
        if (!ok) {
          const activity: Activity = { kind: 'command', id, command, output: '', exitCode: null, status: 'denied' };
          return text('用户没有同意执行这条命令。停下来告诉用户你本来打算做什么，不要换别的命令绕过去。', { activity });
        }
        // 输出攒一小会儿再推给界面，免得每个字都发一条事件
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
          command, cwd: dir.abs, timeoutMs, signal,
          onOutput: (t) => { pending += t; timer ??= setTimeout(flush, 120); },
        });
        if (timer) clearTimeout(timer);
        flush();
        const activity: Activity = { kind: 'command', id, command, output: shown, exitCode: r.exitCode, status: r.status, cwd: where, durationMs: r.durationMs, ...(req.auto ? { auto: req.auto } : {}) };
        const head =
          r.status === 'timeout' ? `命令超过 ${timeoutMs / 1000} 秒没结束，已经停掉了。` :
          r.status === 'stopped' ? '用户停止了这条命令。' :
          `退出码 ${r.exitCode ?? '未知'}，用时 ${(r.durationMs / 1000).toFixed(1)} 秒。`;
        return text(`${head}\n${r.output.trim() ? r.output : '（没有输出）'}`, { activity });
      },
    }),
  ];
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
    case 'run_command': return `执行 ${a('command').split('\n')[0].slice(0, 80)}`;
    default: return undefined;
  }
}
