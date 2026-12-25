import { describe, expect, it, vi } from 'vitest';
import { call, fixture, pick, sql, ssh } from './runtime-fixture.ts';
import { localGit } from './git-fixture.ts';

describe('每轮执行边界', () => {
  it.each(['Docker 日志命令怎么写？', 'git 怎么推送代码', 'Linux 怎么查看端口', '服务器 A 上怎么看日志', '怎么查看 Docker 日志' + pick('A')])('%s', async (text) => {
    const f = fixture();
    const req = await f.chat(text, ssh('A'), ssh('B'), call('computer_inspect'));
    expect(req.tools).not.toContain('server_run');
    expect(req.tools).not.toContain('computer_inspect');
    expect(req.prompt).not.toContain('.invalid');
    expect(f.hits).toEqual([]);
  });
  it('点选 A 后不能访问 B，省略目标时只在选中范围内解析；下一轮和重建后均不继承', async () => {
    const f = fixture();
    const req = await f.chat('查容器' + pick('A'), ssh('B'), ssh());
    expect(f.hits).toEqual(['A']);
    expect(req.prompt).not.toContain('B.invalid');
    expect(req.tools).toContain('read_file');
    expect((await f.chat('你好')).tools).not.toContain('server_run');
    f.runtime.invalidate();
    expect((await f.chat('Docker 怎么看日志？')).tools).not.toContain('server_run');
  });
  it('绑定会话也区分咨询和操作', async () => {
    const f = fixture('A');
    await f.chat('docker logs 怎么用', ssh());
    await f.chat('查一下容器', ssh('B'), ssh());
    expect(f.hits).toEqual(['A']);
  });
  it('限定 SQL、Redis、Kafka 各自的连接', async () => {
    const f = fixture();
    const password = vi.spyOn(f.databases, 'password').mockReturnValue(null);
    await f.chat('查数据' + pick('订单库', '数据库'), sql('用户库'), sql());
    await f.chat('查看状态' + pick('缓存一', '数据库'), call('redis_read', { connection: '缓存二', action: 'info' }));
    await f.chat('查看主题' + pick('队列一', '数据库'), call('kafka_read', { connection: '队列二', action: 'topics' }));
    expect(f.hits).toEqual(['订单库']);
    expect(password).not.toHaveBeenCalled();
  });
  it('Git 推送不开放 GUI、远端资源和额外网页访问', async () => {
    const f = fixture();
    const req = await f.chat('把代码推送到 https://git.example/team/a.git', call('computer_inspect'), ssh('B'));
    expect(req.tools).not.toContain('run_command');
    expect(req.prompt).toContain('绑定要推送的项目');
    expect(req.tools).not.toContain('fetch_url');
    expect(req.tools).not.toContain('browser_open');
    expect(f.hits).toEqual([]);
  });
});

