// 工具审批：需要用户点头的操作在这里挂起，桌面端通过对话的事件流收到请求，
// 用户点「允许 / 不要改」后经 POST /approvals/:id 回传。
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { commandPrefix, isSafeCommand, isReadSequence } from '../workspace/command.ts';
import type { ServerEnv } from '../ssh/servers.ts';
import type { DbKind } from '../databases/databases.ts';

export type ApprovalRequest =
  | { kind: 'edit_note'; path: string; summary: string; reason: string; diff: string; isNew: boolean }
  /** 调用 MCP 工具；path 是「mcp:服务/工具」，用来记住本次对话已放行；required：这个服务设了「调用前确认」 */
  | { kind: 'mcp_tool'; path: string; server: string; tool: string; description: string; args: string; required: boolean }
  /** 新建或修改文件；outside：不在用户选的工作文件夹里（没有绑定文件夹的对话改电脑上的文件） */
  | { kind: 'file_write'; path: string; summary: string; diff: string; isNew: boolean; outside?: boolean }
  /**
   * 执行命令；prefix 是「不再询问」记住的范围，比如 npm test。
   * 「替我审批」时：why 是 Kaze 为什么还是要问用户（会删除文件…）；auto 是替用户批准了、没有问（理由）；
   * sandboxed：这条命令将在 OS 级沙箱中运行（写入限制在工作文件夹内）
   */
  | { kind: 'command'; command: string; cwd: string; reason: string; prefix: string; once?: 'git' | 'review' | 'check'; originalCommand?: string; denial?: 'policy' | 'cancelled'; why?: string; auto?: string; sandboxed?: boolean }
  /** 打开一个地址里夹带了大段内容的网页；path 是「fetch:域名」，记住时按域名；why 是为什么要问 */
  | { kind: 'fetch_url'; url: string; host: string; path: string; why: string }
  /**
   * 在浏览器里交互操作（点击、输入、选择、执行脚本等）；
   * sensitive 为 true（密码框、支付/删除/提交/登录按钮、eval 脚本）时，即使「替我审批」也要问用户且不记住。
   */
  | { kind: 'browser_action'; action: string; url: string; host: string; path: string; target?: string; detail?: string; sensitive?: boolean; why?: string }
  /**
   * 在服务器上执行会改东西的命令。effect / impact / undo 是 Kaze 自己的说明（做什么、影响什么、能不能撤销）；
   * redline：红线的原因，要用户输入服务器名才执行；why：替我审批时为什么还是要问用户
   */
  | { kind: 'server_command'; server: string; serverName: string; env: ServerEnv; command: string; reason: string; effect?: string; impact?: string; undo?: string; prefix: string; redline?: string; why?: string }
  /**
   * 改服务器上的文件；check 是改完用来检查的命令（比如 nginx -t），检查不过自动改回去。
   * upload：把电脑上的文件传上来（这时没有 diff）：from 是电脑上的位置，size 是大小，
   * replaces 是服务器上被替换掉的同名文件的大小，sudo 是那个位置只有管理员能写
   */
  | { kind: 'server_file'; server: string; serverName: string; env: ServerEnv; path: string; summary: string; reason: string; diff: string; isNew: boolean; check?: string; redline?: string;
      upload?: { from: string; size: number; replaces?: number; sudo?: boolean } }
  /**
   * 在数据库上执行会改数据的 SQL。op 是给人看的「UPDATE orders」，「不再询问」按它记；
   * affected：试跑时影响几行（没试跑是 null，dryRun 说为什么）；sample：会改到的前几行（改之前的样子，打过码）；
   * redline：红线的原因，要用户输入数据库名才执行
   */
  | { kind: 'db_sql'; database: string; databaseName: string; env: ServerEnv; dbKind: DbKind; sql: string; op: string; reason: string; effect?: string; impact?: string;
      affected: number | null; sample?: { columns: string[]; rows: (string | null)[][]; total: number; truncated: boolean }; dryRun?: string; redline?: string }
  /**
   * 在电脑桌面上操作鼠标键盘（点击、输入、按键、切换窗口）。
   * sensitive 为 true（输入文字、按键）时，即使「替我审批」也要问用户且不记住。
   */
  | { kind: 'computer_action'; action: string; detail: string; path: string; sensitive?: boolean; why?: string; backend?: 'native' | 'dsh' };

