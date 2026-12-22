// 连着服务器的对话里，Kaze 用的工具：执行命令、读文件、改文件、写文件，在电脑和服务器之间传文件。
// 本机文件上传都走确认。下载默认放到「下载」文件夹。
// 每一步先过 policy.ts 的规则：只看的直接执行；会改东西的按这台服务器的权限拦下、替你批准或问你；
// 红线要用户输入服务器名；私钥和系统密码文件不读。所有操作记进这台服务器的操作记录，输出先打码再给模型看。
import { existsSync, mkdirSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import type { ApprovalRequest } from '../agent/approvals.ts';
import type { Verdict } from '../agent/reviewer.ts';
import { unifiedDiff } from '../vault/journal.ts';
import { countDiff, SERVER_ROOT, type Changes, type RemoteFiles } from '../workspace/changes.ts';
import { numberLines, type Activity } from '../workspace/tools.ts';
import type { Workspace } from '../workspace/workspace.ts';
import { DOCUMENT_EXT, readDocument } from '../workspace/documents.ts';
import { uniqueName } from './local.ts';
import { classifyServerCommand, maskSecrets, sensitivePath, serverCommandPrefix } from './policy.ts';
import { ServerError, type ServerInfo, type ServerLogKind, type ServerPerm, type Servers } from './servers.ts';
import type { Ssh } from './ssh.ts';

export type ServerToolContext = {
  sessionId: string;
  /** 连着服务器的对话：只能操作这台（服务器 id），server 参数可不填；不填表示普通/项目对话，按名字指定任意已添加的服务器 */
  serverId?: string;
  /** 运行时按本轮目标解析，未命中绝不回退到全局清单。 */
  scopedServer?: (name?: string) => ServerInfo | undefined;
  servers: Servers;
  ssh: Ssh;
  changes: Changes;
  /** 这个对话对这台服务器的权限（服务器的设置，或者连着它的对话单独改过的） */
  perm: (s?: ServerInfo) => ServerPerm;
  /** 请用户确认；定时任务里没人在场时直接不同意 */
  confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  /** 用户在这个对话里勾过「不再询问」 */
  remembered: (req: ApprovalRequest) => boolean;
  /** 「替我审批」：小模型判断这条命令危不危险 */
  review: (input: { command: string; reason: string; server: ServerInfo }, signal?: AbortSignal) => Promise<Verdict>;
  /** 定时任务在跑、用户不在场 */
  unattended: () => boolean;
  /**
   * 用户的电脑：ws 是整台电脑（存密码、密钥的地方不碰）；named：用户在这个对话里点过名的位置
   * （用「+」选过、拖进来、或在消息里写出了路径）；downloads：「下载」文件夹。不给就不能碰电脑上的文件
   */
  local?: { ws: Workspace; named: (abs: string) => boolean; downloads: string; allowUnlistedUpload?: boolean };
  /** 是否注册 local_read_file（普通/项目对话已有 read_file，设为 false 避免重复） */
  includeLocalRead?: boolean;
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
  return { ...def, executionMode: 'sequential', execute: (id, params, signal, onUpdate) => def.execute(params as Static<P>, signal, id, onUpdate) };
}

const GONE = '这台服务器已经从 Kaze 里删掉了，不能再操作。告诉用户可以在「服务器」里重新添加。';
const READ_ONLY = (name: string, bound: boolean) =>
  `Kaze 已经拦下，这条命令没有执行，也没有发到服务器上：服务器「${name}」现在是「只看」，只能执行查看类的命令。` +
  `停下来告诉用户你想执行什么、为什么；用户可以${bound ? '在输入框下面把这个对话改成' : '在「服务器」页里把它改成'}「每步问我」。不要换别的写法绕过去。`;
const DENIED = '用户没有同意，这次没有执行。停下来告诉用户你本来打算做什么，不要换别的命令绕过去。';
const NOT_NAMED = (p: string) =>
  `${p} 不是用户在这个对话里给你的文件，Kaze 只能碰用户点过名的电脑上的文件，这次没有动它。` +
  '请用户把这个文件的完整路径贴到对话里（访达里选中文件按 ⌥⌘C 就能拷贝路径），或者点输入框左下角的「+」选上、直接拖进输入框。不要在服务器上到处找这个文件。';

/** 文件大小给人看 */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} 字节`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

/** 电脑上的路径给人看：主目录下的写成 ~/… */
const showLocal = (abs: string) => (abs.startsWith(homedir() + sep) ? `~${abs.slice(homedir().length)}` : abs);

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
  const names = () => ctx.servers.list().map((s) => `「${s.name}」`).join('、');
  const find = (name?: string): ServerInfo | string => {
    if (ctx.scopedServer) return ctx.scopedServer(name) ?? '指定服务器不在本轮范围内或已变更，请重新指定。';
    const want = name?.trim();
    if (ctx.serverId) {
      const s = ctx.servers.get(ctx.serverId);
      if (!s) return GONE;
      const other = want ? ctx.servers.find(want) : undefined;
      if (other && other.id !== s.id) return `这个对话只连着服务器「${s.name}」，不能操作「${other.name}」。要操作别的服务器，请用户开一个普通对话，或者开一个连着那台服务器的对话。`;
      return s;
    }
    if (!want) {
      const all = ctx.servers.list();
      return all.length === 1 ? all[0] : `要填 server：操作哪台服务器。可以用的：${names() || '（还没有添加服务器）'}`;
    }
    return ctx.servers.find(want) ?? `没有叫「${want}」的服务器。可以用的：${names() || '（还没有添加服务器）'}`;
  };
  const SERVER_PARAM = Type.Optional(Type.String({ description: '服务器的名字（用户在 Kaze 里起的名字）。对话连着服务器、或者只有一台服务器时可以不填' }));

  const log = (s: ServerInfo, kind: ServerLogKind, command: string, status: string, approved: string, extra: { exitCode?: number | null; durationMs?: number | null; output?: string } = {}) =>
    ctx.servers.log({ serverId: s.id, sessionId: ctx.sessionId, kind, command, status, approved, exitCode: extra.exitCode ?? null, durationMs: extra.durationMs ?? null, output: extra.output });

  /** 改东西之前：只看就拦下；被别的对话占着也拦下。可以继续返回 null */
  const gate = (s: ServerInfo, kind: ServerLogKind, what: string): string | null => {
    if (ctx.perm(s) === 'read') {
      log(s, kind, what, 'blocked', '拦下：这台服务器是「只看」');
      return READ_ONLY(s.name, !!ctx.serverId);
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
        `在服务器上执行一条命令（bash），返回输出和退出码。默认 ${DEFAULT_TIMEOUT} 秒超时，最长 ${MAX_TIMEOUT} 秒。不能交互：` +
        '需要管理员权限用 sudo -n；不要用 vim、nano、less、tail -f、top（不带 -b）这类一直等输入或一直运行的命令。' +
        '查看类的命令（看状态、日志、磁盘、进程、配置）直接执行；会改东西的命令按服务器的权限，可能被拦下或先请用户确认。',
      parameters: Type.Object({
        server: SERVER_PARAM,
        command: Type.String({ description: '要执行的命令' }),
        reason: Type.String({ description: '为什么要执行，一句话，用户确认时会看到' }),
        effect: Type.Optional(Type.String({ description: '会改东西的命令必填：这条命令做什么，用大白话说，不懂技术的人也能看懂' })),
        impact: Type.Optional(Type.String({ description: '会改东西的命令必填：会影响什么（比如网站会中断几秒、哪些文件会变）' })),
        undo: Type.Optional(Type.String({ description: '会改东西的命令必填：能不能撤销、怎么撤销' })),
        timeout_seconds: Type.Optional(Type.Number({ description: `超时秒数，默认 ${DEFAULT_TIMEOUT}` })),
      }),
      execute: async ({ server: serverName, command, reason, effect, impact, undo, timeout_seconds }, signal, id, onUpdate) => {
        const s = find(serverName);
        if (typeof s === 'string') return text(s);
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
            const readonly = ctx.perm(s) === 'read';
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
          if (ctx.perm(s) === 'auto' && cls.kind === 'write' && !remembered && !ctx.unattended()) {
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
        server: SERVER_PARAM,
        path: Type.String({ description: '服务器上的路径：/ 开头的绝对路径，或 ~/ 开头' }),
        offset: Type.Optional(Type.Number({ description: '从第几行开始（从 1 数），默认 1' })),
        limit: Type.Optional(Type.Number({ description: `读多少行，默认 ${READ_LINES}` })),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读' })),
      }),
      execute: async ({ server: serverName, path: p, offset, limit, sudo }, signal) => {
        const s = find(serverName);
        if (typeof s === 'string') return text(s);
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
        server: SERVER_PARAM,
        path: Type.String({ description: '服务器上的路径：/ 开头的绝对路径，或 ~/ 开头' }),
        old_text: Type.String({ description: '要被替换的原文' }),
        new_text: Type.String({ description: '替换成的新内容' }),
        replace_all: Type.Optional(Type.Boolean({ description: '替换所有出现的地方' })),
        reason: Type.String({ description: '为什么要改，一句话，用户确认时会看到' }),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读写' })),
        check_command: Type.Optional(Type.String({ description: '改完用来检查的命令，只能是检查类的（nginx -t、sudo nginx -t、apachectl configtest 之类）' })),
      }),
      execute: async ({ server: serverName, path: p, old_text, new_text, replace_all, reason, sudo, check_command }, signal, id) => {
        const s = find(serverName);
        if (typeof s === 'string') return text(s);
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
        server: SERVER_PARAM,
        path: Type.String({ description: '服务器上的路径：/ 开头的绝对路径，或 ~/ 开头' }),
        content: Type.String({ description: '文件的完整内容' }),
        reason: Type.String({ description: '为什么要写，一句话，用户确认时会看到' }),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读写' })),
        check_command: Type.Optional(Type.String({ description: '写完用来检查的命令，只能是检查类的' })),
      }),
      execute: async ({ server: serverName, path: p, content, reason, sudo, check_command }, signal, id) => {
        const s = find(serverName);
        if (typeof s === 'string') return text(s);
        const path = checkPath(p);
        const blocked = secretFile(s, path, '写文件');
        if (blocked) return blocked;
        if (content.includes('••••••')) throw new ServerError('内容里有打了码的占位符（••••••），写进去会把真正的密码弄丢。用 server_edit_file 只改需要改的那几行');
        const before = await ctx.ssh.readFile(s, path, !!sudo, signal);
        return save(id, s, path, before, content, reason ?? '', !!sudo, check_command, signal);
      },
    }),
    ...(ctx.local ? localTools(ctx.local) : []),
  ];

  /** 电脑上的文件：看、传上去、下载下来 */
  function localTools(local: NonNullable<ServerToolContext['local']>): AgentTool<any>[] {
    /** 照写的样子换成完整路径（~ 展开，链接不展开）：用户贴的 /tmp/… 在 macOS 上其实是 /private/tmp/… */
    const given = (p: string) => resolve(p.trim().replace(/^~(?=$|[\\/])/, homedir()));
    /** 用户点过名的电脑上的文件：完整路径；没点过名返回 null，存密码、密钥的地方会报错 */
    const named = (p: string): string | null => {
      const abs = local.ws.resolve(p.trim()).abs;
      return local.named(abs) || local.named(given(p)) ? abs : null;
    };
    return [...(ctx.includeLocalRead === false ? [] : [tool({
      name: 'local_read_file',
      label: '读电脑上的文件',
      description:
        `读用户电脑上的文件，每行前面带行号（行号不是文件内容）。大文件用 offset / limit 分段读，超长行按末尾提示用 column 续读。Word、PPT、PDF、Excel 会转成文字。` +
        '只能读用户在这个对话里给你的文件：消息里写出了完整路径的，或者用「+」选过、拖进来的（消息末尾「引用的文件」）。',
      parameters: Type.Object({
        path: Type.String({ description: '电脑上的文件：照用户给的完整路径写（/ 开头或 ~/ 开头）' }),
        offset: Type.Optional(Type.Number({ description: '从第几行开始（从 1 数），默认 1' })),
        limit: Type.Optional(Type.Number({ description: '读多少行，默认 2000' })),
        column: Type.Optional(Type.Integer({ minimum: 1, description: '起始行从第几列开始，默认 1' })),
      }),
      execute: async ({ path, offset, limit, column }) => {
        const abs = named(path);
        if (!abs) return text(NOT_NAMED(path));
        const target = local.ws.resolve(abs);
        const f = DOCUMENT_EXT.test(abs)
          ? (existsSync(abs) ? { rel: target.rel, text: await readDocument(abs) } : null)
          : local.ws.read(abs, target);
        if (!f) throw new ServerError(`电脑上没有这个文件：${path}（可能被移动、改名或删掉了）`);
        return text(numberLines(f, offset, limit, column));
      },
    })]), tool({
      name: 'server_upload',
      label: '把电脑上的文件传到服务器',
      description:
        '把用户电脑上的一个文件原样传到服务器上：导入用的数据库备份（.sql）、安装包、压缩包、证书、配置文件都行，多大都可以。' +
        (local.allowUnlistedUpload
          ? '可以上传用本机工具找到或生成的文件，使用其本机完整路径。'
          : '只能传用户在这个对话里给你的文件（或当前项目文件夹里的文件）。') +
        '每次都会先请用户确认；传完核对内容和电脑上的一致才放到位置上。服务器上已经有同名文件时要设 overwrite: true（原来的会先备份到 ~/.kaze-backup/）。' +
        '要放的位置只有管理员能写时自动用 sudo。传文件用这个，不要读出内容再用 server_write_file 写。',
      parameters: Type.Object({
        server: SERVER_PARAM,
        local_path: Type.String({ description: '电脑上的文件：填写绝对路径或 ~/ 开头的路径' }),
        path: Type.String({ description: '放到服务器上的哪里：/ 开头的绝对路径或 ~/ 开头。可以写完整的文件路径，也可以写一个已有的文件夹（放进去，用原来的文件名）' }),
        reason: Type.String({ description: '为什么要传，一句话，用户确认时会看到' }),
        overwrite: Type.Optional(Type.Boolean({ description: '服务器上已经有同名文件时替换它（原来的先备份）' })),
      }),
      execute: async ({ server: serverName, local_path, path: p, reason, overwrite }, signal, id, onUpdate) => {
        const s = find(serverName);
        if (typeof s === 'string') return text(s);
        const abs = local.allowUnlistedUpload ? local.ws.resolve(local_path).abs : named(local_path);
        if (!abs) return text(NOT_NAMED(local_path));
        if (!existsSync(abs)) throw new ServerError(`电脑上找不到 ${local_path} 了（可能被移动、改名或删掉了），请用户重新选一下`);
        const st = statSync(abs);
        if (st.isDirectory()) throw new ServerError(`${local_path} 是文件夹，一次只能传一个文件。可以请用户先把它压缩成 .zip 或 .tar.gz，再选压缩包`);
        if (!st.isFile()) throw new ServerError(`${local_path} 不是普通文件，传不了`);
        const name = basename(abs);
        if (/[\0-\x1f]/.test(name)) throw new ServerError('文件名里有不能用的字符，请用户改个名字再选');
        let dest = checkPath(p);
        if (dest.endsWith('/')) dest += name;
        const from = showLocal(abs);
        let what = `上传 ${from} 到 ${dest}`;
        const base = { kind: 'transfer' as const, direction: 'upload' as const, id, server: s.name, local: abs, localShow: from, remote: dest, size: st.size, sent: 0 };
        const blocked = gate(s, 'file', what);
        if (blocked) {
          const readonly = ctx.perm(s) === 'read';
          const activity: Activity = {
            ...base, status: 'blocked', blocked: readonly ? 'readonly' : 'busy',
            note: readonly ? `服务器「${s.name}」现在是「只看」，不能往上面传文件` : '另一个对话正在操作这台服务器，这次没有传',
          };
          return text(blocked, { activity });
        }
        const at = await ctx.ssh.probeUpload(s, dest, name, signal);
        if (!at.path.startsWith('/')) throw new ServerError(`没弄清楚服务器上的 ${dest} 在哪，换成 / 开头的完整路径再试`);
        what = `上传 ${from} 到 ${at.path}`;
        const secret = secretFile(s, at.path, '写文件');
        if (secret) return secret;
        if (at.existing === 'dir') throw new ServerError(`服务器上的 ${at.path} 是一个文件夹，换一个文件名`);
        if (at.existing !== null && !overwrite) {
          return text(`服务器上已经有 ${at.path}（${formatBytes(at.existing)}），这次没有传。确实要换掉它就设 overwrite: true 再传（原来的会先备份，用户确认时也会看到要替换）；不想换掉就换个文件名或位置。`);
        }
        if (at.free !== null && at.free < st.size) {
          throw new ServerError(`服务器上放 ${at.path} 的那块磁盘只剩 ${formatBytes(at.free)}，放不下 ${formatBytes(st.size)} 的文件。先清理出空间，或者换个位置`);
        }
        const sudo = !at.writable;
        const red = fileRedline(at.path);
        const req: ApprovalRequest = {
          kind: 'server_file', server: s.id, serverName: s.name, env: s.env, path: at.path, summary: `上传文件 ${at.path}`, reason: reason ?? '', diff: '',
          isNew: at.existing === null, upload: { from, size: st.size, ...(at.existing !== null ? { replaces: at.existing } : {}), ...(sudo ? { sudo } : {}) },
          ...(red ? { redline: red } : {}),
        };
        const final = { ...base, remote: at.path };
        if (!(await ctx.confirm(req, signal))) {
          log(s, 'file', what, 'denied', ctx.unattended() ? '定时任务里没人确认，没执行' : '你没有同意');
          return text(ctx.unattended() ? '现在是定时任务，用户不在场，不能往服务器上传文件。在结果里说明需要用户做什么。' : DENIED, { activity: { ...final, status: 'denied' } satisfies Activity });
        }
        const approved = red ? '你（输入了服务器名）' : '你';
        ctx.servers.touch(s.id);
        // 进度攒一小会儿再推给界面
        let last = 0;
        const progress = (sent: number) => {
          if (Date.now() - last < 300 && sent < st.size) return;
          last = Date.now();
          onUpdate?.({ content: [], details: { activity: { ...final, sent, status: 'running' } satisfies Activity } });
        };
        progress(0);
        let r: Awaited<ReturnType<Ssh['upload']>>;
        try {
          r = await ctx.ssh.upload(s, abs, at.path, { sudo, signal, onProgress: progress });
        } catch (e) {
          const why = (e as Error).message;
          log(s, 'file', what, 'failed', approved, { output: why });
          return text(`没有传成：${why}`, { activity: { ...final, status: 'failed', note: why } satisfies Activity });
        }
        if (r.status === 'stopped') {
          log(s, 'file', what, 'stopped', approved, { durationMs: r.durationMs });
          return text('用户停止了上传。传了一半的文件已经删掉，服务器上原来的文件没动。', { activity: { ...final, status: 'stopped', durationMs: r.durationMs } satisfies Activity });
        }
        log(s, 'file', what, 'done', approved, { durationMs: r.durationMs, output: [`${formatBytes(st.size)}，核对过和电脑上的一致`, r.backup ? `原来的文件备份到：${r.backup}` : ''].filter(Boolean).join('\n') });
        const activity: Activity = { ...final, sent: st.size, status: 'done', durationMs: r.durationMs, ...(r.backup ? { backup: r.backup } : {}) };
        return text(
          `已经把 ${from}（${formatBytes(st.size)}）传到服务器上的 ${at.path}，核对过内容和电脑上的一致。` +
          (r.backup ? `原来的同名文件备份在 ${r.backup}。` : '') + (sudo && at.existing === null ? '用的是 sudo，新文件属于 root。' : '') +
          '这一步不能在 Kaze 里撤销；不要了可以删掉它（那是另一条命令，会单独确认）。',
          { activity },
        );
      },
    }), tool({
      name: 'server_download',
      label: '把服务器上的文件下载到电脑',
      description:
        '把这台服务器上的一个文件原样下载到用户电脑上：日志、数据库备份、配置文件、压缩包都行，多大都可以。只读服务器，不改服务器上的东西，不用用户确认。' +
        '不填 local_path 就放到电脑的「下载」文件夹；要放别处，只能是「下载」文件夹里，或者用户在对话里写出过的文件夹。电脑上已经有同名文件时自动在名字后面加 (1)，不会覆盖。' +
        '文件夹要先在服务器上打包成一个文件再下载。只有 root 能读的文件设 sudo: true。',
      parameters: Type.Object({
        server: SERVER_PARAM,
        path: Type.String({ description: '服务器上的文件：/ 开头的绝对路径，或 ~/ 开头' }),
        local_path: Type.Optional(Type.String({ description: '放到电脑上的哪里：一个文件夹，或者完整的文件路径。不填就是「下载」文件夹' })),
        sudo: Type.Optional(Type.Boolean({ description: '用 sudo 读' })),
      }),
      execute: async ({ server: serverName, path: p, local_path, sudo }, signal, id, onUpdate) => {
        const s = find(serverName);
        if (typeof s === 'string') return text(s);
        const path = checkPath(p);
        const secret = secretFile(s, path, '读文件');
        if (secret) return secret;
        const remoteName = path.split('/').pop() || 'file';
        // 放到哪：给的是已有的文件夹（或以 / 结尾）就放进去、用服务器上的文件名
        let dir = local.ws.resolve(local.downloads, true).abs;
        let name = remoteName;
        /** 用户写的样子（链接不展开），用来和用户的话比 */
        let asked: string[] = [];
        if (local_path?.trim()) {
          const target = local.ws.resolve(local_path.trim()).abs;
          const g = given(local_path);
          if (/[\\/]$/.test(local_path.trim()) || (existsSync(target) && statSync(target).isDirectory())) { dir = target; asked = [g]; }
          else { dir = dirname(target); name = basename(target); asked = [g, dirname(g)]; }
        }
        const downloads = existsSync(local.downloads) ? realpathSync(local.downloads) : local.downloads;
        const rel = relative(downloads, dir);
        const inDownloads = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
        if (!inDownloads && ![dir, join(dir, name), ...asked].some(local.named)) {
          return text(`${showLocal(dir)} 不是「下载」文件夹，用户也没在对话里说过这个位置，这次没有下载。不填 local_path 就放到「下载」文件夹；要放别处，请用户在对话里写出那个文件夹的路径。`);
        }
        local.ws.resolve(join(dir, name));
        if (existsSync(dir) && !statSync(dir).isDirectory()) throw new ServerError(`电脑上的 ${showLocal(dir)} 不是文件夹`);
        mkdirSync(dir, { recursive: true });
        const file = join(dir, uniqueName(dir, name));
        const shown = showLocal(file);
        const what = `下载 ${path} 到电脑上的 ${shown}`;
        const base = { kind: 'transfer' as const, direction: 'download' as const, id, server: s.name, local: file, localShow: shown, remote: path, size: null as number | null, sent: 0 };
        ctx.servers.touch(s.id);
        let last = 0;
        const progress = (sent: number, size: number | null) => {
          if (Date.now() - last < 300 && sent !== size) return;
          last = Date.now();
          onUpdate?.({ content: [], details: { activity: { ...base, sent, size, status: 'running' } satisfies Activity } });
        };
        progress(0, null);
        const room = (() => { try { const f = statfsSync(dir); return f.bavail * f.bsize; } catch { return null; } })();
        let r: Awaited<ReturnType<Ssh['download']>>;
        try {
          r = await ctx.ssh.download(s, path, file, { sudo: !!sudo, signal, onProgress: progress, room });
        } catch (e) {
          const why = (e as Error).message;
          log(s, 'read', what, 'failed', '只看，自动执行', { output: why });
          return text(`没有下载成：${why}`, { activity: { ...base, status: 'failed', note: why } satisfies Activity });
        }
        if (r.status === 'stopped') {
          log(s, 'read', what, 'stopped', '只看，自动执行', { durationMs: r.durationMs });
          return text('用户停止了下载，电脑上没有留下文件。', { activity: { ...base, sent: r.size, status: 'stopped', durationMs: r.durationMs } satisfies Activity });
        }
        log(s, 'read', what, 'done', '只看，自动执行', { durationMs: r.durationMs, output: formatBytes(r.size) });
        const renamed = basename(file) !== name ? `（电脑上已经有 ${name}，所以改叫 ${basename(file)}）` : '';
        return text(
          `已经把服务器上的 ${path}（${formatBytes(r.size)}）下载到电脑上的 ${shown}${renamed}。用户可以在对话里点「在访达中显示」找到它。`,
          { activity: { ...base, size: r.size, sent: r.size, status: 'done', durationMs: r.durationMs } satisfies Activity },
        );
      },
    })];
  }
}

/** 给界面显示的一句话 */
export function describeServerTool(name: string, args: Record<string, unknown>): string | undefined {
  const a = (k: string) => String(args?.[k] ?? '');
  const srv = a('server') ? `「${a('server')}」` : '';
  switch (name) {
    case 'server_run': return `${srv ? `在${srv}上` : ''}执行 ${a('command').split('\n')[0].slice(0, 80)}`;
    case 'server_read_file': return `读了${srv ? `${srv}上的 ` : ' '}${a('path')}`;
    case 'server_edit_file': return `修改${srv ? `${srv}上的 ` : ' '}${a('path')}`;
    case 'server_write_file': return `写入${srv ? `${srv}上的 ` : ' '}${a('path')}`;
    case 'server_upload': return `上传 ${a('local_path').split(/[\\/]/).pop()} 到${srv} ${a('path')}`;
    case 'server_download': return `从${srv || '服务器'}下载 ${a('path')}`;
    case 'local_read_file': return `读了电脑上的 ${a('path').split(/[\\/]/).pop()}`;
    default: return undefined;
  }
}
