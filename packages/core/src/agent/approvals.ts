// 工具审批：需要用户点头的操作在这里挂起，桌面端通过对话的事件流收到请求，
// 用户点「允许 / 不要改」后经 POST /approvals/:id 回传。
import { randomUUID } from 'node:crypto';
import { commandPrefix, isSafeCommand } from '../workspace/command.ts';

export type ApprovalRequest =
  | { kind: 'edit_note'; path: string; summary: string; reason: string; diff: string; isNew: boolean }
  /** 调用 MCP 工具；path 是「mcp:服务/工具」，用来记住本次对话已放行；required：这个服务设了「调用前确认」 */
  | { kind: 'mcp_tool'; path: string; server: string; tool: string; description: string; args: string; required: boolean }
  /** 新建或修改文件；outside：不在用户选的工作文件夹里（没有绑定文件夹的对话改电脑上的文件） */
  | { kind: 'file_write'; path: string; summary: string; diff: string; isNew: boolean; outside?: boolean }
  /**
   * 执行命令；prefix 是「不再询问」记住的范围，比如 npm test。
   * 「替我审批」时：why 是 Kaze 为什么还是要问用户（会删除文件…）；auto 是替用户批准了、没有问（理由）
   */
  | { kind: 'command'; command: string; cwd: string; reason: string; prefix: string; why?: string; auto?: string }
  /** 打开一个地址里夹带了大段内容的网页；path 是「fetch:域名」，记住时按域名；why 是为什么要问 */
  | { kind: 'fetch_url'; url: string; host: string; path: string; why: string };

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
  if (mode === 'full') return false;
  switch (req.kind) {
    case 'edit_note': return true;
    case 'mcp_tool': return mode === 'ask' || req.required;
    case 'file_write': return mode === 'ask' || !!req.outside;
    case 'command': return mode === 'ask' || !isSafeCommand(req.command);
    case 'fetch_url': return true;
  }
}

/** 「本次对话内不再询问」记住什么：笔记按路径，MCP 按工具，改文件是整个文件夹（文件夹以外按文件），命令按开头；连在一起的复合命令不记 */
function rememberKey(req: ApprovalRequest): string | null {
  switch (req.kind) {
    case 'edit_note':
    case 'mcp_tool':
    case 'fetch_url': return `${req.kind}:${req.path}`;
    case 'file_write': return req.outside ? `file_write:${req.path}` : 'file_write:*';
    case 'command': return /[;&|<>`$\n\r]/.test(req.command) ? null : `command:${commandPrefix(req.command)}`;
  }
}

type Pending = { sessionId: string; key: string | null; resolve: (ok: boolean) => void };

export class Approvals {
  private readonly pending = new Map<string, Pending>();
  /** 勾选了「本次对话内不再询问」的：会话 → 已放行的路径 */
  private readonly remembered = new Map<string, Set<string>>();

  /** 发起审批。emit 把请求推给界面；signal 中断（用户点了停止）视为拒绝。 */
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
      this.pending.set(id, { sessionId, key, resolve: done });
      emit({ type: 'approval', id, ...req });
    });
  }

  /** 用户在这个对话里已经勾过「不再询问」 */
  isRemembered(sessionId: string, req: ApprovalRequest): boolean {
    const key = rememberKey(req);
    return !!key && !!this.remembered.get(sessionId)?.has(key);
  }

  answer(id: string, approve: boolean, remember = false): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    if (approve && remember && p.key) {
      const set = this.remembered.get(p.sessionId) ?? new Set();
      set.add(p.key);
      this.remembered.set(p.sessionId, set);
    }
    p.resolve(approve);
    return true;
  }
}
