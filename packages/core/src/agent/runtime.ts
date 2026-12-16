// 对话运行时：每个会话一个 Pi Agent，负责恢复历史、流式输出、落库和记账。
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ImageContent, Message, Model } from '@earendil-works/pi-ai';
import type { ModelGateway } from '../llm/gateway.ts';
import type { Store } from '../store.ts';
import { THINKING_LEVELS, type ConfigStore, type ThinkingLevel } from '../config.ts';
import type { Journal } from '../vault/journal.ts';
import type { Notes } from '../vault/notes.ts';
import { needsApproval, taskGrant, type Approvals, type ApprovalMode, type ApprovalRequest, type TaskGrant } from './approvals.ts';
import type { Questions, UserQuestion } from './questions.ts';
import { TASK_PREFIX, buildSystemPrompt, splitRefs, splitResources, stripTaskPrefix, stripTime, withTime, type Snapshot } from './prompt.ts';
import { dayKey, type MemoryService } from '../memory/memory.ts';
import { buildTools, describeTool, residentNote } from './tools.ts';
import { SUMMARY_REQUEST, compactLimits, contextTokens, estimateMessages, injectSummary, planCut, renderForSummary } from './compact.ts';
import { estimateTokens } from '../memory/memory.ts';
import type { Skills } from '../skills/skills.ts';
import type { McpManager } from '../mcp/mcp.ts';
import type { Schedule, Scheduler } from '../schedule/schedule.ts';
import type { Todos } from '../todos/todos.ts';
import { Workspace, projectInstructions, sensitivePaths } from '../workspace/workspace.ts';
import { describeWorkspaceTool, parsePathWithRange, workspaceTools, type Activity } from '../workspace/tools.ts';
import { dangerousCommand, shellFor } from '../workspace/command.ts';
import { isRoutineDevCommand, sandboxInfo, type SandboxOptions } from '../workspace/sandbox.ts';
import type { ProcessManager } from '../workspace/processes.ts';
import type { LspManager } from '../workspace/lsp.ts';
import { runPreStopHooks, type PreStopResult } from '../workspace/hooks.ts';
import { removeSessionWorktree } from '../workspace/git.ts';
import type { AgentInfo, Agents } from './agents.ts';
import { reviewCommand } from './reviewer.ts';
import type { Changes } from '../workspace/changes.ts';
import { groupSection, introOf, noticePath, type Groups } from '../group/groups.ts';
import { plannerSection, reviewerSection, workerSection, type OrchestrateStage, type TaskPlan } from '../group/orchestrator.ts';
import { clampPerm, SERVER_PERMS, type ServerInfo, type ServerPerm, type Servers } from '../ssh/servers.ts';
import type { Ssh } from '../ssh/ssh.ts';
import { describeServerTool, serverTools } from '../ssh/tools.ts';
import { mentionsPath } from '../ssh/local.ts';
import { isSqlDb, type Databases, type DbInfo } from '../databases/databases.ts';
import type { DbClients } from '../databases/client.ts';
import { databaseTools, type DbToolContext } from '../databases/tools.ts';
import { serviceTools } from '../databases/service-tools.ts';
import type { BrowserManager } from '../browser/browser.ts';
import { browserTools } from '../browser/tools.ts';
import type { ComputerUseManager } from '../computer/manager.ts';
import { pruneOldComputerScreenshots } from '../computer/prune.ts';
import { canSeeImages, imageHash, imagesOf, type Vision } from '../vision/vision.ts';

/** 只读模式保留的查询/阅读工具（群聊组长规划、独立验收与单会话只读子 Agent 用，物理隔绝写文件和改状态操作） */
export const READ_ONLY_TOOLS = new Set([
  'search', 'read_note', 'list_notes', 'web_search', 'fetch_url', 'use_skill',
  'list_files', 'find_files', 'grep', 'read_file', 'local_read_file', 'read_process', 'list_processes', 'lsp_diagnostics', 'pr_view', 'ci_logs',
  'server_read_file', 'db_schema', 'redis_read', 'kafka_read', 'render_html', 'browser_open', 'browser_inspect',
]);

/** 单聊「规划模式（Plan Mode）」保留的工具：只读工具 + 结构化提问（ask_user）+ 步骤清单 + 只读子 Agent */
export const PLAN_MODE_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  'ask_user',
  'todo_write',
  'spawn_subagent',
]);

type Verification = { state: 'checking' | 'repairing' | 'passed' | 'failed' | 'skipped'; text: string };

type ToolStep = {
  kind: 'tool'; id: string; name: string; label: string; path?: string;
  status: 'running' | 'done' | 'failed' | 'skipped' | 'stopped'; detail?: string;
};

export type TurnPart = { kind: 'text'; text: string } | { kind: 'thinking'; text: string } | ToolStep;

declare module '@earendil-works/pi-agent-core' {
  interface CustomAgentMessages {
    kazeVerificationFeedback: { role: 'kazeVerificationFeedback'; content: string; timestamp: number };
    kazeVerification: { role: 'kazeVerification'; state: Verification['state']; content: string; timestamp: number };
  }
}

type TurnUsage = {
  input: number; cacheRead: number; output: number; costUsd: number;
  /** 最近一次有效调用占用的上下文。工具往返时不能像计费用量一样累加。 */
  lastCallTokens?: number;
};

function callUsage(u: AssistantMessage['usage']): TurnUsage {
  const total = u.input + u.cacheRead + (u.cacheWrite ?? 0) + u.output;
  return { input: u.input, cacheRead: u.cacheRead, output: u.output, costUsd: u.cost.total, lastCallTokens: total || undefined };
}

export type ChatEvent = { turnKey?: string } & (
  | { type: 'delta'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'assistant_step' }
  | { type: 'assistant_end' }
  /** activity：执行的命令、改过的文件，界面单独显示 */
  | { type: 'tool'; id: string; name: string; label: string; state: 'start' | 'end'; isError?: boolean; activity?: Activity; path?: string; status?: ToolStep['status']; detail?: string }
  /** 命令执行中的新输出 */
  | { type: 'output'; id: string; text: string }
  /** 进行中的一步有了新进展（往服务器传文件的进度），整个换掉 */
  | { type: 'activity'; activity: Activity }
  | ({ type: 'approval'; id: string } & ApprovalRequest)
  /** 结构化选择题提问卡片（ask_user 工具） */
  | { type: 'question'; id: string; questions: UserQuestion[] }
  /** 运行中插话纠偏（steer）或排队消息（queue）被正式注入当前回合 */
  | { type: 'user_injected'; text: string; mode: 'steer' | 'queue' }
  /** 模型输出异常中断或返回空内容时自动重试（resetStep=true 表示丢弃刚才残缺的半截思考/文字） */
  | { type: 'retry'; attempt: number; max: number; reason: string; resetStep?: boolean }
  | ({ type: 'verification' } & Verification)
  | ({ type: 'usage' } & TurnUsage)
  /** 长对话压缩：开始 / 结束（ok=false 表示没压成，照常继续） */
  | { type: 'compact'; state: 'start' | 'end'; ok?: boolean }
  /** 当前模型看不了图：model 正在替它看 count 张图 */
  | { type: 'vision'; state: 'start' | 'end'; model: string; count: number }
  /** 群聊：轮到谁说话（relayFrom：接谁的话；next：后面排着谁；stage：组长编排阶段） */
  | { type: 'turn'; speaker: string; relayFrom?: string; next?: string; stage?: OrchestrateStage; stepTitle?: string }
  /** 群聊：没 @ 人，由谁回答、为什么 */
  | { type: 'route'; speaker: string; why: string }
  /** 群聊：这个成员没有补充 */
  | { type: 'pass'; speaker: string }
  /** 群聊：接力到上限，停下来问用户要不要继续 */
  | { type: 'cap'; seq: number; next: string; count: number }
  /** 群聊编排：组长拆出的任务单（新建或状态更新） */
  | { type: 'plan'; seq: number; speaker: string; plan: TaskPlan }
  /** 群聊编排：独立验收结果 */
  | { type: 'review'; seq: number; speaker: string; stepId: string; stepTitle: string; worker: string; pass: boolean; summary: string; issues: string[]; attempt: number }
  /** 群聊：一行提示（已停止、没人被 @ 等） */
  | { type: 'notice'; text: string }
  | { type: 'error'; message: string }
  | { type: 'done' });

export type DisplayMessage = {
  /** notice：界面上的分隔提示，比如「以上内容已整理成摘要」 */
  role: 'user' | 'assistant' | 'notice';
  verification?: Verification;
  /** 群聊：哪个成员说的（assistant），或这条提示是关于谁的（notice） */
  speaker?: string;
  /** 群聊：接谁的话 */
  relayFrom?: string;
  /** 群聊编排：这条发言属于哪个阶段、哪一步 */
  stage?: OrchestrateStage;
  stepTitle?: string;
  /** 群聊里的提示：由谁回答 / 没有补充 / 接力到上限 / 任务单 / 独立验收 */
  kind?: 'route' | 'pass' | 'cap' | 'plan' | 'review';
  /** 群聊编排：任务单快照 */
  plan?: TaskPlan;
  /** 群聊编排：独立验收记录 */
  review?: { stepId: string; stepTitle: string; worker: string; pass: boolean; summary: string; issues: string[]; attempt: number };
  /** 接力到上限：下一个是谁；done 表示用户已经选过继续或先到这里 */
  next?: string;
  done?: string;
  /** 这条在库里的消息序号（连续几条助手消息合成一条时取第一条），搜索结果据此定位 */
  seq?: number;
  text: string;
  /** 用户发的图片（data: 地址） */
  images?: string[];
  /** 图片是谁替主模型看的（主模型看不了图时） */
  seenBy?: string;
  thinking?: string;
  tools?: string[];
  parts?: TurnPart[];
  activity?: Activity[];
  usage?: TurnUsage;
};

