import { isSqlDb } from '../databases/databases.ts';
import { dbTargets } from './resource-scope.ts';
import { officeTool, officeTools } from './writing.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { TurnContext } from './turn-context.ts';

const groups = [
  ['documents', officeTool, '生成 创建 导出 文档 写作 word docx excel xlsx ppt pdf'],
  ['mcp', /^mcp__/, 'mcp 插件 连接器 外部服务 工具'],
  ['server', /^server_/, '服务器 主机 ssh 远程 上传 下载 server host'],
  ['database', /^(db|redis|kafka)_/, '数据库 查询 sql postgres postgresql pg mysql mariadb 表结构 查表 缓存 redis 队列 kafka db'],
  ['browser', /^browser_/, '浏览器 网页 browser'],
  ['computer', /^computer_/, '桌面 屏幕 鼠标 键盘 computer desktop'],
  ['git', /^git_/, 'git 仓库 提交 推送 拉取'],
  ['forge', /^(pr_|ci_)/, 'github gitlab PR MR 合并请求 流水线'],
  ['process', /background|process/, '后台 进程'],
  ['web', /^(web_search|fetch_url)$/, '联网 网页 搜索 web'],
  ['notes', /note|^search$|^memory$/, '笔记 记忆 对话 检索'],
  ['planning', /^(todos|schedule)$/, '提醒 定时 待办'],
  ['skills', /skill/, '技能'],
  ['workspace', /_file|_files|grep|command|patch|lsp_/, '文件 项目 代码 目录 浏览 搜索 编辑 写入 命令 终端'],
] as const;

const core = new Set(['ask_user', 'todo_write', 'list_files', 'find_files', 'grep',
  'read_file', 'edit_file', 'write_file', 'apply_patch', 'run_command', 'search', 'use_skill', 'spawn_subagent']);
const resourceLookupTools = new Set(['list_resources', 'find_resource']);

// 只在本地索引匹配能力，搜索本身不等于授权。服务端的描述不能拼进系统提示。
const capabilities = [
  ['工单', /工单|tickets?\b|issues?\b/i],
  ['日历', /日历|日程|calendar/i],
  ['邮件', /邮件|邮箱|e-?mail|inbox/i],
  ['数据库', /数据库|数据表|表结构|公用表|公共表|查库|查表|postgres|postgresql|mysql|redis|kafka|\b(?:sql|db|database)\b/i],
] as const;

const dbMention = /数据库|数据表|表结构|公用表|公共表|查库|查表|postgres|postgresql|mysql|redis|kafka|\b(?:sql|db|databases?)\b/i;

export function namesMcp(request: string, name: string) {
  const service = name.split('__')[1]?.toLowerCase();
  return !!service && request.toLowerCase().split(/[^a-z0-9_-]+/).includes(service);
}

export function metadata(tool: AgentTool) {
  const [category, , keywords] = groups.find(([, re]) => re.test(tool.name)) ?? ['assistant', null, '助手 预览 子任务'];
  const risk = /^(mcp__|pr_|ci_|server_|db_|redis_|kafka_|browser_|computer_|git_p|fetch_url|web_search)/.test(tool.name) ? 'external'
    : /^(run_command|start_background|stop_process|edit_|write_|move_|delete_|apply_patch|create_|git_|memory|schedule|todos|skill$)/.test(tool.name)
      && tool.name !== 'git_status' ? 'change' : 'read';
  const resource = category === 'mcp' ? tool.label?.split(' · ')[0] ?? tool.name.split('__')[1]
    : category === 'server' ? 'server' : category === 'database' ? 'database'
      : ['workspace', 'forge', 'git', 'process'].includes(category) ? 'workspace' : category;
  return { tool, category, resource, keywords, risk, core: core.has(tool.name) };
}

/** 索引当前会话模式允许的全部工具。搜索不访问 MCP、网络、资源清单或模型。 */
export class ToolRegistry {
  private entries: ReturnType<typeof metadata>[];
  private byName = new Map<string, AgentTool>();
  private pending = new Set<string>();
  private used = new Set<string>();