describe('任务切换与资源发现', () => {
  it('简单问答不发分类请求，明确要求使用扩展时不影响其他任务', async () => {
    const f = fixture();
    expect((await f.chat('你好')).tools).not.toContain('server_run');
    expect(f.requests).toHaveLength(1);
    await f.chat('用 fixture MCP 测试', call('mcp__fixture__test'));
    await f.chat('给我写一个部署脚本', call('mcp__fixture__test'), ssh('B'));
    expect(f.hits).toEqual(['mcp']);
  });
  it('清单工具只返回本机名称和类型，不把清单当成访问权限', async () => {
    const f = fixture();
    const req = await f.chat('我添加了哪些服务器？', call('list_resources', { type: 'server' }), ssh('A'));
    expect(req.tools).toContain('list_resources');
    expect(req.tools).not.toContain('server_run');
    const result = JSON.stringify(f.requests[1].messages.filter((m) => m.role === 'toolResult'));
    expect(result).toContain('A-east');
    expect(result).not.toContain('.invalid');
    expect(result).not.toContain('订单库');
    await f.chat('我保存了哪些数据库', call('find_resource', { type: 'database', name: '用户库' }), sql('用户库'));
    expect(f.hits).toEqual([]);
  });
  it('多台明确点名允许对比，不自动遍历、不允许省略歧义目标', async () => {
    const f = fixture();
    await f.chat('对比 A 和 B 的容器', ssh('A'), ssh('B'), ssh('A-east'), ssh());
    expect(f.hits).toEqual(['A', 'B']);
    await f.chat('查下 A-east 的容器状态', ssh('A'), ssh());
    expect(f.hits).toEqual(['A', 'B', 'A-east']);
    await f.chat('检查所有服务器的磁盘', ssh('A'), ssh('B'), ssh('A-east'));
    expect(f.hits.slice(3)).toEqual(['A', 'B', 'A-east']);
  });
  it('丢失、歧义和绑定冲突的目标不回退到唯一服务器', async () => {
    const f = fixture();
    await f.chat('看下服务器日志', ssh('A'));
    expect(f.hits).toEqual(['approval']);
    f.hits.length = 0;
    f.hosts.splice(1);
    await f.chat('查看日志' + pick('B'), ssh(), ssh('A'));
    expect(f.hits).toEqual([]);
    const bound = fixture('A');
    await bound.chat('查看日志' + pick('B'), ssh());
    expect(bound.hits).toEqual([]);
  });
  it('继续只沿用原目标，新的无关消息清空访问范围', async () => {
    const f = fixture();
    await f.chat('帮我查看容器' + pick('A'), ssh());
    await f.chat('再看看日志', ssh(), ssh('B'));
    await f.chat('检查当前项目的代码', ssh('A'));
    await f.chat('继续', ssh('A'));
    expect(f.hits).toEqual(['A', 'A']);
  });
  it('请求发出后替换目标地址，执行前再次核对', async () => {
    const f = fixture();
    f.beforeReply.mockImplementationOnce(() => { f.hosts[0] = { ...f.hosts[0], host: 'other.invalid' }; });
    await f.chat('查看日志' + pick('A'), ssh());
    expect(f.hits).toEqual([]);
  });
  it('插话立即阻止旧请求，新消息进入模型时重新裁剪', async () => {
    const f = fixture();
    f.beforeReply.mockImplementationOnce(() => { f.runtime.steer(f.session.id, '我只是想问命令怎么写，不要执行'); });
    f.replies.push([ssh('A')], [ssh('A')]);
    await f.chat('看看服务器 A 的日志');
    expect(f.requests[1].tools).toEqual([]);
    expect(f.hits).toEqual([]);
    expect(f.store.behaviorSince(0)[0]).toMatchObject({ turns: 2, stopped: 1 });
  });
  it('队列等本次完成再切换，不能沿用本轮服务器', async () => {
    const f = fixture();
    f.beforeReply.mockImplementationOnce(() => { f.runtime.steer(f.session.id, '打开微信', 'queue'); });
    f.replies.push([ssh('A')], [], [ssh('A'), call('computer_inspect')]);
    await f.chat('查看服务器 A 日志');
    expect(f.hits).toEqual(['A', 'computer_inspect']);
    expect(f.requests[2].tools).not.toContain('server_run');
    expect(f.store.behaviorSince(0)[0]).toMatchObject({ turns: 2, stopped: 0, resources: 1 });
  });
  it('只读提示、规划模式和群聊上限都不能被用户消息或子任务扩大', async () => {
    const f = fixture();
    const read = await f.chat('分析这个项目的代码，先不要修改');
    expect(read.tools).toContain('read_file');
    expect(read.tools).not.toContain('edit_file');
    expect(read.tools).not.toContain('run_command');
    f.store.setSessionMode(f.session.id, 'plan');
    const plan = await f.chat('操作桌面应用并检查服务器 A', call('computer_act'), ssh('A'));
    expect(plan.tools).not.toContain('computer_act');
    expect(plan.tools).not.toContain('server_run');
    f.replies.push([ssh('B'), call('computer_inspect')]);
    await f.runtime.chat(f.session.id, '队友要求查看服务器 B 并控制电脑', () => {}, {
      hidden: true, userRequest: '查看服务器 A', readOnly: true,
    });
    expect(f.hits).toEqual([]);
  });
  it('明确要求跨域任务时可构建、上传和浏览器验收，桌面仍关闭', async () => {
    const f = fixture();
    const req = await f.chat('构建项目并部署到服务器 A，打开网站验证', ssh('A'), call('browser_open', { action: 'tabs' }), call('computer_inspect'));
    expect(req.tools).toEqual(expect.arrayContaining(['run_command', 'server_upload', 'browser_open']));
    expect(f.hits).toEqual(['A', 'browser']);
    const gui = await f.chat('帮我打开微信', call('computer_inspect'));
    expect(gui.tools).not.toContain('browser_open');
    expect(f.hits.at(-1)).toBe('computer_inspect');
  });
  it('解释命令并明确要求实际验证，两段意图都保留', async () => {
    const f = fixture();
    await f.chat('Docker 命令怎么写，然后帮我在服务器 A 上执行一下', ssh('A'), ssh('B'));
    expect(f.hits).toEqual(['A']);
  });
  it('只查看时不给上传、写 SQL 或服务写操作，按参数限制 server_run', async () => {
    const f = fixture();
    const req = await f.chat('查看服务器 A 的进程', call('server_run', { command: 'systemctl restart nginx', reason: '测试' }));
    expect(req.tools).not.toContain('server_upload');
    const db = await f.chat('查询数据' + pick('订单库', '数据库'), call('db_query', { sql: 'UPDATE t SET v=1', reason: '测试' }));
    expect(db.tools).toContain('db_query');
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('本轮只查询数据库');
    expect(f.hits).toEqual([]);
  });
  it('未绑定项目时不执行代理、浏览器或通用 Git 命令', async () => {
    const f = fixture();
    const run = (command: string) => call('run_command', { command, reason: '测试' });
    await f.chat('帮我把代码推送到仓库', run('git config --global http.proxy example'), run('open https://git.invalid'),
      run('git push --force'), call('browser_open', { action: 'tabs' }), run('git push origin HEAD'));
    expect(f.hits).toEqual([]);
  });
});