/**
 * 审批方式：ask 每次问我（只有读不问）；
 * auto 替我审批（改工作文件夹里的文件、只读命令不问；别的命令明显危险的问，其余交给小模型判断，
 * 不危险就不问。改文件夹以外的文件照旧问）；
 * full 完全放行（什么都不问）。
 */
export type ApprovalMode = 'ask' | 'auto' | 'full';
export const APPROVAL_MODES: ApprovalMode[] = ['ask', 'auto', 'full'];

/** 这个操作在这种审批方式下要不要问用户 */
export function needsApproval(mode: ApprovalMode, req: ApprovalRequest): boolean {
  // 服务器、数据库上的操作由它们自己的权限决定（工具里已经判断过），电脑上的审批方式管不到，「完全放行」也不例外
  if (req.kind === 'server_command' || req.kind === 'server_file' || req.kind === 'db_sql') return true;
  if (mode === 'full') return false;
  switch (req.kind) {
    case 'edit_note': return true;
    case 'mcp_tool': return mode === 'ask' || req.required;
    case 'file_write': return mode === 'ask' || !!req.outside;
    case 'command': return !!req.once || mode === 'ask' ||
      !(isSafeCommand(req.command) || (req.sandboxed && isReadSequence(req.command)));
    case 'fetch_url': return true;
    case 'browser_action': return mode === 'ask' || !!req.sensitive;
    case 'computer_action': return mode === 'ask' || !!req.sensitive;
  }
  return true;
}

/** 「本次对话内不再询问」记住什么：笔记按路径，MCP 按工具，改文件是整个文件夹（文件夹以外按文件），命令按开头；连在一起的复合命令不记 */
function rememberKey(req: ApprovalRequest): string | null {
  switch (req.kind) {
    case 'edit_note':
    case 'mcp_tool':
    case 'fetch_url': return `${req.kind}:${req.path}`;
    case 'browser_action': return req.sensitive ? null : `${req.kind}:${req.path}`;
    case 'computer_action': return req.sensitive ? null : `${req.kind}:${req.path}`;
    case 'file_write': return req.outside ? `file_write:${req.path}` : 'file_write:*';
    case 'command': return req.once || /[;&|<>`$\n\r]/.test(req.command) ? null : `command:${commandPrefix(req.command)}`;
    // 红线、连着好几步的命令、改服务器上的文件，每次都问
    case 'server_command': return req.redline || /[;&|<>`$\n\r]/.test(req.command) ? null : `server_command:${req.server}:${req.prefix}`;
    case 'server_file': return null;
    case 'db_sql': return req.redline || req.dbKind === 'redis' || req.dbKind === 'kafka' ? null : `db_sql:${req.database}:${req.op}`;
  }
}

/**
 * 定时任务的授权单：任务跑的时候没人在场，要问用户的操作先拦下记在任务上，用户在「提醒」页点允许或不允许。
 * blocked：最近一次运行被拦下、还没处理；allowed：以后照做；denied：以后也不做，也不再为它打扰用户。
 * what / target / where 是给人看的：做什么、对什么、在哪个文件夹。
 */
export type TaskGrant = { key: string; state: 'blocked' | 'allowed' | 'denied'; what: string; target: string; where?: string; at: number };

/**
 * 定时任务的授权按什么记：命令按整条原文加运行的文件夹（「不再询问」只按开头，放到没人看着的任务里太宽）；
 * 其余跟「不再询问」一样。服务器上的操作不能提前允许。dir：命令在哪个文件夹运行（完整路径），没给就用 req.cwd
 */
