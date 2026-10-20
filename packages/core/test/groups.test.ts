import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import type { Notes } from '../src/vault/notes.ts';
import { MemoryService } from '../src/memory/memory.ts';
import { Agents, DEFAULT_AGENT } from '../src/agent/agents.ts';
import { Groups, groupSection, isPass, parseMentions, renderDelta } from '../src/group/groups.ts';
import { GroupChat } from '../src/group/chat.ts';
import type { ChatEvent, DisplayMessage, Runtime } from '../src/agent/runtime.ts';
import type { ModelGateway } from '../src/llm/gateway.ts';
import { Background } from '../src/memory/background.ts';

/** 假的 Runtime：每个成员（按名字）按顺序说预先写好的话，记下每次发给它的消息 */
function fakeRuntime(store: Store, agents: Agents, memory: MemoryService, script: Record<string, string[]>) {
  const prompts: { agent: string; text: string }[] = [];
  const said = new Map<string, DisplayMessage[]>();
  const rt = {
    prompts,
    onSpeak: null as null | ((agent: string) => void),
    async chat(id: string, text: string, emit: (e: ChatEvent) => void) {
      const agent = store.getSession(id)!.agentId;
      prompts.push({ agent, text });
      rt.onSpeak?.(agent);
      const reply = script[agents.get(agent)!.name]?.shift() ?? '没有补充';
      emit({ type: 'delta', text: reply });
      said.set(id, [...(said.get(id) ?? []), { role: 'user', text }, { role: 'assistant', text: reply, usage: { input: 10, cacheRead: 0, output: 5, costUsd: 0.001 } }]);
      emit({ type: 'done' });
    },
    displayMessages: (id: string) => said.get(id) ?? [],
    async title() {},
    abort() {},
    memoryOf: (a: Parameters<MemoryService['as']>[0]) => memory.as(a),
    deleteSession: (id: string) => { store.deleteSession(id); return null; },
    reload() {},
  };
  return rt;
}

function fakeGateway(reply: string) {
  const calls: string[] = [];
  const gateway = {
    resolve: () => ({ provider: 'fake', id: 'small' }),
    apiKey: () => 'k',
    record: () => {},
    models: { completeSimple: async (_m: unknown, ctx: { messages: { content: string }[] }) => { calls.push(ctx.messages[0].content); return { content: [{ type: 'text', text: reply }], stopReason: 'stop' }; } },
  } as unknown as ModelGateway;
  return { gateway, calls };
}

function setup(script: Record<string, string[]> = {}, routeReply = '{"who":"小工","why":"问的是工作量"}') {
  const root = join(mkdtempSync(join(tmpdir(), 'kaze-groups-')), 'notes');
  mkdirSync(root, { recursive: true });
  const vault = Vault.init(root);
  const store = new Store(':memory:');
  const journal = new Journal(store.db, join(root, '..', 'blobs'));
  const notes = { vault, available: true, reindexSoon: () => {}, reindexNow: () => {} } as unknown as Notes;
  const memory = new MemoryService(notes, journal);
  const agents = new Agents(store.db);
  const groups = new Groups(store.db);
  const runtime = fakeRuntime(store, agents, memory, script);
  const { gateway, calls } = fakeGateway(routeReply);
  const chat = new GroupChat({ store, runtime: runtime as unknown as Runtime, groups, agents, gateway, notes, journal });
  return { root, store, agents, groups, runtime, chat, memory, calls, notes, journal, gateway };
}

const ids = (store: Store, topic: string) => store.loadGroupMessages(topic).map((m) => `${m.kind}:${m.speaker}`);