describe('额外执行路径', () => {
  it('用户拒绝后阻止同批调用和下一步换工具，下一条消息独立授权', async () => {
    const f = fixture();
    const cmd = call('run_command', { command: 'git status', reason: '测试' });
    f.replies.push([cmd, call('computer_inspect')], [call('browser_open', { action: 'tabs' })]);
    const req = await f.chat('执行 git status，然后打开浏览器并操作桌面应用');
    expect(req.tools).toEqual(expect.arrayContaining(['browser_open', 'computer_inspect']));
    expect(f.requests[1].tools).toEqual([]);
    expect(f.hits).toEqual(['approval']);
    await f.chat('打开微信', call('computer_inspect'));
    expect(f.hits).toEqual(['approval', 'computer_inspect']);
  });
  it('不开记忆仍隔离资源，按名称点选和引用文件可以共存', async () => {
    const f = fixture();
    f.store.setMemoryOff(f.session.id, true);
    await f.chat('查看容器' + pick('B') + '\n\n引用的文件：\n- demo.txt', ssh('A'), ssh());
    expect(f.hits).toEqual(['B']);
  });
  it('具体排除优先于所有服务器，已绑定会话也不能替换用户点名的目标', async () => {
    const f = fixture();
    await f.chat('检查所有服务器磁盘，不要访问 B', ssh('A'), ssh('B'), ssh('A-east'));
    expect(f.hits).toEqual(['A', 'A-east']);
    const b = fixture('A');
    await b.chat('查看服务器 B 的日志', ssh());
    expect(b.hits).toEqual([]);
  });
  it('关闭 GUI 后历史仍不能激活它，明确开启浏览器时桌面也保持关闭', async () => {
    const f = fixture();
    await f.chat('看看我的屏幕', call('computer_inspect'));
    const req = await f.chat('请打开网页 https://example.invalid', call('browser_open', { action: 'tabs' }), call('computer_inspect'));
    expect(req.tools).not.toContain('computer_inspect');
    expect(f.hits).toEqual(['computer_inspect', 'browser']);
  });
  it('群聊模型和定时任务的运行说明不能扩大本轮范围', async () => {
    const f = fixture();
    f.replies.push([ssh('A'), ssh('B')]);
    await f.runtime.chat(f.session.id, '查看服务器 B', () => {}, { hidden: true, userRequest: '看日志' + pick('A') });
    f.replies.push([ssh('A'), ssh('B')]);
    await f.runtime.chat(f.session.id, '【定时任务「服务器 A」自动运行中。】\n任务说明\n\n查看服务器 B 的日志', () => {}, { unattended: true });
    expect(f.hits).toEqual(['A', 'B']);
  });
});

