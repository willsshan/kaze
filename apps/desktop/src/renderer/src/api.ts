// 和 Kaze Core 通信。端口和令牌由主进程经预加载脚本提供，Core 重启后会变。
import type { ChatNotice } from '../../main/chat-notifications.ts';
import type { BehaviorDay, BrowserConfig, BrowserStatus, ComputerConfig, ComputerStatus, ComputerTestResult, DetectedBrowser, DshImportResult, DshScanResult, DshSessionSummary, DbInfo, DbKind, DbLogEntry, FilePreviewResult, ForgeInfo, ForgeProvider, GitFileStatus, GitStatusInfo, PrCheckItem, PrCreateInput, PrCreateResult, PrMergeMethod, PrReviewComment, PullRequestInfo, PullRequestOverview, QuestionAnswers, QuestionEvent, SandboxConfig, SandboxInfo, ServerInfo, ServerEnv, ServerPerm, ServerLogEntry, ServerLogin, SshTarget, ThinkingLevel, TreeEntry, UserQuestion, AgentInfo, Balance, CardPreview, GroupInfo, GroupMode, OrchestrateStage, StepStatus, TaskPlan, TaskStep, Activity, ApprovalMode, ChangeSummary, NoteDraft, NoteKind, ChatEvent, ChatSearchResult, ChatSearchSession, ChatHit, Segment, Config, CustomProvider, DisplayMessage, JournalEntry, McpServerConfig, McpStatus, MemoryTarget, NotesStatus, ProviderInfo, Repeat, Schedule, Session, Skill, SkillCategory, SkillPresetView, TodoGroupView, TodoInput, TodoPatch, TodoRef } from '@kaze/core';
export type { Activity, ApprovalMode, BrowserConfig, BrowserStatus, ComputerConfig, ComputerStatus, ComputerTestResult, DetectedBrowser, DshImportResult, DshScanResult, DshSessionSummary, FilePreviewResult, ForgeInfo, ForgeProvider, GitFileStatus, GitStatusInfo, PrCheckItem, PrCreateInput, PrCreateResult, PrMergeMethod, PrReviewComment, PullRequestInfo, PullRequestOverview, QuestionAnswers, QuestionEvent, TreeEntry, UserQuestion, SandboxConfig, SandboxInfo, ChangeSummary, NoteDraft, NoteKind, ProviderInfo, ChatSearchResult, ChatSearchSession, ChatHit, Segment };

export type { ServerEnv, ServerLogin, ServerPerm, SshTarget };
/** 服务器：busy 表示有对话正在改它 */
export type Server = ServerInfo & { busy: boolean };
export type ServerLog = ServerLogEntry & { sessionTitle: string | null };
/** 数据库：viaName 是经过的那台服务器的名字（服务器删了是 null） */
export type Database = DbInfo & { viaName: string | null };
export type { DbKind };
export type DbLog = DbLogEntry & { sessionTitle: string | null };
/** 填的连接方式（添加、编辑、测试连接时用） */
export type DbTargetInput = { kind: DbKind; host: string; port: number | string; user: string; database: string | null; via: string | null; tls?: boolean; sasl?: import('@kaze/core').KafkaSasl | null };
/** 第一次连接取回的身份指纹；known：和这台电脑以前连接时记下的比 */
export type ServerScan = { scanId: string; target: SshTarget; keyType: string; fingerprint: string; known: 'match' | 'mismatch' | 'unknown' };
/** 对话连着的服务器；perm 是这个对话现在的权限，serverPerm 是服务器本身的设置 */
export type SessionServer =
  | { id: string; missing: true }
  | { id: string; missing?: undefined; name: string; env: ServerEnv; host: string; user: string; port: number; alias: string | null; perm: ServerPerm; serverPerm: ServerPerm };
/** 对话连着的数据库；perm 是这个对话现在的权限，dbPerm 是数据库本身的设置 */
export type SessionDatabase =
  | { id: string; missing: true }
  | { id: string; missing?: undefined; name: string; kind: DbKind; version: string | null; env: ServerEnv; host: string; port: number; user: string; database: string | null; via: string | null; viaName: string | null; perm: ServerPerm; dbPerm: ServerPerm };
