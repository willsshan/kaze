import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, fixture, sql } from './runtime-fixture.ts';
import { localGit } from './git-fixture.ts';
import { cleanToolMarkup, ToolMarkupFilter } from '../src/agent/tool-markup.ts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { concurrentSearch } from '../src/workspace/search.ts';
import { actionSummary } from '../src/agent/reviewer.ts';

const markup = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="write_file">private-parameter</｜｜DSML｜｜ invoke>';
describe('DeepSeek 工具协议与正常输出隔离', () => {
  it.each(['<｜｜DSML｜｜ calls>', '<||DSML|| invoke>', '<｜tool▁calls▁begin｜>', '</｜｜DSML｜｜ invoke>'])(
    '任意分块均拦截 %s',
    (marker) => {
      const raw = '正文' + marker + '参数';
      for (let split = 0; split <= raw.length; split++) {
        const f = new ToolMarkupFilter();
        expect(f.push(raw.slice(0, split)) + f.push(raw.slice(split)) + f.end()).toBe('正文');
      }
    },
  );
  it('普通 HTML、比较运算符与 DSML 一词原样显示，过滤器不影响下一条消息', async () => {
    const f = fixture();
    for (const msg of ['已检查。' + markup, '<div>DSML</div> 1 < 3 <<']) {
      f.chunks.push(...msg);
      f.answers.push(msg);
      await f.chat('你好');
    }
    const visible = f.events.flatMap((e) => (e.type === 'delta' ? [e.text] : [])).join('');
    expect(visible).toBe('已检查。<div>DSML</div> 1 < 3 <<');
    expect(JSON.stringify(f.events)).not.toContain('private-parameter');
    expect(JSON.stringify(f.store.loadMessages(f.session.id))).not.toContain('DSML｜');
    expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain('private-parameter');
  });
  it('明确禁止执行且本轮没有工具时直接说明未执行，不解析参数也不重试', async () => {
    const f = fixture();
    f.answers.push(markup);
    await f.chat('只给我命令，不要帮我执行');
    expect(f.requests).toHaveLength(1);
    expect(f.hits).toEqual([]);
    expect(f.runtime.displayMessages(f.session.id).at(-1)?.text).toContain('未执行');
  });
  it('旧会话没有进度时直接继续仍保留正常会话工具，并纠正伪调用', async () => {
    const f = dir();
    f.answers.push(markup, '已继续处理');
    const request = await f.chat('继续');
    expect(request.tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'write_file']));
    expect(f.requests).toHaveLength(2);
    expect(f.runtime.displayMessages(f.session.id).at(-1)?.text).toContain('已继续处理');
  });
  it('写文档时丢弃伪调用，重新请求结构化调用，保留已完成的步骤与写入审批', async () => {
    const f = dir();
    writeFileSync(join(f.root, 'ref.md'), '参考资料');
    f.replies.push([call('read_file', { path: 'ref.md' })], [], [call('write_file', { path: 'result.md', content: '规范' })]);
    f.answers.push(markup, '已写入文档');
    f.chunks.push(...markup);
    await f.chat('写到一个文档里');
    expect(f.requests[0].tools).toContain('write_file');
    expect(f.requests[2].tools).toEqual(f.requests[1].tools);
    expect(f.requests[2].prompt).toContain('结构化工具调用');
    expect(f.requests[2].messages.at(-1)?.role).toBe('toolResult');
    expect(f.requests[3].prompt).toBe(f.requests[1].prompt);
    expect(f.events.filter(e => e.type === 'retry')).toMatchObject([{ attempt: 1, max: 1, resetStep: true }]);
    expect(f.events.flatMap(e => e.type === 'tool' && e.state === 'start' ? [e.name] : [])).toEqual(['read_file', 'write_file']);
    expect(f.approval).toHaveBeenCalledOnce();
    expect(readFileSync(join(f.root, 'result.md'), 'utf8')).toBe('规范');
    expect(JSON.stringify([f.events, f.requests, f.store.loadMessages(f.session.id)])).not.toMatch(/private-parameter|无法识别的工具请求/);
  });
  it('连续伪调用只纠正一次，重新打开后可继续未完成的文档并保持审批约束', async () => {
    const f = dir();
    f.answers.push(markup, markup);
    await f.chat('写到一个文档里');
    expect(f.requests).toHaveLength(2);
    expect(f.approval).not.toHaveBeenCalled();
    expect(f.runtime.displayMessages(f.session.id).at(-1)?.text).toMatch(/重试后.*未执行/);
    f.runtime.invalidate();
    const resumed = await f.chat('继续', call('write_file', { path: 'result.md', content: '规范' }));
    expect(resumed.tools).toContain('write_file');
    expect(f.approval).toHaveBeenCalledOnce();
    expect(readFileSync(join(f.root, 'result.md'), 'utf8')).toBe('规范');
    expect(f.store.getWork(f.session.id)).toBeNull();
  });
  it('跨块过滤正文及思考，保留真正的结构化工具调用', () => {
    const tool = call('read_file', { path: 'a.ts' });
    const message = {
      content: [
        { type: 'thinking', thinking: '比较' + markup },
        { type: 'text', text: '说明<｜' },
        { type: 'text', text: markup.slice(2) },
        tool,
      ],
    } as AssistantMessage;
    const clean = cleanToolMarkup(message);
    expect(clean.content.at(-1)).toBe(tool);
    expect(clean.content[0]).toMatchObject({ thinking: '比较' });
    expect(JSON.stringify(clean)).not.toContain('DSML');
  });
  it('用户拒绝优先于模型伪调用', async () => {
    const f = dir();
    f.approval.mockResolvedValue(false);
    f.answers.push(markup);
    await f.chat('创建 a.txt', call('write_file', { path: 'a.txt', content: 'ok' }));
    expect(f.runtime.displayMessages(f.session.id).at(-1)?.text).toContain('拒绝');
    expect(f.events.some(e => e.type === 'retry')).toBe(false);
    expect(f.approval).toHaveBeenCalledOnce();
  });
});