describe('群聊的小函数', () => {
  const members = [{ id: 'a', name: '小产', role: '产品经理' }, { id: 'b', name: '小产品', role: '' }, { id: 'c', name: '小设', role: '设计师' }];
  it('@ 谁：按出现的先后，名字长的优先，@所有人 单独标出', () => {
    expect(parseMentions('@小设 @小产 看一下', members)).toEqual({ all: false, ids: ['c', 'a'] });
    expect(parseMentions('@小产品 你来', members).ids).toEqual(['b']);
    expect(parseMentions('＠小产，@小产 重复', members).ids).toEqual(['a']);
    expect(parseMentions('@所有人 评审一下', members)).toEqual({ all: true, ids: [] });
    expect(parseMentions('邮箱 a@b.com 不算', members).ids).toEqual([]);
    // 模型偶尔在 @ 和名字之间多吐几个字符
    expect(parseMentions('@sveč小设 照着出原型', members).ids).toEqual(['c']);
    expect(parseMentions('请 @用户 提供数据', members).ids).toEqual([]);
  });
  it('没有补充', () => {
    expect(isPass('没有补充')).toBe(true);
    expect(isPass('（没有补充。）')).toBe(true);
    expect(isPass('没有补充，但我想说一句')).toBe(false);
  });
  it('发给成员的消息：只给它没看过的、别人说的；说明为什么轮到它；群公告有变化才带', () => {
    const msgs = [
      { seq: 0, speaker: 'user', kind: 'user' as const, text: '@小产 @小设 要不要做预算', meta: {}, createdAt: 0 },
      { seq: 1, speaker: 'a', kind: 'agent' as const, text: '要做，先做总预算', meta: {}, createdAt: 0 },
      { seq: 2, speaker: 'c', kind: 'route' as const, text: 'x', meta: {}, createdAt: 0 },
    ];
    const d = renderDelta({ me: members[2], members, messages: msgs, reason: { kind: 'mention' }, notice: { path: 'Kaze/群聊/产品小组.md', text: '# 产品小组\n## 已定的事\n- 只做总预算' } });
    expect(d).toContain('用户：@小产 @小设 要不要做预算');
    expect(d).toContain('小产（产品经理）：要不要做'.slice(0, 9));
    expect(d).toContain('【群公告（Kaze/群聊/产品小组.md）】');
    expect(d).toContain('用户 @ 了你，现在轮到你（小设）发言。');
    expect(d).not.toContain('route');
    // 自己说过的不再给自己
    const mine = renderDelta({ me: members[0], members, messages: msgs, reason: { kind: 'relay', from: 'c' } });
    expect(mine).not.toContain('先做总预算');
    expect(mine).toContain('小设（设计师） @ 了你');
    expect(renderDelta({ me: members[0], members, messages: [], reason: { kind: 'all' } })).toContain('不要 @ 别人接力');
    expect(groupSection({ group: { name: '产品小组' }, me: members[0], members, noticePath: 'Kaze/群聊/产品小组.md' })).toContain('小产（产品经理）：就是你');
  });
});