export type { ChatEvent, Config, DisplayMessage, JournalEntry, McpServerConfig, McpStatus, NotesStatus, Session, Skill, SkillCategory, SkillPresetView };
export type NoteInfo = { vault: boolean; existing: string | null; folder: string; folders: string[]; kinds: Record<NoteKind, string> };
export type NoteEvent = { type: 'delta'; text: string } | { type: 'draft'; draft: NoteDraft } | { type: 'error'; message: string } | { type: 'done' };
export type ScheduleView = Schedule & { repeatText: string; nextText: string | null };
/** 待办：每次改完 Core 都把整份清单还回来 */
export type TodoData = { available: boolean; today: string; groups: TodoGroupView[] };
export type ParsedSchedule = { kind: 'remind' | 'task'; title: string; prompt: string | null; repeat: Repeat; preview: string; next: number };
export type NotesInfo = NotesStatus & { suggested: string; obsidian: string[] };
export type JournalDetail = JournalEntry & { diff: string; session: Session | null };
export type ApprovalEvent = Extract<ChatEvent, { type: 'approval' }>;
export type { MemoryTarget };
export type MemoryFile = { path: string; content: string; chars: number; limit: number };
export type DayEntry = { day: string; summary: string | null; items: string[] };
export type MemoryOverview =
  | { available: false }
  | {
      available: true;
      dir: string;
      dailyFolder: string;
      files: Record<MemoryTarget, MemoryFile>;
      recent: { today: DayEntry; days: DayEntry[]; todayPath: string; todayChars: number; todayLimit: number };
      resident: { persona: number; about: number; memory: number; recent: number; budget: number };
      recentChanges: JournalEntry[];
    };
export type SessionDetail = Omit<Session, 'server'> & {
  server: SessionServer | null; database: SessionDatabase | null; model: string; thinking: Thinking; approval: ApprovalMode; workspaceMissing: boolean; usage: { tokens: number | null; costUsd: number | null }; group?: Group;
  /** 绑定的文件夹的项目记忆：在哪篇笔记、有几条 */
  project: { root: string; path: string; items: number } | null;
  /** 连着笔记文件夹才有记忆可带：欢迎页上才给「不带记忆」的开关 */
  memoryAvailable: boolean;
};
/** 一个项目文件夹的项目记忆；missing：对应的文件夹不见了（挪走、改名或删掉） */
export type ProjectMemory = { path: string; root: string; chars: number; items: number; limit: number; missing: boolean };
export type ProjectMemoryDetail = ProjectMemory & { body: string; exists: boolean };
/** 群：带上有几个话题、群公告的位置 */
export type Group = GroupInfo & { topics: number; noticePath: string | null };
export type { GroupMode, OrchestrateStage, StepStatus, TaskPlan, TaskStep };
export type GroupTemplate = { key: string; name: string; intro: string; goal: string; mode?: GroupMode; roles: { key: string; name: string; role: string; avatar: string; color: string; intro: string; skills?: string[] }[] };
export type Thinking = ThinkingLevel;
export type ModelInfo = {
  ref: string; provider: string; providerName: string; id: string; name: string; reasoning: boolean;
  /** 这个模型真正支持的思考强度，按服务商官方的档位（DeepSeek：关 / 低 / 高 / 最高；Claude 5.5 / GPT-6：低 / 中 / 高 / 极高 / 最高） */
  levels: Thinking[]; contextWindow: number; maxTokens?: number; available: boolean;
  cost: { input: number; output: number; cacheRead: number };
};
/** 名单里的一个 Agent：带上它有几个对话、几个定时任务 */
export type Agent = AgentInfo & { sessions: number; schedules: number; isDefault: boolean };
export type { CardPreview };
export type BalanceRow = Balance | { provider: string; providerName: string; topUpUrl: string; error: string };
export type AgentTemplate = { key: string; name: string; avatar: string; color: string; intro: string };
export type UsageRow = { purpose: string; calls: number; input: number; cacheRead: number; cacheWrite?: number; output: number; costUsd: number };

let conn: Promise<{ port: number; token: string }> | null = null;
const connection = () => (conn ??= window.kaze.core());
export const resetConnection = (c?: { port: number; token: string }) => {
  conn = c ? Promise.resolve(c) : null;
};

async function call<T>(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
  const { port, token } = await connection();
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
    });
  } catch (err) {
    // Core 重启后端口会变：重新向主进程要一次连接信息再试
    if (retried || (err as Error).name === 'AbortError') throw err;
    resetConnection();
    return call<T>(path, init, true);
  }
  if (!res.ok) {
    const body = await res.text();
    let message = body;
    try {
      message = (JSON.parse(body) as { error?: string }).error ?? body;
    } catch {
      // 不是 JSON 就原样显示
    }
    throw new Error(message);
  }
  return res as Response & { json(): Promise<T> };
}

const json = async <T,>(path: string, init?: RequestInit) => (await call<T>(path, init)).json() as Promise<T>;

