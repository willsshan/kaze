import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture as runtimeFixture, call } from './runtime-fixture.ts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Store } from '../src/store.ts';
import { Approvals } from '../src/agent/approvals.ts';
import { Questions } from '../src/agent/questions.ts';
import { createApp } from '../src/server.ts';
import { Changes } from '../src/workspace/changes.ts';
import type { BoardSession } from '../src/session-board.ts';

const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.db.close(); });
function fixture() {
  const store = new Store(':memory:');
  stores.push(store);
  const approvals = new Approvals();
  const questions = new Questions();
  const active = new Set<string>();
  const runtime = { boardTurns: () => new Map([...active].map(id => [id, { at: 123, prompt: '当前任务' }])) };
  const app = createApp({ token: 'test', store, approvals, questions, runtime, groupChat: { busyIds: () => [] } } as never);
  const headers = { authorization: 'Bearer test', 'content-type': 'application/json' };
  const read = async (since = '') => (await app.request('/session-board?since=' + encodeURIComponent(since), { headers })).json() as Promise<{ rows: BoardSession[]; version: string }>;
  const answer = (path: string, data: unknown) => app.request(path, { method: 'POST', headers, body: JSON.stringify(data) });
  return { store, approvals, questions, active, read, answer, app, headers };
}

describe('会话看板', () => {
  it('汇总真实会话，排除空对话和群聊子会话，支持首次回答和增量刷新', async () => {
    const { store, app, read, active } = fixture();
    expect((await app.request('/session-board')).status).toBe(401);
    const a = store.createSession('kaze', '测试');
    const b = store.createSession('other', '报告', '/project');
    store.createSession('kaze', '空对话');
    const group = store.createSession('group', '话题');
    const child = store.createSession('other', '子对话', null, group.id);
    active.add(child.id);
    active.add(a.id);
    store.appendGroupMessage(group.id, { speaker: 'other', kind: 'agent', text: '已整理' });
    store.appendMessages(b.id, [{ role: 'user', content: '写周报' }, { role: 'assistant', stopReason: 'stop', content: [{type:'thinking', thinking:'内部推理'}, { type:'text', text:'已写好' }] }] as never, 0);
    new Changes(store.db).record({sessionId:b.id,root:'/project',path:'周报.md',before:null,after:'报告正文'});
    const result = await read();
    expect(result.rows).toHaveLength(3);
    expect(JSON.stringify(result)).not.toMatch(/内部推理|报告正文/);
    expect(result.rows.find(s => s.id === a.id)).toMatchObject({ status:'running', prompt:'当前任务', updatedAt:123 });
    expect(result.rows.find(s => s.id === b.id)).toMatchObject({ status:'done', agentId:'other', summary:'已写好', prompt:'写周报', changedFiles:1, lastFile:'周报.md' });
    expect(result.rows.find(s => s.id === group.id)).toMatchObject({ status:'done', summary:'已整理' });
    expect((await read(result.version)).rows).toBeNull();
    active.delete(a.id);
    expect((await read(result.version)).rows).toHaveLength(2);
  });

  it('同一群聊并发审批归入一张卡，保留每位申请人，沿用红线校验和过期检查', async () => {
    const { store, approvals, read, answer, active, app, headers } = fixture();
    const topic = store.createSession('group');
    const child = store.createSession('worker', '子对话', null, topic.id);
    active.add(topic.id);
    const a = approvals.request(child.id, {kind:'server_command', server:'1', serverName:'生产一', env:'prod', command:'示例', reason:'测试', prefix:'示例', redline:'需确认'}, () => {});
    const b = approvals.request(child.id, {kind:'file_write',path:'x',summary:'新增',isNew:true,diff:'+x'}, () => {});
    const { rows, version } = await read();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({id:topic.id, status:'approve'});
    expect(rows[0].requests).toHaveLength(2);
    expect(rows[0].requests[0].agentId).toBe('worker');
    expect(await (await app.request('/session-board?count=1', {headers})).json()).toEqual({count:1});
    const [first, second] = rows[0].requests.map(r => '/approvals/' + r.event.id);
    expect((await answer(first,{approve:true,confirm:'名称不匹配'})).status).toBe(400);
    expect((await read(version)).rows).toBeNull();
    expect((await answer(first,{approve:true,confirm:'生产一'})).status).toBe(200);
    expect(await a).toBe(true);
    expect((await answer(first,{approve:true})).status).toBe(404);
    expect((await read(version)).rows[0].requests).toHaveLength(1);
    await answer(second,{approve:false});
    expect(await b).toBe(false);
    expect((await read()).rows[0].status).toBe('running');
  });

  it('问题回复交还原提问，取消后移除待处理状态', async () => {
    const { store, questions, read, answer, active } = fixture();
    const {id} = store.createSession();
    active.add(id);
    const ask = [{question:'范围',options:['今天','本周']}];
    const response = questions.ask(id,ask,()=>{});
    const {rows} = await read();
    expect(rows[0].status).toBe('reply');
    await answer('/questions/'+rows[0].requests[0].event.id,{answers:{范围:['本周']}});
    expect(await response).toEqual({范围:['本周']});
    const controller = new AbortController();
    const cancelled = questions.ask(id,ask,()=>{},controller.signal);
    controller.abort();
    expect(await cancelled).toBeNull();
    expect((await read()).rows[0].requests).toEqual([]);
  });

  it('区分已停止、失败、未完成和待接力，后续正常回答覆盖上一轮状态', async () => {
    const {store,read,app,headers} = fixture();
    const a = store.createSession(), b = store.createSession(), c = store.createSession(), d = store.createSession('group');
    store.appendMessages(a.id,[{role:'assistant',content:'半条回复'}] as never,0,'stopped');
    store.appendMessages(b.id,[{role:'kazeVerification',state:'failed',content:'测试失败'}] as never,0);
    store.appendMessages(c.id,[{role:'assistant',stopReason:'length',content:'被截断'}] as never,0);
    const seq = store.appendGroupMessage(d.id,{speaker:'kaze',kind:'cap',text:''});
    const {rows} = await read();
    expect([a,b,c,d].map(r=>rows.find(x=>x.id===r.id)?.status)).toEqual(['stopped','failed','incomplete','relay']);
    expect(await (await app.request('/session-board?count=1', {headers})).json()).toEqual({count:1});
    store.setGroupMessageMeta(d.id,seq,{done:'结束接力'});
    store.appendMessages(a.id,[{role:'assistant',content:'完成'}] as never,1);
    expect((await read()).rows.filter(x=>x.status==='done')).toHaveLength(2);
  });
});

