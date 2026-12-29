import type { AgentTool } from '@earendil-works/pi-agent-core';
import { isSqlDb, type DbInfo } from '../databases/databases.ts';
import { classifySql } from '../databases/sql.ts';
import { classifyServerCommand } from '../ssh/policy.ts';
import type { ServerInfo } from '../ssh/servers.ts';
import { fileTools } from './edit-scope.ts';
import { gitDestinations } from './git-intent.ts';
import { dbTargets, target, type ResourceSource } from './resource-scope.ts';
import type { TurnContext } from './turn-context.ts';

/** 只读模式保留的查询/阅读工具（群聊组长规划、独立验收与单会话只读子 Agent 用，物理隔绝写文件和改状态操作） */
export const READ_ONLY_TOOLS = new Set([
  'git_status', 'list_resources', 'find_resource', 'search', 'read_note', 'list_notes', 'web_search', 'fetch_url', 'use_skill',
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

const workspaceReads = new Set(['list_files', 'find_files', 'grep', 'read_file']);
const remoteReadTools = new Set(['server_run', 'server_read_file', 'db_schema', 'db_query', 'redis_read', 'kafka_read']);

/** 只读要求生效后，工具声明、工具搜索和执行检查共用同一份服务器工具范围。 */
export function serverToolAllowed(turn: TurnContext, name: string) {
  return !name.startsWith('server_') || !turn.serverReadOnly || remoteReadTools.has(name);
}

/** 确定性工具边界：仅按会话模式与用户显式限制收窄，绝不因自然语言猜测剥夺正常会话工具。 */
export function available(turn: TurnContext, name: string): boolean {
  if (turn.denied || turn.guard.stop || turn.noExecute) return false;
  if (turn.formatPath) return ['read_file', 'edit_file', 'write_file', 'ask_user'].includes(name);
  if (turn.attachmentOnly) return turn.officeTools.includes(name) || name === 'ask_user';
  if (turn.edits && !fileTools.has(name)) return false;
  if ((name === 'run_command' || name === 'start_background') && turn.noShell) return false;
  if (turn.skipMemory && name === 'memory') return false;
  if (turn.schedule.probe && name === 'db_schema') return false;
  if (name.startsWith('computer_')) return turn.computer;
  if (name.startsWith('git_')) {
    if (turn.gitForbidden && (name === 'git_push' || name === 'git_publish')) return false;
    if (turn.gitPushed && (name === 'git_push' || name === 'git_publish')) return false;
    if (turn.gitHeadOnly && name !== 'git_status' && name !== 'git_push') return false;
    if (turn.standaloneGit && !turn.gitPush && name !== 'git_status' && name !== 'git_commit') return false;
    if (turn.standaloneGit && turn.gitPush && name === 'git_pull' && !/git pull|拉取|同步上游/i.test(turn.request)) return false;
  }
  if (turn.standaloneGit) {
    return name.startsWith('git_') || workspaceReads.has(name) || name === 'ask_user';
  }
  if (turn.gitPush && /^(pr_|ci_)/.test(name) && !/\b(?:PR|MR|CI)\b|合并请求|流水线/i.test(turn.request)) return false;
  return true;
}

export function turnTools(
  tools: AgentTool[],
  turn: TurnContext,
  project: boolean,
  computerReadOnly: ReadonlySet<string>,
): AgentTool[] {
  return tools.filter(({ name }) => {
    if (!available(turn, name)) return false;
    if (turn.standaloneGit && !project && name !== 'ask_user' && !workspaceReads.has(name)) return false;
    if (name.startsWith('server_')) return serverToolAllowed(turn, name);
    return !turn.readOnly || PLAN_MODE_TOOLS.has(name) || computerReadOnly.has(name) || name === 'db_query';
  });
}

export type UnscopedTarget =
  | { kind: 'server'; item: ServerInfo }
  | { kind: 'database'; item: DbInfo };

/**
 * 当模型尝试访问已保存但本轮未点名的服务器或数据库时，若用户未显式限定其他目标、未排除该目标且不是纯清单查询，
 * 返回该候选目标，由运行时弹出一次确认卡片，确认后即可在本轮继续访问，避免死锁或逼迫模型改用本机命令查凭据。
 */
const serverIntent = /服务器|主机|远程机器|测试机|生产机|\b(?:ssh|servers?|hosts?)\b/i;
const dbIntent = /数据库|数据表|表结构|查库|查表|公用表|公共表|哪些表|所有表|一些表|库里|mysql|postgres|postgresql|redis|kafka|\b(?:databases?|sql|tables?|schema)\b/i;

export function resolveUnscopedTarget(
  turn: TurnContext,
  name: string,
  input: unknown,
  source: ResourceSource,
): UnscopedTarget | undefined {
  if (!available(turn, name) || turn.scope.lookup || turn.scope.localCodeOnly) return undefined;
  const args = input as Record<string, string | undefined>;
  if (name.startsWith('server_')) {
    if (target(turn.scope.servers, args.server)) return undefined;
    if (turn.scope.explicitServerFilter || source.db || !serverIntent.test(turn.request)) return undefined;
    if (!serverToolAllowed(turn, name)) return undefined;
    const pool = (source.servers?.list() ?? []).filter((s) => !source.server || s.id === source.server);
    const candidate = target(pool, args.server);
    if (!candidate || turn.scope.excludedServers.includes(candidate.id)) return undefined;
    return { kind: 'server', item: candidate };
  }
  if (/^(db|redis|kafka)_/.test(name)) {
    const key = name.startsWith('db_') ? args.database : args.connection;
    if (target(dbTargets(turn.scope, name), key)) return undefined;
    if (turn.scope.explicitDbFilter || !dbIntent.test(turn.request)) return undefined;
    if (turn.readOnly && !remoteReadTools.has(name)) return undefined;
    const pool = (source.databases?.list() ?? []).filter(
      (d) => (!source.db || d.id === source.db) && (name.startsWith('db_') ? isSqlDb(d.kind) : name.startsWith(d.kind + '_')),
    );
    const candidate = target(pool, key);
    if (!candidate || turn.scope.excludedDatabases.includes(candidate.id)) return undefined;
    return { kind: 'database', item: candidate };
  }
  return undefined;
}

/** 仅拦明确的规则冲突（如推送走专用工具、不通过命令绕过已指定的远端连接）。 */
function commandLimit(turn: TurnContext, command: string) {
  if (/\bgit\s+(?:-[^\s]+\s+)*push\b/i.test(command) || turn.gitPush && /\bgit\b|\b(?:http_|https_|all_)?proxy\b/i.test(command)) {
    return '推送请使用当前项目的 Git 专用工具，不改代理或全局配置。';
  }
  if ((turn.scope.servers.length || turn.scope.databases.length) && /\b(?:ssh|scp|sftp|psql|mysql|redis-cli|kafka-console-consumer)(?:\.exe)?\s/i.test(command)) {
    return '请直接使用内置的服务器或数据库工具（server_* / db_schema / db_query），不要通过命令行连接或查找本机凭据。';
  }
}

/** 工具已由会话模式与确定性规则筛选。执行时核对目标身份与显式约束，审批由工具本身负责。 */
export function checkCall(turn: TurnContext, name: string, input: unknown): string | undefined {
  if (!available(turn, name)) {
    if (turn.noExecute) return '用户要求本轮只给出说明或命令，不执行操作。';
    if (turn.edits) return '本轮限定了具体编辑文件范围，请仅使用项目文件工具。';
    if (turn.noShell && (name === 'run_command' || name === 'start_background')) return '用户要求本轮不执行命令。';
    if (turn.skipMemory && name === 'memory') return '用户要求本轮不参考或修改记忆。';
    if (turn.schedule.probe && name === 'db_schema') return '连接探测不读取表结构。';
    if (turn.gitHeadOnly && name.startsWith('git_')) return '本轮只推送已有提交，不提交新改动或修改远端配置。';
    if (turn.gitPushed && (name === 'git_push' || name === 'git_publish')) return '本轮已完成推送，请勿重复推送。';
    return '当前操作超出本轮明确限制，已停止执行。';
  }
  if (turn.readOnly && !name.startsWith('server_') && name !== 'tool_search' && !PLAN_MODE_TOOLS.has(name) && !remoteReadTools.has(name) && name !== 'computer_inspect' && !name.startsWith('mcp__')) {
    return '当前为只读分析，不能修改文件或执行写操作。';
  }
  const args = input as Record<string, string | undefined>;
  if (turn.standaloneGit && turn.gitPush && workspaceReads.has(name)) {
    const path = (args.path ?? args.dir ?? '').replaceAll('\\', '/');
    if (/^(?:\/|[a-z]:\/|~\/)|(?:^|\/)(?:\.git|\.\.)(?:\/|$|:)/i.test(path)) {
      return '推送只读取项目内的文件，远端和分支通过 git_status 核对。';
    }
  }
  if (turn.addressOnly && (name === 'browser_open' || name === 'fetch_url')) {
    return '单独贴出仓库地址不会自动打开浏览器，请先说明要执行的操作。';
  }
  if (turn.gitPush && (name === 'browser_open' || name === 'fetch_url') && args.url) {
    const { remotes, pages } = gitDestinations(turn.request);
    const webPath = (url: string) => url.replace(/^(?:https?:\/\/|ssh:\/\/)?(?:git@)?/i, '').replace(/^([^/]+):(?=[^\d/])/, '$1/').replace(/[?#].*$/, '').replace(/\/$/, '').replace(/\.git$/, '');
    const path = webPath(args.url);
    if (!pages.some((url) => path === webPath(url)) && remotes.some((url) => path === webPath(url) || path.startsWith(webPath(url) + '/'))) {
      return '仓库地址只用于 Git 操作，请使用用户指定的验收网址。';
    }
  }
  if (turn.gitPush && name === 'pr_create' && !turn.gitPushed) return '先通过 Git 专用工具完成本轮推送，再创建 PR。';
  if (name.startsWith('server_')) {
    const server = target(turn.scope.servers, args.server);
    if (!server) {
      if (turn.scope.lookup) return '当前仅查看已保存的资源清单，未连接服务器。如要操作请指定服务器名。';
      return '请只使用本轮指定的服务器，多台时必须指定名称。';
    }
    if (!serverToolAllowed(turn, name) || (turn.serverReadOnly && name === 'server_run' && classifyServerCommand(args.command ?? '').kind !== 'read')) {
      return '本轮只查看服务器，请使用只读命令。';
    }
    turn.visited.add(server.id);
  }
  if (/^(db|redis|kafka)_/.test(name)) {
    const db = target(dbTargets(turn.scope, name), name.startsWith('db_') ? args.database : args.connection);
    if (!db) {
      if (turn.scope.lookup) return '当前仅查看已保存的资源清单，未连接数据库。如要查询请指定数据库名。';
      return '请只使用本轮指定的数据库连接，多条时必须指定名称。';
    }
    if (turn.schedule.probe && name.startsWith('db_')) {
      if (name !== 'db_query') return '连接探测不读取表结构。';
      const reason = turn.schedule.checkProbe(db.id, args.sql ?? '');
      if (reason) return reason;
    }
    if (turn.readOnly || turn.databaseReadOnly) {
      if (!remoteReadTools.has(name)) return '本轮只查询数据库，请使用只读操作。';
      if (name === 'db_query' && classifySql(args.sql ?? '', db.kind).kind !== 'read') {
        return '本轮只查询数据库，请使用只读 SQL。';
      }
    }
    turn.visited.add(db.id);
  }
  if (name === 'run_command' || name === 'start_background') return commandLimit(turn, args.command ?? '');
}

/** 无人值守的外部动作仍需核对定时任务授权单。 */
export function needsActionReview(turn: TurnContext, name: string, input: unknown) {
  const args = input as Record<string, unknown>;
  if (name.startsWith('mcp__')) return true;
  if (name === 'server_run') {
    const kind = classifyServerCommand(String(args.command)).kind;
    return kind === 'write' || kind === 'redline';
  }
  if (name === 'db_query') {
    const db = target(dbTargets(turn.scope, name), args.database as string | undefined);
    return db && classifySql(String(args.sql), db.kind).kind === 'write';
  }
  if (name.startsWith('server_')) return name !== 'server_read_file';
  if (name === 'redis_write' || name === 'kafka_write') return true;
  if (/^(pr_|ci_)/.test(name)) return !/\b(PR|MR|CI)\b|合并请求|流水线/i.test(turn.request) || /^pr_(create|merge|comment)$/.test(name);
  if (name === 'web_search') return !/联网|上网|搜索|搜一下|查资料|最新|\b(?:search|web|research)\b/i.test(turn.request);
  if (name === 'browser_open' || name === 'fetch_url') {
    if (name === 'browser_open' && !turn.browser) return true;
    if (typeof args.url !== 'string') return false;
    try {
      const origin = new URL(args.url).origin;
      return !(turn.request.match(/https?:\/\/[^\s，。]+/gi) ?? []).some((url) => new URL(url).origin === origin);
    } catch { return true; }
  }
  if (name === 'browser_act' || name.startsWith('computer_') && name !== 'computer_inspect') return true;
  if (name === 'run_command' || name === 'start_background') {
    return /\b(?:proxy|curl|wget|ssh|scp|git\s+(?:push|config|remote\s+add)|sudo|osascript|open|xdg-open)\b/i.test(String(args.command));
  }
  return false;
}