  constructor(private turn: TurnContext, tools: AgentTool[], previous?: ToolRegistry) {
    this.entries = tools.map(metadata);
    let preloadedMcp = 0;
    const hasDirectory = turn.scope.directory.length > 0;
    const mentionsDb = !turn.scope.lookup && dbMention.test(turn.request);
    const hasSavedKind = (name: string) => turn.scope.directory.some((r) =>
      r.type === 'database' && (name.startsWith('db_') ? isSqlDb(r.kind as never) : name.startsWith(r.kind + '_')));
    const wantsGit = turn.gitPush || turn.standaloneGit || /git|仓库|分支|提交|推送|拉取/i.test(turn.request);
    for (const { tool, core, category, resource } of this.entries) {
      this.byName.set(tool.name, tool);
      const named = category === 'mcp' && (namesMcp(turn.request, tool.name)
        || !!resource && turn.request.toLowerCase().includes(resource.toLowerCase()));
      const dbReady = !turn.scope.lookup && (
        (tool.name === 'db_query' || tool.name === 'db_schema' || tool.name === 'redis_read' || tool.name === 'kafka_read')
        && (dbTargets(turn.scope, tool.name).length > 0
          || (!turn.scope.localCodeOnly && !turn.scope.explicitDbFilter && mentionsDb && hasSavedKind(tool.name)))
      );
      const serverReady = !turn.scope.lookup && turn.scope.servers.length > 0 && (
        tool.name === 'server_run' || tool.name === 'server_read_file'
        || tool.name === 'server_upload' && /上传|部署|deploy|upload/i.test(turn.request)
      );
      const browserReady = turn.browser && (tool.name === 'browser_open' || tool.name === 'browser_inspect' || tool.name === 'browser_act');
      const computerReady = turn.computer && (tool.name === 'computer_inspect' || tool.name === 'computer_act');
      const reused = !!previous?.used.has(tool.name)
        && ['assistant', 'workspace', 'notes'].includes(category)
        && !(turn.standaloneGit && category !== 'workspace');
      // 延迟加载只做上下文瘦身；常用工具、本轮相关工具及上轮用过的工具直接声明，其余均可搜索或直接激活。
      if (core
        || (resourceLookupTools.has(tool.name) && (hasDirectory || turn.scope.lookup))
        || dbReady
        || serverReady
        || browserReady
        || computerReady
        || (category === 'git' && wantsGit)
        || turn.officeTools.includes(tool.name)
        || reused
        || (named && preloadedMcp++ < 5)) {
        turn.allowed.add(tool.name);
      }
    }
  }

  remember(name: string) {
    const item = this.entries.find((e) => e.tool.name === name);
    if (item?.risk === 'read' && !item.core && !this.turn.guard.stop && !this.turn.denied
      && ['assistant', 'workspace', 'notes'].includes(item.category)) {
      this.used.add(name);
    }
  }

  // 延迟加载只影响发给模型的声明。内置已注册工具直接激活；未曾声明过的外部 MCP 工具先排入下一步以提供准确参数声明。
  activate(name: string): 'activated' | 'deferred' | 'missing' {
    if (!this.byName.has(name)) return 'missing';
    if (this.turn.allowed.has(name)) return 'activated';
    if (name.startsWith('mcp__')) {
      this.pending.add(name);
      return 'deferred';
    }
    this.turn.allowed.add(name);
    return 'activated';
  }

  has(name: string) {
    return this.byName.has(name);
  }

  // 内部自动修复或推送完成后收窄当前批次工具。
  restrict(keep: (name: string) => boolean) {
    this.entries = this.entries.filter(({ tool }) => {
      if (keep(tool.name)) return true;
      this.used.delete(tool.name);
      this.pending.delete(tool.name);
      this.byName.delete(tool.name);
      this.turn.allowed.delete(tool.name);
      return false;
    });
  }

  mcpServices(onlyLoaded = true) {
    return [...new Set(
      this.entries
        .filter((e) => e.category === 'mcp' && (!onlyLoaded || this.turn.allowed.has(e.tool.name)))
        .map((e) => e.resource),
    )];
  }

