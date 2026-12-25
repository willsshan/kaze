// 清单只有本机保存的名称和类型。只有明确授权或用户确认的目标才加载连接信息。
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { isSqlDb, type Databases, type DbInfo } from '../databases/databases.ts';
import type { ServerInfo, Servers } from '../ssh/servers.ts';
import { splitRefs, splitResources, stripTaskPrefix, stripTime } from './prompt.ts';
import { isAddressReply } from './git-intent.ts';

type Named = { id: string; name: string };
export type ResourceSource = {
  servers?: Servers;
  databases?: Databases;
  server?: string | null;
  db?: string | null;
};
export type ResourceScope = {
  servers: ServerInfo[];
  databases: DbInfo[];
  excludedServers: string[];
  excludedDatabases: string[];
  explicitServerFilter: boolean;
  explicitDbFilter: boolean;
  localCodeOnly: boolean;
  directory: { type: 'server' | 'database'; name: string; kind?: string }[];
  lookup: boolean;
  requested: boolean;
};
export const emptyScope = (): ResourceScope => ({
  servers: [],
  databases: [],
  excludedServers: [],
  excludedDatabases: [],
  explicitServerFilter: false,
  explicitDbFilter: false,
  localCodeOnly: false,
  directory: [],
  lookup: false,
  requested: false,
});

/** 显式选择优先，不让同名、被删或拼错的资源回退到另一台。 */
export function target<T extends Named>(items: T[], name?: string): T | undefined {
  const key = name?.trim();
  if (!key) return items.length === 1 ? items[0] : undefined;
  return items.find((i) => i.name === key) ?? items.find((i) => i.id === key)
    ?? items.find((i) => i.name.toLowerCase() === key.toLowerCase());
}

export function dbTargets(scope: ResourceScope, tool: string) {
  return scope.databases.filter((d) => tool.startsWith('db_') ? isSqlDb(d.kind) : tool.startsWith(d.kind + '_'));
}

function mentioned<T extends Named>(items: T[], text: string) {
  // 完整名字优先，避免 A 命中 A-east、web 命中 web-1；不从 URL、文件名或邮箱取目标。
  if (!items.length || !text.trim()) return [];
  let rest = text.replace(/(?:https?:\/\/|git@|\/|~\/|[\w.-]+@)[^\s，。]+/gi, ' ');
  const result: T[] = [];
  for (const item of [...items].sort((a, b) => b.name.length - a.name.length)) {
    const name = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp('(?<![a-z0-9_.-])' + name + '(?![a-z0-9_.-])', 'ig');
    if (match.test(rest) && (!/^[a-z]$/i.test(item.name) || rest.includes(item.name))) {
      result.push(item);
      rest = rest.replace(match, ' ');
    }
  }
  return result;
}

const negativeClause = /不要|不用|不许|不访问|不连接|(?<!分)别(?:动|碰|查|连|看|访问)|禁止|排除|跳过|无需|除了|except|do not|don't/i;

function select<T extends Named>(items: T[], selected: string[], text: string, all: boolean, bound?: string | null) {
  const within = (item: T) => !bound || item.id === bound;
  const parts = text.split(/[，。；,;\n]/);
  const excluded = mentioned(items, parts.filter((s) => negativeClause.test(s)).join(' '));
  const excludedIds = excluded.map((i) => i.id);
  if (selected.length) {
    return {
      chosen: items.filter((i) => within(i) && selected.includes(i.name) && !excluded.includes(i)),
      excluded: excludedIds,
      named: selected.length,
    };
  }
  const positive = parts.filter((s) => !negativeClause.test(s)).join(' ');
  const names = mentioned(items, positive);
  const allowAll = all && !parts.some((s) => negativeClause.test(s) && /所有|全部|每台|各台|每一台|每个|各个|all /i.test(s));
  const useBinding = !!bound && !names.length && !!positive.trim();
  const chosen = (allowAll || useBinding ? items : names).filter((item) => within(item) && !excluded.includes(item));
  return { chosen, excluded: excludedIds, named: names.length };
}

