import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { call, fixture, pick, sql, ssh } from './runtime-fixture.ts';

it.each(['数据库里有哪些表', '核对路由' + pick('订单库', '数据库')])('资源意图不隐藏项目工具 %s', async (text) => {
  const root = mkdtempSync(join(tmpdir(), 'kaze-browse-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  const dirs = ['gas-supervision-prototype', 'gas-risk-emergency', 'terminal-monitor', 'gas-app']
    .map((name) => '文安燃气项目-四子系统-原型demo/wenan-' + name + '/src');
  dirs.forEach((dir, i) => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'route-' + i + '.ts'), '');
  });
  const first = await f.chat('浏览四个子系统的 src，' + text, ...dirs.map((dir) => call('list_files', { dir, depth: 2 })));
  expect(first.tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'find_files', 'grep', 'write_file', 'edit_file']));
  const results = JSON.stringify(f.requests[1].messages.filter((m) => m.role === 'toolResult'));
  dirs.forEach((_, i) => expect(results).toContain('route-' + i + '.ts'));
  expect(f.hits).toEqual([]);
});

it.each([true, false])('提到 133-PG（点选=%s）且含“有没有/项目”时不误判为清单查询，直接开放查表并隔离其他库', async (withPick) => {
  const root = mkdtempSync(join(tmpdir(), 'kaze-pg-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  f.databases.add({
    name: '133-PG', kind: 'postgres', host: 'mock.invalid', port: 5432, user: 'fixture',
    database: 'pms', via: null, env: 'prod', perm: 'read', tls: null, version: null,
  });
  const prompt = '有没有一些公用表，就是省市区大家都是用的公共表，这种就没必要再设计了，然后pms库里面的一些表是用户相关的库，也没必要再设计了，你可以去133-PG数据库里看，结合当前项目代码汇总下，形成一个下个项目的规范'
    + (withPick ? pick('133-PG', '数据库') : '');
  const first = await f.chat(prompt, sql('用户库'), sql('133-PG'));
  expect(first.tools).toEqual(expect.arrayContaining(['db_query', 'db_schema', 'list_files', 'read_file', 'write_file']));
  expect(f.hits).toEqual(['133-PG']);
  const inventory = await f.chat('我保存了哪些数据库' + (withPick ? pick('133-PG', '数据库') : ''));
  expect(inventory.tools).toContain('list_resources');
  expect(inventory.tools).not.toContain('db_query');
});

it('未点名数据库时工具仍可发现，调用已保存库前弹出一次确认，确认后立即可查', async () => {
  const f = fixture(undefined, null, false, true);
  f.databases.add({
    name: '133-PG', kind: 'postgres', host: 'mock.invalid', port: 5432, user: 'fixture',
    database: 'pms', via: null, env: 'prod', perm: 'read', tls: null, version: null,
  });
  f.approval.mockResolvedValueOnce(true);
  f.replies.push([call('find_resource', { type: 'database', name: '133-PG' })], [sql('133-PG')]);
  const first = await f.chat('帮我看看数据库里有没有公共表');
  expect(first.tools).toEqual(expect.arrayContaining(['list_resources', 'find_resource', 'db_query', 'db_schema']));
  expect(f.approval).toHaveBeenCalledOnce();
  expect(f.hits).toEqual(['133-PG']);
});

it('涉及数据库时 MCP 工具仍可通过 tool_search 检索和调用，不被资源范围误杀', async () => {
  const f = fixture();
  f.replies.push([call('tool_search', { query: 'mcp' })], [call('mcp__fixture__test')]);
  await f.chat('查一下数据库和工单' + pick('订单库', '数据库'));
  expect(f.requests[1].tools).toContain('mcp__fixture__test');
  expect(f.hits).toEqual(['mcp']);
});

it('不同参数的拒绝不累计成同一操作的循环', async () => {
  const f = fixture();
  await f.chat('查服务器 A 的日志', ssh('B'), ssh('C'), ssh('D'), ssh('A'));
  expect(f.hits).toEqual(['A']);
});

it.each(['继续', '继续上次任务', '接着做刚才没做完的部分'])('旧会话重启或失败后直接继续，保留完整项目工具与历史数据库目标：%s', async (request) => {
  const root = mkdtempSync(join(tmpdir(), 'kaze-legacy-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root, false, true);
  f.approval.mockResolvedValue(true);
  f.databases.add({
    name: '133-PG', kind: 'postgres', host: 'mock.invalid', port: 5432, user: 'fixture',
    database: 'pms', via: null, env: 'prod', perm: 'read', tls: null, version: null,
  });
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/routes.ts'), 'export const routes = []');
  f.store.appendMessages(f.session.id, [
    { role: 'user', content: '帮我梳理四个子系统的路由，再去 133-PG 数据库里看公共表，最后整理成规范', timestamp: 1 },
    { role: 'toolResult', toolName: 'list_files', toolCallId: 'old', isError: true, timestamp: 2,
      content: [{ type: 'text', text: '本轮没有开放该工具。' }] },
    { role: 'user', content: '继续', timestamp: 3 },
  ], 0);
  f.runtime.invalidate();
  const first = await f.chat(
    request,
    call('list_files', { dir: 'src' }),
    call('read_file', { path: 'src/routes.ts' }),
    sql('133-PG'),
    call('write_file', { path: 'spec.md', content: '# 规范' }),
  );
  expect(first.tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'write_file', 'edit_file', 'run_command', 'db_query', 'db_schema']));
  const results = JSON.stringify(f.requests[1].messages.filter((m) => m.role === 'toolResult'));
  expect(results).toContain('export const routes');
  expect(readFileSync(join(root, 'spec.md'), 'utf8')).toBe('# 规范');
  expect(f.hits).toEqual(['133-PG']);
});

it('项目里问“怎么/如何/是什么”不剥夺工具，明确“不要执行”才关闭工具', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kaze-qa-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = fixture(undefined, root);
  expect((await f.chat('这个子系统的路由是怎么配置的？')).tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'grep']));
  expect((await f.chat('只给我命令，不要帮我执行')).tools).toEqual([]);
  expect((await f.chat('继续')).tools).toEqual([]);
});

it('普通会话重启后连续多次继续，始终保留工作区工具且无需任务快照', async () => {
  const f = fixture();
  f.store.appendMessages(f.session.id, [
    { role: 'user', content: '查看项目目录', timestamp: 1 },
    { role: 'toolResult', toolName: 'list_files', toolCallId: 'old', isError: true, timestamp: 2,
      content: [{ type: 'text', text: '已连续三次超出本轮执行范围，停止继续尝试。' }] },
  ], 0);
  for (const request of ['继续', '继续上次任务']) {
    f.runtime.invalidate();
    const first = await f.chat(request);
    expect(first.tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'write_file', 'run_command']));
  }
});