export const api = {
  board: (since = '') => json<{ version: string; rows: import('@kaze/core').BoardSession[] | null }>(`/session-board?since=${encodeURIComponent(since)}`),
  boardTurn: (id: string) => json<{ at: number; prompt: string } | null>(`/session-board?turn=${encodeURIComponent(id)}`),
  boardCount: () => json<{ count: number }>('/session-board?count=1'),
  sessions: (agent: string) => json<Session[]>(`/sessions?agent=${encodeURIComponent(agent)}`),
  createSession: (agent: string, workspace?: string, server?: string, db?: string, opts?: { worktree?: boolean; branch?: string; baseRef?: string }) =>
    json<Session>('/sessions', { method: 'POST', body: JSON.stringify({ agent, ...(workspace ? { workspace } : {}), ...(server ? { server } : {}), ...(db ? { db } : {}), ...(opts?.worktree ? { worktree: true } : {}), ...(opts?.branch ? { branch: opts.branch } : {}), ...(opts?.baseRef ? { baseRef: opts.baseRef } : {}) }) }),
  gitBranches: (workspace: string) =>
    json<{ isRepo: boolean; current: string | null; branches: string[] }>(`/git/branches?workspace=${encodeURIComponent(workspace)}`),
  deleteWorktree: (workspace: string) =>
    json<{ ok: boolean; deletedSessions: number }>('/worktrees', { method: 'DELETE', body: JSON.stringify({ workspace }) }),
  // 服务器
  servers: () => json<Server[]>('/servers'),
  sshHosts: () => json<SshTarget[]>('/servers/ssh-hosts'),
  scanServer: (b: { alias: string } | { host: string; user: string; port: number }) => json<ServerScan>('/servers/scan', { method: 'POST', body: JSON.stringify(b) }),
  addServer: (b: { scanId: string; name: string; env: ServerEnv; perm: ServerPerm; login: ServerLogin }) => json<ServerInfo>('/servers', { method: 'POST', body: JSON.stringify(b) }),
  /** 换了用户名、登录方式，或者带 scanId（重新核对过的地址和指纹）时，Core 先试着登录，登录不上什么都不改 */
  updateServer: (id: string, b: { name?: string; env?: ServerEnv; perm?: ServerPerm; user?: string; scanId?: string; login?: ServerLogin }) => json<ServerInfo>(`/servers/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteServer: (id: string) => json<{ ok: boolean }>(`/servers/${id}`, { method: 'DELETE' }),
  testServer: (id: string) => json<{ ok: boolean; error?: string }>(`/servers/${id}/test`, { method: 'POST' }),
  serverLog: (id: string, before?: number) => json<ServerLog[]>(`/servers/${id}/log${before ? `?before=${before}` : ''}`),
  serverLogOutput: (logId: number) => json<{ output: string }>(`/server-log/${logId}`),
  databases: () => json<Database[]>('/databases'),
  /** id：编辑时没填密码就用存着的 */
  testDatabase: (b: DbTargetInput & { password?: string; id?: string }) => json<{ ok: boolean; error?: string; version?: string; tls?: boolean }>('/databases/test', { method: 'POST', body: JSON.stringify(b) }),
  addDatabase: (b: DbTargetInput & { name: string; env: ServerEnv; perm: ServerPerm; password?: string }) => json<DbInfo>('/databases', { method: 'POST', body: JSON.stringify(b) }),
  updateDatabase: (id: string, b: { name?: string; env?: ServerEnv; perm?: ServerPerm; target?: DbTargetInput; password?: string }) => json<DbInfo>(`/databases/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteDatabase: (id: string) => json<{ ok: boolean }>(`/databases/${id}`, { method: 'DELETE' }),
  testSavedDatabase: (id: string) => json<{ ok: boolean; error?: string; version?: string; tls?: boolean }>(`/databases/${id}/test`, { method: 'POST' }),
  databaseLog: (id: string, before?: number) => json<DbLog[]>(`/databases/${id}/log${before ? `?before=${before}` : ''}`),
  databaseLogOutput: (logId: number) => json<{ output: string }>(`/database-log/${logId}`),
  setDbPerm: (sessionId: string, perm: ServerPerm) => json<{ perm: ServerPerm }>(`/sessions/${sessionId}/db-perm`, { method: 'PUT', body: JSON.stringify({ perm }) }),
  setServerPerm: (sessionId: string, perm: ServerPerm) => json<{ perm: ServerPerm }>(`/sessions/${sessionId}/server-perm`, { method: 'PUT', body: JSON.stringify({ perm }) }),
  agents: () => json<{ agents: Agent[]; templates: AgentTemplate[] }>('/agents'),
  createAgent: (b: { name: string; role?: string; avatar: string; color: string; template?: string; skills?: string[] }) => json<Agent>('/agents', { method: 'POST', body: JSON.stringify(b) }),
  updateAgent: (id: string, b: { name?: string; role?: string; avatar?: string; color?: string; skills?: string[] }) => json<Agent>(`/agents/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  exportCard: (id: string, b: { memory: boolean; skills: string[] }) =>
    json<{ fileName: string; text: string; skipped: string[] }>(`/agents/${id}/card`, { method: 'POST', body: JSON.stringify(b) }),
  previewCard: (text: string) => json<CardPreview>('/agent-cards/preview', { method: 'POST', body: JSON.stringify({ text }) }),
  importCard: (b: { text: string; name: string; skills: string[]; memory: boolean }) =>
    json<{ agent: Agent; skills: string[]; warnings: string[] }>('/agent-cards/import', { method: 'POST', body: JSON.stringify(b) }),
  groups: () => json<{ groups: Group[]; templates: GroupTemplate[] }>('/groups'),
  createGroup: (b: { name: string; members: string[]; roles?: string[]; goal?: string; workspace?: string | null; mode?: GroupMode; leader?: string | null; reviewer?: string | null }) =>
    json<{ group: Group; created: string[] }>('/groups', { method: 'POST', body: JSON.stringify(b) }),
  updateGroup: (id: string, b: { name?: string; members?: string[]; workspace?: string | null; mode?: GroupMode; relayCap?: number; leader?: string | null; reviewer?: string | null }) =>
    json<Group>(`/groups/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteGroup: (id: string) => json<{ ok: boolean; notice: string | null }>(`/groups/${id}`, { method: 'DELETE' }),
  groupNotice: (id: string) => json<{ path: string | null; content: string }>(`/groups/${id}/notice`),
  saveGroupNotice: (id: string, content: string) => json<{ ok: boolean }>(`/groups/${id}/notice`, { method: 'PUT', body: JSON.stringify({ content }) }),
  endRelay: (sessionId: string, seq: number) => json<{ ok: boolean }>(`/sessions/${sessionId}/relay/${seq}/end`, { method: 'POST', body: '{}' }),
  deleteAgent: (id: string) => json<{ ok: boolean; folder: string }>(`/agents/${id}`, { method: 'DELETE' }),
  deleteSession: (id: string) => json<{ ok: boolean }>(`/sessions/${id}`, { method: 'DELETE' }),
  /** 带不带记忆：只在还没聊过的时候能换 */
  setSessionMemory: (id: string, off: boolean) => json<{ ok: boolean; memoryOff: boolean }>(`/sessions/${id}/memory`, { method: 'PUT', body: JSON.stringify({ off }) }),
  renameSession: (id: string, title: string) => json<{ ok: boolean; title: string }>(`/sessions/${id}/title`, { method: 'PUT', body: JSON.stringify({ title }) }),
  setApproval: (id: string, mode: ApprovalMode) => json<{ ok: boolean }>(`/sessions/${id}/approval`, { method: 'PUT', body: JSON.stringify({ mode }) }),
  setSessionMode: (id: string, mode: 'chat' | 'plan') => json<{ ok: boolean; interactionMode: 'chat' | 'plan' }>(`/sessions/${id}/mode`, { method: 'PUT', body: JSON.stringify({ mode }) }),
  rewindSession: (id: string, seq: number) => json<{ ok: boolean; restoredText: string; revertedFiles: number; skippedFiles: string[] }>(`/sessions/${id}/rewind`, { method: 'POST', body: JSON.stringify({ seq }) }),
  forkSession: (id: string, beforeSeq?: number) => json<{ session: Session; draftText: string }>(`/sessions/${id}/fork`, { method: 'POST', body: JSON.stringify({ ...(beforeSeq != null ? { beforeSeq } : {}) }) }),
  workspaceFiles: (id: string, q = '', limit = 20) => json<{ files: string[] }>(`/sessions/${id}/files?${new URLSearchParams({ q, limit: String(limit) })}`),
  workspaceTree: (id: string, dir = '') => json<{ dir: string; entries: TreeEntry[] }>(`/sessions/${id}/tree${dir ? `?${new URLSearchParams({ dir })}` : ''}`),
  workspaceFilePreview: (id: string, path: string, fromMarkdown = false) =>
    json<FilePreviewResult>(`/sessions/${id}/file?${new URLSearchParams({ path, ...(fromMarkdown ? { source: 'markdown' } : {}) })}`),
  gitStatus: (id: string) => json<GitStatusInfo>(`/sessions/${id}/git`),
  gitDiff: (id: string, path?: string) => json<{ diff: string }>(`/sessions/${id}/git/diff${path ? `?${new URLSearchParams({ path })}` : ''}`),
  gitCommit: (id: string, message: string, paths?: string[]) => json<{ sha: string; branch: string | null; summary: string }>(`/sessions/${id}/git/commit`, { method: 'POST', body: JSON.stringify({ message, ...(paths ? { paths } : {}) }) }),
  gitCommitMessage: (id: string, paths: string[]) => json<{ message: string }>(`/sessions/${id}/git/commit-message`, { method: 'POST', body: JSON.stringify({ paths }) }),
  gitPush: (id: string) => json<{ branch: string; remote: string; summary: string }>(`/sessions/${id}/git/push`, { method: 'POST', body: '{}' }),
  gitPull: (id: string) => json<{ branch: string; upstream: string; updated: boolean }>(`/sessions/${id}/git/pull`, { method: 'POST', body: '{}' }),
  gitPr: (id: string, number?: number, refresh = false) => {
    const q = new URLSearchParams();
    if (number) q.set('number', String(number));
    if (refresh) q.set('refresh', '1');
    const qs = q.toString();
    return json<PullRequestOverview>(`/sessions/${id}/git/pr${qs ? `?${qs}` : ''}`);
  },
  gitPrCreate: (id: string, b: PrCreateInput) => json<PrCreateResult>(`/sessions/${id}/git/pr`, { method: 'POST', body: JSON.stringify(b) }),
  gitCiLogs: (id: string, opts: { prNumber?: number; jobId?: string; runId?: string; checkName?: string; tailLines?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.prNumber) q.set('number', String(opts.prNumber));
    if (opts.jobId) q.set('jobId', opts.jobId);
    if (opts.runId) q.set('runId', opts.runId);
    if (opts.checkName) q.set('checkName', opts.checkName);
    if (opts.tailLines) q.set('tailLines', String(opts.tailLines));
    const qs = q.toString();
    return json<{ checkName: string; log: string; truncated: boolean; spillPath?: string }>(`/sessions/${id}/git/ci-logs${qs ? `?${qs}` : ''}`);
  },
  gitPrReply: (id: string, b: { prNumber?: number; body: string; commentId?: string }) =>
    json<{ provider: 'github' | 'gitlab'; number: number; url: string; repliedInline: boolean }>(`/sessions/${id}/git/pr/reply`, { method: 'POST', body: JSON.stringify(b) }),
  gitPrMerge: (id: string, b: { prNumber?: number; method?: PrMergeMethod; deleteRemoteBranch?: boolean } = {}) =>
    json<{ provider: 'github' | 'gitlab'; number: number; url: string; method: PrMergeMethod }>(`/sessions/${id}/git/pr/merge`, { method: 'POST', body: JSON.stringify(b) }),
  changes: (id: string) => json<ChangeSummary[]>(`/sessions/${id}/changes`),
  changeDiff: (id: number) => json<{ path: string; diff: string; isNew: boolean; isDeleted?: boolean }>(`/changes/${id}`),
  revertChange: (id: number) => json<ChangeSummary>(`/changes/${id}/revert`, { method: 'POST' }),
  session: (id: string) => json<SessionDetail>(`/sessions/${id}`),
  saveAttachment: (id: string, revision: string, draft: import('@kaze/core').OfficeInput) =>
    json<import('@kaze/core').OfficeFile>(`/sessions/${encodeURIComponent(id)}/attachments/${encodeURIComponent(revision)}`, { method: 'PUT', body: JSON.stringify(draft) }),
  messages: (id: string) => json<DisplayMessage[]>(`/sessions/${id}/messages`),
  suggestions: (id: string, signal?: AbortSignal) => json<{ suggestions: string[] }>(`/sessions/${id}/suggestions`, signal ? { signal } : undefined),
  search: (q: string, opts: { role?: 'user' | 'assistant'; days?: number } = {}, signal?: AbortSignal) =>
    json<ChatSearchResult>(`/search?${new URLSearchParams({ q, ...(opts.role ? { role: opts.role } : {}), ...(opts.days ? { days: String(opts.days) } : {}) })}`, { signal }),
  settings: () => json<Config>('/settings'),
  balance: () => json<BalanceRow[]>('/balance'),
  behavior: (days = 14) => json<BehaviorDay[]>(`/usage/behavior?days=${days}`),
  usage: (days = 14) => json<UsageRow[]>(`/usage?days=${days}`),
  models: () => json<{ models: ModelInfo[]; defaultModel: string; defaultThinking: Thinking }>('/models'),
  setSessionModel: (id: string, model: string, thinking: Thinking) =>
    json<{ ok: boolean; model: string; thinking: Thinking }>(`/sessions/${id}`, { method: 'PATCH', body: JSON.stringify({ model, thinking }) }),
  updateSettings: (patch: Partial<Config>) => json<Config>('/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  notes: () => json<NotesInfo>('/notes'),
  setNotes: (path: string | null, create = false) => json<NotesStatus>('/notes', { method: 'PUT', body: JSON.stringify({ path, create }) }),
  journal: () => json<JournalEntry[]>('/journal'),
  journalEntry: (id: number) => json<JournalDetail>(`/journal/${id}`),
  revert: (id: number) => json<JournalEntry>(`/journal/${id}/revert`, { method: 'POST' }),
  memory: (agent: string) => json<MemoryOverview>(`/memory?agent=${encodeURIComponent(agent)}`),
  saveMemory: (agent: string, target: MemoryTarget, content: string) => json<{ ok: boolean }>(`/memory/${target}?agent=${encodeURIComponent(agent)}`, { method: 'PUT', body: JSON.stringify({ content }) }),
  reviewNow: () => json<{ ok: boolean }>('/memory/review', { method: 'POST', body: '{}' }),
  projectMemories: () => json<ProjectMemory[]>('/memory/projects'),
  projectMemory: (root: string) => json<ProjectMemoryDetail>(`/memory/project?root=${encodeURIComponent(root)}`),
  saveProjectMemory: (root: string, content: string) => json<{ ok: boolean }>('/memory/project', { method: 'PUT', body: JSON.stringify({ root, content }) }),
  relinkProjectMemory: (path: string, root: string) => json<{ ok: boolean }>('/memory/project/relink', { method: 'POST', body: JSON.stringify({ path, root }) }),
  schedules: () => json<ScheduleView[]>('/schedules'),
  parseSchedule: (text: string) => json<{ parsed: ParsedSchedule | null }>('/schedules/parse', { method: 'POST', body: JSON.stringify({ text }) }),
  addSchedule: (b: { kind: 'remind' | 'task'; title: string; prompt: string | null; repeat: Repeat; agent?: string }) =>
    json<ScheduleView>('/schedules', { method: 'POST', body: JSON.stringify(b) }),
  setScheduleEnabled: (id: string, enabled: boolean) => json<{ ok: boolean }>(`/schedules/${id}`, { method: 'PUT', body: JSON.stringify({ enabled }) }),
  deleteSchedule: (id: string) => json<{ ok: boolean }>(`/schedules/${id}`, { method: 'DELETE' }),
  /** 定时任务授权单上的一条：允许、不允许，或者收回（null，下次碰到再问） */
  setScheduleGrant: (id: string, key: string, state: 'allowed' | 'denied' | null) =>
    json<ScheduleView>(`/schedules/${id}/grants`, { method: 'PUT', body: JSON.stringify({ key, state }) }),
  todos: () => json<TodoData>('/todos'),
  addTodo: (group: string, input: TodoInput, parent?: TodoRef) => json<TodoData>('/todos', { method: 'POST', body: JSON.stringify({ group, input, parent }) }),
  updateTodo: (ref: TodoRef, patch: TodoPatch) => json<TodoData>('/todos', { method: 'PUT', body: JSON.stringify({ ref, patch }) }),
  reorderTodo: (ref: TodoRef, target: TodoRef, where: 'before' | 'after') => json<TodoData>('/todos/reorder', { method: 'POST', body: JSON.stringify({ ref, target, where }) }),
  todoCount: () => json<{ due: number }>('/todos/count'),
  toggleTodo: (ref: TodoRef, done: boolean) => json<TodoData>('/todos/done', { method: 'POST', body: JSON.stringify({ ref, done }) }),
  deleteTodo: (ref: TodoRef) => json<TodoData>('/todos/delete', { method: 'POST', body: JSON.stringify({ ref }) }),
  addTodoGroup: (name: string) => json<TodoData>('/todos/groups', { method: 'POST', body: JSON.stringify({ name }) }),
  renameTodoGroup: (from: string, to: string) => json<TodoData>('/todos/groups', { method: 'PUT', body: JSON.stringify({ from, to }) }),
  deleteTodoGroup: (name: string) => json<TodoData>('/todos/groups/delete', { method: 'POST', body: JSON.stringify({ name }) }),
  runSchedule: (id: string) => json<ScheduleView>(`/schedules/${id}/run`, { method: 'POST' }),
  quickNote: (text: string) => json<{ path: string }>('/quick/note', { method: 'POST', body: JSON.stringify({ text }) }),
  testModel: (provider?: string) => json<{ ok: true; model: string } | { ok: false; error: string }>('/onboarding/test', { method: 'POST', body: JSON.stringify({ provider }) }),
  providers: () => json<{ providers: ProviderInfo[]; magpie: boolean }>('/providers'),
  setDefaultProvider: (id: string) => json<{ ok: boolean }>(`/providers/${id}/default`, { method: 'POST' }),
  fetchModels: (b: { baseUrl: string; api: 'openai' | 'anthropic'; key?: string; provider?: string; selected?: string[] }) =>
    json<Pick<ProviderInfo, 'models' | 'limits' | 'catalogLimits'> & { error?: string }>('/providers/fetch-models', { method: 'POST', body: JSON.stringify(b) }),
  saveCustomProvider: (b: Partial<CustomProvider> & { probeKey?: string }) => json<CustomProvider & Pick<ProviderInfo, 'catalogLimits'>>('/providers/custom', { method: 'POST', body: JSON.stringify(b) }),
  deleteCustomProvider: (id: string) => json<{ ok: boolean }>(`/providers/custom/${id}`, { method: 'DELETE' }),
  intro: (kind: 'name' | 'doing' | 'style', text: string) =>
    json<{ line: string; name?: string; about: string }>('/onboarding/intro', { method: 'POST', body: JSON.stringify({ kind, text }) }),
  skills: () => json<{ dir: string; skills: Skill[]; resident: number; presets: SkillPresetView[] }>('/skills'),
  skill: (id: string) => json<{ content: string }>(`/skills/${encodeURIComponent(id)}`),
  createSkill: (b: { name: string; description: string; body: string } | { importFrom: string } | { preset: string } | { presets: string[] }) =>
    json<Skill[]>('/skills', { method: 'POST', body: JSON.stringify(b) }),
  updateSkill: (id: string, b: { content?: string; enabled?: boolean; name?: string; description?: string; body?: string }) =>
    json<{ ok: boolean }>(`/skills/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(b) }),
  deleteSkill: (id: string) => json<{ ok: boolean }>(`/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  mcp: () => json<McpStatus[]>('/mcp'),
  addMcp: (b: Partial<McpServerConfig> | { json: string }) => json<McpServerConfig[]>('/mcp', { method: 'POST', body: JSON.stringify(b) }),
  updateMcp: (id: string, patch: Partial<McpServerConfig>) => json<{ ok: boolean }>(`/mcp/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
  restartMcp: (id: string) => json<{ ok: boolean }>(`/mcp/${id}/restart`, { method: 'POST' }),
  deleteMcp: (id: string) => json<{ ok: boolean }>(`/mcp/${id}`, { method: 'DELETE' }),
  /** confirm：红线操作时用户输入的服务器名 */
  answerApproval: (id: string, approve: boolean, remember: boolean, confirm?: string) =>
    json<{ ok: boolean }>(`/approvals/${id}`, { method: 'POST', body: JSON.stringify({ approve, remember, ...(confirm !== undefined ? { confirm } : {}) }) }),
  answerQuestion: (id: string, answers: QuestionAnswers | null) =>
    json<{ ok: boolean }>(`/questions/${id}`, { method: 'POST', body: JSON.stringify({ answers }) }),

  /** 流式对话：逐条回调事件，直到 done。返回的 abort 用来中途停止。 */
  chat(id: string, text: string, onEvent: (e: ChatEvent) => void, images: { data: string; mimeType: string }[] = []): { done: Promise<void>; abort: () => void } {
    return chatStream(id, 'chat', { text, ...(images.length ? { images } : {}) }, onEvent);
  },
  /** 运行中插话纠偏（steer）或消息排队（queue） */
  steer: (id: string, text: string, mode: 'steer' | 'queue' = 'steer', images: { data: string; mimeType: string }[] = []) =>
    json<{ ok: boolean; idle?: boolean; mode: 'steer' | 'queue' }>(`/sessions/${id}/steer`, { method: 'POST', body: JSON.stringify({ text, mode, ...(images.length ? { images } : {}) }) }),
  /** 停止这个对话正在回答的一轮 */
  stop: (id: string) => json<{ ok: boolean }>(`/sessions/${id}/stop`, { method: 'POST' }),
  /** 群聊接力到上限后继续 */
  continueRelay(id: string, seq: number, onEvent: (e: ChatEvent) => void): { done: Promise<void>; abort: () => void } {
    return chatStream(id, `relay/${seq}/continue`, {}, onEvent);
  },

  // 富交互 HTML 沙箱预览：拿到 Core 上带独立严格 CSP 的本机地址
  registerPreview: async (html: string, vars?: Record<string, string>, dark = false): Promise<{ id: string; url: string }> => {
    const { port } = await connection();
    const r = await json<{ id: string; path: string }>('/preview', { method: 'POST', body: JSON.stringify({ html, vars, dark }) });
    return { id: r.id, url: `http://127.0.0.1:${port}${r.path}` };
  },
  // 轻量浏览器（Browser Use）
  browserStatus: () => json<BrowserStatus>('/browser/status'),
  testBrowser: () => json<{ ok: boolean; version?: string; browser?: string; error?: string }>('/browser/test', { method: 'POST', body: '{}' }),
  closeBrowser: () => json<{ ok: boolean }>('/browser/close', { method: 'POST', body: '{}' }),
  // 电脑控制（Computer Use）
  computerStatus: () => json<ComputerStatus>('/computer/status'),
  testComputer: () => json<ComputerTestResult>('/computer/test', { method: 'POST', body: '{}' }),
  // OS 级命令沙箱状态
  sandboxStatus: () => json<SandboxInfo & { enabled: boolean }>('/sandbox/status'),
  // 一键导入 DSH（DeepSeek Harness）会话
  scanDsh: (opts: { root?: string; includeSubagents?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.root) q.set('root', opts.root);
    if (opts.includeSubagents) q.set('includeSubagents', '1');
    const qs = q.toString();
    return json<DshScanResult>(`/import/dsh/scan${qs ? `?${qs}` : ''}`);
  },
  importDsh: (b: { root?: string; ids?: string[]; agent?: string; bindWorkspace?: boolean; includeSubagents?: boolean }) =>
    json<DshImportResult>('/import/dsh', { method: 'POST', body: JSON.stringify(b) }),

  // 对话整理成笔记
  noteInfo: (id: string) => json<NoteInfo>(`/sessions/${id}/note`),
  noteDraft(id: string, opts: { kind: NoteKind; focus?: string }, onEvent: (e: NoteEvent) => void) {
    return sse(`/sessions/${id}/note/draft`, opts, onEvent);
  },
  saveNote: (id: string, path: string, content: string) =>
    json<{ path: string; abs: string; updated: boolean }>(`/sessions/${id}/note`, { method: 'POST', body: JSON.stringify({ path, content }) }),
};

// 对话流可能在页面卸载后继续，通知时再取正在看的会话。
let viewedSession: string | null = null;
export function setViewedSession(id: string | null) { viewedSession = id; }

/** 只跟踪用户发起的对话流。定时任务由 Core 单独通知，群聊等整轮结束再发结果。 */
function chatStream(id: string, path: string, body: unknown, onEvent: (e: ChatEvent) => void) {
  const notify = (kind: ChatNotice) => {
    void window.kaze.notifyChat(id, kind, viewedSession === id).catch(() => {});
  };
  let failed = false;
  let relay = false;
  let finished = false;
  let stopped = false;
  const requests = new Set<string>();
  const stream = sse<ChatEvent>(`/sessions/${id}/${path}`, body, (event) => {
    onEvent(event);
    if (event.type === 'approval' || event.type === 'question') {
      if (!requests.has(event.id)) notify(event.type);
      requests.add(event.id);
    } else if (event.type === 'error' || (event.type === 'verification' && event.state === 'failed') ||
               (event.type === 'plan' && event.plan.status === 'partial')) failed = true;
    else if (event.type === 'cap') relay = true;
    else if (event.type === 'done') {
      finished = true;
      stopped ||= !!event.stopped;
    }
  });
  // 群聊可能在 finally 发出 done 后由外层补发 error，等流关闭再通知一次。
  const done = stream.done.then(() => {
    if (!finished) throw new Error('对话连接已中断，请重新打开会话查看。');
    if (!stopped) notify(relay ? 'relay' : failed ? 'error' : 'done');
  }).catch((err) => {
    if (!stopped && err?.name !== 'AbortError') notify('error');
    throw err;
  });
  return { done, abort: stream.abort };
}

/** POST 一个请求，按 SSE 逐条解析返回的事件 */
function sse<E>(path: string, body: unknown, onEvent: (e: E) => void): { done: Promise<void>; abort: () => void } {
  const ctrl = new AbortController();
  const dispatch = (block: string) => {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (data) onEvent(JSON.parse(data) as E);
  };
  const done = (async () => {
    const res = await call(path, { method: 'POST', body: JSON.stringify(body), signal: ctrl.signal });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value.replace(/\r\n/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        dispatch(block);
      }
    }
    if (buf.trim()) dispatch(buf);
  })();
  return { done, abort: () => ctrl.abort() };
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

// 模型目录按美元计价；界面默认按设置里的汇率换成人民币显示
let currency: Config['currency'] = { code: 'CNY', usdToCny: 7.2 };
export const setCurrency = (c: Config['currency']) => {
  currency = c;
};

export function formatCost(usd: number): string {
  const [sign, value] = currency.code === 'CNY' ? ['¥', usd * currency.usdToCny] : ['$', usd];
  return value > 0 && value < 0.01 ? `${sign}${value.toFixed(4)}` : `${sign}${value.toFixed(2)}`;
}