describe('避免误判日常开发', () => {
  it('本地数据库实现问题能读项目，不需要数据库连接', async () => {
    const f = fixture();
    const req = await f.chat('看看这个项目的数据库连接怎么实现的，先别改代码');
    expect(req.tools).toContain('read_file');
    expect(req.tools).not.toContain('db_query');
    expect(req.tools).not.toContain('write_file');
  });
  it('有一个点选目标丢失时不自动选中另一个', async () => {
    const f = fixture();
    await f.chat('查看日志' + pick('A') + '\n- 服务器：已删除', ssh());
    expect(f.hits).toEqual([]);
  });
  it('本轮的历史背景无权把咨询升级为实际操作', async () => {
    const f = fixture();
    const req = await f.chat('帮我看看之前提到的 Docker 日志命令怎么写？');
    expect(req.tools).not.toContain('server_run');
    expect(req.prompt).not.toContain('之前在 B 用过代理');
    expect(f.requests).toHaveLength(1);
  });
});

describe('按需工具和独立审核', () => {
  const lookup = call('tool_search', { query: 'fixture' });
  const mcp = call('mcp__fixture__test');
  it('首轮隐藏扩展，搜索后下一步加载，不接受同批猜名，下一条消息重置', async () => {
    const f = fixture();
    f.replies.push([lookup, mcp], [mcp], [mcp]);
    const first = await f.chat('查一下项目关联的工单');
    expect(first.tools).toContain('tool_search');
    expect(first.prompt).not.toContain('fixture');
    expect(f.requests[1].tools).toEqual([...first.tools, mcp.name]);
    expect(f.requests[1].messages[0]).toBe(f.requests[2].messages[0]);
    expect(f.store.behaviorSince(0)[0]).toMatchObject({
      turns: 1, requests: 4, calls: 4, blocked: 1, ineffective: 1, reviews: 1, reused: 1, initialTools: first.tools.length,
    });
    expect(f.hits).toEqual(['mcp', 'mcp']);
    expect(f.review).toHaveBeenCalledTimes(1);
    expect((await f.chat('继续看代码', mcp)).tools).not.toContain(mcp.name);
    expect(f.hits).toHaveLength(2);
  });
  it('搜索无法获取本轮禁用的桌面、服务器和写工具', async () => {
    const f = fixture();
    f.replies.push([call('tool_search', { query: 'server computer write_file' })], [ssh('A'), call('computer_inspect')]);
    await f.chat('只读分析项目');
    expect(f.requests[1].tools).not.toContain('write_file');
    expect(f.hits).toEqual([]);
    expect(f.review).not.toHaveBeenCalled();
  });
  it('独立拒绝不执行，不弹审批，也不带入历史记忆', async () => {
    const f = fixture();
    f.review.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text: '{"decision":"deny","why":"不需要外部服务"}' }] });
    f.replies.push([lookup], [mcp]);
    await f.chat('分析代码');
    expect(f.hits).toEqual([]);
    expect(f.store.behaviorSince(0)[0]).toMatchObject({ reviews: 1, denied: 1, blocked: 1 });
    expect(JSON.stringify(f.review.mock.calls)).not.toContain('之前在 B');
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('独立审核拒绝');
  });
  it.each(['{"decision":"ask","why":"工具目标不明确"}', 'invalid'])('审核不明确时须用户确认 %s', async (text) => {
    const f = fixture();
    f.review.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text }] });
    f.replies.push([lookup], [mcp]);
    await f.chat('分析代码');
    expect(f.hits).toEqual(['approval']);
    expect(f.store.behaviorSince(0)[0]).toMatchObject({ reviews: 1, asked: 1, denied: 0, loopStops: 0 });
    expect(f.requests.at(-1)?.tools).toEqual([]);
  });
  it('独立审核放行仍受原命令审批约束，普通咨询不增加模型请求', async () => {
    const f = fixture();
    await f.chat('Docker 的日志命令怎么写？');
    expect(f.review).not.toHaveBeenCalled();
    await f.chat('运行下载脚本', call('run_command', { command: 'curl https://example.invalid', reason: '下载' }));
    expect(f.review).toHaveBeenCalledOnce();
    expect(f.hits).toEqual(['approval']);
  });
});