  // 声明、文字清单和执行白名单来自同一份快照，包含本次真正加载的扩展工具。
  manifest(search: AgentTool) {
    const loaded = this.declarations(search);
    const instruction = loaded.length
      ? '\n本次已加载的工具有 ' + loaded.map((t) => t.name).join('、') + '。以本次声明的参数为准，使用结构化调用，不猜测工具名。'
      : '\n本次没有可用工具。只用文字回答，不模拟工具调用。';
    return { loaded, instruction };
  }

  // 搜索结果追加至下一次推理的工具声明。
  declarations(search: AgentTool) {
    const allowed = this.turn.allowed;
    if (this.turn.guard.stop || this.turn.denied || this.turn.noExecute) {
      allowed.clear();
      this.pending.clear();
      return [];
    }
    for (const name of this.pending) allowed.add(name);
    this.pending.clear();
    // Set 保留声明顺序，新工具只追加到尾部，减少工具搜索后的缓存失效。
    const count = allowed.size - Number(allowed.has(search.name));
    if (count < this.entries.length) allowed.add(search.name);
    else allowed.delete(search.name);
    const loaded: AgentTool[] = [];
    for (const name of allowed) {
      const tool = name === search.name ? search : this.byName.get(name);
      if (tool) loaded.push(tool);
    }
    return loaded;
  }

  hint() {
    const unloaded = this.entries.filter(({ tool }) => !this.turn.allowed.has(tool.name));
    const categories = new Set(unloaded.map((e) => e.category));
    if (!categories.size) return '';
    const hint = '\n如需要尚未声明的工具，可用 tool_search 按名称、分类或关键词加载。可搜索分类：' + [...categories].join('、');
    const request = this.turn.request;
    if (!/查|看|列出|搜索|获取|查询|\b(?:find|list|show|look up)\b/i.test(request) || /不要联网|不要使用插件/.test(request)) return hint;
    const match = capabilities.find(([, re]) => re.test(request) && unloaded.some(({ tool, category }) =>
      category === 'mcp' && re.test(tool.name + ' ' + tool.description)));
    return match ? hint + '\n查询外部记录时先用 tool_search 搜索「' + match[0] + '」，下一步核实并使用匹配的查询工具。' : hint;
  }

  search(query: string) {
    const tokens = [...new Set(query.toLowerCase().trim().split(/[\s,，/]+/).filter(Boolean))];
    const requested = new Set<string>(officeTools(query));
    const matches = this.entries.map(({ tool, category, resource, risk, keywords }) => {
      const name = tool.name.toLowerCase();
      const desc = (tool.description + ' ' + resource).toLowerCase();
      const relevant = requested.has(name)
        || category === 'mcp' && capabilities.some(([, re]) => re.test(query) && re.test(name + ' ' + desc));
      const score = tokens.reduce((sum, t) => sum + (t === name ? 100 : name.includes(t) ? 10
        : category === t || keywords.toLowerCase().includes(t) ? 5 : desc.includes(t) ? 1 : 0), relevant ? 6 : 0);
      return { name: tool.name, category, resource, risk, score, loaded: this.turn.allowed.has(tool.name) };
    }).filter((e) => e.score > 0).sort((a, b) => b.score - a.score || Number(a.loaded) - Number(b.loaded)).slice(0, 5);
    for (const m of matches) if (!m.loaded) this.pending.add(m.name);
    return matches.map(({ name, category, resource, risk }) => ({ name, category, resource, risk }));
  }
}

export function toolSearch(current: () => ToolRegistry | undefined): AgentTool {
  return {
    name: 'tool_search', label: '搜索工具', executionMode: 'sequential',
    description: '在当前会话可用的本地工具索引中按名称、分类或关键词搜索，最多加载 5 个工具。只查工具，不查用户数据。',
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 120 }) }),
    async execute(_, input) {
      const { query } = input as { query: string };
      const matches = current()?.search(query) ?? [];
      return { content: [{ type: 'text', text: matches.length ? JSON.stringify(matches) : '当前会话可用的工具中没有匹配项。' }], details: { matches } };
    },
  };
}