// 识别点名了不存在的目标（例如「查看服务器 missing 的负载」「查询数据库 不存在的库 的状态」），避免静默回退到其他连接。
const genericServerWord = /^(?:的|上|里|中|日志|磁盘|容器|进程|负载|内存|健康|状态|列表|清单|信息|配置|连接|权限|监控|资源|名称|名字|吗|呢|呀|啊|和|与|及|或|上怎么|怎么|如何|有哪些|有哪几)$/;
const genericDbWord = /^(?:的|里|中|上|表|表结构|公用表|公共表|结构|数据|连接|列表|清单|状态|信息|配置|权限|版本|资源|名称|名字|怎么|如何|有哪些|有哪几|有没有|里看|里查|中查|中看|实现|设计|迁移|备份|吗|呢|呀|啊|和|与|及|或)$/;

function namesUnknownTarget(text: string, kind: 'server' | 'database') {
  const positive = text.split(/[，。；,;\n]/).filter((s) => !negativeClause.test(s)).join(' ');
  const pattern = kind === 'server'
    ? /(?:服务器|主机|\bserver\b|\bhost\b)\s*["“'\x60「]?([A-Za-z0-9_.\u4e00-\u9fff-]{1,40})["”'\x60」]?/gi
    : /(?:数据库|\bdatabase\b)\s*["“'\x60「]?([A-Za-z0-9_.\u4e00-\u9fff-]{1,40})["”'\x60」]?/gi;
  const generic = kind === 'server' ? genericServerWord : genericDbWord;
  for (const m of positive.matchAll(pattern)) {
    const token = m[1]?.trim();
    if (!token) continue;
    const lead = token.replace(/(?:的|上|里|中).*/, '');
    if (!lead || generic.test(lead) || generic.test(token)) continue;
    if (/^(?:所有|全部|每台|各台|每个|各个|本机|本地|当前|这个|那个|我的|我们|已保存|已添加|已配置|mcp|连接|怎么|如何|怎样|有没有|有哪些|有哪几|能否|能不能|是否|是不是|为什么|啥|什么)/i.test(lead)) continue;
    return true;
  }
  return false;
}

function isSyntaxQuestion(text: string) {
  if (/(?:去|到|在).{0,24}(?:里|上)?(?:看|查|执行|跑|运行|部署|检查)|帮我(?:查|看|执行|运行|检查|排查|分析|统计|汇总)|实际|执行一下|跑一下|查一下|看一下|看下|看看|表结构|公用表|公共表|哪些表|所有表|一些表|查表|\b(?:select|query|inspect|check|run|execute)\b/i.test(text)) {
    return false;
  }
  return /(?:怎么|如何|怎样)(?:用|写|看|查|查看).{0,24}(?:命令|指令|日志|版本|端口)|(?:命令|指令).{0,16}(?:怎么写|如何写|是什么|用法)|(?:哪条|哪个|啥|什么)(?:命令|指令)|给(?:我)?一?(?:条|个).{0,20}(?:命令|指令)|\b(?:docker|git|ssh|kubectl|npm|mysql|postgres|redis|kafka)\b.{0,40}(?:怎么用|怎么写|用法|示例|是什么意思|参数说明|区别|差异|不同)|(?:用法|参数说明|选项说明|是什么意思|使用示例|语法)[?？。！!]*$|\b(?:what command|how (?:do|can|to) .*(?:command|logs|version)|syntax|usage|difference between)\b/i.test(text);
}

function visibleDirectory(source: ResourceSource) {
  const servers = source.db ? [] : (source.servers?.directory() ?? []).filter((s) => !source.server || s.id === source.server);
  const dbs = (source.databases?.directory() ?? []).filter((d) => !source.db || d.id === source.db);
  return {
    servers,
    dbs,
    directory: [
      ...servers.map((s) => ({ type: 'server' as const, name: s.name })),
      ...dbs.map((d) => ({ type: 'database' as const, name: d.name, kind: d.kind })),
    ],
  };
}

export function resourceScope(input: ReturnType<typeof splitResources>, source: ResourceSource, previous?: ResourceScope): ResourceScope {
  const { servers: allVisibleServers, dbs: allVisibleDbs, directory } = visibleDirectory(source);
  // 只在明确的续做请求上延续目标身份，不能因删除重建、同名或重命名而改连别处。
  if (previous) {
    return {
      ...emptyScope(),
      directory,
      requested: previous.requested,
      servers: previous.servers,
      databases: previous.databases,
      excludedServers: previous.excludedServers,
      excludedDatabases: previous.excludedDatabases,
      explicitServerFilter: previous.explicitServerFilter,
      explicitDbFilter: previous.explicitDbFilter,
    };
  }
  const { text } = input;
  const serverMention = /服务器|主机|远程机器|测试机|生产机|\b(?:ssh|servers?|hosts?)\b/i.test(text);
  const dbMention = /数据库|数据表|表结构|查库|查表|公用表|公共表|连接列表|mysql|postgres|postgresql|redis|kafka|\b(?:databases?|sql)\b/i.test(text);
  const pinned = !!(input.servers.length || input.databases.length);

  if (!pinned && (/提醒我|设置提醒|新建定时|记住|记下来|写一篇/.test(text) || isAddressReply(text.trim()))) {
    return { ...emptyScope(), directory, explicitServerFilter: !!source.server, explicitDbFilter: !!source.db };
  }

  const allServers = /(?:所有|全部|每台|各台|每一台)(?:已保存的|的)?(?:服务器|主机)|\ball (?:servers|hosts)\b/i.test(text);
  const allDbs = /(?:所有|全部|每个|各个)(?:已保存的|的)?(?:数据库|连接)|\ball databases\b/i.test(text);
  const wantServer = pinned ? input.servers.length > 0 : serverMention || !dbMention;
  const wantDb = pinned ? input.databases.length > 0 : dbMention || !serverMention;
  // 传入完整清单让 select 先识别用户是否点名了其他目标，再用 within 限制在绑定目标内，避免绑定会话把点名 B 静默回退成 A。
  const serverPool = wantServer && !source.db ? source.servers?.directory() ?? [] : [];
  const dbPool = wantDb ? source.databases?.directory() ?? [] : [];
  const sPick = select(serverPool, input.servers, text, allServers, source.server);
  const dPick = select(dbPool, input.databases, text, allDbs, source.db);
  const forbidAllServers = !sPick.excluded.length && /(?:不要|不用|不许|(?<!分)别|禁止|无需).{0,6}(?:连|连接|访问|查|动|操作).{0,6}(?:我的|任何|所有|全部)?(?:服务器|主机|机器)/.test(text);
  const forbidAllDbs = !dPick.excluded.length && /(?:不要|不用|不许|(?<!分)别|禁止|无需).{0,6}(?:连|连接|访问|查|动|操作).{0,6}(?:我的|任何|所有|全部)?(?:数据库|库)/.test(text);
  const selectedServers = forbidAllServers ? [] : sPick.chosen;
  const selectedDbs = forbidAllDbs ? [] : dPick.chosen;

  // 只有在明确询问「已保存的连接清单/列表」且不涉及查询库内表/服务器内容时，才标记为纯清单查询。
  const hasNamedTarget = selectedServers.length > 0 || selectedDbs.length > 0;
  const explicitInventory = /(?:已保存|已添加|已配置|本机保存|本机添加|本机配置)(?:的)?(?:所有|全部)?(?:服务器|主机|数据库|连接|资源)|(?:我|已|本机)(?:保存|添加|配置)了(?:哪些|几个|几台|什么)|(?:服务器|主机|数据库|连接|资源)(?:列表|清单)|(?:列出|列一下|查看)(?:所有|全部)?(?:已保存|已添加|已配置)的?(?:服务器|主机|数据库|连接|资源)/.test(text);
  const innerContent = /日志|磁盘|容器|进程|负载|内存|健康|表结构|公用表|公共表|哪些表|所有表|一些表|键值|查表|部署|查询.*数据|\b(?:logs|containers|tables|select)\b/i.test(text);
  const lookup = !innerContent && (explicitInventory || (!pinned && !hasNamedTarget
    && /(?:有哪些|哪几|几台|几个|列出|列一下|\blist\b)/i.test(text)
    && (serverMention || dbMention || /资源|连接/.test(text))));

  if (lookup) {
    const scope = { ...emptyScope(), directory, requested: true, lookup: true, explicitServerFilter: true, explicitDbFilter: true };
    scope.directory = [
      ...(pinned || source.server || selectedServers.length ? selectedServers : allVisibleServers).map((s) => ({ type: 'server' as const, name: s.name })),
      ...(pinned || source.db || selectedDbs.length ? selectedDbs : allVisibleDbs).map((d) => ({ type: 'database' as const, name: d.name, kind: d.kind })),
    ];
    return scope;
  }

  // 纯命令语法咨询（如「服务器 A 上怎么看日志？」「Docker 日志命令怎么写？」）不自动授权连接。
  if (isSyntaxQuestion(text)) {
    return {
      ...emptyScope(),
      directory,
      requested: pinned || serverMention || dbMention || hasNamedTarget,
      explicitServerFilter: true,
      explicitDbFilter: true,
    };
  }

  // 未明确种类的同名连接需要澄清。
  if (!serverMention && !dbMention && !pinned && selectedServers.some((s) => selectedDbs.some((d) => d.name === s.name))) {
    return { ...emptyScope(), directory, requested: true, explicitServerFilter: true, explicitDbFilter: true };
  }

  // 多选中缺少任意一个目标时，不能让省略名称的命令静默落在剩余那一个上。
  const missingPinnedServer = input.servers.length > 0 && new Set(input.servers).size !== selectedServers.length;
  const missingPinnedDb = input.databases.length > 0 && new Set(input.databases).size !== selectedDbs.length;
  if (missingPinnedServer || missingPinnedDb) {
    return {
      ...emptyScope(),
      directory,
      requested: true,
      excludedServers: sPick.excluded,
      excludedDatabases: dPick.excluded,
      explicitServerFilter: !!source.server || input.servers.length > 0,
      explicitDbFilter: !!source.db || input.databases.length > 0,
    };
  }

  // 纯本地代码讨论且未点名任何已保存资源时，不把泛称「数据库连接/服务器实现」当成远程目标请求。
  const localCodeOnly = !pinned && !hasNamedTarget && !allServers && !allDbs && !source.server && !source.db
    && /模块|源码|功能|代码|脚本|本地|本机|项目中|当前项目|这个项目|实现|开发|客户端|单元测试/.test(text)
    && !/部署|上传|下载|登录|远程|连接到|服务器上|查库|查表|表结构|公用表|公共表/.test(text);
  if (localCodeOnly) {
    return { ...emptyScope(), directory, localCodeOnly: true };
  }

  const unknownServer = !pinned && !selectedServers.length && serverMention && namesUnknownTarget(text, 'server');
  const unknownDb = !pinned && !selectedDbs.length && dbMention && namesUnknownTarget(text, 'database');
  const explicitServerFilter = !!source.server || input.servers.length > 0 || sPick.named > 0 || allServers || unknownServer;
  const explicitDbFilter = !!source.db || input.databases.length > 0 || dPick.named > 0 || allDbs || unknownDb;
  const requested = pinned || hasNamedTarget || allServers || allDbs || unknownServer || unknownDb || !!source.server || !!source.db;

  const scope: ResourceScope = {
    ...emptyScope(),
    directory,
    requested,
    lookup: false,
    excludedServers: sPick.excluded,
    excludedDatabases: dPick.excluded,
    explicitServerFilter,
    explicitDbFilter,
  };
  for (const item of selectedServers) {
    const s = source.servers?.get(item.id);
    if (s && s.name === item.name) scope.servers.push(s);
  }
  for (const item of selectedDbs) {
    const d = source.databases?.get(item.id);
    if (d && d.name === item.name) scope.databases.push(d);
  }
  return scope;
}

function userTextOf(message: AgentMessage): string | null {
  if (message.role !== 'user') return null;
  const raw = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('')
      : '';
  const stripped = stripTime(raw).trim();
  if (!stripped || stripTaskPrefix(stripped) !== stripped) return null;
  return stripped;
}

/** 从历史用户原文恢复最近一条实质请求（跳过纯「继续」和定时任务说明，绝不读取助手或工具输出）。 */
export function recentUserGoal(messages: AgentMessage[], isShortContinue: (text: string) => boolean): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = userTextOf(messages[i]);
    if (!raw) continue;
    const { text } = splitResources(splitRefs(raw).text);
    const trimmed = text.trim();
    if (!trimmed || isShortContinue(trimmed)) continue;
    return trimmed;
  }
}