export function taskGrant(req: ApprovalRequest, dir: string | null = null): Omit<TaskGrant, 'state' | 'at'> | null {
  switch (req.kind) {
    case 'command': {
      dir ??= req.cwd;
      const home = homedir();
      const where = dir === home ? undefined : dir.startsWith(home + sep) ? `~${dir.slice(home.length)}` : dir;
      const exact = (req.originalCommand ?? req.command).trim();
      return { key: `command:${dir}\n${exact}`, what: '运行命令', target: exact, where };
    }
    case 'fetch_url': return { key: rememberKey(req)!, what: '打开网页（地址里带着大段内容）', target: req.host };
    case 'browser_action': return req.sensitive ? null : { key: rememberKey(req)!, what: '在网页上操作', target: req.host };
    case 'mcp_tool': return { key: rememberKey(req)!, what: '调用工具', target: `${req.server} / ${req.tool}` };
    case 'edit_note': return { key: rememberKey(req)!, what: '改笔记', target: req.path };
    case 'file_write': return { key: rememberKey(req)!, what: '改文件', target: req.outside ? req.path : '工作文件夹里的文件' };
    case 'server_command':
    case 'server_file':
    case 'computer_action': return null;
    // 数据库按整条 SQL 原文记；红线不能提前允许
    case 'db_sql': return req.redline || req.dbKind === 'redis' || req.dbKind === 'kafka' ? null : { key: `db_sql:${req.database}\n${req.sql.trim()}`, what: '在数据库上执行', target: req.sql.trim(), where: req.databaseName };
  }
}

/** confirm：红线操作要用户输入的服务器名，输对了才算同意 */
type Pending = { sessionId: string; at: number; request: ApprovalRequest; key: string | null; confirm?: string; resolve: (ok: boolean) => void };

export class Approvals {
  private readonly pending = new Map<string, Pending>();
  /** 勾选了「本次对话内不再询问」的：会话 → 已放行的路径 */
  private readonly remembered = new Map<string, Set<string>>();

  waiting() {
    return Array.from(this.pending, ([id, { sessionId, at, request }]) => ({
      sessionId, at, event: { type: 'approval' as const, id, ...request },
    }));
  }

  /** 明确拒绝或中断返回 false。 */
  request(sessionId: string, req: ApprovalRequest, emit: (e: { type: 'approval'; id: string } & ApprovalRequest) => void, signal?: AbortSignal): Promise<boolean> {
    if (this.isRemembered(sessionId, req)) return Promise.resolve(true);
    const key = rememberKey(req);
    if (signal?.aborted) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      const onAbort = () => done(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      const confirm = (req.kind === 'server_command' || req.kind === 'server_file') && req.redline ? req.serverName : req.kind === 'db_sql' && req.redline ? req.databaseName : undefined;
      this.pending.set(id, { sessionId, at: Date.now(), request: req, key, confirm, resolve: done });
      emit({ type: 'approval', id, ...req });
    });
  }

  /** 用户在这个对话里已经勾过「不再询问」 */
  isRemembered(sessionId: string, req: ApprovalRequest): boolean {
    const key = rememberKey(req);
    return !!key && !!this.remembered.get(sessionId)?.has(key);
  }

  /** typed：红线操作时用户输入的服务器名；不对就不算同意（返回 mismatch，等用户重输） */
  answer(id: string, approve: boolean, remember = false, typed?: string): boolean | 'mismatch' {
    const p = this.pending.get(id);
    if (!p) return false;
    if (approve && p.confirm && typed?.trim() !== p.confirm) return 'mismatch';
    if (approve && remember && p.key) {
      const set = this.remembered.get(p.sessionId) ?? new Set();
      set.add(p.key);
      this.remembered.set(p.sessionId, set);
    }
    p.resolve(approve);
    return true;
  }
}
