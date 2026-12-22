import { officeTool, officeTools } from './writing.ts';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { TurnContext } from './turn-context.ts';

const groups = [
  ['documents', officeTool, '生成 创建 导出 文档 写作'],
  ['mcp', /^mcp__/, '插件 连接器 外部服务'],
  ['server', /^server_/, '服务器 ssh 上传 下载'],
  ['database', /^(db|redis|kafka)_/, '数据库 查询 sql 缓存 队列'],
  ['browser', /^browser_/, '浏览器 网页'],
  ['computer', /^computer_/, '桌面 屏幕 鼠标 键盘'],
  ['git', /^git_/, '仓库 提交 推送 拉取'],
  ['forge', /^(pr_|ci_)/, 'github gitlab PR MR 合并请求 流水线'],
  ['process', /background|process/, '后台 进程'],
  ['web', /^(web_search|fetch_url)$/, '联网 网页 搜索'],
  ['notes', /note|^search$|^memory$/, '笔记 记忆 对话 检索'],
  ['planning', /^(todos|schedule)$/, '提醒 定时 待办'],
  ['skills', /skill/, '技能'],
  ['workspace', /_file|_files|grep|command|patch|lsp_/, '文件 项目 代码'],
] as const;

const core = new Set(['ask_user', 'todo_write', 'list_resources', 'find_resource', 'list_files', 'find_files', 'grep',
  'read_file', 'edit_file', 'write_file', 'apply_patch', 'run_command', 'search', 'use_skill', 'spawn_subagent']);
const immediate = new Set(['server_run', 'db_query', 'redis_read', 'kafka_read', 'browser_open', 'computer_inspect']);

// 只在本地索引匹配能力，搜索本身不等于授权。服务端的描述不能拼进系统提示。
const capabilities = [
  ['工单', /工单|tickets?\b|issues?\b/i],
  ['日历', /日历|日程|calendar/i],
  ['邮件', /邮件|邮箱|e-?mail|inbox/i],
] as const;

export function namesMcp(request: string, name: string) {
  const service = name.split('__')[1]?.toLowerCase();
  return !!service && request.toLowerCase().split(/[^a-z0-9_-]+/).includes(service);
}

export function metadata(tool: AgentTool) {
  const [category, , keywords] = groups.find(([, re]) => re.test(tool.name)) ?? ['assistant', null, '助手 预览 子任务'];
  const risk = /^(mcp__|pr_|ci_|server_|db_|redis_|kafka_|browser_|computer_|git_p|fetch_url|web_search)/.test(tool.name) ? 'external'
    : /^(run_command|start_background|stop_process|edit_|write_|move_|delete_|apply_patch|git_|memory|schedule|todos|skill$)/.test(tool.name)
      && tool.name !== 'git_status' ? 'change' : 'read';
  const resource = category === 'mcp' ? tool.label?.split(' · ')[0] ?? tool.name.split('__')[1]
    : category === 'server' ? 'server' : category === 'database' ? 'database'
      : ['workspace', 'forge', 'git', 'process'].includes(category) ? 'workspace' : category;
  return { tool, category, resource, keywords, risk, core: core.has(tool.name) };
}

/** 只索引通过会话和本轮策略的工具。搜索不访问 MCP、网络、资源清单或模型。 */
export class ToolRegistry {
  private entries: ReturnType<typeof metadata>[];
  private byName = new Map<string, AgentTool>();
  private pending = new Set<string>();
  private used = new Set<string>();

  constructor(private turn: TurnContext, tools: AgentTool[], previous?: ToolRegistry) {
    this.entries = tools.map(metadata);
    let preloadedMcp = 0;
    for (const { tool, core, category, resource } of this.entries) {
      this.byName.set(tool.name, tool);
      const named = category === 'mcp' && (namesMcp(turn.request, tool.name)
        || resource && turn.request.toLowerCase().includes(resource.toLowerCase()));
      // 只复用上轮实际成功的本地工具声明。本轮会话、模式和范围已经重新筛选，审批不复用。
      if (core || immediate.has(tool.name) || category === 'git'
        || turn.officeTools.includes(tool.name)
        || previous?.used.has(tool.name)
        || tool.name === 'server_upload' && /上传|部署|deploy|upload/i.test(turn.request)
        || named && preloadedMcp++ < 5) turn.allowed.add(tool.name);
    }
  }

  remember(name: string) {
    const item = this.entries.find(e => e.tool.name === name);
    if (item?.risk === 'read' && !item.core && !this.turn.guard.stop && !this.turn.denied
      && ['assistant', 'documents', 'workspace', 'notes'].includes(item.category)) this.used.add(name);
  }

  // 恢复声明不执行调用。即使猜中名称，也需等到下次推理并经过原有审核。
  defer(name: string) {
    if (!this.byName.has(name) || this.turn.allowed.has(name)) return false;
    this.pending.add(name);
    return true;
  }

  // 已完成的动作同时从候选、待加载和当前批次移除，避免重新搜索绕过。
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

  mcpServices() {
    return [...new Set(this.entries.filter((e) => e.category === 'mcp' && this.turn.allowed.has(e.tool.name)).map((e) => e.resource))];
  }

  // 到下一次推理才生效，同一批猜出的工具名不能提前执行。
  declarations(search: AgentTool) {
    const allowed = this.turn.allowed;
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
    const categories = new Set(this.entries.filter(({ tool }) => !this.turn.allowed.has(tool.name)).map((e) => e.category));
    if (!categories.size) return '';
    const hint = '\n仅在本轮任务确实需要尚未声明的工具时用 tool_search 搜索，下一步才能调用。可搜索分类：' + [...categories].join('、');
    const request = this.turn.request;
    if (!/查|看|列出|搜索|获取|查询|\b(?:find|list|show|look up)\b/i.test(request) || /本地文件|源代码|源码|实现|开发|不要联网|不要使用插件/.test(request)) return hint;
    const match = capabilities.find(([, re]) => re.test(request) && this.entries.some(({ tool, category }) =>
      category === 'mcp' && !this.turn.allowed.has(tool.name) && re.test(tool.name + ' ' + tool.description)));
    return match ? hint + '\n查询外部记录时先用 tool_search 搜索「' + match[0] + '」，下一步核实并使用匹配的查询工具。没有匹配项时说明所缺信息，不通过本地文件或命令猜测外部记录。' : hint;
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
    description: '在本轮已授权的本地工具索引中按名称、分类或关键词搜索，最多加载 5 个工具。只查工具，不查用户数据。',
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 120 }) }),
    async execute(_, input) {
      const { query } = input as { query: string };
      const matches = current()?.search(query) ?? [];
      return { content: [{ type: 'text', text: matches.length ? JSON.stringify(matches) : '本轮可用的工具中没有匹配项，请勿扩大范围。' }], details: { matches } };
    },
  };
}