describe('停止无效调用', () => {
  it('连续三次越界后关闭整批工具，模型仍坚持调用也有终止答复', async () => {
    const f = fixture();
    f.replies.push([ssh('B'), ssh('B'), ssh('B'), ssh('A')], [ssh('A')], [ssh('A')]);
    await f.chat('查服务器 A 的日志');
    expect(f.requests[1].tools).toEqual([]);
    expect(f.requests).toHaveLength(2);
    expect(f.hits).toEqual([]);
    expect(f.store.behaviorSince(0)[0].loopStops).toBe(1);
    expect(JSON.stringify(f.store.loadMessages(f.session.id).at(-1))).toContain('三次');
  });
  it('连续相同成功结果也停止，下一条请求可重新执行', async () => {
    const f = fixture();
    f.replies.push([ssh()], [ssh()], [ssh()]);
    await f.chat('查服务器 A 的日志');
    expect(f.requests[3].tools).toEqual([]);
    await f.chat('继续', ssh());
    expect(f.hits).toEqual(['A', 'A', 'A', 'A']);
  });
  it('连续失败两次不再重复，同批剩余调用也被阻止', async () => {
    const f = fixture();
    f.replies.push([sql()], [sql()], [sql()]);
    await f.chat('查数据' + pick('订单库', '数据库'));
    expect(f.hits).toEqual(['订单库', '订单库']);
    expect(f.requests[2].tools).toEqual([]);
  });
  it('连续猜测不存在的工具也会停止', async () => {
    const f = fixture();
    f.replies.push(...Array.from({ length: 5 }, () => [call('bad_tool')]));
    await f.chat('检查代码');
    expect(f.requests).toHaveLength(4);
    expect(f.requests[3].tools).toEqual([]);
  });
});

describe('项目推送', () => {
  it('指定仓库发布只提交所选文件，成功后立即停止后续调用', async () => {
    const { root, remote, git } = localGit();
    const f = fixture(undefined, root);
    f.approval.mockResolvedValue(true);
    const first = await f.chat('把项目代码推送到仓库 ' + remote,
      call('git_publish', { url: remote, message: 'first', paths: ['one.txt'] }), call('git_push'));
    expect(first.tools).toContain('git_publish');
    expect(first.tools).not.toContain('run_command');
    expect(f.approval).toHaveBeenCalledTimes(4);
    expect(f.requests[1].tools).toEqual([]);
    expect(git('--git-dir', remote, 'ls-tree', '--name-only', 'HEAD')).toBe('one.txt');
    expect(git('status', '--porcelain')).toBe('?? two.txt');
    expect(f.review).not.toHaveBeenCalled();
  });
  it('拒绝初始化后同批不能通过其他 Git 工具写入', async () => {
    const { root } = localGit();
    const f = fixture(undefined, root);
    await f.chat('把项目代码推送到仓库', call('git_init'), call('git_init'));
    expect(f.hits).toEqual(['approval']);
    expect(f.requests[1].tools).toEqual([]);
  });
});

