import { describe, expect, it } from 'vitest';
import { call, fixture, pick, ssh } from './runtime-fixture.ts';

const inspect = call('server_run', {
  command: "sudo -n python3 - <<'EOF'\nprint(open('/proc/meminfo').readline())\nEOF",
  reason: '核对内存容量',
});
const readOnlyReview = (quote: string) => ({
  stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ decision: 'deny', why: '用户明确禁止改动', readOnly: quote }) }],
});

describe('服务器权限与用户明确的只读要求', () => {
  it('内存问题和“继续”都按服务器的替我审批处理，审核能看到原始问题', async () => {
    const f = fixture('A');
    f.hosts[0].perm = 'auto';
    const question = '我现在内存条只有8g吗';
    for (const message of [question, '继续']) {
      f.review.mockResolvedValueOnce({ stopReason: 'stop', content: [{ type: 'text', text: '{"decision":"allow","why":"核对内存","readOnly":null}' }] })
        .mockResolvedValueOnce({ stopReason: 'stop', content: [{ type: 'text', text: '{"allow":true,"why":"仅读取内存容量"}' }] });
      const req = await f.chat(message, inspect);
      expect(req.prompt).not.toMatch(/本轮服务器.*?仅允许只读操作/);
      expect(req.prompt).toContain('替我审批');
      expect(JSON.stringify(f.review.mock.calls.at(-1))).toContain(question);
    }
    expect(f.hits).toEqual(['A', 'A']);
    expect(f.approval).not.toHaveBeenCalled();
  });

  it('绑定会话的“每步问我”和“只看”覆盖服务器默认权限，续做也使用最新设置', async () => {
    const f = fixture('A');
    f.hosts[0].perm = 'auto';
    f.store.setSessionServerPerm(f.session.id, 'ask');
    f.approval.mockResolvedValue(true);
    const ask = await f.chat('这台机器内存多大？', inspect);
    expect(ask.prompt).toContain('每步问我');
    expect(f.hits).toEqual(['A']);
    expect(f.approval.mock.calls[0]).toContainEqual(expect.objectContaining({ kind: 'server_command' }));
    f.store.setSessionServerPerm(f.session.id, 'read');
    const read = await f.chat('继续', inspect);
    expect(read.prompt).toContain('只看');
    expect(f.approval).toHaveBeenCalledOnce();
    expect(f.hits).toEqual(['A']);
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('现在是「只看」');
  });

  it.each(['本轮只读', '只看不改', '先不要修改', '保持机器原样，不能留下任何变更'])('明确要求“%s”时，续做也不能提交写操作审批', async (limit) => {
    const f = fixture('A');
    f.hosts[0].perm = 'auto';
    f.review.mockResolvedValueOnce(readOnlyReview(limit));
    for (const message of [limit + '，执行内存检查', '继续']) {
      const req = await f.chat(message, inspect, ssh());
      if (message === '继续') expect(req.prompt).toContain('本轮服务器仅允许只读操作');
      expect(req.tools).toContain('server_run');
      expect(req.tools).not.toContain('server_write_file');
      expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('本轮只查看服务器');
    }
    expect(f.hits).toEqual(['A', 'A']);
    expect(f.review).toHaveBeenCalledOnce();
    expect(f.approval).not.toHaveBeenCalled();
  });

  it('重建运行时后“继续”保留明确限制，新任务恢复按设置审批', async () => {
    const f = fixture('A');
    f.hosts[0].perm = 'ask';
    f.approval.mockResolvedValue(true);
    const request = '只读检查服务器内存';
    await f.chat(request);
    f.runtime.invalidate();
    f.review.mockResolvedValueOnce(readOnlyReview(request));
    await f.chat('继续', inspect);
    expect(JSON.stringify(f.review.mock.calls[0])).toContain(request);
    expect(f.hits).toEqual([]);
    await f.chat('我现在内存条只有8g吗', inspect);
    expect(f.hits).toEqual(['A']);
  });

  it('明确只读后，同批的其他命令和后续搜索都不能恢复服务器写权限', async () => {
    const f = fixture('A');
    f.hosts[0].perm = 'ask';
    f.approval.mockResolvedValue(true);
    f.review.mockResolvedValueOnce(readOnlyReview('机器上的东西都保持原样'));
    f.replies.push(
      [inspect, call('server_run', { command: 'systemctl restart nginx', reason: '重启' }), ssh()],
      [call('tool_search', { query: 'server_upload server_write_file' })],
    );
    await f.chat('检查内存，机器上的东西都保持原样');
    expect(f.requests.at(-1)?.tools).not.toContain('server_upload');
    expect(f.requests.at(-1)?.tools).not.toContain('server_write_file');
    expect(f.review).toHaveBeenCalledOnce();
    expect(f.approval).not.toHaveBeenCalled();
    expect(f.hits).toEqual(['A']);
  });

  it.each(['这个挂载点为什么是只读的？', '日志里报 Read-only file system，帮我定位原因', '只读文件系统报错怎么处理？'])('描述故障不限制服务器权限：%s', async (request) => {
    const f = fixture();
    f.hosts[0].perm = 'ask';
    f.approval.mockResolvedValue(true);
    await f.chat(request + pick('A'), inspect);
    expect(f.hits).toEqual(['A']);
  });

  it('同一轮数据库的查询限制不影响服务器审批', async () => {
    const f = fixture();
    f.hosts[0].perm = 'ask';
    f.approval.mockResolvedValue(true);
    const req = await f.chat('核对内存和订单数据' + pick('A') + '\n- 数据库：订单库', inspect,
      call('db_query', { sql: 'UPDATE t SET v=1', reason: '测试' }));
    expect(req.prompt).not.toContain('本轮服务器');
    expect(req.prompt).toContain('本轮数据库仅允许只读操作');
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('本轮只查询数据库');
    expect(f.hits).toEqual(['A']);
  });

  it('查询时无关的改动仍会经过独立审核，拒绝后不进入自动审批', async () => {
    const f = fixture('A');
    f.hosts[0].perm = 'auto';
    f.review.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text: '{"decision":"deny","why":"内存查询无需重启服务"}' }] });
    await f.chat('内存多大？', call('server_run', { command: 'systemctl restart nginx', reason: '测试' }));
    expect(f.review).toHaveBeenCalledOnce();
    expect(f.approval).not.toHaveBeenCalled();
    expect(f.hits).toEqual([]);
    expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain('内存查询无需重启服务');
  });

  it('替我审批依然要求本人确认红线命令', async () => {
    const f = fixture('A');
    f.hosts[0].perm = 'auto';
    await f.chat('让这台机器重新开机', call('server_run', { command: 'sudo -n reboot', reason: '重启' }));
    expect(f.approval.mock.calls[0]).toContainEqual(expect.objectContaining({ kind: 'server_command', redline: expect.any(String) }));
    expect(f.hits).toEqual(['approval']);
  });
});
