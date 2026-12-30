import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import { ConfigStore } from '../src/config.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import type { Notes } from '../src/vault/notes.ts';
import { MemoryService } from '../src/memory/memory.ts';
import { Agents, DEFAULT_AGENT, DEFAULT_CODING_TEAM } from '../src/agent/agents.ts';
import { Skills } from '../src/skills/skills.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import { Groups, groupSection, isPass, parseMentions, renderDelta } from '../src/group/groups.ts';
import { formatActivitySummary, parsePlan, parseVerdict, pickLeader, pickReviewer } from '../src/group/orchestrator.ts';
import { GroupChat } from '../src/group/chat.ts';
import { READ_ONLY_TOOLS, type ChatEvent, type ChatOptions, type DisplayMessage, type Runtime } from '../src/agent/runtime.ts';
import type { ModelGateway } from '../src/llm/gateway.ts';
import { Background } from '../src/memory/background.ts';

/** 假的 Runtime：每个成员（按名字）按顺序说预先写好的话，记下每次发给它的消息与隔离/只读标记 */
function fakeRuntime(store: Store, agents: Agents, memory: MemoryService, script: Record<string, string[]>) {
  const prompts: { agent: string; sessionId: string; title: string; text: string; readOnly: boolean }[] = [];
  const said = new Map<string, DisplayMessage[]>();
  const rt = {
    prompts,
    onSpeak: null as null | ((agent: string, title: string) => void),
    async chat(id: string, text: string, emit: (e: ChatEvent) => void, opts: ChatOptions = {}) {
      const s = store.getSession(id)!;
      const agent = s.agentId;
      prompts.push({ agent, sessionId: id, title: s.title, text, readOnly: !!opts.readOnly });
      rt.onSpeak?.(agent, s.title);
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
    invalidate() {},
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

function setup(script: Record<string, string[]> = {}, routeReply = '{"who":"小工","why":"问的是工作量"}', opts: { connectVault?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'kaze-groups-'));
  const root = join(base, 'notes');
  mkdirSync(root, { recursive: true });
  const vault = Vault.init(root);
  const store = new Store(':memory:');
  const journal = new Journal(store.db, join(base, 'blobs'));
  const notes = { vault: opts.connectVault === false ? null : vault, available: opts.connectVault !== false, reindexSoon: () => {}, reindexNow: () => {} } as unknown as Notes;
  const memory = new MemoryService(notes, journal);
  const agents = new Agents(store.db);
  const groups = new Groups(store.db);
  const skills = new Skills(join(base, 'data'), new ConfigStore(join(base, 'data')), notes, journal);
  const runtime = fakeRuntime(store, agents, memory, script);
  const { gateway, calls } = fakeGateway(routeReply);
  const chat = new GroupChat({ store, runtime: runtime as unknown as Runtime, groups, agents, gateway, notes, journal, skills });
  return { base, root, vault, store, agents, groups, runtime, chat, memory, calls, notes, journal, gateway, skills };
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
    const events: ChatEvent[] = [];
    await env.chat.send(topic, '@所有人 说说看', e => events.push(e));
    expect(events.at(-1)).toEqual({ type: 'done', stopped: true });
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

describe('群聊第二版：组长拆任务编排（只读规划 → 隔离执行 → 独立验收）', () => {
  it('选组长与独立验收人：严格保证选手与裁判分离；只读白名单不含写工具', () => {
    const members = [
      { id: 'l', name: '小架', role: '技术负责人' },
      { id: 'e', name: '小工', role: '工程师' },
      { id: 'r', name: '小审', role: '代码审查员' },
    ];
    expect(pickLeader({ leader: null }, members).id).toBe('l');
    expect(pickLeader({ leader: 'e' }, members).id).toBe('e');
    // 自动优先选职位偏审查/校对/测试且不是执行者的成员
    expect(pickReviewer({ reviewer: null }, members, 'l', 'e')?.id).toBe('r');
    // 如果小审自己当执行者，自动换别的人验收，绝不自己验自己
    expect(pickReviewer({ reviewer: 'r' }, members, 'l', 'r')?.id).toBe('e');
    // 2 人群：组长规划、小工执行时，由只读组长担任验收人
    const pair = members.slice(0, 2);
    expect(pickReviewer({ reviewer: null }, pair, 'l', 'e')?.id).toBe('l');
    expect(pickReviewer({ reviewer: null }, pair, 'l', 'l')?.id).toBe('e');

    for (const mutating of ['write_file', 'edit_file', 'run_command', 'write_note', 'edit_note', 'memory', 'skill', 'server_run', 'db_query']) {
      expect(READ_ONLY_TOOLS.has(mutating)).toBe(false);
    }
    for (const ro of ['read_file', 'grep', 'find_files', 'list_files', 'read_note', 'search']) {
      expect(READ_ONLY_TOOLS.has(ro)).toBe(true);
    }
  });

  it('解析任务单与验收结论：支持 JSON 代码块、限制上限、过滤非法依赖、简单回答平稳退化', () => {
    const members = [
      { id: 'l', name: '小架', role: '技术负责人' },
      { id: 'e', name: '小工', role: '工程师' },
      { id: 'r', name: '小审', role: '代码审查员' },
    ];
    const direct = parsePlan('```json\n{"direct":true,"reply":"这个直接改配置就行"}\n```', members, members[0]);
    expect(direct).toEqual({ kind: 'direct', reply: '这个直接改配置就行' });

    const plan = parsePlan(
      '```json\n{"goal":"加导出按钮","steps":[{"id":"s1","title":"写接口","assignee":"小工","task":"新增 /export","criteria":["返回 CSV"],"dependsOn":["s2"]},{"id":"s2","title":"接界面","assignee":"未知人","task":"工具栏加按钮","dependsOn":["s1","nope"]}]}\n```',
      members,
      members[0],
    );
    expect(plan.kind).toBe('plan');
    if (plan.kind === 'plan') {
      expect(plan.steps).toHaveLength(2);
      expect(plan.steps[0].dependsOn).toEqual([]);
      expect(plan.steps[1].dependsOn).toEqual(['s1']);
      expect(plan.steps[1].assignee).toBe('e');
      expect(plan.steps[1].criteria.length).toBeGreaterThan(0);
    }

    expect(parseVerdict('```json\n{"pass":false,"summary":"缺少空值检查","issues":["foo.ts 没处理 null"]}\n```')).toEqual({
      pass: false, summary: '缺少空值检查', issues: ['foo.ts 没处理 null'],
    });
    // 多轮工具调用拼接后的回复：前文有旁白和代码里的 { ... }，末尾才是结论 JSON，必须能准确抽出来
    const multiTurnVerdict =
      '我来验收。先看实际文件里的 `import { sum, average } from "./math.mjs"`。\n\n' +
      '核对结果：测试全部通过，没有问题。\n\n```json\n{"pass":true,"summary":"代码与 5 项单测全部核实通过","issues":[]}\n```';
    expect(parseVerdict(multiTurnVerdict)).toEqual({ pass: true, summary: '代码与 5 项单测全部核实通过', issues: [] });
    const bareMultiTurn = '先看 `{ a: 1 }` 结构，检查完毕：{"pass":false,"summary":"漏了空数组","issues":["补 average([]) 用例"]}';
    expect(parseVerdict(bareMultiTurn)).toEqual({ pass: false, summary: '漏了空数组', issues: ['补 average([]) 用例'] });
    expect(parseVerdict('未通过：缺少边界测试').pass).toBe(false);
    expect(parseVerdict('全部核查通过').pass).toBe(true);

    // 命令执行活动简报会带上真实输出片段，供只读验收人核对
    const act = formatActivitySummary([{ kind: 'command', id: '1', command: 'node --test', output: '# tests 5\n# pass 5\n# fail 0', exitCode: 0, status: 'done' }]);
    expect(act).toContain('退出码 0');
    expect(act).toContain('# pass 5');

    // 只读模式的系统提示词不能诱导模型去调用 run_command / edit_file / write_file
    const roPrompt = buildSystemPrompt({
      vaultConnected: true,
      webSearch: false,
      workspace: { root: '/tmp/p', name: 'p', shell: 'zsh' },
      readOnly: true,
    });
    expect(roPrompt).toContain('只读');
    expect(roPrompt).not.toContain('run_command');
    expect(roPrompt).not.toContain('edit_file');
    expect(roPrompt).not.toContain('write_file');
  });

  it('完整编排流程：只读规划 → 多步隔离上下文执行（按依赖传产出）→ 独立只读验收 → 组长汇总', async () => {
    const planJson = JSON.stringify({
      goal: '实现导出功能',
      steps: [
        { id: 's1', title: '后端接口', assignee: '小工', task: '实现导出接口', criteria: ['返回 200', '带中文表头'], dependsOn: [] },
        { id: 's2', title: '文案说明', assignee: '小设', task: '写界面提示文案', criteria: ['简洁清晰'], dependsOn: ['s1'] },
      ],
    });
    const env = setup({
      小架: [
        `\`\`\`json\n${planJson}\n\`\`\``,
        '两步均已通过独立验收，导出接口与界面文案已就绪。',
      ],
      小工: ['已实现 /export 接口，输出带中文表头的 CSV。'],
      小设: ['已写好按钮文案「导出表格」与空数据提示。'],
      小审: [
        '{"pass":true,"summary":"接口和表头都已核实","issues":[]}',
        '{"pass":true,"summary":"文案简洁无遗漏","issues":[]}',
      ],
    });
    // 创建 4 人开发小队（组长小架 + 执行者小工/小设 + 独立验收人小审）
    const { group } = env.chat.createGroup({ name: '开发小队', roles: ['lead', 'engineer', 'designer', 'reviewer'], mode: 'lead' });
    const topic = env.store.createSession(group.id, '新话题').id;
    const events: ChatEvent[] = [];
    await env.chat.send(topic, '给列表加一个导出功能', (e) => events.push(e));

    // 校验 6 次模型调用顺序与只读/隔离边界：规划(只读) → s1执行(读写) → s1验收(只读) → s2执行(读写) → s2验收(只读) → 汇总(只读)
    expect(env.runtime.prompts.map((p) => [env.agents.get(p.agent)!.name, p.readOnly])).toEqual([
      ['小架', true],
      ['小工', false],
      ['小审', true],
      ['小设', false],
      ['小审', true],
      ['小架', true],
    ]);
    // 规划、各子任务、各验收都在各自独立子会话里运行（上下文隔离）
    const [pPlan, pWork1, pRev1, pWork2, pRev2, pSum] = env.runtime.prompts;
    expect(pPlan.title).toMatch(/^\[plan:/);
    expect(pWork1.title).toMatch(/^\[task:.*:s1\]/);
    expect(pWork2.title).toMatch(/^\[task:.*:s2\]/);
    expect(pWork1.sessionId).not.toBe(pWork2.sessionId);
    expect(pRev1.sessionId).not.toBe(pRev2.sessionId);
    expect(pSum.sessionId).toBe(pPlan.sessionId);
    // s2 依赖 s1，只收到 s1 产出；验收人明确收到执行者汇报与验收标准
    expect(pWork2.text).toContain('实现导出接口'.slice(0, 4));
    expect(pWork2.text).toContain('已实现 /export 接口');
    expect(pRev1.text).toContain('返回 200');
    expect(pRev1.text).toContain('已实现 /export 接口');

    // 持久化与 display() 正确还原任务单卡片、验收卡片和各阶段发言
    const shown = env.chat.display(topic);
    const planCard = shown.find((m) => m.kind === 'plan')!;
    expect(planCard.plan).toMatchObject({ goal: '实现导出功能', status: 'done' });
    expect(planCard.plan!.steps.map((s) => s.status)).toEqual(['passed', 'passed']);
    expect(shown.filter((m) => m.kind === 'review').map((m) => m.review!.pass)).toEqual([true, true]);
    expect(shown.at(-1)).toMatchObject({ role: 'assistant', stage: 'summary', text: '两步均已通过独立验收，导出接口与界面文案已就绪。' });

    // 在 lead 群里显式 @ 某人时，走直接对话不触发编排，且不与隔离任务子会话冲突
    await env.chat.send(topic, '@小工 问你一个细节', () => {});
    const lastPrompt = env.runtime.prompts.at(-1)!;
    expect(lastPrompt.title).toBe('群聊「开发小队」');
    expect(lastPrompt.sessionId).not.toBe(pWork1.sessionId);
  });

  it('独立验收打回返工：在同一个子任务隔离会话里定向修改并复验，超过返工上限不死循环', async () => {
    const planJson = JSON.stringify({
      goal: '修复解析 Bug',
      steps: [
        { id: 's1', title: '修 parse', assignee: '小工', task: '空字符串返回 null', criteria: ['处理空串', '补单测'], dependsOn: [] },
        { id: 's2', title: '补文档', assignee: '小工', task: '更新 README', criteria: ['写出示例'], dependsOn: [] },
      ],
    });
    const env = setup({
      小架: [
        `\`\`\`json\n${planJson}\n\`\`\``,
        's1 返工后通过，s2 仍缺示例待确认。',
      ],
      小工: [
        '改好了 parse。',
        '已补上空字符串单测并通过。',
        '加了一句说明。',
        '又补了一行，还是没放示例代码。',
      ],
      小审: [
        '{"pass":false,"summary":"缺少单测","issues":["没有补充空字符串单测"]}',
        '{"pass":true,"summary":"返工后测试齐全","issues":[]}',
        '{"pass":false,"summary":"缺少示例","issues":["README 缺少使用示例"]}',
        '{"pass":false,"summary":"依然没有示例代码","issues":["请附上代码块示例"]}',
      ],
    });
    const { group } = env.chat.createGroup({ name: '开发小队', roles: ['lead', 'engineer', 'reviewer'], mode: 'lead' });
    const topic = env.store.createSession(group.id, '新话题').id;
    await env.chat.send(topic, '修一下 parse 并补文档', () => {});

    // s1：执行 → 验收打回 → 同会话返工 → 复验通过
    const s1Works = env.runtime.prompts.filter((p) => p.title.includes(':s1]') && p.title.startsWith('[task:'));
    expect(s1Works).toHaveLength(2);
    expect(s1Works[0].sessionId).toBe(s1Works[1].sessionId);
    expect(s1Works[1].text).toContain('没有补充空字符串单测');

    // s2：执行 → 打回 → 返工 1 次 → 仍未通过 → 标 failed 并结束（不死循环）
    const s2Works = env.runtime.prompts.filter((p) => p.title.includes(':s2]') && p.title.startsWith('[task:'));
    expect(s2Works).toHaveLength(2);
    const plan = env.chat.display(topic).find((m) => m.kind === 'plan')!.plan!;
    expect(plan.status).toBe('partial');
    expect(plan.steps.map((s) => [s.status, s.reworks])).toEqual([['passed', 1], ['failed', 1]]);
  });

  it('并行工作步骤分别发送进度并结束自己的回复', async () => {
    const plan = JSON.stringify({ goal: '同步修改两处', steps: [
      { id: 'api', title: '更新接口', assignee: '小工', task: '接口', criteria: ['通过'] },
      { id: 'copy', title: '更新文案', assignee: '小设', task: '文案', criteria: ['通过'] },
    ] });
    const env = setup({
      小架: [plan, '两处已完成。'], 小工: ['接口已更新。'], 小设: ['文案已更新。'],
      小审: ['{"pass":true,"summary":"通过"}', '{"pass":true,"summary":"通过"}'],
    });
    const { group } = env.chat.createGroup({ name: '开发小队', roles: ['lead', 'engineer', 'designer', 'reviewer'], mode: 'lead' });
    const topic = env.store.createSession(group.id, '新话题').id;
    const events: ChatEvent[] = [];
    await env.chat.send(topic, '同步修改接口和文案', (event) => events.push(event));

    const workers = events.filter((event) => event.type === 'turn' && event.stage === 'work');
    expect(workers).toHaveLength(2);
    expect(new Set(workers.map((event) => event.turnKey)).size).toBe(2);
    for (const [title, text] of [['更新接口', '接口已更新。'], ['更新文案', '文案已更新。']]) {
      const key = workers.find((event) => event.type === 'turn' && event.stepTitle === title)?.turnKey;
      expect(key).toBeTruthy();
      expect(events.filter((event) => event.turnKey === key)).toMatchObject([
        { type: 'turn', stepTitle: title }, { type: 'delta', text }, { type: 'assistant_end' },
      ]);
    }
  });

  it('简单问题平稳退化 + 中途停止 + 移除成员自动清理组长与验收人', async () => {
    const env = setup({
      小架: [
        '{"direct":true,"reply":"当前版本是 0.0.27。"}',
        JSON.stringify({ goal: '大改', steps: [{ id: 's1', title: '第一步', assignee: '小工', task: '做一步', criteria: ['做完'] }, { id: 's2', title: '第二步', assignee: '小工', task: '做二步', criteria: ['做完'] }] }),
      ],
      小工: ['第一步做完了'],
    });
    const { group } = env.chat.createGroup({ name: '开发小队', roles: ['lead', 'engineer', 'reviewer'], mode: 'lead' });
    const [leadId, engId, revId] = group.members;
    const topic = env.store.createSession(group.id, '新话题').id;

    // 简单问答直接回答，不生成任务单卡片
    await env.chat.send(topic, '现在是什么版本？', () => {});
    expect(env.chat.display(topic).some((m) => m.kind === 'plan')).toBe(false);
    expect(env.chat.display(topic).at(-1)).toMatchObject({ role: 'assistant', speaker: leadId, text: '当前版本是 0.0.27。' });

    // 中途停止：执行第一步时按停止，后续验收与第二步都不再跑
    env.runtime.onSpeak = (_agent, title) => {
      if (title.startsWith('[task:')) env.chat.abort(topic);
    };
    const stopped: ChatEvent[] = [];
    await env.chat.send(topic, '做一个大改造', e => stopped.push(e));
    expect(stopped.at(-1)).toEqual({ type: 'done', stopped: true });
    const plan = env.chat.display(topic).find((m) => m.kind === 'plan')!.plan!;
    expect(plan.status).toBe('stopped');
    expect(plan.steps.every((s) => s.status === 'stopped')).toBe(true);

    // 指定组长与验收人后，移出或删除该成员会自动重置为 null
    env.groups.update(group.id, { leader: engId, reviewer: revId });
    expect(env.groups.get(group.id)).toMatchObject({ leader: engId, reviewer: revId });
    env.groups.dropMember(revId);
    expect(env.groups.get(group.id)).toMatchObject({ leader: engId, reviewer: null });
  });

  it('模型报错（如 402 余额不足）绝不误判为验收通过，且致命错误立即中止后续步骤', async () => {
    const planJson = JSON.stringify({
      goal: '两步任务',
      steps: [
        { id: 's1', title: '第一步', assignee: '小工', task: '做一步', criteria: ['达标'] },
        { id: 's2', title: '第二步', assignee: '小工', task: '做二步', criteria: ['达标'] },
      ],
    });
    const env = setup({
      小架: [`\`\`\`json\n${planJson}\n\`\`\``],
      小工: ['第一步做好了'],
      小审: ['__ERROR__402: Insufficient Balance'],
    });
    // 模拟真实 Runtime：模型出错时会 emit error 并在 displayMessages 里留下「（出错了：…）」
    const origChat = env.runtime.chat.bind(env.runtime);
    env.runtime.chat = async (id, text, emit, opts) => {
      const s = env.store.getSession(id)!;
      const name = env.agents.get(s.agentId)!.name;
      if (name === '小审') {
        env.runtime.prompts.push({ agent: s.agentId, sessionId: id, title: s.title, text, readOnly: !!opts?.readOnly });
        emit({ type: 'error', message: '402: Insufficient Balance' });
        emit({ type: 'done' });
        return;
      }
      return origChat(id, text, emit, opts);
    };
    const origDisplay = env.runtime.displayMessages.bind(env.runtime);
    env.runtime.displayMessages = (id) => {
      const s = env.store.getSession(id);
      if (s && env.agents.get(s.agentId)?.name === '小审') {
        return [{ role: 'user', text: 'x' }, { role: 'assistant', text: '（出错了：402: Insufficient Balance）' }];
      }
      return origDisplay(id);
    };

    const { group } = env.chat.createGroup({ name: '开发小队', roles: ['lead', 'engineer', 'reviewer'], mode: 'lead' });
    const topic = env.store.createSession(group.id, '新话题').id;
    await env.chat.send(topic, '做两步任务', () => {});

    const plan = env.chat.display(topic).find((m) => m.kind === 'plan')!.plan!;
    expect(plan.status).toBe('partial');
    expect(plan.steps[0].status).toBe('failed');
    expect(plan.steps[0].verdict).toContain('402');
    // 致命余额错误后，s2 不应继续消耗调用，直接标 stopped
    expect(plan.steps[1].status).toBe('stopped');
    expect(env.chat.display(topic).some((m) => m.kind === 'review' && m.review?.pass)).toBe(false);
  });

  it('预置「代码团队」：5 位研发角色、各自优化提示词与专属技能开箱即用；幂等且尊重用户删除', () => {
    const env = setup();
    const seeded = env.chat.ensurePresetCodingTeam();
    expect(seeded).not.toBeNull();
    expect(seeded!.name).toBe(DEFAULT_CODING_TEAM.name);
    expect(seeded!.mode).toBe('lead');

    const members = seeded!.members.map((id) => env.agents.get(id)!);
    expect(members.map((m) => [m.name, m.role])).toEqual([
      ['小架', '技术负责人'],
      ['小前', '前端工程师'],
      ['小后', '后端工程师'],
      ['小测', '测试工程师'],
      ['小审', '代码审查员'],
    ]);
    // 默认组长 = 小架，默认独立验收人 = 小审
    expect(seeded!.leader).toBe(members[0].id);
    expect(seeded!.reviewer).toBe(members[4].id);

    // 每个成员都配有符合定位的专属技能，且全部已自动安装到 Kaze/Skills/
    const installedIds = new Set(env.skills.active().map((s) => s.id));
    for (const m of members) {
      expect(m.skills.length, m.name).toBeGreaterThanOrEqual(2);
      for (const sid of m.skills) {
        expect(installedIds.has(sid), `${m.name}:${sid}`).toBe(true);
        expect(existsSync(join(env.root, 'Kaze/Skills', sid, 'SKILL.md'))).toBe(true);
      }
      const personaFile = join(env.root, 'Kaze/Agents', m.folder, '人格.md');
      expect(existsSync(personaFile)).toBe(true);
      expect(readFileSync(personaFile, 'utf-8')).toContain('## 工作准则');
    }
    expect(readFileSync(join(env.root, 'Kaze/群聊/代码团队.md'), 'utf-8')).toContain('架构规划');

    // 再次调用幂等，不重复建群
    expect(env.chat.ensurePresetCodingTeam()).toBeNull();
    expect(env.groups.list()).toHaveLength(1);

    // 用户删除「代码团队」后再次启动，尊重用户决定，不再强行重建
    expect(env.chat.deleteGroup(seeded!.id)).toBeNull();
    expect(env.chat.ensurePresetCodingTeam()).toBeNull();
    expect(env.groups.list()).toHaveLength(0);
  });

  it('未连笔记文件夹时预置代码团队，后续连上笔记文件夹后自动同步技能、人格与群公告', () => {
    const env = setup({}, undefined, { connectVault: false });
    const seeded = env.chat.ensurePresetCodingTeam();
    expect(seeded).not.toBeNull();
    // 没连笔记库时，技能先落盘在 dataDir/skills/
    expect(env.skills.active().length).toBeGreaterThanOrEqual(10);
    expect(existsSync(join(env.root, 'Kaze/群聊/代码团队.md'))).toBe(false);

    // 模拟用户在首次引导/设置里连上了笔记文件夹
    const mutableNotes = env.notes as unknown as { vault: Vault | null; available: boolean };
    mutableNotes.vault = env.vault;
    mutableNotes.available = true;
    env.chat.syncVaultFiles();

    expect(existsSync(join(env.root, 'Kaze/群聊/代码团队.md'))).toBe(true);
    for (const id of seeded!.members) {
      const m = env.agents.get(id)!;
      expect(existsSync(join(env.root, 'Kaze/Agents', m.folder, '人格.md'))).toBe(true);
      for (const sid of m.skills) {
        expect(existsSync(join(env.root, 'Kaze/Skills', sid, 'SKILL.md'))).toBe(true);
      }
    }
  });
});