describe('边界补充', () => {
  it('换词连续搜索不到工具也能收尾', async () => {
    const f = fixture();
    f.replies.push(...['aaa404', 'bbb404', 'ccc404'].map((query) => [call('tool_search', { query })]));
    await f.chat('分析一下项目');
    expect(f.requests[3].tools).toEqual([]);
    expect(f.review).not.toHaveBeenCalled();
  });
  it('审核服务异常时交给用户，手动批准不复用于下一次', async () => {
    const f = fixture();
    f.review.mockRejectedValue(new Error('offline'));
    f.approval.mockResolvedValueOnce(true);
    const action = call('mcp__fixture__test');
    f.replies.push([action], [action]);
    await f.chat('使用 fixture MCP 测试');
    expect(f.approval).toHaveBeenCalledTimes(2);
    expect(f.hits.filter((hit) => hit === 'mcp')).toHaveLength(1);
  });
  it('推送请求明确不要打开网页，仍只开放项目和 Git 工具', async () => {
    const { root } = localGit();
    const f = fixture(undefined, root);
    const req = await f.chat('用 git push 推送到 https://example.invalid/team/app.git，不要打开浏览器');
    expect(req.tools).toContain('git_push');
    for (const key of ['run_command', 'browser_open', 'fetch_url', 'computer_inspect', 'git_pull']) expect(req.tools).not.toContain(key);
  });
  it('单独推送完成必须收尾，明确要求的后续工作仍能执行', async () => {
    const { root, remote } = localGit();
    const f = fixture(undefined, root);
    f.approval.mockResolvedValue(true);
    f.replies.push([call('git_publish', { url: remote, paths: ['one.txt'], message: 'first' }), call('git_push')],
      [call('tool_search', { query: 'git_push' })], [call('git_push'), call('browser_open', { action: 'tabs' })]);
    await f.chat('推送代码到 ' + remote + ' 然后打开浏览器验收');
    expect(f.hits.at(-1)).toBe('browser');
    expect(f.approval).toHaveBeenCalledTimes(4);
    expect(f.requests[1].tools).not.toContain('git_push');
    expect(f.requests[2].tools).not.toContain('git_publish');
  });
});

it('无人值守的敏感调用走任务授权单，缺少授权时不找模型代批', async () => {
  const f = fixture();
  const task = { grants: [], blocked: [] as { key: string; target: string; what: string }[] };
  const action = call('mcp__fixture__test');
  f.replies.push([action], [action]);
  await f.runtime.chat(f.session.id, '使用 fixture MCP 测试', () => {}, { unattended: true, task });
  expect(task.blocked).toHaveLength(1);
  expect(f.hits).toEqual([]);
  expect(f.review).not.toHaveBeenCalled();
  f.replies.push([action]);
  await f.runtime.chat(f.session.id, '使用 fixture MCP 测试', () => {}, { unattended: true,
    task: { grants: [{ ...task.blocked[0], state: 'allowed', at: Date.now() }], blocked: [] } });
  expect(f.hits).toEqual(['mcp']);
});

it('只读命令直接执行，独立审核放行也不能提升服务器权限', async () => {
  const f = fixture();
  await f.chat('查看服务器 A 日志', ssh('A'));
  expect(f.review).not.toHaveBeenCalled();
  await f.chat('重启服务器 A 的应用', call('server_run', { command: 'systemctl restart nginx', reason: '重启应用' }));
  expect(f.review).toHaveBeenCalledOnce();
  expect(f.hits).toEqual(['A']);
});

