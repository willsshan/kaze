import type { Store, Session } from './store.ts';
import type { Approvals } from './agent/approvals.ts';
import type { Questions } from './agent/questions.ts';

type Request = (ReturnType<Approvals['waiting']> | ReturnType<Questions['waiting']>)[number];
export type BoardRequest = { agentId: string; at: number; event: Request['event'] };
export type BoardSession = Pick<Session, 'id' | 'agentId' | 'title' | 'updatedAt' | 'workspace' | 'worktreeParent' | 'worktreeBranch' | 'server' | 'db'> & {
  status: 'approve' | 'reply' | 'running' | 'done' | 'stopped' | 'failed' | 'incomplete' | 'relay';
  prompt: string | null;
  summary: string | null;
  requests: BoardRequest[];
  changedFiles: number;
  lastFile: string | null;
};

export function boardRequests(store: Store, approvals: Approvals, questions?: Questions) {
  const requests = new Map<string, BoardRequest[]>();
  const pending = [...approvals.waiting(), ...(questions?.waiting() ?? [])].sort((a, b) => a.at - b.at);
  for (const { sessionId, at, event } of pending) {
    const s = store.getSession(sessionId);
    if (!s) continue;
    // 群成员在独立上下文里请求授权，只展示原话题，保留实际发起人和每个请求的独立 id。
    const id = s.parentId ?? s.id;
    const list = requests.get(id) ?? [];
    list.push({ agentId: s.agentId, at, event });
    requests.set(id, list);
  }
  return requests;
}

export function pendingRelayCount(store: Store, exclude: Set<string>) {
  const rows = store.db.prepare(`
    SELECT session_id FROM group_messages g WHERE kind='cap' AND json_extract(meta, '$.done') IS NULL
      AND seq=(SELECT max(seq) FROM group_messages WHERE session_id=g.session_id)
  `).all();
  return rows.filter(row => !exclude.has(String(row.session_id))).length;
}

type Row = Omit<BoardSession, 'status' | 'requests'> & {
  role: string | null; reason: string | null; verdict: string | null; outcome: string | null;
  phase: string | null; kind: string | null; planStatus: string | null; relayDone: string | null;
};

function statusOf(row: Row, requests: BoardRequest[], busy: boolean): BoardSession['status'] {
  if (requests.some(r => r.event.type === 'approval')) return 'approve';
  if (requests.length) return 'reply';
  if (busy) return 'running';
  if (row.kind === 'cap') return row.relayDone ? 'done' : 'relay';
  if (row.kind === 'notice') {
    if (row.summary?.startsWith('已停止')) return 'stopped';
    return /失败|中止|没能回答/.test(row.summary ?? '') ? 'failed' : 'incomplete';
  }
  if (row.planStatus === 'partial') return 'incomplete';
  if (row.outcome === 'stopped' || row.reason === 'aborted') return 'stopped';
  if (row.outcome === 'failed' || row.reason === 'error' || row.verdict === 'failed' || row.phase === 'failed') return 'failed';
  if (row.verdict === 'skipped' || row.phase || row.reason === 'length' || row.reason === 'toolUse') return 'incomplete';
  if (row.kind === 'agent' || row.kind === 'pass' || row.role === 'assistant' || row.verdict === 'passed') return 'done';
  return 'incomplete';
}

/** 仅取末条状态和索引正文的短摘，不加载完整对话、图片、推理记录或工具输出。 */
export function boardSessions(
  store: Store, turns: Map<string, { at: number; prompt: string }>, topics: Set<string>, pending: Map<string, BoardRequest[]>,
): BoardSession[] {
  const rows = store.db.prepare(`
    SELECT s.id, s.agent_id agentId, s.title, s.updated_at updatedAt, s.workspace,
           s.worktree_parent worktreeParent, s.worktree_branch worktreeBranch, s.server, s.db,
           s.last_outcome outcome, m.role, g.kind,
           CASE WHEN json_valid(s.work_checkpoint) THEN json_extract(s.work_checkpoint,'$.phase') END phase,
           CASE WHEN m.role = 'assistant' THEN json_extract(m.json,'$.stopReason') END reason,
           CASE WHEN m.role = 'kazeVerification' THEN json_extract(m.json,'$.state')
                WHEN g.kind = 'agent' THEN json_extract(g.meta,'$.verification.state') END verdict,
           CASE WHEN g.kind = 'agent' AND json_extract(g.meta,'$.stage')='summary' THEN
             (SELECT json_extract(plan.meta,'$.plan.status') FROM group_messages plan
              WHERE plan.session_id=s.id AND plan.seq=json_extract(g.meta,'$.planSeq') AND plan.kind='plan') END planStatus,
           CASE WHEN g.kind = 'cap' THEN json_extract(g.meta,'$.done') END relayDone,
           (SELECT substr(text,1,400) FROM message_index WHERE session_id=s.id AND role='user' ORDER BY seq DESC LIMIT 1) prompt,
           CASE WHEN g.kind IS NOT NULL THEN substr(g.text,1,600)
                WHEN m.role = 'kazeVerification' THEN substr(json_extract(m.json,'$.content'),1,600)
                WHEN m.role = 'assistant' THEN
                  (SELECT substr(text,1,600) FROM message_index WHERE session_id=s.id AND role='assistant' AND seq=m.seq LIMIT 1)
           END summary,
           (SELECT count(DISTINCT path) FROM workspace_changes WHERE session_id=s.id AND reverted_at IS NULL) changedFiles,
           (SELECT path FROM workspace_changes WHERE session_id=s.id AND reverted_at IS NULL ORDER BY id DESC LIMIT 1) lastFile
    FROM sessions s
    LEFT JOIN messages m ON m.session_id=s.id AND m.seq=(SELECT max(seq) FROM messages WHERE session_id=s.id)
    LEFT JOIN group_messages g ON g.session_id=s.id AND g.seq=(SELECT max(seq) FROM group_messages WHERE session_id=s.id)
    WHERE s.parent_id IS NULL ORDER BY s.updated_at DESC
  `).all() as Row[];
  const result: BoardSession[] = [];
  for (const row of rows) {
    const requests = pending.get(row.id) ?? [];
    const turn = turns.get(row.id);
    const running = !!turn || topics.has(row.id);
    if (!running && !requests.length && (!row.role || row.role === 'system') && !row.kind && !row.outcome) continue;
    const { role, reason, verdict, phase, kind, planStatus, outcome, relayDone, ...session } = row;
    result.push({
      ...session, updatedAt: turn?.at ?? session.updatedAt, prompt: turn?.prompt ?? session.prompt,
      summary: running ? null : relayDone || session.summary, requests, status: statusOf(row, requests, running),
    });
  }
  return result;
}
