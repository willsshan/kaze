// 工具审批：需要用户点头的操作在这里挂起，桌面端通过对话的事件流收到请求，
// 用户点「允许 / 不要改」后经 POST /approvals/:id 回传。
import { randomUUID } from 'node:crypto';

export type ApprovalRequest =
  | { kind: 'edit_note'; path: string; summary: string; reason: string; diff: string; isNew: boolean }
  /** 调用 MCP 工具；path 是「mcp:服务/工具」，用来记住本次对话已放行 */
  | { kind: 'mcp_tool'; path: string; server: string; tool: string; description: string; args: string };

type Pending = { sessionId: string; key: string; resolve: (ok: boolean) => void };

export class Approvals {
  private readonly pending = new Map<string, Pending>();
  /** 勾选了「本次对话内不再询问」的：会话 → 已放行的路径 */
  private readonly remembered = new Map<string, Set<string>>();

  /** 发起审批。emit 把请求推给界面；signal 中断（用户点了停止）视为拒绝。 */
  request(sessionId: string, req: ApprovalRequest, emit: (e: { type: 'approval'; id: string } & ApprovalRequest) => void, signal?: AbortSignal): Promise<boolean> {
    const key = `${req.kind}:${req.path}`;
    if (this.remembered.get(sessionId)?.has(key)) return Promise.resolve(true);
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

  answer(id: string, approve: boolean, remember = false): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    if (approve && remember) {
      const set = this.remembered.get(p.sessionId) ?? new Set();
      set.add(p.key);
      this.remembered.set(p.sessionId, set);
    }
    p.resolve(approve);
    return true;
  }
}