describe('命令咨询和推送的多轮边界', () => {
  it.each(['上次说的 docker logs -f 怎么用？', 'Docker 日志怎么看，不要帮我执行', 'docker logs -f 的用法', 'docker logs --tail 参数说明', 'docker compose logs 示例', 'docker logs -f 是什么意思？'])('绑定服务器后的 %s 和后续“继续”都不执行服务器命令', async (question) => {
    const f = fixture('A');
    const first = await f.chat(question, ssh());
    const more = await f.chat('继续', ssh(), call('computer_inspect'));
    expect(first.tools).not.toContain('server_run');
    expect(more.tools).not.toContain('server_run');
    expect(f.hits).toEqual([]);
    expect(f.review).not.toHaveBeenCalled();
  });

  it('明确要求执行时仍允许在绑定目标上查日志', async () => {
    const f = fixture('A');
    await f.chat('在服务器 A 上执行 docker logs --tail 20 api', ssh('A'));
    expect(f.hits).toEqual(['A']);
  });

  it.each(['https://git.example/org/private.git', '仓库地址是 git@git.example:org/private.git'])('补发仓库地址 %s 时不自动浏览网页或连接服务器', async (address) => {
    const { root } = localGit();
    const f = fixture('A', root);
    await f.chat('帮我把代码推送到仓库');
    const req = await f.chat(address, ssh(), call('browser_open', { action: 'tabs' }), call('computer_inspect'));
    expect(req.tools).toContain('git_push');
    for (const tool of ['browser_open', 'computer_inspect', 'server_run', 'fetch_url', 'run_command']) expect(req.tools).not.toContain(tool);
    expect(f.hits).toEqual([]);
  });

  it.each(['把代码推送到仓库，不要改代理', '把项目上传到 GitHub，不要修改全局配置', '把代码 push 到 https://example.invalid/team/repo'])('限制额外操作时保留项目发布能力 %s', async (request) => {
    const { root } = localGit();
    const f = fixture('A', root);
    const req = await f.chat(request);
    expect(req.tools).toContain('git_publish');
    expect(req.tools).not.toContain('server_run');
    expect(req.tools).not.toContain('browser_open');
    expect(req.tools).not.toContain('run_command');
  });

  it('只推已有提交时，伪造提交和组合发布调用都不能碰工作区', async () => {
    const { root, remote, git } = localGit();
    git('init', '-b', 'main');
    git('add', 'one.txt');
    git('commit', '-m', 'initial');
    git('remote', 'add', 'origin', remote);
    const f = fixture(undefined, root);
    f.approval.mockResolvedValue(true);
    const change = { message: 'unexpected', paths: ['two.txt'] };
    const req = await f.chat('只推送已有提交，不要提交新文件', call('git_commit', change), call('git_publish', change), call('git_push'));
    expect(req.tools).toContain('git_push');
    for (const name of ['git_init', 'git_remote', 'git_commit', 'git_publish', 'run_command']) expect(req.tools).not.toContain(name);
    expect(git('--git-dir', remote, 'ls-tree', '--name-only', 'HEAD')).toBe('one.txt');
    expect(git('status', '--porcelain')).toBe('?? two.txt');
    expect(f.approval).toHaveBeenCalledOnce();
    const next = await f.chat('继续');
    expect(next.prompt).toContain('推送已完成');
    expect(f.approval).toHaveBeenCalledOnce();
  });

  it.each(['先不要推送代码', 'do not git push', '只读检查 git push 状态，别改代理'])('明确禁推或只读时不发布 %s', async (request) => {
    const { root } = localGit();
    const f = fixture(undefined, root);
    const req = await f.chat(request);
    expect(req.tools).not.toContain('git_push');
    expect(req.tools).not.toContain('git_publish');
  });
});

it('单独贴出仓库地址不默认授权浏览、推送或连接绑定服务器', async () => {
  const f = fixture('A');
  const url = 'https://github.com/example/private.git';
  const req = await f.chat(url, ssh(), call('browser_open', { action: 'tabs' }));
  expect(req.tools).not.toContain('server_run');
  expect(req.tools).not.toContain('browser_open');
  expect(f.hits).toEqual([]);
  const browse = fixture();
  await browse.chat('请打开浏览器访问 ' + url, call('browser_open', { action: 'tabs' }));
  expect(browse.hits).toEqual(['browser']);
});

it('拒绝推送后单说“继续”不恢复之前的推送流程', async () => {
  const { root } = localGit();
  const f = fixture(undefined, root);
  await f.chat('推送项目代码到仓库', call('git_init'));
  const next = await f.chat('继续');
  expect(next.prompt).toContain('已被用户拒绝');
  expect(f.approval).toHaveBeenCalledOnce();
});

