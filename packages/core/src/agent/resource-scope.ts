// 清单只有本机保存的名称和类型。只有用户明确要求操作的目标才加载连接信息。
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { isSqlDb, type Databases, type DbInfo } from '../databases/databases.ts';
import type { ServerInfo, Servers } from '../ssh/servers.ts';
import type { splitResources } from './prompt.ts';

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
  directory: { type: 'server' | 'database'; name: string; kind?: string }[];
  lookup: boolean;
  requested: boolean;
};
export const emptyScope = (): ResourceScope => ({ servers: [], databases: [], directory: [], lookup: false, requested: false });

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

function select<T extends Named>(items: T[], selected: string[], text: string, all: boolean, bound?: string | null) {
  const within = (item: T) => !bound || item.id === bound;
  const parts = text.split(/[，。；,;\n]/);
  const negative = /不要|不用|不许|不访问|不连接|(?<!分)别(?:动|碰|查|连|看|访问)|禁止|排除|跳过|无需|除了|except|do not|don't/i;
  const excluded = mentioned(items, parts.filter((s) => negative.test(s)).join(' '));
  if (selected.length) return items.filter((i) => within(i) && selected.includes(i.name) && !excluded.includes(i));
  const positive = parts.filter((s) => !negative.test(s)).join(' ');
  const names = mentioned(items, positive);
  const allowAll = all && !parts.some((s) => negative.test(s) && /所有|全部|每台|各台|每一台|每个|各个|all /i.test(s));
  const useBinding = bound && !names.length && positive.trim();
  const chosen = allowAll || useBinding ? items : names;
  return chosen.filter((item) => within(item) && !excluded.includes(item));
}

export function resourceScope(input: ReturnType<typeof splitResources>, source: ResourceSource, previous?: ResourceScope): ResourceScope {
  // 只在明确的续做请求上延续目标身份，不能因删除重建、同名或重命名而改连别处。
  if (previous) return { ...emptyScope(), requested: previous.requested, servers: previous.servers, databases: previous.databases };
  const { text } = input;
  const server = /服务器|主机|远程机器|测试机|生产机|\b(?:ssh|servers?|hosts?)\b/i.test(text);
  const db = /数据库|数据表|表结构|查库|查表|连接列表|mysql|postgres|redis|kafka|\bdatabases?\b/i.test(text);
  const pinned = !!(input.servers.length || input.databases.length);
  const lookup = /有哪些|哪几|几台|几个|列表|清单|列出|列一下|添加了|保存了|配置了|有没有|\blist\b/i.test(text)
    && !/日志|磁盘|容器|进程|负载|内存|健康|表结构|哪些表|所有表|键值|查表|部署|\b(?:logs|containers|tables)\b/i.test(text)
    && (server || db || /资源|连接/.test(text));
  const action = /查|看|列出|对比|比较|分别|请在|读取|运行|执行|连接|登录|部署|重启|升级|修复|打开|上传|下载|排查|验证|监控|同步|清理|修改|更新|删除|统计|备份|恢复|日志|状态|容器|磁盘|负载|\b(?:check|inspect|show|compare|query|deploy|run|restart|logs)\b/i.test(text);
  if (!lookup && !pinned) {
    if (/提醒我|设置提醒|新建定时|记住|记下来|写一篇/.test(text)) return emptyScope();
    if (!action && !server && !db && !source.db && !source.server) return emptyScope();
    if (/模块|源码|功能|代码|脚本|本地|本机|项目中|当前项目|这个项目|实现|开发|客户端|单元测试/.test(text)
        && !/部署|上传|下载|登录|远程|连接到|服务器上/.test(text)) return emptyScope();
  }

  const wantServer = pinned ? input.servers.length > 0 : server || !db;
  const wantDb = pinned ? input.databases.length > 0 : db || !server;
  const servers = wantServer && !source.db ? source.servers?.directory() ?? [] : [];
  const dbs = wantDb ? source.databases?.directory() ?? [] : [];
  const allServers = /(?:所有|全部|每台|各台|每一台)(?:已保存的|的)?(?:服务器|主机)|\ball (?:servers|hosts)\b/i.test(text);
  const allDbs = /(?:所有|全部|每个|各个)(?:已保存的|的)?(?:数据库|连接)|\ball databases\b/i.test(text);
  const selectedServers = select(servers, input.servers, text, allServers, source.server);
  const selectedDbs = select(dbs, input.databases, text, allDbs, source.db);
  // 未明确种类的同名连接需要澄清。绑定会话中点名其他目标时不能静默改用绑定目标。
  if (!server && !db && !pinned && !lookup && selectedServers.some((s) => selectedDbs.some((d) => d.name === s.name))) {
    return { ...emptyScope(), requested: true };
  }
  const requested = pinned || server || db || !!selectedServers.length || !!selectedDbs.length;
  // 多选中缺少任意一个目标时，不能让省略名称的命令静默落在剩余那一个上。
  if (pinned && (new Set(input.servers).size !== selectedServers.length || new Set(input.databases).size !== selectedDbs.length)) {
    return { ...emptyScope(), requested: true };
  }
  const scope = { ...emptyScope(), requested, lookup };
  if (lookup) {
    scope.directory = [
      ...(pinned || source.server || selectedServers.length ? selectedServers : servers).map((s) => ({ type: 'server' as const, name: s.name })),
      ...(pinned || source.db || selectedDbs.length ? selectedDbs : dbs).map((d) => ({ type: 'database' as const, name: d.name, kind: d.kind })),
    ];
  } else {
    for (const item of selectedServers) {
      const s = source.servers?.get(item.id);
      if (s && s.name === item.name) scope.servers.push(s);
    }
    for (const item of selectedDbs) {
      const d = source.databases?.get(item.id);
      if (d && d.name === item.name) scope.databases.push(d);
    }
  }
  return scope;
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
