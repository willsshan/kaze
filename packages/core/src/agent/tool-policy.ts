import { officeTool } from './writing.ts';
import { classifySql } from '../databases/sql.ts';
import { classifyServerCommand } from '../ssh/policy.ts';
import { gitDestinations } from './git-intent.ts';
import { dbTargets, target } from './resource-scope.ts';
import type { TurnContext } from './turn-context.ts';

const helpers = new Set(['ask_user', 'todo_write', 'render_html']);
const gitTools = new Set(['list_files', 'find_files', 'grep', 'read_file']);
const resourceTools = new Set(['list_resources', 'find_resource']);
const remoteRead = new Set(['server_run', 'server_read_file', 'db_schema', 'db_query', 'redis_read', 'kafka_read']);

/** 同一份白名单用于模型声明和执行，先与会话/规划模式的上限取交集。 */
export function available(turn: TurnContext, name: string): boolean {
  if (turn.answerOnly) return false;
  if (turn.formatPath) return ['read_file', 'edit_file', 'write_file', 'ask_user'].includes(name);
  if (turn.attachmentOnly) return turn.officeTools.includes(name) || name === 'ask_user';
  const scope = turn.scope;
  if (officeTool.test(name)) {
    const hasSource = scope.lookup || scope.servers.length > 0 || scope.databases.length > 0;
    return !turn.standaloneGit && (!scope.requested || turn.officeTools.includes(name) && hasSource);
  }
  if (helpers.has(name)) return !turn.standaloneGit || name === 'ask_user';
  if (resourceTools.has(name)) return scope.lookup;
  if (scope.lookup || (scope.requested && !scope.servers.length && !scope.databases.length)) return false;
  if (turn.schedule.probe && name === 'db_schema') return false;
  if (name.startsWith('server_')) return scope.servers.length > 0 && (!turn.remoteReadOnly || remoteRead.has(name));
  if (/^(db|redis|kafka)_/.test(name)) return dbTargets(scope, name).length > 0 && (!turn.remoteReadOnly || remoteRead.has(name));
  if (name.startsWith('computer_')) return turn.computer;
  if (name.startsWith('browser_')) return turn.browser;
  if (name === 'fetch_url' || name === 'web_search') return turn.browser || (!turn.gitPush && !scope.requested);
  if (name.startsWith('git_')) {
    if (scope.requested && !turn.localWork) return false;
    if (name === 'git_status') return turn.gitPush || /git|仓库|分支|提交|拉取/i.test(turn.request);
    if (turn.gitPushed || (turn.standaloneGit && !turn.gitPush && name !== 'git_commit')) return false;
    if (turn.gitHeadOnly) return name === 'git_push';
    if (name === 'git_pull') return /git pull|拉取|同步上游/i.test(turn.request);
    if (turn.gitPush) return true;
    if (name === 'git_commit') return /git commit|提交(?:改动|更改|代码|文件|到仓库)/i.test(turn.request);
    if (name === 'git_init') return /git init|初始化.{0,15}(git|仓库)/i.test(turn.request);
    if (name === 'git_remote') return /git remote|添加远端|添加远程/i.test(turn.request);
    return false;
  }
  if (turn.standaloneGit) return gitTools.has(name);
  if (turn.gitPush && /^(pr_|ci_)/.test(name) && !/\b(?:PR|MR|CI)\b|合并请求|流水线/i.test(turn.request)) return false;
  if (turn.gitPush && name.startsWith('mcp__')) return false;
  if (scope.requested && !turn.localWork) return false;
  if (scope.requested && name.startsWith('mcp__')) return false;
  return true;
}

/** 常见的跨工具操作也要在原审批之前拦下。通用 shell 仍由命令审批和 OS 沙箱保护。 */
function commandLimit(turn: TurnContext, command: string) {
  if (/\bgit\s+(?:-[^\s]+\s+)*push\b/i.test(command) || turn.gitPush && /\bgit\b|\b(?:http_|https_|all_)?proxy\b/i.test(command)) {
    return '推送请使用当前项目的 Git 专用工具，不改代理或全局配置。';
  }
  if (turn.scope.requested && /\b(?:ssh|scp|sftp|psql|mysql|redis-cli|kafka-console-consumer)(?:\.exe)?\s/i.test(command)) {
    return '请通过本轮指定的服务器或数据库工具操作。';
  }
  if (!turn.computer && /\b(?:osascript|xdotool|screencapture|cliclick)\b/i.test(command)
    || !turn.browser && /\b(?:open|xdg-open|start)\s+https?:/i.test(command)) return '本轮不允许通过命令打开网页或控制桌面。';
}

export function checkCall(turn: TurnContext | undefined, name: string, input: unknown): string | undefined {
  if (!turn || !turn.allowed.has(name)) return '本轮没有开放该工具。按用户原话回答，缺少必要目标时请澄清，不要改用其他工具绕过。';
  const args = input as Record<string, string | undefined>;
  if (turn.standaloneGit && turn.gitPush && gitTools.has(name)) {
    const path = (args.path ?? args.dir ?? '').replaceAll('\\', '/');
    if (/^(?:\/|[a-z]:\/|~\/)|(?:^|\/)(?:\.git|\.\.)(?:\/|$|:)/i.test(path))
      return '推送只读取项目内的文件，远端和分支通过 git_status 核对。';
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
    if (!server) return '请只使用本轮指定的服务器，多台时必须指定名称。';
    if (name === 'server_run' && turn.remoteReadOnly && classifyServerCommand(args.command ?? '').kind !== 'read') return '本轮只查看服务器，请使用只读命令。';
    turn.visited.add(server.id);
  }
  if (/^(db|redis|kafka)_/.test(name)) {
    const db = target(dbTargets(turn.scope, name), name.startsWith('db_') ? args.database : args.connection);
    if (!db) return '请只使用本轮指定的数据库连接，多条时必须指定名称。';
    if (turn.schedule.probe && name.startsWith('db_')) {
      if (name !== 'db_query') return '连接探测不读取表结构。';
      const reason = turn.schedule.checkProbe(db.id, args.sql ?? '');
      if (reason) return reason;
    }
    if (name === 'db_query' && turn.remoteReadOnly && classifySql(args.sql ?? '', db.kind).kind !== 'read') return '本轮只查询数据库，请使用只读 SQL。';
    turn.visited.add(db.id);
  }
  if (name === 'run_command' || name === 'start_background') return commandLimit(turn, args.command ?? '');
}

/** 确定越界先拒绝。只有仍需判断目的、数据去向或副作用的动作才请求独立审核。 */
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
  // 用户明确要求向唯一目标上传时，server_file 已强制逐次展示本地路径、目标和文件大小。
  // 覆盖、多目标或由其他任务推断出的上传仍需独立判断。
  if (name === 'server_upload') return !!args.overwrite || turn.scope.servers.length !== 1 || !/上传|\bupload\b/i.test(turn.request);
  if (/^(server_(download|edit_file|write_file)|redis_write|kafka_write)$/.test(name)) return true;
  if (/^(pr_|ci_)/.test(name)) return !/\b(PR|MR|CI)\b|合并请求|流水线/i.test(turn.request) || /^pr_(create|merge|comment)$/.test(name);
  if (name === 'web_search') return !/联网|上网|搜索|搜一下|查资料|最新|\b(?:search|web|research)\b/i.test(turn.request);
  if (name === 'browser_open' || name === 'fetch_url') {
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