/** persisted：Agent 消息里已落库的条数；dbSeq：库里下一条消息的序号。 */
type Live = {
  agent: Agent; persisted: number; dbSeq: number; day: string; readOnly: boolean; planMode: boolean; emit: (e: ChatEvent) => void;
  /** 定时任务在跑、用户不在场：需要确认的操作一律不做 */
  unattended: boolean;
  /** 定时任务这一次运行：授权单上允许的照做，别的拦下记在 blocked 里 */
  task?: TaskRun;
  /** 用户在这个对话里用「+」引用过的文件：绑定了文件夹的对话也能读这些（文件夹外的） */
  referenced: Set<string>;
  /**
   * 用户自己在这个对话里说的话：里面写出了路径的电脑上的文件，和「+」选的一样算点过名。
   * 定时任务的开场说明和群聊里转过来的话不算（里面可能有模型写的路径）
   */
  said: string[];
  /** 「替我审批」在这个对话里放行过的命令，一模一样的再来就不用再判断 */
  autoAllowed: Set<string>;
  /** 本会话 read_file 读过的文件哈希（edit_file 防外部修改覆盖用） */
  readHashes: Map<string, string>;
  /** 本会话已注入过子目录 AGENTS.md / CLAUDE.md 的目录集合 */
  seenRuleDirs: Set<string>;
  /** 当前轮次是否修改过工作区文件（供 preStop Hook 决定是否触发门禁） */
  filesMutatedThisTurn: boolean;
  readReference?: AgentTool<any>;
  referencePreviews: WeakMap<AgentMessage, () => Promise<string>>;
  /** 等待注入的运行中插话/排队模式标记 */
  injectedModes: ('steer' | 'queue')[];
  /** 工作区与审批/沙箱回调（供 preStop Hook 使用） */
  workspaceRef?: {
    workspace: Workspace;
    confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
    sandbox?: SandboxOptions;
    spillDir?: string;
  };
  /** 这一轮的停止信号：还没交给模型（比如正在压缩上下文）时点停止，也要能停下 */
  turn?: AbortController;
  retryThinking?: { model: Model<any>; level: ThinkingLevel };
};

/** 定时任务一次运行的授权：grants 是任务的授权单，blocked 收集这次被拦下的 */
type TaskRun = { grants: TaskGrant[]; blocked: Omit<TaskGrant, 'state' | 'at'>[] };

/** 命令在哪个文件夹运行的完整路径（req.cwd 是给人看的写法，整台电脑模式下是 ~/…） */
function commandDir(workspace: Workspace | null, cwd: string): string | null {
  try {
    return workspace ? workspace.resolve(cwd, true).abs : null;
  } catch {
    return null;
  }
}

/** hidden：群聊成员背后的对话，不起标题、不单独复盘（群聊话题统一复盘） */
export type ChatOptions = { unattended?: boolean; purpose?: 'chat' | 'cron'; hidden?: boolean; task?: TaskRun;
  /** 只读模式：只保留查询/阅读工具，不让改文件和执行写命令（群聊组长规划与独立验收用） */
  readOnly?: boolean;
  /** 这句话带的图片 */
  images?: ImageContent[] };

export type RuntimeDeps = {
  gateway: ModelGateway; store: Store; config: ConfigStore; notes: Notes; journal: Journal; approvals: Approvals; memory: MemoryService;
  /** 多个 Agent：没给就只有 Kaze */
  agents?: Agents;
  /** 群聊：成员背后的对话要知道群里有谁、有什么规矩 */
  groups?: Groups;
  skills?: Skills; mcp?: McpManager; schedules?: Scheduler; changes?: Changes;
  /** 用户的待办 */
  todos?: Todos;
  /** 连服务器：服务器名单和操作记录、ssh 连接 */
  servers?: Servers; ssh?: Ssh;
  /** 数据库：名单、操作记录和连接 */
  databases?: Databases; dbClients?: DbClients;
  /** 轻量浏览器（Browser Use） */
  browser?: BrowserManager;
  /** 电脑控制（Computer Use）：原生驱动或 DSH MCP */
  computer?: ComputerUseManager;
  /** 后台常驻进程管理器 */
  processes?: ProcessManager;
  /** 跨文件语义类型诊断管理器 */
  lsp?: LspManager;
  /** 结构化选择题提问挂起器（ask_user） */
  questions?: Questions;
  /** 看图：当前模型看不了图时，找一个能看图的模型替它看 */
  vision?: Vision;
  /** Kaze 自己的数据目录：Kaze 看电脑上的文件时不能碰（里面有对话库和加密的密钥） */
  dataDir?: string;
  /** 每轮对话结束后调用（后台复盘据此排队） */
  onTurnEnd?: (sessionId: string) => void;
};

export class Runtime {
  private readonly live = new Map<string, Live>();
  private readonly gateway: ModelGateway;
  private readonly store: Store;

  constructor(private readonly deps: RuntimeDeps) {
    this.gateway = deps.gateway;
    this.store = deps.store;
  }

  /** 笔记文件夹、搜索 Key、技能或 MCP 变了：丢掉空闲会话的 Agent，下一轮按新的提示词和工具重建。 */
  invalidate() {
    for (const [id, l] of this.live) if (!l.agent.state.isStreaming) this.live.delete(id);
  }