const query = (sql: string, database = '订单库') => call('db_query', { database, sql, reason: '检查连接' });
describe('最小数据库查询', () => {
  it('隐藏结构工具，拒绝扩大范围或拼接 SQL，两个并发探测只连接一次', async () => {
    const f = fixture(undefined, null, false, true);
    const first = await f.chat('查询订单库的连接状态', query('SELECT 1; SHOW TABLES'), sql('订单库'), query(' SELECT 1; '));
    expect(first.tools).toContain('db_query');
    expect(first.tools).not.toContain('db_schema');
    expect(first.prompt).toContain('每个指定的 SQL 连接');
    expect(f.hits).toEqual(['订单库']);
    expect(f.review).not.toHaveBeenCalled();
    await f.chat('继续', sql('订单库'));
    expect(f.hits).toEqual(['订单库', '订单库']);
  });
  it('数据库名称和标识不能用来重复探测，查错目标不会占用正确连接', async () => {
    const f = fixture(undefined, null, false, true);
    const id = f.databases.find('订单库')!.id;
    await f.chat('分别在订单库和用户库执行 SELECT 1', sql('其他库'), sql('订单库'), sql(id), sql('用户库'));
    expect(f.hits.sort()).toEqual(['用户库', '订单库'].sort());
  });
  it('即便 Tool Search 和同批猜名也不能读取元数据', async () => {
    const f = fixture(undefined, null, false, true);
    f.replies.push([call('tool_search', { query: 'db_schema' })], [call('db_schema', { database: '订单库' }), query('SHOW STATUS')]);
    await f.chat('检查订单库的连通性');
    expect(f.requests.every((x) => !x.tools.includes('db_schema'))).toBe(true);
    expect(f.hits).toEqual([]);
  });
  it('明确指定的其他 SQL 和结构任务不被限制为探活', async () => {
    const f = fixture(undefined, null, false, true);
    await f.chat('在订单库执行 SELECT 1 AS ok', query('SELECT 1 AS ok'));
    f.replies.push([call('tool_search', { query: 'db_schema' })]);
    await f.chat('查询订单库的连接状态并查看表结构');
    expect(f.requests.at(-1)?.tools).toContain('db_schema');
    expect(f.hits).toEqual(['订单库']);
  });
});

