// 连着服务器的对话里，Kaze 用的工具：执行命令、读文件、改文件、写文件。
// 每一步先过 policy.ts 的规则：只看的直接执行；会改东西的按这台服务器的权限拦下、替你批准或问你；
// 红线要用户输入服务器名；私钥和系统密码文件不读。所有操作记进这台服务器的操作记录，输出先打码再给模型看。
import { Type, type Static, type TSchema } from '@earendil-works/pi-ai';
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import type { ApprovalRequest } from '../agent/approvals.ts';
import type { Verdict } from '../agent/reviewer.ts';
import { unifiedDiff } from '../vault/journal.ts';
import { countDiff, SERVER_ROOT, type Changes, type RemoteFiles } from '../workspace/changes.ts';
import type { Activity } from '../workspace/tools.ts';
import { classifyServerCommand, maskSecrets, sensitivePath, serverCommandPrefix } from './policy.ts';
import { ServerError, type ServerInfo, type ServerLogKind, type ServerPerm, type Servers } from './servers.ts';
import type { Ssh } from './ssh.ts';

export type ServerToolContext = {
  sessionId: string;
  serverId: string;
  servers: Servers;
  ssh: Ssh;
  changes: Changes;
  /** 这个对话现在对这台服务器的权限（服务器的设置，或者这个对话单独改过的） */
  perm: () => ServerPerm;
  /** 请用户确认；定时任务里没人在场时直接不同意 */
  confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  /** 用户在这个对话里勾过「不再询问」 */
  remembered: (req: ApprovalRequest) => boolean;
  /** 「替我审批」：小模型判断这条命令危不危险 */
  review: (input: { command: string; reason: string; server: ServerInfo }, signal?: AbortSignal) => Promise<Verdict>;
  /** 定时任务在跑、用户不在场 */
  unattended: () => boolean;
};

const DEFAULT_TIMEOUT = 120;
const MAX_TIMEOUT = 600;
const UI_OUTPUT = 20_000;
const READ_LINES = 2_000;
const READ_CHARS = 60_000;

const text = (t: string, details: unknown = null): AgentToolResult<unknown> => ({ content: [{ type: 'text', text: t }], details });

function tool<P extends TSchema>(def: {
  name: string; label: string; description: string; parameters: P;
  execute: (params: Static<P>, signal: AbortSignal | undefined, id: string, onUpdate?: AgentToolUpdateCallback<unknown>) => Promise<AgentToolResult<unknown>>;
}): AgentTool<P> {
  return { ...def, executionMode: 'sequential', execute: (id, params, signal, onUpdate) => def.execute(params, signal, id, onUpdate) };
}

const GONE = '这台服务器已经从 Kaze 里删掉了，不能再操作。告诉用户可以在「服务器」里重新添加。';
const READ_ONLY = (name: string) =>
  `Kaze 已经拦下，这条命令没有执行，也没有发到服务器上：服务器「${name}」现在是「只看」，只能执行查看类的命令。` +
  '停下来告诉用户你想执行什么、为什么；用户可以在输入框下面把这个对话改成「每步问我」。不要换别的写法绕过去。';
const DENIED = '用户没有同意，这次没有执行。停下来告诉用户你本来打算做什么，不要换别的命令绕过去。';