/** 跨重启/旧会话续做时，只从用户自己的历史消息恢复已明确指定的服务器或数据库目标。 */
export function recentSessionResources(
  messages: AgentMessage[],
  source: ResourceSource,
  currentText: string,
  isShortContinue: (text: string) => boolean,
): { servers: ServerInfo[]; databases: DbInfo[] } {
  const mentionsDb = /数据库|数据表|表结构|查库|查表|公用表|公共表|sql|schema|postgres|mysql|redis|kafka|库里|这张表|这些表|那张表/i.test(currentText);
  const mentionsServer = /服务器|主机|容器|日志|磁盘|进程|负载|部署|ssh|重启/i.test(currentText);
  const maxLookback = isShortContinue(currentText) ? 1 : (mentionsDb || mentionsServer ? 3 : 0);
  if (!maxLookback) return { servers: [], databases: [] };

  let seenSubstantive = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = userTextOf(messages[i]);
    if (!raw) continue;
    const { text: withoutRefs } = splitRefs(raw);
    const parsed = splitResources(withoutRefs);
    const trimmed = parsed.text.trim();
    if (!trimmed || isShortContinue(trimmed)) continue;
    seenSubstantive++;
    const scope = resourceScope(parsed, source);
    if (!scope.lookup && (scope.servers.length || scope.databases.length)) {
      if (isShortContinue(currentText)) return { servers: scope.servers, databases: scope.databases };
      return {
        servers: mentionsServer ? scope.servers : [],
        databases: mentionsDb ? scope.databases : [],
      };
    }
    if (seenSubstantive >= maxLookback) break;
  }
  return { servers: [], databases: [] };
}

// 查询本机清单不会授予连接权限，也不返回地址、账号、内部 ID 等连接参数。
export function resourceTools(current: () => ResourceScope | undefined): AgentTool<any>[] {
  const type = Type.Union([Type.Literal('server'), Type.Literal('database')]);
  return ['list_resources', 'find_resource'].map((name) => ({
    name, label: '查看已保存的资源', description: name === 'list_resources' ? '列出本轮可见的本机资源清单，不连接。' : '按完整名称查询本机资源清单，不连接。',
    parameters: name === 'list_resources' ? Type.Object({ type: Type.Optional(type) }) : Type.Object({ type, name: Type.String() }),
    execute: async (_id: string, args: { type?: string; name?: string }) => {
      const data = current()?.directory.filter((r) => (!args.type || r.type === args.type) && (!args.name || args.name === r.name)) ?? [];
      return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: null };
    },
  }));
}