function dir() {
  const root = mkdtempSync(join(tmpdir(), 'kaze-p1-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  f.approval.mockResolvedValue(true);
  return { ...f, root };
}
describe('项目检索与多步任务', () => {
  it('只合并同一信号的并发搜索，成功和异常均不缓存', async () => {
    const search = concurrentSearch<number>();
    const run = vi.fn(async () => 42);
    const signal = new AbortController().signal;
    const a = search(['a'], signal, run);
    expect(search(['a'], signal, run)).toBe(a);
    expect(search(['a'], new AbortController().signal, run)).not.toBe(a);
    await a;
    await search(['a'], signal, run);
    expect(run).toHaveBeenCalledTimes(3);
    await expect(
      search(['a'], signal, async () => {
        throw Error('stale');
      }),
    ).rejects.toThrow('stale');
    expect(await search(['a'], signal, run)).toBe(42);
  });
  it('追踪依赖时首个 grep 已包含相邻导入，显式零行上下文优先', async () => {
    const f = dir();
    writeFileSync(join(f.root, 'x.ts'), "import {parse} from './parser';\nroute('/api/x',parse);");
    const first = await f.chat('只读追踪 /api/x 对应的处理函数', call('grep', { pattern: '/api/x' }));
    expect(first.prompt).toContain('直接 read_file');
    expect(JSON.stringify(f.requests.at(-1)!.messages)).toContain('./parser');
    await f.chat('只读追踪 /api/x', call('grep', { pattern: '/api/x', context: 0 }));
    expect(JSON.stringify(f.requests.at(-1)!.messages.at(-1))).not.toContain('./parser');
  });
  it('跨文件修改后提示遗漏的交付目标，不自动授权剩余写入', async () => {
    const f = dir();
    for (const path of ['app.ini', 'README.md']) writeFileSync(join(f.root, path), '8080\n');
    const edit = (path: string) => call('edit_file', { path, old_text: '8080', new_text: '9090' });
    f.replies.push(
      [call('read_file', { path: 'app.ini' }), call('read_file', { path: 'README.md' })],
      [edit('app.ini')],
      [edit('README.md')],
    );
    await f.chat('修改 app.ini 并更新 README.md');
    expect(JSON.stringify(f.requests[2].messages)).toContain('还未记录到指定文件的修改：README.md');
    expect(f.approval).toHaveBeenCalledTimes(2);
    for (const path of ['app.ini', 'README.md']) expect(readFileSync(join(f.root, path), 'utf8')).toBe('9090\n');
  });
  it('按能力找到工单查询，下一步才加载，独立审核能看到脱敏的插件描述', async () => {
    const f = dir();
    f.replies.push([call('tool_search', { query: 'project tickets' })], [call('mcp__fixture__test')]);
    const first = await f.chat('查询项目工单');
    expect(first.prompt).toContain('搜索「工单」');
    expect(first.tools).not.toContain('mcp__fixture__test');
    expect(f.requests[1].tools).toContain('mcp__fixture__test');
    expect(f.hits).toEqual(['mcp']);
    expect(JSON.stringify(f.review.mock.calls)).toContain('查询当前项目关联的工单');
    const summary = actionSummary('mcp__a__b', {}, { description: 'token=private-value' });
    expect(summary).not.toContain('private-value');
  });
});

describe('实测复盘', () => {
  it('独立推送发现冲突立即收尾，不再读取仓库内部文件或申请写入', async () => {
    const g = localGit();
    g.git('init', '-b', 'main');
    g.git('remote', 'add', 'origin', g.remote + '.other');
    const f = fixture(undefined, g.root);
    f.replies.push([call('git_status'), call('read_file', { path: '.git/config' })]);
    await f.chat('把代码推送到仓库 ' + g.remote);
    expect(f.requests.at(-1)?.tools).toEqual([]);
    expect(f.approval).not.toHaveBeenCalled();
    expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain(g.remote + '.other');
  });
  it('推送时不通过读取内部配置和上层文件猜测地址', async () => {
    const g = localGit();
    g.git('init', '-b', 'main');
    const f = fixture(undefined, g.root);
    await f.chat('推送当前代码', call('read_file', { path: '.git/config' }), call('read_file', { path: '../x' }));
    expect(f.store.behaviorSince(0)[0].blocked).toBe(2);
  });
  it('明确指定备用远端不因 origin 冲突提前结束', async () => {
    const g = localGit();
    g.git('init', '-b', 'main');
    g.git('remote', 'add', 'origin', g.remote + '.other');
    const f = fixture(undefined, g.root);
    f.approval.mockResolvedValue(true);
    f.replies.push(
      [call('git_status')],
      [call('git_publish', { url: g.remote, remote: 'backup', message: 'first', paths: ['one.txt'] })],
    );
    await f.chat('新增名为 backup 的远端并推送代码到 ' + g.remote);
    expect(g.git('--git-dir', g.remote, 'ls-tree', '--name-only', 'main')).toBe('one.txt');
  });
  it('不把函数调用或展开运算当作改动的文件，仍核对未修改的路径', async () => {
    const f = dir();
    const sentence = '已修改 a.ts，已更新为 Math.min(1, x.includes(2))。已修改为 [...new Set(x)]。';
    f.answers.push(sentence + '已修改 b.ts。');
    await f.chat('修改 a.ts', call('write_file', { path: 'a.ts', content: 'ok' }));
    const answer = f.runtime.displayMessages(f.session.id).at(-1)?.text;
    expect(answer).toContain(sentence);
    expect(answer).toContain('b.ts 的改动');
    expect(answer).not.toContain('已修改 b.ts');
  });
  it('已有 Git 改动可以据实列出，不能据此声称是本轮写入的', async () => {
    const g = localGit();
    g.git('init', '-b', 'main');
    g.git('add', 'one.txt');
    g.git('commit', '-m', 'start');
    writeFileSync(join(g.root, 'one.txt'), 'changed');
    const f = fixture(undefined, g.root);
    f.answers.push('one.txt：已修改，未暂存。已修改 one.txt。');
    await f.chat('只推送已有提交到 origin', call('git_status'));
    const answer = f.runtime.displayMessages(f.session.id).at(-1)?.text;
    expect(answer).toContain('one.txt：已修改，未暂存。');
    expect(answer).not.toContain('已修改 one.txt');
  });
});