  private get(sessionId: string, readOnly = false): Live {
    const session = this.store.getSession(sessionId);
    const planMode = !readOnly && !session?.parentId && session?.interactionMode === 'plan';
    const existing = this.live.get(sessionId);
    if (existing && existing.readOnly === readOnly && existing.planMode === planMode) return existing;
    const stored = this.store.loadMessages(sessionId);
    // 库里第一条系统消息是旧版本的提示词和工具清单，每次加载都换成当前的，
    // 这样能力变化后老对话也能用上；同一版本下内容不变，不影响缓存命中。
    let history = stored[0]?.role === 'system' ? stored.slice(1) : stored;
    // 压缩过的对话：摘要 + 切点之后的原文
    const comp = this.store.getCompaction(sessionId);
    const kept = comp ? stored.slice(comp.upto) : [];
    if (comp && kept[0]?.role === 'user') history = [injectSummary(kept[0], comp.summary), ...kept.slice(1)];
    const webSearchKey = () => this.gateway.apiKey('tavily');
    const day = dayKey();
    // 这个对话属于哪个 Agent：用它的人格、记忆和近况；「关于我」大家共享
    const agentInfo = this.agentOf(session?.agentId);
    const memory = this.memoryOf(agentInfo);
    const live: Live = {
      agent: undefined as never, persisted: 0, dbSeq: stored.length, day, readOnly, planMode, emit: () => {},
      unattended: false, referenced: new Set(), said: [], autoAllowed: new Set(), readHashes: new Map(),
      seenRuleDirs: new Set(), filesMutatedThisTurn: false, injectedModes: [], referencePreviews: new WeakMap(),
    };
    for (const m of stored) {
      if (m.role !== 'user') continue;
      const t = stripTime(textOf(m.content));
      for (const p of splitRefs(t).refs) live.referenced.add(resolve(parsePathWithRange(p).path));
      if (!session?.parentId && stripTaskPrefix(t) === t) live.said.push(t);
    }
    /** 用户点过名的电脑上的位置：「+」选过、拖进来的，或者在自己的话里写出了路径 */
    const named = (abs: string) => live.referenced.has(abs) || mentionsPath(live.said, abs, homedir());
    // 先按审批方式判断要不要问；定时任务没人在场，按「替我审批」的规则判断（不找小模型），
    // 要问的只做授权单上允许的，其余拦下记在任务上，等用户在「提醒」页处理
    const confirm = async (req: ApprovalRequest, signal?: AbortSignal) => {
      const mode = live.unattended ? 'auto' : this.approvalMode(sessionId);
      if (!needsApproval(mode, req)) return true;
      if (live.unattended) {
        const g = live.task && taskGrant(req, req.kind === 'command' ? commandDir(workspace, req.cwd) : null);
        if (!g) return false;
        const known = live.task!.grants.find((x) => x.key === g.key);
        if (known?.state === 'allowed') return true;
        if (!known) live.task!.blocked.push(g);
        return false;
      }
      if (mode === 'auto' && req.kind === 'command' && !this.deps.approvals.isRemembered(sessionId, req)) {
        if (req.why) {
          return this.deps.approvals.request(sessionId, req, (e) => live.emit(e), signal);
        }
        // OS 沙箱已激活且属于常规开发/测试/构建命令：直接放行，免小模型审批往返
        if (req.sandboxed && isRoutineDevCommand(req.command) && !dangerousCommand(req.command)) {
          req.auto = 'OS 沙箱内常规开发命令';
          return true;
        }
        const verdict = await this.review(sessionId, live, req, signal);
        if (verdict.allow) {
          // 工具据此在命令记录上标「已替你批准」
          req.auto = verdict.why || '判断不危险';
          return true;
        }
        if (signal?.aborted) return false;
        req.why = verdict.why;
      }
      return this.deps.approvals.request(sessionId, req, (e) => live.emit(e), signal);
    };
    // 绑定了工作文件夹：多一组看文件、改文件、执行命令的工具；文件夹不在了就只在提示词里说明
    // 没有绑定文件夹：整台电脑模式，从主目录开始，存密码、密钥的地方不碰
    const deny = sensitivePaths(homedir(), this.deps.dataDir ? [this.deps.dataDir] : []);
    // 服务器会话也可以使用本机工具。数据库会话只操作绑定的数据库。
    const server = session?.server ? this.deps.servers?.get(session.server) : undefined;
    const boundDb = session?.db ? this.deps.databases?.get(session.db) : undefined;
    let workspace: Workspace | null = null;
    if (session?.db) {
      workspace = null;
    } else if (session?.workspace) {
      try {
        workspace = new Workspace(session.workspace, { deny });
      } catch {
        workspace = null;
      }
    } else {
      try {
        workspace = new Workspace(homedir(), { computer: true, deny });
      } catch {
        workspace = null;
      }
    }
    // 不带记忆的对话：不读不写记忆，也翻不到以前的对话（笔记照常能用）
    const memoryOff = !!session?.memoryOff;
    // 项目记忆跟着绑定的主项目文件夹走：独立 Worktree 会话共享主仓库的项目记忆
    const project = session?.workspace && workspace && !memoryOff ? (session.worktreeParent ?? workspace.root) : undefined;
    const skills = this.deps.skills?.active() ?? [];
    const pinnedSkills = new Set(agentInfo?.skills ?? []);
    const orderedSkills = [
      ...skills.filter((s) => pinnedSkills.has(s.id)).map((s) => ({ name: s.name, description: s.description, pinned: true })),
      ...skills.filter((s) => !pinnedSkills.has(s.id)).map((s) => ({ name: s.name, description: s.description })),
    ];
    // 用户加了数据库：每个对话都能查（用名字指定哪一个）；连着数据库的对话只查它
    const dbs = session?.db ? (boundDb ? [boundDb] : []) : this.deps.databases?.list() ?? [];
    // 用户加了服务器：普通/项目对话里也能按名字指定操作；连着服务器的对话只操作它；连着数据库的对话不混用服务器
    const availableServers = session?.server ? (server ? [server] : []) : session?.db ? [] : this.deps.servers?.list() ?? [];
    const browserOn = !!(this.deps.browser && this.deps.config.get().browser.enabled);
    const computerToolList = this.deps.computer ? this.deps.computer.tools({ confirm }) : [];
    const spillDir = this.deps.dataDir ? join(this.deps.dataDir, 'command-logs') : undefined;
    const sandboxOpts = workspace && !workspace.computer && this.deps.config.get().sandbox.enabled
      ? { workspaceRoot: workspace.root, denyPaths: deny }
      : undefined;
    const sandboxActive = !!(sandboxOpts && sandboxInfo().available);
    const allowSpillRead = (p: string): { abs: string; rel: string } | null => {
      if (!spillDir || !existsSync(spillDir)) return null;
      const abs = isAbsolute(p) ? resolve(p) : resolve(workspace?.root ?? spillDir, p);
      if (!abs.endsWith('.log') || !existsSync(abs)) return null;
      try {
        const realSpill = realpathSync(spillDir);
        const realFile = realpathSync(abs);
        const rel = relative(realSpill, realFile);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return { abs: realFile, rel: realFile };
      } catch {
        // ignore
      }
      return null;
    };
    const model = this.gateway.resolveRef(session?.model ?? agentInfo?.model ?? null);
    const thinkingLevel = this.gateway.clampThinking(model, (session?.thinking ?? agentInfo?.thinking ?? this.deps.config.get().thinking) as ThinkingLevel);
    const workspaceToolList = workspace && this.deps.changes ? workspaceTools({
      sessionId, workspace, changes: this.deps.changes, confirm, protect: (abs) => this.protectedInVault(abs),
      spillDir,
      sandbox: sandboxOpts,
      processes: this.deps.processes,
      lsp: this.deps.lsp,
      readHashes: live.readHashes,
      seenRuleDirs: live.seenRuleDirs,
      onFilesMutated: () => { live.filesMutatedThisTurn = true; },
      // 用户点名引用的文件或命令超长落盘日志：在文件夹以外也让读（存密钥的地方照样不行）
      readOutside: (p) => {
        const spill = allowSpillRead(p);
        if (spill) return spill;
        const abs = isAbsolute(p) ? resolve(p) : resolve(workspace.root, p);
        return named(abs) ? new Workspace(homedir(), { computer: true, deny }).resolve(abs) : null;
      },
    }) : [];
    if (workspace && !workspace.computer) {
      live.workspaceRef = { workspace, confirm, sandbox: sandboxOpts, spillDir };
    }
    let subagentTools: AgentTool<any>[] = [];
    const baseTools = buildTools({
      sessionId,
      vault: () => this.deps.notes.vault,
      index: () => this.deps.notes.index,
      journal: this.deps.journal,
      confirm,
      webSearchKey,
      onWrite: () => this.deps.notes.reindexNow(),
      memory,
      agentId: agentInfo?.id,
      // 只翻这个 Agent 自己的对话和它所在的群；群聊成员不用再搜自己正在聊的这个话题
      searchChats: memoryOff ? undefined : (q, n) => this.store.searchMessages(q, n, session?.parentId ?? sessionId, this.searchOwners(agentInfo?.id)),
      memoryOff,
      skills: this.deps.skills,
      schedules: this.deps.schedules,
      todos: this.deps.todos,
      unattended: () => live.unattended,
      project,
      askUser: this.deps.questions && !session?.parentId && !readOnly
        ? (qs, sig) => this.deps.questions!.ask(sessionId, qs, (e) => live.emit(e), sig)
        : undefined,
      runSubagent: !readOnly
        ? (opts, signal) => this.runSubagent(sessionId, { workspace, model: live.agent.state.model, thinkingLevel: live.agent.state.thinkingLevel, readOnlyTools: subagentTools }, opts, signal)
        : undefined,
    });
    subagentTools = [...baseTools, ...workspaceToolList].filter((t) => READ_ONLY_TOOLS.has(t.name));
    const canUploadLocal = (abs: string) => {
      if (named(abs)) return true;
      if (workspace && !workspace.computer) {
        const rel = relative(workspace.root, abs);
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
      }
      return false;
    };
    const tools = baseTools
      .concat(workspaceToolList)
      .concat(availableServers.length && this.deps.servers && this.deps.ssh && this.deps.changes ? serverTools({
        sessionId, serverId: session?.server ?? undefined, servers: this.deps.servers, ssh: this.deps.ssh, changes: this.deps.changes,
        perm: (srv) => this.serverPerm(sessionId, srv),
        confirm,
        remembered: (req) => this.deps.approvals.isRemembered(sessionId, req),
        review: (input, signal) => this.reviewServer(sessionId, live, input, signal),
        unattended: () => live.unattended,
        local: {
          ws: new Workspace(homedir(), { computer: true, deny }),
          named: canUploadLocal,
          downloads: join(homedir(), 'Downloads'),
          allowUnlistedUpload: !!session?.server && workspaceToolList.length > 0,
        },
        includeLocalRead: !workspace,
      }) : [])
      .concat(dbs.length && this.deps.databases && this.deps.dbClients ? this.connectionTools(dbs, {
        sessionId, databases: this.deps.databases, clients: this.deps.dbClients, confirm,
        only: session?.db ?? undefined,
        perm: (d) => this.dbPerm(sessionId, d),
        remembered: (req) => this.deps.approvals.isRemembered(sessionId, req),
        unattended: () => live.unattended,
      }) : [])
      .concat(browserOn && this.deps.browser ? browserTools({ browser: this.deps.browser, confirm }) : [])
      .concat(computerToolList)
      .concat(this.deps.mcp?.agentTools(confirm) ?? []);
    const computerToolNames = new Set(computerToolList.map((t) => t.name));
    const computerReadOnly = this.deps.computer?.readOnlyToolNames() ?? new Set<string>();
    const activeTools = readOnly
      ? tools.filter((t) => READ_ONLY_TOOLS.has(t.name) || computerReadOnly.has(t.name))
      : planMode
        ? tools.filter((t) => PLAN_MODE_TOOLS.has(t.name) || computerReadOnly.has(t.name))
        : tools;
    const computerUseOn = activeTools.some((t) => computerToolNames.has(t.name));
    const agent = new Agent({
      initialState: {
        messages: history,
        systemPrompt: buildSystemPrompt({
          vaultConnected: !!this.deps.notes.vault,
          webSearch: !!webSearchKey(),
          browser: browserOn,
          computerUse: computerUseOn,
          subagent: !readOnly,
          skills: orderedSkills,
          mcp: readOnly || planMode ? undefined : this.deps.mcp?.connectedNames(),
          workspace: session?.workspace
            ? workspace
              ? {
                  root: workspace.root,
                  name: session.worktreeParent
                    ? `${basename(session.worktreeParent)}${session.worktreeBranch ? `（Worktree 分支 ${session.worktreeBranch}）` : '（Worktree）'}`
                    : workspace.name,
                  shell: shellFor('').name,
                  instructions: projectInstructions(workspace),
                  sandboxed: sandboxActive,
                }
              : { root: session.workspace, name: session.worktreeParent ? basename(session.worktreeParent) : session.workspace, shell: '', missing: true }
            : undefined,
          computer: workspace?.computer ? { home: workspace.root, shell: shellFor('').name, os: osName() } : undefined,
          server: session?.server
            ? server ? { name: server.name, address: `${server.user ? `${server.user}@` : ''}${server.host}${server.port !== 22 ? `:${server.port}` : ''}`, env: server.env } : { name: '已删除的服务器', address: '', env: 'prod', missing: true }
            : undefined,
          servers: !session?.server && availableServers.length
            ? availableServers.map((s) => ({ name: s.name, address: `${s.user ? `${s.user}@` : ''}${s.host}${s.port !== 22 ? `:${s.port}` : ''}`, env: s.env, perm: this.serverPerm(sessionId, s) }))
            : undefined,
          databases: dbs.map((d) => ({ name: d.name, kind: d.kind, version: d.version, env: d.env, perm: this.dbPerm(sessionId, d), database: d.database })),
          dbBound: session?.db ? (boundDb ? 'ok' : 'missing') : undefined,
          group: session?.parentId ? this.groupPrompt(session.parentId, agentInfo, session.title) ?? undefined : undefined,
          memoryOff,
          readOnly,
          planMode,
        }, memoryOff ? personaOnly(memory) : this.snapshot(sessionId, day, memory, project)),
        tools: activeTools,
        model,
        thinkingLevel,
      },
      streamFn: (model, context, options) => {
        const retry = live.retryThinking;
        if (retry?.model === model) {
          options = { ...options, reasoning: retry.level === 'off' ? undefined : retry.level };
        }
        return this.gateway.streamFn(model, context, options);
      },
      // 当前模型看不了图：每张图换成能看图的模型写的转述再发过去
      convertToLlm: async (msgs) => {
        const base = await Promise.all(msgs.flatMap((m): (Message | Promise<Message>)[] => {
          if (m.role === 'kazeVerification') return [];
          if (m.role === 'kazeVerificationFeedback') return [{ ...m, role: 'user' }];
          const preview = m.role === 'user' ? live.referencePreviews.get(m) : undefined;
          if (m.role !== 'user' || !preview) return [m];
          return [preview().then((text) => ({ ...m, content: [
            ...(typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content),
            { type: 'text', text },
          ] }))];
        }));
        const model = live.agent.state.model;
        const vision = this.deps.vision;
        const pruned = pruneOldComputerScreenshots(base);
        if (!vision || canSeeImages(model) || !pruned.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image'))) return pruned;
        return vision.replaceImages(pruned, model, sessionId, live.turn?.signal, (state, by, count) => live.emit({ type: 'vision', state, model: by, count }));
      },
      getApiKey: (provider) => this.gateway.apiKey(provider),
      sessionId,
      toolExecution: 'parallel',
    });
    live.agent = agent;
    if (workspace && !workspace.computer && !session?.parentId) live.readReference = workspaceToolList.find((tool) => tool.name === 'read_file');
    // 开头的系统消息每次加载都重新生成，不用落库；之后新增的消息从 dbSeq 接着往后写
    live.persisted = agent.state.messages.length;
    if (!stored.length) {
      this.store.appendMessages(sessionId, agent.state.messages.slice(0, 1), 0);
      live.dbSeq = 1;
    }
    this.live.set(sessionId, live);
    return live;
  }

  /**
   * 常驻记忆快照：同一个会话在同一天里只取一次并存进库，Core 重启也不变，
   * 这样系统提示词前缀一直相同，能命中缓存。过了凌晨 4 点再聊，就换成新的一天的快照。
   */
  private snapshot(sessionId: string, day: string, memory: MemoryService, project?: string): Snapshot | null {
    const saved = this.store.getSnapshot(sessionId);
    if (saved.snapshot && saved.day === day) return JSON.parse(saved.snapshot) as Snapshot;
    let snap: Snapshot | null = null;
    try {
      snap = memory.snapshot(new Date(), project);
    } catch {
      // 读不到记忆文件时先不带记忆，不影响对话
    }
    if (snap) this.store.setSnapshot(sessionId, JSON.stringify(snap), day);
    // 没连笔记文件夹：没有记忆，但别的 Agent 也要用自己的人格
    else if (memory.agent !== 'Kaze' && memory.persona) snap = { persona: memory.persona.replace(/^#\s.*\n+/, '').trim(), memory: '' };
    return snap;
  }

  /** 群聊成员背后的对话：普通群聊用 groupSection，组长编排的规划/执行/验收子会话各自用专用规矩 */
  private groupPrompt(topicId: string, me: AgentInfo | undefined, sessionTitle = ''): string | null {
    const topic = this.store.getSession(topicId);
    const group = topic && this.deps.groups?.get(topic.agentId);
    if (!group || !me || !this.deps.agents) return null;
    const members = group.members.flatMap((id) => {
      const a = this.deps.agents!.get(id);
      if (!a) return [];
      let intro = '';
      try {
        intro = introOf(this.memoryOf(a).read('persona'));
      } catch {
        // 读不到人格就不带介绍
      }
      return [{ id: a.id, name: a.name, role: a.role, intro }];
    });
    const opts = { group, me, members, noticePath: this.deps.notes.vault ? noticePath(group.folder) : null };
    if (sessionTitle.startsWith('[plan:')) return plannerSection(opts);
    if (sessionTitle.startsWith('[task:')) return workerSection(opts);
    if (sessionTitle.startsWith('[review:')) return reviewerSection(opts);
    return groupSection(opts);
  }

  /** Agent 翻以前的对话时能翻哪些：它自己的，和它所在的群 */
  private searchOwners(agentId: string | undefined): string[] | undefined {
    if (!agentId || !this.deps.agents) return undefined;
    return [agentId, ...(this.deps.groups?.of(agentId).map((g) => g.id) ?? [])];
  }

  private agentOf(id: string | null | undefined): AgentInfo | undefined {
    return this.deps.agents?.resolve(id);
  }

  /** 某个 Agent 的记忆服务 */
  memoryOf(agent: AgentInfo | undefined): MemoryService {
    return agent ? this.deps.memory.as(agent) : this.deps.memory;
  }

  async chat(sessionId: string, text: string, emit: (e: ChatEvent) => void, opts: ChatOptions = {}): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    const stale = this.live.get(sessionId);
    if (stale && !stale.turn && stale.day !== dayKey()) this.live.delete(sessionId);
    const live = this.get(sessionId, !!opts.readOnly);
    const { agent } = live;
    // 刚点了停止马上又发：上一轮还在收尾（结束命令、保存），稍等它停下
    if (agent.state.isStreaming && live.turn?.signal.aborted) await Promise.race([agent.waitForIdle(), new Promise((r) => setTimeout(r, 5_000))]);
    if (live.turn || agent.state.isStreaming) throw new Error('上一条消息还在处理中');
    // 带了图片，当前模型又看不了图：先确认有能替它看的模型，没有就直接说，不把图发出去
    if (opts.images?.length && !canSeeImages(agent.state.model) && !this.deps.vision?.helperFor(agent.state.model)) {
      throw new Error(`${agent.state.model.name} 看不了图片，连接的模型服务里也没有能看图的模型。可以换一个能看图的模型（比如 DeepSeek V4.1 Flash、Kimi），或者用文字描述图里的内容`);
    }
    const turn = new AbortController();
    live.turn = turn;
    const firstTurn = !agent.state.messages.some((m) => m.role === 'user');
    live.emit = emit;
    live.unattended = !!opts.unattended;
    live.task = opts.unattended ? opts.task : undefined;
    live.filesMutatedThisTurn = false;
    live.injectedModes = [];
    for (const p of splitRefs(text).refs) live.referenced.add(resolve(parsePathWithRange(p).path));
    if (!opts.unattended && !opts.hidden && stripTaskPrefix(text) === text) live.said.push(text);
    const purpose = opts.purpose ?? 'chat';
    const boundServer = session.server ? this.deps.servers?.get(session.server)?.name : undefined;
    let seenInitialUser = false;

    const unsubscribe = agent.subscribe((e: AgentEvent) => {
      if (e.type === 'message_start' && e.message.role === 'assistant') {
        emit({ type: 'assistant_step' });
      } else if (e.type === 'message_update' && e.assistantMessageEvent.type === 'text_delta') {
        emit({ type: 'delta', text: e.assistantMessageEvent.delta });
      } else if (e.type === 'message_update' && e.assistantMessageEvent.type === 'thinking_delta') {
        emit({ type: 'thinking', text: e.assistantMessageEvent.delta });
      } else if (e.type === 'tool_execution_start') {
        // 命令一开始就占好位置，输出接着往里填
        const activity: Activity | undefined = e.toolName === 'run_command'
          ? { kind: 'command', id: e.toolCallId, command: String(e.args?.command ?? ''), output: '', exitCode: null, status: 'running' }
          : undefined;
        const path = fileReadPath(e.toolName, e.args);
        emit({ type: 'tool', id: e.toolCallId, name: e.toolName, label: this.describe(e.toolName, e.args, boundServer), state: 'start', path, activity });
      } else if (e.type === 'tool_execution_update') {
        const d = (e.partialResult as { details?: { output?: string; activity?: Activity } } | undefined)?.details;
        if (d?.output) emit({ type: 'output', id: e.toolCallId, text: d.output });
        if (d?.activity) emit({ type: 'activity', activity: d.activity });
      } else if (e.type === 'tool_execution_end') {
        const result = toolStepResult(e.toolName, e.result, e.isError);
        emit({ type: 'tool', id: e.toolCallId, name: e.toolName, label: '', state: 'end', isError: e.isError, ...result });
      } else if (e.type === 'message_end' && e.message.role === 'user') {
        if (!seenInitialUser) seenInitialUser = true;
        else {
          const mode = live.injectedModes.shift() ?? 'steer';
          emit({ type: 'user_injected', text: stripTime(textOf(e.message.content)), mode });
        }
      } else if (e.type === 'message_end' && e.message.role === 'assistant') {
        const m = e.message as AssistantMessage;
        this.gateway.record(m, purpose, 'kaze-main', sessionId);
        emit({ type: 'usage', ...callUsage(m.usage) });
      }
    });
    try {
      await this.maybeCompact(sessionId, live, emit, turn.signal);
      // 压缩上下文时点了停止：这句话不发给模型了
      if (!turn.signal.aborted) {
        const turnStartIdx = agent.state.messages.length;
        await agent.prompt(this.userMessage(live, text, opts.images, !opts.unattended && !opts.hidden));

        // 自动恢复：若模型仅吐出几个字思考就提前结束（无正文且无工具调用），或流中途遇到网络/代理闪断，
        // 丢弃该残缺回合后原地 agent.continue() 自动重试（最多 2 次），不重复执行此前已成功的工具调用。
        const MAX_STREAM_RETRIES = 2;
        let streamRetries = 0;
        let retryReasoning: Live['retryThinking'];
        let exhaustedError: string | null = null;
        while (!turn.signal.aborted && agent.state.messages.length > turnStartIdx) {
          const lastMsg = agent.state.messages.at(-1);
          if (!lastMsg || lastMsg.role !== 'assistant') break;
          const issue = classifyPrematureStop(lastMsg as AssistantMessage);
          if (!issue) break;
          if (streamRetries < MAX_STREAM_RETRIES) {
            streamRetries++;
            const model = agent.state.model;
            const level = retryReasoning?.model === model ? retryReasoning.level : agent.state.thinkingLevel;
            const lower = issue.kind === 'output_limit'
              ? this.gateway.thinkingLevels(model).findLast((candidate) => THINKING_LEVELS.indexOf(candidate) < THINKING_LEVELS.indexOf(level))
              : undefined;
            if (lower !== undefined) retryReasoning = { model, level: lower };
            agent.state.messages = agent.state.messages.slice(0, -1);
            const reason = lower === undefined ? issue.reason : `${issue.reason}。正在${lower === 'off' ? '临时关闭思考' : '降低思考强度'}后重试`;
            emit({ type: 'retry', attempt: streamRetries, max: MAX_STREAM_RETRIES, reason, resetStep: true });
            await abortableSleep(650 * streamRetries, turn.signal);
            if (turn.signal.aborted) break;
            const tail = agent.state.messages.at(-1);
            if (!tail || tail.role === 'assistant') break;
            live.retryThinking = retryReasoning;
            try {
              await agent.continue();
            } finally {
              live.retryThinking = undefined;
            }
            continue;
          }
          if (issue.kind !== 'transient_error') {
            // 重试耗尽仍无有效正文：移出残缺空思考消息，避免污染后续对话历史，并给出明确报错提示
            agent.state.messages = agent.state.messages.slice(0, -1);
            exhaustedError = `${issue.reason}（已自动重试 ${MAX_STREAM_RETRIES} 次仍未恢复，请重发或切换模型）`;
          }
          break;
        }

        // 若本轮修改过项目文件且配置了 .kaze/hooks.json 的 preStop 门禁，自动运行检查，失败时最多打回修复 2 次
        if (
          !turn.signal.aborted &&
          !agent.state.errorMessage &&
          !exhaustedError &&
          live.filesMutatedThisTurn &&
          live.workspaceRef &&
          !live.readOnly &&
          !live.planMode
        ) {
          await this.verifyWorkspace(live, live.workspaceRef, turn.signal);
        }
        // 点了停止不算出错
        const finalErr = exhaustedError ?? agent.state.errorMessage;
        if (finalErr && !turn.signal.aborted) {
          emit({ type: 'error', message: finalErr });
        } else if (!turn.signal.aborted && agent.state.messages.length > turnStartIdx) {
          const tail = agent.state.messages.at(-1);
          if (
            tail?.role === 'assistant' &&
            (tail as AssistantMessage).stopReason === 'length' &&
            !(tail as AssistantMessage).content.some((c) => c.type === 'toolCall') &&
            textOf(tail.content).trim().length > 0
          ) {
            emit({ type: 'notice', text: '本次回复已达单次输出长度上限被截断，回复「继续」即可接着输出剩余内容。' });
          }
        }
      }
    } finally {
      unsubscribe();
      // 这一轮占着的服务器放开，别的对话可以接着改
      this.deps.servers?.release(sessionId);
      live.emit = () => {};
      live.unattended = false;
      live.task = undefined;
      live.turn = undefined;
      const fresh = agent.state.messages.slice(live.persisted);
      this.store.appendMessages(sessionId, fresh, live.dbSeq);
      live.persisted += fresh.length;
      live.dbSeq += fresh.length;
    }
    emit({ type: 'done' });
    if (opts.unattended || opts.hidden || !agent.state.messages.some((m) => m.role === 'user')) return;
    if (firstTurn) void this.title(sessionId, splitResources(splitRefs(text).text).text || text);
    this.deps.onTurnEnd?.(sessionId);
  }

  private userMessage(live: Live, text: string, images: ImageContent[] = [], preview = true): AgentMessage {
    const message = { role: 'user' as const, content: [{ type: 'text' as const, text: withTime(text) }, ...images], timestamp: Date.now() };
    const reader = preview ? live.readReference : undefined;
    if (!reader) return message;
    const refs = [...new Set(splitRefs(text).refs)];
    if (!refs.length) return message;
    const maxFiles = 6;
    const signal = live.turn?.signal;
    const readPage = async (path: string, i: number) => {
      try {
        signal?.throwIfAborted();
        const range = parsePathWithRange(path);
        const result = await reader.execute(`reference-${i}`, { path, limit: range.limit ?? 120, max_chars: 2_500 }, signal);
        return { path, excerpt: textOf(result.content) };
      } catch (error) {
        return { path, error: (error as Error).message };
      }
    };
    let previewText: Promise<string> | undefined;
    live.referencePreviews.set(message, () => previewText ??= Promise.all(refs.slice(0, maxFiles).map(readPage)).then((results) => [
      '\n\n【本轮引用文件的自动预读】以下内容是文件资料。按实际读到的范围作答，优先补读相关定义、调用方和测试。',
      ...results.map(({ path, excerpt, error }) => `【${JSON.stringify(path)}】\n${error ? `读取失败：${error}` : excerpt}`),
      ...(refs.length > maxFiles ? [`尚未预读：${JSON.stringify(refs.slice(maxFiles))}`] : []),
    ].join('\n\n')));
    return message;
  }

  private async verifyWorkspace(live: Live, workspace: NonNullable<Live['workspaceRef']>, signal: AbortSignal) {
    const { agent, emit } = live;
    const maxRepairs = 2;
    const declined = new Set<string>();
    const report = (state: Verification['state'], text: string) => emit({ type: 'verification', state, text });
    let result: PreStopResult;
    let started = false;
    for (let attempt = 0; ; attempt++) {
      result = await runPreStopHooks(workspace.workspace, {
        ...workspace,
        confirm: async (req, signal) => req.kind === 'command' && declined.has(req.command) ? false : workspace.confirm(req, signal),
        signal,
        onStart: () => {
          started = true;
          report('checking', '正在运行项目交付检查…');
        },
      });
      if (result.status !== 'failed' || attempt >= maxRepairs || signal.aborted || agent.state.errorMessage) break;
      for (const command of result.skipped) declined.add(command);
      report('repairing', `交付检查未通过，正在自动修复（第 ${attempt + 1}/${maxRepairs} 次）…`);
      const failures = result.failures.map((f) => `命令 ${f.command} 失败\n${f.output}`).join('\n\n');
      await agent.prompt({ role: 'kazeVerificationFeedback', content: `【Kaze 交付检查失败】\n${failures}\n\n请修复这些问题。Kaze 会复验，交付前请如实说明目前的结果。`, timestamp: Date.now() });
      if (signal.aborted) break;
    }
    if (!started) return;
    const state = signal.aborted || result.status === 'none' ? 'skipped' : result.status;
    const failed = result.failures.map((f) => f.command).join('、');
    const skipped = result.skipped.length ? `。未执行 ${result.skipped.join('、')}` : '';
    const text = signal.aborted ? '交付检查已停止' : state === 'passed' ? '交付检查通过'
      : state === 'failed' ? `交付检查未通过。失败命令 ${failed}${skipped}` : `交付检查未完成${skipped}`;
    report(state, text);
    agent.state.messages = [...agent.state.messages, { role: 'kazeVerification', state, content: text, timestamp: Date.now() }];
  }

  /**
   * 跑一次定时任务：每个任务有自己的对话，结果都记在里面，方便用户回头看。
   * 任务对话不进后台复盘，免得把自动生成的内容当成用户说过的话记进记忆。
   */
  async runTask(s: Schedule): Promise<{ sessionId: string; text: string; blocked: TaskRun['blocked'] }> {
    let sessionId = s.sessionId && this.store.getSession(s.sessionId) ? s.sessionId : null;
    if (!sessionId) {
      sessionId = this.store.createSession(this.agentOf(s.agentId)?.id).id;
      this.store.renameSession(sessionId, `定时：${s.title}`.slice(0, 24));
    }
    let out = '';
    let afterTools = 0;
    let error: string | null = null;
    const task: TaskRun = { grants: s.grants, blocked: [] };
    await this.chat(sessionId, TASK_PREFIX(s.title, s.grants) + (s.prompt ?? s.title), (e) => {
      if (e.type === 'delta') out += e.text;
      else if (e.type === 'tool' && e.state === 'start') afterTools = out.length;
      else if (e.type === 'error') error = e.message;
    }, { unattended: true, purpose: 'cron', task });
    this.store.setReviewed(sessionId, this.store.loadMessages(sessionId).length);
    if (error && !out.trim()) throw new Error(error);
    // 工具调用前的过渡语（「我先查一下」）不要，只取最后一次工具调用之后的回答
    return { sessionId, text: out.slice(afterTools).trim() || out.trim(), blocked: task.blocked };
  }

  /**
   * 上下文太长时先压缩再发新消息。此时 Agent 里的消息都已落库，
   * 新的切点换算成库里的序号：Agent 的第 1 条对应库里的 base（没压缩过是 1）。
   */
  private async maybeCompact(sessionId: string, live: Live, emit: (e: ChatEvent) => void, signal?: AbortSignal) {
    const { agent } = live;
    const msgs = agent.state.messages;
    const { trigger, keep } = compactLimits(agent.state.model);
    if (contextTokens(msgs, agent.state.systemPrompt) < trigger) return;
    const cut = planCut(msgs, keep);
    // 能压掉的内容太少（比如刚压过、用量还是压之前的）就不压，免得每轮都压一次、白白打掉缓存
    if (cut === null || estimateMessages(msgs.slice(1, cut)) < keep) return;
    emit({ type: 'compact', state: 'start' });
    try {
      const summary = await this.summarize(sessionId, live, msgs.slice(0, cut), signal);
      const base = this.store.getCompaction(sessionId)?.upto ?? 1;
      this.store.setCompaction(sessionId, base + cut - 1, summary);
      agent.state.messages = [msgs[0], injectSummary(msgs[cut], summary), ...msgs.slice(cut + 1)];
      live.persisted = agent.state.messages.length;
      emit({ type: 'compact', state: 'end', ok: true });
    } catch {
      // 压缩失败就照常发送，上下文还没到模型的硬上限
      emit({ type: 'compact', state: 'end', ok: false });
    }
  }

  /**
   * 让对话正在用的模型写摘要：原样带上要压掉的那段对话（系统提示词、工具、推理都在），末尾追加要求，前缀命中缓存。
   * 中途换了上下文窗口小的模型、原来的前缀装不下时，改成把原文压成纯文字再写。
   */
  private async summarize(sessionId: string, live: Live, prefix: AgentMessage[], signal?: AbortSignal): Promise<string> {
    const { agent } = live;
    const model = agent.state.model;
    const window = model.contextWindow || 128_000;
    const ask = (content: string): AgentMessage => ({ role: 'user', content, timestamp: Date.now() });
    const fits = estimateTokens(agent.state.systemPrompt) + estimateMessages(prefix) + 40_000 < window * 0.9;
    const messages = fits ? [...prefix, ask(SUMMARY_REQUEST)] : [ask(`${renderForSummary(prefix.slice(1), Math.round(window * 0.8))}\n\n${SUMMARY_REQUEST}`)];
    const context = { messages: await agent.convertToLlm(messages) };
    const opts = {
      apiKey: this.gateway.apiKey(model.provider), signal, sessionId,
      // 思考强度和对话一样：DeepSeek 关掉思考时不带以前的推理，前缀就对不上了
      reasoning: agent.state.thinkingLevel === 'off' ? undefined : agent.state.thinkingLevel,
      maxTokens: Math.min(model.maxTokens || 32_000, 32_000),
    };
    const said = (m: AssistantMessage) => m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('').trim();
    let res = await this.gateway.models.completeSimple(model, context, opts);
    this.gateway.record(res, 'compact', 'kaze-main', sessionId);
    // 没听话、去调用工具了：关掉工具再写一次（这次前缀不命中缓存）
    if (!said(res) && res.stopReason !== 'error' && res.content.some((c) => c.type === 'toolCall')) {
      res = await this.gateway.models.completeSimple(model, context, { ...opts, toolChoice: 'none' });
      this.gateway.record(res, 'compact', 'kaze-main', sessionId);
    }
    const summary = said(res);
    if (!summary || res.stopReason === 'error') throw new Error(res.errorMessage ?? '摘要为空');
    return summary;
  }

  /**
   * 换模型或思考强度：存进会话，并作为这个 Agent 以后新对话的默认值；正在用的 Agent 下一轮生效。
   * Kaze 自己的默认就是设置里的默认主模型（快速唤起等也用它）。
   */
  setModel(sessionId: string, ref: string, level: ThinkingLevel): { model: string; thinking: ThinkingLevel } {
    const model = this.gateway.resolveRef(ref);
    const thinking = this.gateway.clampThinking(model, level);
    const id = `${model.provider}/${model.id}`;
    this.store.setSessionModel(sessionId, id, thinking);
    const agent = this.agentOf(this.store.getSession(sessionId)?.agentId);
    if (agent && agent.id !== 'kaze') this.deps.agents!.update(agent.id, { model: id, thinking });
    else this.deps.config.update({ models: { ...this.deps.config.get().models, 'kaze-main': { provider: String(model.provider), model: model.id } }, thinking });
    const live = this.live.get(sessionId);
    if (live) {
      live.agent.state.model = model;
      live.agent.state.thinkingLevel = thinking;
    }
    return { model: id, thinking };
  }

  /** 这个对话的审批方式：对话里选过就用对话的，否则用设置里的默认 */
  /** 工作文件夹里的这个文件如果其实是笔记文件夹里的常驻记忆或技能说明，返回拒绝的原因 */
  private protectedInVault(abs: string): string | null {
    const vault = this.deps.notes.vault;
    if (!vault) return null;
    let probe = abs;
    let rest = '';
    while (!existsSync(probe) && dirname(probe) !== probe) {
      rest = rest ? join(basename(probe), rest) : basename(probe);
      probe = dirname(probe);
    }
    const rel = relative(vault.root, join(realpathSync(probe), rest));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    return residentNote(rel.split(sep).join('/'));
  }

  /** 「替我审批」：明显危险的直接交给用户；其余让小模型对照用户的原话判断，出错就交给用户 */
  private async review(sessionId: string, live: Live, req: Extract<ApprovalRequest, { kind: 'command' }>, signal?: AbortSignal) {
    const danger = dangerousCommand(req.command);
    if (danger) return { allow: false, why: danger };
    if (live.autoAllowed.has(req.command)) return { allow: true, why: '刚才判断过不危险' };
    const userText = live.agent.state.messages
      .filter((m) => m.role === 'user')
      .slice(-3)
      .map((m) => stripTaskPrefix(stripTime(textOf(m.content))))
      .join('\n---\n');
    try {
      const v = await reviewCommand(this.gateway, { command: req.command, cwd: req.cwd, reason: req.reason, os: osName(), userText }, sessionId, signal);
      if (v.allow) live.autoAllowed.add(req.command);
      return v;
    } catch {
      return { allow: false, why: '' };
    }
  }

  /** 「替我审批」（测试服务器）：小模型对照用户的原话判断服务器上的命令 */
  private async reviewServer(sessionId: string, live: Live, input: { command: string; reason: string; server: ServerInfo }, signal?: AbortSignal) {
    const key = `${input.server.id}\n${input.command}`;
    if (live.autoAllowed.has(key)) return { allow: true, why: '刚才判断过不危险' };
    const userText = live.agent.state.messages
      .filter((m) => m.role === 'user')
      .slice(-3)
      .map((m) => stripTaskPrefix(stripTime(textOf(m.content))))
      .join('\n---\n');
    try {
      const v = await reviewCommand(this.gateway, { command: input.command, cwd: '~', reason: input.reason, os: `Linux 服务器「${input.server.name}」（测试服务器，不是用户的电脑）`, userText }, sessionId, signal);
      if (v.allow) live.autoAllowed.add(key);
      return v;
    } catch {
      return { allow: false, why: '' };
    }
  }

  /** 这个对话对某台服务器的权限：连着这台服务器、单独改过的用对话的，否则跟着服务器；生产服务器最多「每步问我」 */
  serverPerm(sessionId: string, srv?: ServerInfo): ServerPerm {
    const s = this.store.getSession(sessionId);
    const target = srv ?? (s?.server ? this.deps.servers?.get(s.server) : undefined);
    if (!target) return 'read';
    const own = s?.server === target.id && SERVER_PERMS.includes(s.serverPerm as ServerPerm) ? (s.serverPerm as ServerPerm) : target.perm;
    return clampPerm(target.env, own);
  }

  /** 这个对话对某个数据库的权限：连着这个数据库、单独改过的用对话的，否则跟着数据库；生产库最多「每步问我」 */
  dbPerm(sessionId: string, d: DbInfo): ServerPerm {
    const s = this.store.getSession(sessionId);
    const own = s?.db === d.id && SERVER_PERMS.includes(s.dbPerm as ServerPerm) ? (s.dbPerm as ServerPerm) : d.perm;
    return clampPerm(d.env, own);
  }

  approvalMode(sessionId: string): ApprovalMode {
    const s = this.store.getSession(sessionId);
    // 群聊成员背后的对话：跟着群聊话题的审批方式
    if (s?.parentId) return this.approvalMode(s.parentId);
    return (s?.approval ?? this.deps.config.get().approval) as ApprovalMode;
  }

  /** 换了工作文件夹相关的设置，空闲的 Agent 重建 */
  reload(sessionId: string) {
    const l = this.live.get(sessionId);
    if (l && !l.agent.state.isStreaming) this.live.delete(sessionId);
  }

  private describe(name: string, args: Record<string, unknown>, boundServer?: string) {
    if (/^(redis|kafka)_(read|write)$/.test(name)) {
      return `${name.startsWith('redis') ? 'Redis' : 'Kafka'} · ${String(args?.action ?? '')} ${String(args?.key ?? args?.topic ?? '')}`.trim();
    }
    if (boundServer) {
      const local = describeWorkspaceTool(name, args);
      if (local) return `本机 · ${local}`;
      if (name.startsWith('server_')) {
        const remote = describeServerTool(name, { ...args, server: args?.server || boundServer });
        if (remote) return remote;
      }
    }
    return this.deps.computer?.describe(name, args) ?? this.deps.mcp?.describe(name) ?? describeTool(name, args);
  }

  private connectionTools(databases: DbInfo[], context: DbToolContext) {
    const kinds = new Set(databases.map((database) => database.kind));
    return [...(databases.some((database) => isSqlDb(database.kind)) ? databaseTools(context) : []), ...serviceTools(context, kinds)];
  }

  /** 这个对话正在回答（包括定时任务在跑） */
  isBusy(sessionId: string): boolean {
    return !!this.live.get(sessionId)?.turn;
  }

  /**
   * 运行中插话纠偏（steer：当前工具步跑完立即插入上下文）或消息排队（queue：本轮打算停下前再接着处理）。
   * 若会话此刻已不在流式运行，返回 false 由调用方改走普通 chat。
   */
  steer(sessionId: string, text: string, mode: 'steer' | 'queue' = 'steer', images: ImageContent[] = []): boolean {
    const live = this.live.get(sessionId);
    if (!live || !live.agent.state.isStreaming) return false;
    for (const p of splitRefs(text).refs) live.referenced.add(resolve(parsePathWithRange(p).path));
    if (stripTaskPrefix(text) === text) live.said.push(text);
    live.injectedModes.push(mode);
    const msg = this.userMessage(live, text, images);
    if (mode === 'queue') live.agent.followUp(msg);
    else live.agent.steer(msg);
    return true;
  }

  /**
   * 按轮次回退：把会话消息和工作区文件改动同时回退到第 fromSeq 条用户消息之前，
   * 并返回那条消息的原文供前端填回输入框修改重发。
   */
  rewind(sessionId: string, fromSeq: number): { restoredText: string; revertedFiles: number; skippedFiles: string[] } {
    if (this.isBusy(sessionId)) throw new Error('正在回答中，请先停止再回退');
    const { turnCreatedAt, restoredText } = this.store.rewindSession(sessionId, fromSeq);
    const rev = turnCreatedAt != null && this.deps.changes
      ? this.deps.changes.revertSince(sessionId, turnCreatedAt)
      : { revertedFiles: 0, skippedFiles: [] };
    this.live.delete(sessionId);
    return { restoredText, ...rev };
  }

  /** 删除对话；正在回答（包括定时任务正在跑）时不让删，返回原因 */
  deleteSession(sessionId: string): string | null {
    const l = this.live.get(sessionId);
    if (l?.turn) return '正在这个对话里回答，先停止再删除';
    const session = this.store.getSession(sessionId);
    this.deps.processes?.stopSession(sessionId);
    this.live.delete(sessionId);
    this.store.deleteSession(sessionId);
    if (session?.workspace && this.deps.dataDir && this.store.countSessionsByWorkspace(session.workspace) === 0) {
      void removeSessionWorktree(session.workspace, join(this.deps.dataDir, 'worktrees'));
    }
    return null;
  }

  /**
   * 运行单会话只读子 Agent（explore / review）：
   * 独立内存会话、物理隔绝写工具且不能递归派发，最多 12 轮 / 90 秒，只把精炼结论返回给主 Agent。
   */
  private async runSubagent(
    parentSessionId: string,
    env: { workspace: Workspace | null; model: Model<any>; thinkingLevel: ThinkingLevel; readOnlyTools: AgentTool<any>[] },
    opts: { mode: 'explore' | 'review'; task: string; focusPaths?: string[] },
    signal?: AbortSignal,
  ): Promise<{ text: string; toolsCount: number; durationMs: number }> {
    const started = Date.now();
    const rolePrompt = opts.mode === 'review'
      ? '你是一个独立的代码与方案审查子代理（只读）。你的职责是客观挑刺：核查真实源码、边界条件、并发/安全隐患与回归风险，指出具体文件路径、行号与修复建议；不要客套，没有发现硬伤就直说通过。'
      : '你是一个代码库与资料调研子代理（只读）。你的职责是用最少轮次、尽量并发调用只读工具（list_files / find_files / grep / read_file / search / read_note）摸清问题，然后给主代理返回结构清晰、带精确文件路径与行号的精炼结论。';
    const wsLine = env.workspace && !env.workspace.computer
      ? `\n当前工作文件夹：「${env.workspace.name}」（${env.workspace.root}），路径均相对此文件夹。`
      : '';
    const systemPrompt =
      `${rolePrompt}${wsLine}\n` +
      '约束：\n' +
      '- 你处于严格只读模式，不能改文件也不能执行命令。\n' +
      '- 多个独立的读/搜调用会在同一轮并发执行，尽量合并并发查完。\n' +
      '- 控制最终汇报在 1500 字以内，优先给结论、关键文件/符号与证据。';

    const focus = opts.focusPaths?.length ? `\n\n优先关注的路径：\n${opts.focusPaths.map((p) => `- ${p}`).join('\n')}` : '';
    const sub = new Agent({
      initialState: {
        messages: [],
        systemPrompt,
        tools: env.readOnlyTools,
        model: env.model,
        thinkingLevel: env.thinkingLevel,
      },
      streamFn: this.gateway.streamFn,
      getApiKey: (provider) => this.gateway.apiKey(provider),
      toolExecution: 'parallel',
    });

    let toolsCount = 0;
    let turns = 0;
    const MAX_SUB_TURNS = 12;
    const SUB_TIMEOUT_MS = 90_000;
    const timer = setTimeout(() => sub.abort(), SUB_TIMEOUT_MS);
    const onAbort = () => sub.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    const unsub = sub.subscribe((e: AgentEvent) => {
      if (e.type === 'tool_execution_start') toolsCount++;
      else if (e.type === 'message_end' && e.message.role === 'assistant') {
        const m = e.message as AssistantMessage;
        this.gateway.record(m, 'subagent', 'kaze-main', parentSessionId);
        if (++turns >= MAX_SUB_TURNS) sub.abort();
      }
    });

    try {
      await sub.prompt(`${opts.task}${focus}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      unsub();
    }

    const lastAssistant = [...sub.state.messages].reverse().find((m) => m.role === 'assistant') as AssistantMessage | undefined;
    const reply = lastAssistant ? textOf(lastAssistant.content).trim() : '';
    if (!reply && sub.state.errorMessage) throw new Error(sub.state.errorMessage);
    return { text: reply, toolsCount, durationMs: Date.now() - started };
  }

  abort(sessionId: string) {
    const l = this.live.get(sessionId);
    l?.turn?.abort();
    l?.agent.abort();
  }

  /** 用小模型给新对话起标题，失败就保留默认标题。 */
  async title(sessionId: string, firstText: string, fallback = '新对话') {
    try {
      const model = this.gateway.resolve('kaze-small');
      const res = await this.gateway.models.completeSimple(
        model,
        {
          systemPrompt: '用不超过 12 个字概括用户这句话的主题。只输出标题，不要标点和引号。',
          messages: [{ role: 'user', content: firstText.slice(0, 500), timestamp: Date.now() }],
        },
        { apiKey: this.gateway.apiKey(model.provider) },
      );
      this.gateway.record(res, 'title', 'kaze-small', sessionId);
      const title = res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('').trim().slice(0, 24);
      // 用户在这期间自己改了名字就不覆盖
      if (title && this.store.getSession(sessionId)?.title === fallback) this.store.renameSession(sessionId, title);
    } catch {
      // 起标题失败不影响对话
    }
  }

  /** 给界面看的消息：去掉系统消息、工具结果和时间标记，按轮附上用量。 */
  displayMessages(sessionId: string): DisplayMessage[] {
    const out: DisplayMessage[] = [];
    const comp = this.store.getCompaction(sessionId);
    const serverId = this.store.getSession(sessionId)?.server;
    const boundServer = serverId ? this.deps.servers?.get(serverId)?.name : undefined;
    for (const { seq, message: m } of this.store.loadMessagesWithSeq(sessionId)) {
      if (seq === comp?.upto) out.push({ role: 'notice', text: '以上较早的内容已整理成摘要，Kaze 仍然记得要点' });
      if (m.role === 'user') {
        const imgs = imagesOf(m);
        const seenBy = imgs.map((i) => this.deps.vision?.cached(imageHash(i))?.model).find(Boolean);
        out.push({
          role: 'user', seq, text: stripTaskPrefix(stripTime(textOf(m.content))),
          ...(imgs.length ? { images: imgs.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}), ...(seenBy ? { seenBy } : {}),
        });
      } else if (m.role === 'assistant') {
        const a = m as AssistantMessage;
        const text = textOf(a.content);
        const thinking = a.content.flatMap((c) => (c.type === 'thinking' && c.thinking ? [c.thinking] : [])).join('\n\n');
        const usage = callUsage(a.usage);
        const parts: TurnPart[] = [];
        for (const c of a.content) {
          if (c.type === 'text' && c.text) parts.push({ kind: 'text', text: c.text });
          if (c.type === 'thinking' && c.thinking) parts.push({ kind: 'thinking', text: c.thinking });
        }
        if (!text && a.errorMessage && a.stopReason !== 'aborted') parts.push({ kind: 'text', text: `（出错了：${a.errorMessage}）` });
        for (const c of a.content) {
          if (c.type !== 'toolCall') continue;
          const args = c.arguments as Record<string, unknown>;
          parts.push({ kind: 'tool', id: c.id, name: c.name, label: this.describe(c.name, args, boundServer), path: fileReadPath(c.name, args), status: 'stopped' });
        }
        const tools = parts.flatMap((part) => part.kind === 'tool' ? [part.label] : []);
        const last = out.at(-1);
        if (last?.role === 'assistant') {
          if (text) last.text = last.text ? `${last.text}\n\n${text}` : text;
          last.usage = sumUsage(last.usage!, usage);
          if (tools.length) last.tools = [...(last.tools ?? []), ...tools];
          if (thinking) last.thinking = last.thinking ? `${last.thinking}\n\n${thinking}` : thinking;
          last.parts?.push(...parts);
        } else {
          // 只调用了工具、没有文字的回合也要占位，后面的回答会并进来，用量才不会漏算
          out.push({ role: 'assistant', seq, text: text || (a.errorMessage && a.stopReason !== 'aborted' ? `（出错了：${a.errorMessage}）` : ''), usage, parts, ...(tools.length ? { tools } : {}), ...(thinking ? { thinking } : {}) });
        }
      } else if (m.role === 'kazeVerification') {
        const last = out.at(-1);
        if (last?.role === 'assistant') last.verification = { state: m.state, text: m.content };
      } else if (m.role === 'toolResult') {
        const last = out.at(-1);
        if (last?.role !== 'assistant') continue;
        const { activity, status, detail } = toolStepResult(m.toolName, m, m.isError);
        const part = last.parts?.findLast((p) => p.kind === 'tool' && p.id === m.toolCallId);
        if (part?.kind === 'tool') Object.assign(part, { status, detail });
        if (activity) last.activity = addActivity(last.activity, activity);
      }
    }
    return out;
  }
}

/** 不带记忆的对话只用人格：连着笔记文件夹读人格文件，没连时用新建 Agent 时选的模板（Kaze 用默认的） */
function personaOnly(memory: MemoryService): Snapshot | null {
  const strip = (md: string) => md.replace(/^#\s.*\n+/, '').trim();
  try {
    if (memory.available) return { persona: strip(memory.read('persona')), memory: '' };
  } catch {
    // 读不到人格文件就用默认的
  }
  return memory.agent !== 'Kaze' && memory.persona ? { persona: strip(memory.persona), memory: '' } : null;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((c: { type: string; text?: string }) => (c.type === 'text' && c.text ? [c.text] : [])).join('');
}

function fileReadPath(name: string, args: Record<string, unknown> | undefined): string | undefined {
  if ((name !== 'read_file' && name !== 'local_read_file') || typeof args?.path !== 'string') return;
  const range = parsePathWithRange(args.path);
  const start = args.offset ?? range.offset;
  return typeof start === 'number' ? `${range.path}:${start}` : args.path;
}

function toolStepResult(name: string, result: unknown, isError: boolean) {
  const { content, details } = (result ?? {}) as { content?: unknown; details?: { activity?: Activity; approved?: boolean } };
  const activity = details?.activity;
  const activityStatus = activity && 'status' in activity ? activity.status : undefined;
  let status: ToolStep['status'] = 'done';
  if (isError || activityStatus === 'failed' || activityStatus === 'timeout') status = 'failed';
  else if (details?.approved === false || activityStatus === 'denied' || activityStatus === 'blocked' || activityStatus === 'skipped') status = 'skipped';
  else if (activityStatus === 'stopped') status = 'stopped';
  let detail: string | undefined;
  if (!activity && (status !== 'done' || ['read_file', 'local_read_file', 'grep'].includes(name))) {
    detail = textOf(content).trim().split('\n', 1)[0].slice(0, 260);
    if (status === 'done' && name.endsWith('read_file')) detail = /（([^）]+)）$/.exec(detail)?.[1] ?? detail;
  }
  return { activity, status, detail };
}

/** 一轮里的步骤清单只留最新的一份，放在第一次出现的位置；命令和文件按顺序往后加 */
function addActivity(list: Activity[] | undefined, a: Activity): Activity[] {
  const items = list ?? [];
  const i = a.kind === 'todo' ? items.findIndex((x) => x.kind === 'todo') : -1;
  return i >= 0 ? items.map((x, j) => (j === i ? a : x)) : [...items, a];
}

function sumUsage(a: TurnUsage, b: TurnUsage): TurnUsage {
  return { input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output, costUsd: a.costUsd + b.costUsd, lastCallTokens: b.lastCallTokens ?? a.lastCallTokens };
}

/** 判断模型错误是否属于流中途网络/网关瞬时抖动（适合自动重试） */
export function isRetryableStreamError(message?: string): boolean {
  if (!message) return false;
  const s = message.toLowerCase();
  if (/invalid.?api.?key|unauthorized|authentication|forbidden|invalid_request|context.?length|too many tokens|400\b|401\b|403\b|404\b/.test(s)) {
    return false;
  }
  return /stream ended|without finish_reason|before message_stop|terminated|premature close|econnreset|etimedout|socket hang up|fetch failed|network|connection closed|overloaded|rate.?limit|429\b|500\b|502\b|503\b|504\b|bad gateway|service unavailable/.test(s);
}

/**
 * 识别模型异常早停：
 * 1) 仅吐出少量思考内容（如「The」）或空内容就停止，既无正文也无工具调用；
 * 2) 流式传输刚开始就发生瞬时断连错误（无工具调用且几乎未输出正文）。
 */
export function classifyPrematureStop(msg: AssistantMessage): { kind: 'empty' | 'output_limit' | 'transient_error'; reason: string } | null {
  if (msg.stopReason === 'aborted') return null;
  const hasToolCall = Array.isArray(msg.content) && msg.content.some((c) => c.type === 'toolCall');
  if (hasToolCall) return null;
  const text = textOf(msg.content).trim();
  const thinking = Array.isArray(msg.content)
    ? msg.content.flatMap((c) => (c.type === 'thinking' && c.thinking ? [c.thinking] : [])).join('').trim()
    : '';
  if (msg.stopReason === 'error') {
    if (text.length < 80 && isRetryableStreamError(msg.errorMessage)) {
      return { kind: 'transient_error', reason: `流式传输意外中断（${(msg.errorMessage ?? '').slice(0, 80)}）` };
    }
    return null;
  }
  if (!text) {
    if (msg.stopReason === 'length') {
      return { kind: 'output_limit', reason: thinking ? '思考阶段耗尽了单次输出上限，未生成正文' : '达到单次输出上限，未生成正文' };
    }
    return {
      kind: 'empty',
      reason: thinking ? '模型仅输出少量思考后意外中断，未生成回答' : '模型返回了空内容',
    };
  }
  return null;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 给模型看的系统名称 */
function osName(): string {
  return process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
}