/** 改这些文件和红线一样，要用户输入服务器名 */
function fileRedline(path: string): string | null {
  if (/^\/etc\/ssh\/|(^|\/)\.ssh\/authorized_keys2?$/.test(path)) return '会改 SSH 登录设置，改错了就连不上服务器';
  if (/^\/etc\/(sudoers(\.d\/.*)?|passwd|shadow|group|gshadow)$/.test(path)) return '会改账号、密码或管理员权限';
  if (/^\/etc\/(ufw\/|iptables\/|nftables\.conf|sysconfig\/(ip6?tables|nftables)|firewalld\/)/.test(path)) return '会改防火墙，改错了可能连不上服务器';
  if (/^\/etc\/(fstab|crypttab)$|^\/boot\//.test(path)) return '改错了服务器可能起不来';
  if (/^\/etc\/(netplan\/|network\/interfaces|sysconfig\/network-scripts\/|NetworkManager\/)/.test(path)) return '会改网络设置，改错了可能连不上服务器';
  return null;
}

/** 服务器上的路径：绝对路径或 ~/ 开头 */
function checkPath(p: string): string {
  const path = p.trim();
  if (!path) throw new ServerError('路径不能为空');
  if (!path.startsWith('/') && !path.startsWith('~/')) throw new ServerError(`路径要写完整：/ 开头的绝对路径，或 ~/ 开头（主目录下）。现在是 ${path}`);
  if (/[\0\n\r]/.test(path)) throw new ServerError('路径里有不能用的字符');
  return path;
}

/** 读写失败是没有权限时，换 sudo 再试一次（撤销时不知道当初用没用 sudo） */
async function withSudoRetry<T>(f: (sudo: boolean) => Promise<T>): Promise<T> {
  try {
    return await f(false);
  } catch (e) {
    if (!/Permission denied|Operation not permitted|没有权限/i.test((e as Error).message)) throw e;
    return f(true);
  }
}

/** 撤销服务器上的改动时用 */
export function remoteFiles(servers: Servers, ssh: Ssh): RemoteFiles {
  const server = (id: string) => {
    const s = servers.get(id);
    if (!s) throw new ServerError('这台服务器已经从 Kaze 里删掉了，没法撤销');
    return s;
  };
  return {
    read: (id, path) => withSudoRetry((sudo) => ssh.readFile(server(id), path, sudo)),
    write: async (id, path, content) => {
      const s = server(id);
      const r = await withSudoRetry((sudo) => ssh.writeFile(s, path, content, sudo));
      servers.log({ serverId: id, sessionId: null, kind: 'file', command: `撤销：${content === null ? '删掉新建的' : '恢复'}文件 ${path}`, status: 'done', approved: '你（点了撤销）', exitCode: null, durationMs: null, output: r.backup ? `撤销前的版本备份到：${r.backup}` : '' });
    },
  };
}

export function serverTools(ctx: ServerToolContext): AgentTool<any>[] {
  const server = () => ctx.servers.get(ctx.serverId);

  const log = (s: ServerInfo, kind: ServerLogKind, command: string, status: string, approved: string, extra: { exitCode?: number | null; durationMs?: number | null; output?: string } = {}) =>
    ctx.servers.log({ serverId: s.id, sessionId: ctx.sessionId, kind, command, status, approved, exitCode: extra.exitCode ?? null, durationMs: extra.durationMs ?? null, output: extra.output });

  /** 改东西之前：只看就拦下；被别的对话占着也拦下。可以继续返回 null */
  const gate = (s: ServerInfo, kind: ServerLogKind, what: string): string | null => {
    if (ctx.perm() === 'read') {
      log(s, kind, what, 'blocked', '拦下：这台服务器是「只看」');
      return READ_ONLY(s.name);
    }
    const holder = ctx.servers.lock(s.id, ctx.sessionId);
    if (holder) {
      log(s, kind, what, 'blocked', '拦下：另一个对话正在操作这台服务器');
      return `另一个对话正在操作服务器「${s.name}」，为了不互相打架，同一时间只让一个对话改它。这次没有执行；告诉用户等那边做完再来。`;
    }
    return null;
  };

  /** 私钥、系统密码文件：读和改都拦下 */
  const secretFile = (s: ServerInfo, path: string, what: string): AgentToolResult<unknown> | null => {
    const secret = sensitivePath(path);
    if (!secret) return null;
    log(s, what.startsWith('读') ? 'read' : 'file', `${what} ${path}`, 'blocked', `拦下：不碰${secret}`);
    return text(`Kaze 已经拦下：${path} 是${secret}，Kaze 不读也不改这类文件（哪一档权限都不行）。需要的话告诉用户自己在服务器上处理。`);
  };

  /** 改服务器上的文件：确认 → 备份并写入 → 检查（不过就改回去）→ 记改动 */
  const save = async (
    id: string, s: ServerInfo, path: string, before: string | null, after: string, reason: string, sudo: boolean, check: string | undefined, signal?: AbortSignal,
  ): Promise<AgentToolResult<unknown>> => {
    const what = `${before === null ? '新建' : '修改'}文件 ${path}`;
    if (before === after) return text(`${path} 的内容没有变化，没有写入。`);
    if (check && classifyServerCommand(check).kind !== 'read') throw new ServerError(`check_command 只能是检查类的命令（比如 nginx -t、sudo nginx -t），${check} 会改东西`);
    const blocked = gate(s, 'file', what);
    if (blocked) return text(blocked);
    const diff = unifiedDiff(path, before, after);
    const red = fileRedline(path);
    const req: ApprovalRequest = {
      kind: 'server_file', server: s.id, serverName: s.name, env: s.env, path, summary: what, reason, diff, isNew: before === null,
      ...(check ? { check } : {}), ...(red ? { redline: red } : {}),
    };
    if (!(await ctx.confirm(req, signal))) {
      log(s, 'file', what, 'denied', '你没有同意');
      return text(DENIED, { approved: false });
    }
    const approved = red ? '你（输入了服务器名）' : '你';
    ctx.servers.touch(s.id);
    const { backup } = await ctx.ssh.writeFile(s, path, after, sudo, signal);
    let checkOut = '';
    if (check) {
      const r = await ctx.ssh.exec(s, check, { timeoutMs: 60_000, signal });
      checkOut = maskSecrets(r.output).text.trim();
      if (r.connectError || r.exitCode !== 0) {
        // 检查没通过：恢复成原来的样子（原来没有这个文件就删掉）
        await ctx.ssh.writeFile(s, path, before, sudo);
        log(s, 'file', what, 'failed', approved, { output: `检查命令：${check}\n${checkOut}\n\n检查没通过，已经改回原来的样子。` });
        return text(`改了 ${path} 之后，检查命令 ${check} 没通过，Kaze 已经自动改回原来的样子：\n${checkOut || r.connectError || `退出码 ${r.exitCode}`}\n\n告诉用户哪里不对，改好再试。`);
      }
    }
    const changeId = ctx.changes.record({ sessionId: ctx.sessionId, root: `${SERVER_ROOT}${s.id}`, path, before, after });
    const { added, removed } = countDiff(diff);
    log(s, 'file', what, 'done', approved, { output: [backup ? `改之前备份到：${backup}` : '新文件，没有要备份的', check ? `检查命令：${check}\n${checkOut}` : ''].filter(Boolean).join('\n\n') });
    const activity: Activity = { kind: 'file', id, path, changeId, added, removed, isNew: before === null, server: s.name, ...(backup ? { backup } : {}) };
    return text(
      `已${before === null ? '新建' : '修改'}服务器上的 ${path}（+${added} −${removed}）。` +
      (backup ? `改之前的版本备份在 ${backup}。` : '') + (check ? `检查命令 ${check} 通过了。` : '') +
      '用户可以在界面上撤销这次改动。改配置后要生效，一般还要重新加载或重启对应的服务（那是另一条命令，会单独确认）。',
      { activity },
    );
  };

  return [
    tool({
      name: 'server_run',
      label: '在服务器上执行命令',
      description:
        `在这个对话连着的服务器上执行一条命令（bash），返回输出和退出码。默认 ${DEFAULT_TIMEOUT} 秒超时，最长 ${MAX_TIMEOUT} 秒。不能交互：` +
        '需要管理员权限用 sudo -n；不要用 vim、nano、less、tail -f、top（不带 -b）这类一直等输入或一直运行的命令。' +
        '查看类的命令（看状态、日志、磁盘、进程、配置）直接执行；会改东西的命令按服务器的权限，可能被拦下或先请用户确认。',
      parameters: Type.Object({
        command: Type.String({ description: '要执行的命令' }),
        reason: Type.String({ description: '为什么要执行，一句话，用户确认时会看到' }),
        effect: Type.Optional(Type.String({ description: '会改东西的命令必填：这条命令做什么，用大白话说，不懂技术的人也能看懂' })),
        impact: Type.Optional(Type.String({ description: '会改东西的命令必填：会影响什么（比如网站会中断几秒、哪些文件会变）' })),
        undo: Type.Optional(Type.String({ description: '会改东西的命令必填：能不能撤销、怎么撤销' })),
        timeout_seconds: Type.Optional(Type.Number({ description: `超时秒数，默认 ${DEFAULT_TIMEOUT}` })),
      }),
      execute: async ({ command, reason, effect, impact, undo, timeout_seconds }, signal, id, onUpdate) => {
        const s = server();
        if (!s) return text(GONE);
        const cls = classifyServerCommand(command);
        const base = { kind: 'command' as const, id, command, server: s.name };
        if (cls.kind === 'blocked') {
          log(s, 'read', command, 'blocked', `拦下：不读${cls.why}`);
          const activity: Activity = { ...base, output: '', exitCode: null, status: 'blocked', blocked: 'secret', note: `Kaze 不读${cls.why}，哪一档权限都不行` };
          return text(`Kaze 已经拦下，没有执行：这条命令会读${cls.why}，Kaze 不读这类文件（哪一档权限都不行）。换个不碰它的办法，或者告诉用户需要自己在服务器上看。`, { activity });
        }
        let approved = '只看，自动执行';
        let auto: string | undefined;
        const kind: ServerLogKind = cls.kind === 'read' ? 'read' : cls.kind === 'redline' ? 'redline' : 'write';
        if (cls.kind !== 'read') {
          const blocked = gate(s, kind, command);
          if (blocked) {
            const readonly = ctx.perm() === 'read';
            const activity: Activity = {
              ...base, output: '', exitCode: null, status: 'blocked', blocked: readonly ? 'readonly' : 'busy',
              note: readonly ? `服务器「${s.name}」现在是「只看」，会改东西的命令不执行，也没有发到服务器上` : '另一个对话正在操作这台服务器，这次没有执行',
            };
            return text(blocked, { activity });
          }
          const req: Extract<ApprovalRequest, { kind: 'server_command' }> = {
            kind: 'server_command', server: s.id, serverName: s.name, env: s.env, command, reason: reason ?? '',
            ...(effect ? { effect } : {}), ...(impact ? { impact } : {}), ...(undo ? { undo } : {}),
            prefix: serverCommandPrefix(command), ...(cls.kind === 'redline' ? { redline: cls.why } : {}),
          };
          const remembered = ctx.remembered(req);
          // 替我审批（只有测试服务器）：红线以外的命令先让小模型判断，不危险就不问
          if (ctx.perm() === 'auto' && cls.kind === 'write' && !remembered && !ctx.unattended()) {
            const v = await ctx.review({ command, reason: reason ?? '', server: s }, signal).catch(() => ({ allow: false, why: '' }));
            if (v.allow) auto = v.why || '判断不危险';
            else req.why = v.why || '拿不准';
          }
          if (auto) approved = `替你批准：${auto}`;
          else {
            if (!(await ctx.confirm(req, signal))) {
              log(s, kind, command, 'denied', ctx.unattended() ? '定时任务里没人确认，没执行' : '你没有同意');
              const activity: Activity = { ...base, output: '', exitCode: null, status: 'denied' };
              return text(ctx.unattended() ? '现在是定时任务，用户不在场，会改东西的命令不执行。在结果里说明需要用户做什么。' : DENIED, { activity });
            }
            approved = remembered ? '你（这个对话里不再询问）' : cls.kind === 'redline' ? '你（输入了服务器名）' : '你';
          }
        }
        ctx.servers.touch(s.id);
        // 输出攒一小会儿再推给界面，推之前也打码
        let pending = '';
        let shown = '';
        let timer: NodeJS.Timeout | null = null;
        const flush = () => {
          timer = null;
          if (!pending) return;
          const out = maskSecrets(pending).text;
          shown = (shown + out).slice(-UI_OUTPUT);
          onUpdate?.({ content: [], details: { output: out } });
          pending = '';
        };
        const timeoutMs = Math.min(Math.max(timeout_seconds ?? DEFAULT_TIMEOUT, 1), MAX_TIMEOUT) * 1000;
        const r = await ctx.ssh.exec(s, command, { timeoutMs, signal, onOutput: (t) => { pending += t; timer ??= setTimeout(flush, 120); } });
        if (timer) clearTimeout(timer);
        flush();
        if (r.connectError) {
          log(s, kind, command, 'failed', approved, { output: r.connectError });
          const activity: Activity = { ...base, output: r.connectError, exitCode: null, status: 'failed', note: '没连上服务器，命令没有执行' };
          return text(`没连上服务器，命令没有执行：${r.connectError}`, { activity });
        }
        const masked = maskSecrets(r.output);
        log(s, kind, command, r.status, approved, { exitCode: r.exitCode, durationMs: r.durationMs, output: masked.text });
        const note = masked.count ? `输出里有 ${masked.count} 处像密码或密钥的内容，已经打码，没给 AI 看` : undefined;
        const activity: Activity = {
          ...base, output: maskSecrets(shown).text, exitCode: r.exitCode, status: r.status, durationMs: r.durationMs,
          ...(cls.kind === 'read' ? { readOnly: true } : {}), ...(auto ? { auto } : {}), ...(note ? { note } : {}),
        };
        const head =
          r.status === 'timeout' ? `命令超过 ${timeoutMs / 1000} 秒没结束，已经停掉了（服务器上的也结束了）。` :
          r.status === 'stopped' ? '用户停止了这条命令（服务器上的也结束了）。' :
          `退出码 ${r.exitCode ?? '未知'}，用时 ${(r.durationMs / 1000).toFixed(1)} 秒。`;
        return text(`${head}\n${masked.text.trim() ? masked.text : '（没有输出）'}${masked.count ? `\n\n（输出里有 ${masked.count} 处密码或密钥已经打码，你看不到原文，也不要想办法去看。）` : ''}`, { activity });
      },
    }),
    tool({
      name: 'server_read_file',
      label: '读服务器上的文件',
      description: `读服务器上的文本文件，每行前面带行号（行号不是文件内容）。大文件用 offset / limit 分段读，一次最多 ${READ_LINES} 行。只有 root 能读的文件设 sudo: true。`,
      parameters: Type.Object({
        path: Type.String({ description: '服务器上的路径：/ 开头的绝对路径，或 ~/ 开头' }),
        offset: Type.Optional(Type.Number({ description: '从第几行开始（从 1 数），默认 1' })),
        limit: Type.Optional(Type.Number({ description: `读多少行，默认 ${READ_LINES}` })),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读' })),
      }),
      execute: async ({ path: p, offset, limit, sudo }, signal) => {
        const s = server();
        if (!s) return text(GONE);
        const path = checkPath(p);
        const blocked = secretFile(s, path, '读文件');
        if (blocked) return blocked;
        ctx.servers.touch(s.id);
        const content = await ctx.ssh.readFile(s, path, !!sudo, signal);
        if (content === null) return text(`服务器上没有这个文件：${path}`);
        const masked = maskSecrets(content);
        log(s, 'read', `读文件 ${path}`, 'done', '只看，自动执行');
        const lines = masked.text.split('\n');
        const start = Math.max(1, Math.floor(offset ?? 1));
        const count = Math.min(Math.max(1, Math.floor(limit ?? READ_LINES)), READ_LINES);
        if (start > lines.length) return text(`${path} 只有 ${lines.length} 行。`);
        const out: string[] = [];
        let chars = 0;
        let end = start - 1;
        for (let i = start - 1; i < Math.min(lines.length, start - 1 + count); i++) {
          if (chars + lines[i].length > READ_CHARS && out.length) break;
          out.push(`${String(i + 1).padStart(5)}\t${lines[i]}`);
          chars += lines[i].length;
          end = i + 1;
        }
        const rest = end < lines.length ? `\n…（共 ${lines.length} 行，读到第 ${end} 行；接着读用 offset: ${end + 1}）` : '';
        const note = masked.count ? `\n（文件里有 ${masked.count} 处密码或密钥已经打码，你看不到原文。要改这个文件时别动打码的地方。）` : '';
        return text((out.join('\n') || '（空文件）') + rest + note);
      },
    }),
    tool({
      name: 'server_edit_file',
      label: '改服务器上的文件',
      description:
        '修改服务器上的文件：把 old_text 换成 new_text。old_text 要从文件里原样复制（不带行号），而且只出现一次——不唯一就多带几行上下文。' +
        '改之前先用 server_read_file 读过。每次都会先请用户确认；改之前自动备份，改完能撤销。' +
        '改配置文件时填 check_command（比如 nginx -t），改完自动检查，不通过就自动改回去。只有 root 能改的文件设 sudo: true。',
      parameters: Type.Object({
        path: Type.String({ description: '服务器上的路径：/ 开头的绝对路径，或 ~/ 开头' }),
        old_text: Type.String({ description: '要被替换的原文' }),
        new_text: Type.String({ description: '替换成的新内容' }),
        replace_all: Type.Optional(Type.Boolean({ description: '替换所有出现的地方' })),
        reason: Type.String({ description: '为什么要改，一句话，用户确认时会看到' }),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读写' })),
        check_command: Type.Optional(Type.String({ description: '改完用来检查的命令，只能是检查类的（nginx -t、sudo nginx -t、apachectl configtest 之类）' })),
      }),
      execute: async ({ path: p, old_text, new_text, replace_all, reason, sudo, check_command }, signal, id) => {
        const s = server();
        if (!s) return text(GONE);
        const path = checkPath(p);
        const blocked = secretFile(s, path, '改文件');
        if (blocked) return blocked;
        if (!old_text) throw new ServerError('old_text 不能为空');
        if (old_text.includes('••••••') || new_text.includes('••••••')) throw new ServerError('old_text / new_text 里有打了码的占位符（••••••），不能用。换一段不含密码的原文，密码那几行别动');
        const before = await ctx.ssh.readFile(s, path, !!sudo, signal);
        if (before === null) throw new ServerError(`服务器上没有这个文件：${path}。新建文件用 server_write_file`);
        const n = before.split(old_text).length - 1;
        if (n === 0) throw new ServerError(`${path} 里没找到 old_text。先用 server_read_file 看看现在的内容，原样复制（不要带行号）`);
        if (n > 1 && !replace_all) throw new ServerError(`old_text 在 ${path} 里出现了 ${n} 次，多带几行上下文让它唯一，或者设 replace_all`);
        const after = replace_all ? before.split(old_text).join(new_text) : before.replace(old_text, () => new_text);
        return save(id, s, path, before, after, reason ?? '', !!sudo, check_command, signal);
      },
    }),
    tool({
      name: 'server_write_file',
      label: '写服务器上的文件',
      description:
        '在服务器上新建文件，或者用新内容整篇覆盖已有文件（上层目录会自动建好）。只改一部分时用 server_edit_file。' +
        '每次都会先请用户确认；覆盖之前自动备份，改完能撤销。可以填 check_command，改完自动检查，不通过就自动改回去。',
      parameters: Type.Object({
        path: Type.String({ description: '服务器上的路径：/ 开头的绝对路径，或 ~/ 开头' }),
        content: Type.String({ description: '文件的完整内容' }),
        reason: Type.String({ description: '为什么要写，一句话，用户确认时会看到' }),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读写' })),
        check_command: Type.Optional(Type.String({ description: '写完用来检查的命令，只能是检查类的' })),
      }),
      execute: async ({ path: p, content, reason, sudo, check_command }, signal, id) => {
        const s = server();
        if (!s) return text(GONE);
        const path = checkPath(p);
        const blocked = secretFile(s, path, '写文件');
        if (blocked) return blocked;
        if (content.includes('••••••')) throw new ServerError('内容里有打了码的占位符（••••••），写进去会把真正的密码弄丢。用 server_edit_file 只改需要改的那几行');
        const before = await ctx.ssh.readFile(s, path, !!sudo, signal);
        return save(id, s, path, before, content, reason ?? '', !!sudo, check_command, signal);
      },
    }),
  ];
}

/** 给界面显示的一句话 */
export function describeServerTool(name: string, args: Record<string, unknown>): string | undefined {
  const a = (k: string) => String(args?.[k] ?? '');
  switch (name) {
    case 'server_run': return `执行 ${a('command').split('\n')[0].slice(0, 80)}`;
    case 'server_read_file': return `读了 ${a('path')}`;
    case 'server_edit_file': return `修改 ${a('path')}`;
    case 'server_write_file': return `写入 ${a('path')}`;
    default: return undefined;
  }
}