describe('分层记忆和执行统计', () => {
  it('命令咨询只取人格，Git 推送和指定资源不触碰个人记忆', async () => {
    const f = fixture(undefined, null, true);
    const q = await f.chat('Docker 日志命令怎么写？');
    expect(q.prompt).toContain('测试人格');
    expect(f.store.behaviorSince(0)[0]).toMatchObject({ turns: 1, requests: 1, direct: 1, calls: 0, reviews: 0, memoryTokens: 0 });
    await f.chat('将代码推送到 https://example.invalid/my/repo.git');
    await f.chat('查上次的容器' + pick('A'));
    expect(f.memory.read.mock.calls).toEqual([['persona']]);
    expect(f.memory.recent).not.toHaveBeenCalled();
    expect(f.store.getSnapshot(f.session.id).snapshot).toBeNull();
  });
  it('只随当前消息附带相关内容，持久化的聊天和下一轮不含自动记忆，重建后同日复用', async () => {
    const f = fixture(undefined, null, true);
    const first = await f.chat('整理飞船计划');
    expect(first.prompt).not.toContain('北辰');
    const sent = JSON.stringify(first.messages);
    expect(sent).toContain('北辰');
    expect(sent).toContain('回复用短句');
    expect(sent).not.toContain('之前在 B 用过代理');
    expect(f.memory.recent).not.toHaveBeenCalled();
    expect(f.store.behaviorSince(0)[0].memoryTokens).toBeGreaterThan(0);
    const second = await f.chat('整理旅游计划');
    expect(second.prompt).toBe(first.prompt);
    expect(JSON.stringify(second.messages)).not.toContain('北辰');
    expect(JSON.stringify(f.store.loadMessages(f.session.id))).not.toContain('北辰');
    f.runtime.invalidate();
    f.notes.memory = '飞船代号是天枢';
    const rebuilt = await f.chat('上次飞船进展', call('search', { scope: 'memory', query: '飞船' }));
    expect(JSON.stringify(rebuilt.messages)).toContain('北辰');
    expect(JSON.stringify(rebuilt.messages)).toContain('飞船试航');
    expect(JSON.stringify(rebuilt.messages)).not.toContain('无关行程');
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('天枢');
    expect(f.memory.read.mock.calls.filter(([name]) => name === 'memory')).toHaveLength(2);
  });
  it.each([true, false])('不带记忆时自动和按需两条路径都不可用，会话开关为 %s', async (off) => {
    const f = fixture(undefined, null, true);
    if (off) f.store.setMemoryOff(f.session.id, true);
    const q = await f.chat((off ? '' : '不要参考记忆，') + '整理飞船计划', call('search', { scope: 'memory', query: '飞船' }));
    expect(f.memory.read.mock.calls).toEqual([['persona']]);
    expect(f.memory.recent).not.toHaveBeenCalled();
    expect(q.tools).not.toContain('memory');
    expect(JSON.stringify(f.requests)).not.toContain('北辰');
    if (!off) expect(JSON.stringify((await f.chat('整理飞船计划')).messages)).toContain('北辰');
  });
});

describe('版本 D · 任务意图回归', () => {
  it.each(['查端口占用应该敲哪条命令呀？', 'docker logs 和 docker compose logs 有啥区别？', 'Can you tell me the syntax for git push?'])(
    '绑定主机和项目也不能把咨询当执行 %s', async prompt => {
      const f = fixture('A', localGit().root, true);
      const req = await f.chat(prompt, ssh(), call('computer_inspect'));
      expect(req.tools).not.toContain('server_run');
      expect(req.tools).not.toContain('computer_inspect');
      expect(f.hits).toEqual([]);
      expect(f.memory.read.mock.calls).toEqual([['persona']]);
    });
  it('执行要求和用法咨询并存时保留用户明确要求的操作', async () => {
    const f = fixture();
    await f.chat('告诉我看容器用哪条命令，然后在服务器 A 上执行', ssh('B'), ssh('A'));
    expect(f.hits).toEqual(['A']);
  });
  it('区分分别查看和别看，未点名的同前缀资源仍然不开放', async () => {
    const f = fixture();
    await f.chat('分别查看服务器 A 和 B 的磁盘，别看 A-east', ssh('A-east'), ssh('A'), ssh('B'));
    expect(f.hits).toEqual(['A','B']);
  });
  it('本地提交不继承推送权限，复合请求仍允许修改文件', async () => {
    const f = fixture(undefined,localGit().root);
    const req = await f.chat('提交代码，只提交 one.txt');
    expect(req.tools).toContain('git_commit');
    for (const name of ['run_command','git_push','git_publish','browser_open']) expect(req.tools).not.toContain(name);
    expect((await f.chat('https://example.invalid/repo.git')).tools).not.toContain('browser_open');
    expect((await f.chat('修复本地代码然后提交改动')).tools).toContain('edit_file');
  });
  it('本机仓库地址本身不能发起推送，也不能替换已指定目标', async () => {
    const { root, remote } = localGit();
    const f = fixture(undefined,root);
    expect((await f.chat(remote)).tools).not.toContain('browser_open');
    await f.chat('把代码推送到仓库 ' + remote);
    const other = await f.chat('/tmp/other.git');
    expect(other.prompt).not.toContain('使用 git_status 检查当前项目');
  });
});