describe('群聊', () => {
  it('建群：按模板建好缺的成员，同名的复用；群公告写进笔记文件夹；名字和人数要合法', () => {
    const { chat, agents, root, groups } = setup();
    agents.create({ name: '小设', role: '设计' });
    const { group, created } = chat.createGroup({ name: '产品小组', roles: ['pm', 'designer', 'engineer'], goal: '做出原型' });
    expect(created.map((a) => a.name)).toEqual(['小产', '小工']);
    // 按模板里的顺序，已有的小设直接复用
    expect(group.members.map((id) => agents.get(id)!.name)).toEqual(['小产', '小设', '小工']);
    expect(agents.get(created[0].id)!.role).toBe('产品经理');
    expect(readFileSync(join(root, 'Kaze/群聊/产品小组.md'), 'utf-8')).toContain('- 做出原型');
    expect(readFileSync(join(root, 'Kaze/Agents/小工/人格.md'), 'utf-8')).toContain('不要附和');
    expect(() => chat.createGroup({ name: '产品小组', members: group.members })).toThrow(/已经有/);
    expect(() => chat.createGroup({ name: '一个人', members: [DEFAULT_AGENT] })).toThrow(/至少/);
    expect(groups.of(created[1].id).map((g) => g.name)).toEqual(['产品小组']);
    groups.dropMember(created[1].id);
    expect(groups.get(group.id)!.members).toHaveLength(2);
  });

  it('@ 两个人：按顺序说，后说的看得到前面的话；@ 别人就接力；没 @ 时小模型挑人', async () => {
    const env = setup({ 小产: ['要做，先做总预算。'], 小设: ['同意，首页放进度条。@小工 看看好不好做'], 小工: ['好做，两天。', '两天，下周三上线。'] });
    const g = env.chat.createGroup({ name: '产品小组', roles: ['pm', 'designer', 'engineer'] }).group;
    const [pm, ux, eng] = g.members;
    const topic = env.store.createSession(g.id, '新话题').id;
    const events: ChatEvent[] = [];
    await env.chat.send(topic, '@小产 @小设 要不要做预算', (e) => events.push(e));
    expect(ids(env.store, topic)).toEqual(['user:user', `agent:${pm}`, `agent:${ux}`, `agent:${eng}`]);
    // 小设看得到小产的话；小工是接力来的
    expect(env.runtime.prompts[1].text).toContain('小产（产品经理）：要做，先做总预算。');
    expect(env.runtime.prompts[2].text).toContain('小设（设计师） @ 了你');
    expect(events.filter((e) => e.type === 'turn').map((e) => (e as { relayFrom?: string }).relayFrom ?? '')).toEqual(['', '', ux]);
    expect(env.store.loadGroupMessages(topic).at(-1)!.meta.relayFrom).toBe(ux);
    // 没 @ 人：小模型挑了小工；小工只收到它没看过的新消息
    await env.chat.send(topic, '这个功能多久能上线？', () => {});
    expect(env.store.loadGroupMessages(topic).slice(-3).map((m) => m.kind)).toEqual(['user', 'route', 'agent']);
    expect(env.calls[0]).toContain('小工（工程师）');
    const last = env.runtime.prompts.at(-1)!;
    expect(last.agent).toBe(eng);
    expect(last.text).toContain('Kaze 判断这条最适合由你（小工）来回答：问的是工作量');
    expect(last.text).not.toContain('要做，先做总预算');
    // 显示给界面：发言人、接谁的话、由谁回答
    const shown = env.chat.display(topic);
    expect(shown.find((m) => m.kind === 'route')).toMatchObject({ speaker: eng, text: '问的是工作量' });
    expect(shown.filter((m) => m.role === 'assistant').map((m) => m.speaker)).toEqual([pm, ux, eng, eng]);
  });

  it('@所有人：每人说一次、不接力，没话说的显示「没有补充」', async () => {
    const env = setup({ 小产: ['空状态要有文案。@小设 你补一下'], 小设: ['没有补充'], 小工: ['进度条要封顶。'] });
    const g = env.chat.createGroup({ name: '产品小组', roles: ['pm', 'designer', 'engineer'] }).group;
    const topic = env.store.createSession(g.id, '新话题').id;
    await env.chat.send(topic, '@所有人 看下原型', () => {});
    expect(env.store.loadGroupMessages(topic).map((m) => m.kind)).toEqual(['user', 'agent', 'pass', 'agent']);
    expect(env.runtime.prompts).toHaveLength(3);
    expect(env.runtime.prompts[0].text).toContain('不要 @ 别人接力');
  });

  it('接力满了就停下来问；继续以后接着做；先到这里就不做了', async () => {
    const env = setup({ 小产: ['需求写好了 @小设', '改好了 @小设', '再改 @小设'], 小设: ['原型好了 @小产', '再看看 @小产', '好了'] });
    const g = env.chat.createGroup({ name: '产品小组', roles: ['pm', 'designer'] }).group;
    env.groups.update(g.id, { relayCap: 2 });
    const [pm, ux] = g.members;
    const topic = env.store.createSession(g.id, '新话题').id;
    const events: ChatEvent[] = [];
    await env.chat.send(topic, '@小产 写需求，大家接力', (e) => events.push(e));
    // 小产 → 小设（接力 1）→ 小产（接力 2）→ 想再交给小设：满了
    expect(env.store.loadGroupMessages(topic).map((m) => m.kind)).toEqual(['user', 'agent', 'agent', 'agent', 'cap']);
    const cap = events.find((e) => e.type === 'cap') as Extract<ChatEvent, { type: 'cap' }>;
    expect(cap).toMatchObject({ next: ux, count: 2 });
    expect(env.chat.display(topic).at(-1)).toMatchObject({ kind: 'cap', next: ux });
    await env.chat.resume(topic, cap.seq, () => {});
    // 继续以后接力次数重新算：小设 → 小产 → 小设说「好了」，没再 @ 人就结束
    expect(env.store.loadGroupMessages(topic).slice(-3).map((m) => `${m.kind}:${m.speaker}`)).toEqual([`agent:${ux}`, `agent:${pm}`, `agent:${ux}`]);
    expect(env.chat.display(topic).find((m) => m.kind === 'cap')!.done).toBe('你选了继续接力');
    await expect(env.chat.resume(topic, cap.seq, () => {})).rejects.toThrow(/处理过/);
  });

  it('停止：正在说的停下，排队的不再说', async () => {
    const env = setup();
    const g = env.chat.createGroup({ name: '产品小组', roles: ['pm', 'designer', 'engineer'] }).group;
    const topic = env.store.createSession(g.id, '新话题').id;
    env.runtime.onSpeak = () => env.chat.abort(topic);
    await env.chat.send(topic, '@所有人 说说看', () => {});
    expect(env.runtime.prompts).toHaveLength(1);
    expect(env.store.loadGroupMessages(topic).at(-1)!.text).toMatch(/已停止，小设、小工 不再发言/);
  });

  it('只回应 @ 的群：没 @ 人就提示；话题的成员对话不出现在对话列表里；删话题一起删', async () => {
    const env = setup({});
    const g = env.chat.createGroup({ name: '产品小组', roles: ['pm', 'designer'] }).group;
    env.groups.update(g.id, { mode: 'mention' });
    const topic = env.store.createSession(g.id, '新话题').id;
    await env.chat.send(topic, '大家好', () => {});
    expect(env.store.loadGroupMessages(topic).at(-1)!.kind).toBe('notice');
    await env.chat.send(topic, '@小产 你好', () => {});
    expect(env.store.childSessions(topic)).toHaveLength(1);
    expect(env.store.listSessions(g.members[0])).toHaveLength(0);
    expect(env.store.listSessions(g.id).map((s) => s.id)).toEqual([topic]);
    env.chat.deleteTopic(topic);
    expect(env.store.getSession(topic)).toBeUndefined();
    expect(env.store.childSessions(topic)).toHaveLength(0);
  });

  it('后台复盘群聊：复盘一次，分别写进发过言的成员的记忆，「关于我」共享', async () => {
    const env = setup({});
    const g = env.chat.createGroup({ name: '产品小组', roles: ['pm', 'designer'] }).group;
    const topic = env.store.createSession(g.id, '记账 App').id;
    const [pm, ux] = g.members;
    env.store.appendGroupMessage(topic, { speaker: 'user', kind: 'user', text: '@小设 原型别用蓝色，我喜欢暖色' });
    env.store.appendGroupMessage(topic, { speaker: ux, kind: 'agent', text: '好的，改成暖色了' });
    const reply = JSON.stringify({ about: [{ op: 'add', section: '偏好', text: '喜欢暖色' }], members: { 小设: { memory: [{ op: 'add', text: '原型别用蓝色' }], today: [{ op: 'add', text: '在产品小组里改了原型配色' }] }, 小产: { today: [{ op: 'add', text: '不该写，它没发言' }] } } });
    const { gateway, calls } = fakeGateway(reply);
    const bg = new Background({ store: env.store, gateway, memory: env.memory, agents: env.agents, groups: env.groups });
    expect(env.store.pendingGroupReviews().map((p) => p.id)).toEqual([topic]);
    await bg.reviewGroup(topic);
    expect(calls[0]).toContain('小设（设计师）：好的，改成暖色了');
    expect(env.memory.read('about')).toContain('喜欢暖色');
    const uxm = env.memory.as(env.agents.get(ux)!);
    expect(uxm.read('memory')).toContain('原型别用蓝色');
    expect(uxm.recent().today.items).toEqual(['在产品小组里改了原型配色']);
    expect(env.memory.as(env.agents.get(pm)!).recent().today.items).toEqual([]);
    expect(env.store.pendingGroupReviews()).toEqual([]);
  });

  it('检索：群聊的发言能搜到（带上是谁说的），成员背后的对话搜不到；Agent 只翻自己的和自己所在的群', () => {
    const { store, chat, agents } = setup();
    const g = chat.createGroup({ name: '产品小组', roles: ['pm', 'designer'] }).group;
    const topic = store.createSession(g.id, '记账 App').id;
    store.appendGroupMessage(topic, { speaker: g.members[0], kind: 'agent', text: '预算功能先做总预算', label: '小产（产品经理）' });
    const hidden = store.createSession(g.members[0], '群聊', null, topic).id;
    store.appendMessages(hidden, [{ role: 'user', content: '预算功能的隐藏消息', timestamp: 0 }] as never, 0);
    const other = agents.create({ name: '别人' });
    const own = store.createSession(other.id, '别人的对话').id;
    store.appendMessages(own, [{ role: 'user', content: '预算功能是别人的', timestamp: 0 }] as never, 0);
    const all = store.searchChats('预算功能');
    expect(all.sessions.map((s) => s.id).sort()).toEqual([topic, own].sort());
    expect(all.sessions.find((s) => s.id === topic)!.hits[0].snippet.map((x) => x.text).join('')).toContain('小产（产品经理）');
    expect(store.searchMessages('预算功能', 5, undefined, [g.members[0], g.id]).map((h) => h.sessionId)).toEqual([topic]);
  });
});