it.each([true, false])('真实运行中的写入通过看板提交审批后续跑，批准 = %s', async approve => {
  const root = mkdtempSync(join(tmpdir(), 'kaze-board-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const f = runtimeFixture(undefined, root);
  const approvals = new Approvals();
  f.approval.mockImplementation(approvals.request.bind(approvals) as typeof f.approval);
  const app = createApp({ token: 'test', approvals, store: f.store, runtime: f.runtime, groupChat: { busyIds: () => [] } } as never);
  const headers = { authorization: 'Bearer test', 'content-type': 'application/json' };
  const read = async () => (await (await app.request('/session-board', { headers })).json() as { rows: BoardSession[] }).rows[0];
  const turn = async () => (await app.request('/session-board?turn=' + f.session.id, { headers })).json();
  const task = f.chat('写到一个文档里', call('write_file', { path: 'result.md', content: '项目说明' }));
  await vi.waitFor(() => expect(approvals.waiting()).toHaveLength(1));
  const row = await read();
  expect(row).toMatchObject({ id: f.session.id, prompt: '写到一个文档里', status: 'approve' });
  expect(await turn()).toMatchObject({ prompt: row.prompt, at: row.updatedAt });
  expect(existsSync(join(root, 'result.md'))).toBe(false);
  const response = await app.request('/approvals/' + row.requests[0].event.id, {
    method: 'POST', headers, body: JSON.stringify({ approve, remember: false }),
  });
  expect(response.status).toBe(200);
  await task;
  expect(await turn()).toBeNull();
  const result = await read();
  expect(result.requests).toHaveLength(0);
  if (approve) {
    expect(readFileSync(join(root, 'result.md'), 'utf8')).toBe('项目说明');
    expect(result.lastFile).toBe('result.md');
    expect(result.status).toBe('done');
  } else {
    expect(existsSync(join(root, 'result.md'))).toBe(false);
    expect(result.status).toBe('stopped');
  }
});
