// 群聊的发言规则：谁被 @ 谁说；没 @ 时让小模型挑一个最合适的；一次只有一个人说话，后说的看得到前面所有人的发言；
// 发言里 @ 了别的成员就排到队尾接着做，一条消息最多接力 relayCap 次，到了停下来问用户。
// 每个成员用它在这个话题里背后的对话（Runtime 里的一个普通对话）发言，人格、记忆、模型、工具、审批都照旧。
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime, ChatEvent, DisplayMessage } from '../agent/runtime.ts';
import { personaText, ROLE_TEMPLATES, type AgentInfo, type Agents } from '../agent/agents.ts';
import type { ModelGateway } from '../llm/gateway.ts';
import type { ImageContent } from '@earendil-works/pi-ai';
import { parseJson } from '../memory/background.ts';
import type { Store } from '../store.ts';
import type { Notes } from '../vault/notes.ts';
import type { Journal } from '../vault/journal.ts';
import { KAZE_AREA } from '../vault/vault.ts';
import { Workspace } from '../workspace/workspace.ts';
import {
  GroupError, ROUTE_PROMPT, introOf, isPass, label, noticePath, noticeTemplate, parseMentions, renderDelta, routeInput,
  type GroupInfo, type GroupMode, type Groups, type TurnReason,
} from './groups.ts';

type Queued = { id: string; reason: TurnReason };
type Running = { stop: boolean; current: string | null };

export type GroupChatDeps = {
  store: Store; runtime: Runtime; groups: Groups; agents: Agents; gateway: ModelGateway; notes: Notes; journal: Journal;
  /** 一轮说完（后台复盘据此排队） */
  onRoundEnd?: (topicId: string) => void;
};

export class GroupChat {
  private readonly running = new Map<string, Running>();

  constructor(private readonly deps: GroupChatDeps) {}

  /** 这个话题是不是群聊话题 */
  groupOf(topicId: string): GroupInfo | undefined {
    const s = this.deps.store.getSession(topicId);
    return s && !s.parentId ? this.deps.groups.get(s.agentId) : undefined;
  }

  isBusy(topicId: string): boolean {
    return this.running.has(topicId);
  }

  /** 停掉整个接力：正在说的停下，排队的不再说 */
  abort(topicId: string) {
    const r = this.running.get(topicId);
    if (!r) return;
    r.stop = true;
    if (r.current) this.deps.runtime.abort(r.current);
  }

  private members(group: GroupInfo): AgentInfo[] {
    return group.members.flatMap((id) => this.deps.agents.get(id) ?? []);
  }

  /** 用户在群里发了一条消息 */
  async send(topicId: string, text: string, emit: (e: ChatEvent) => void, images: ImageContent[] = []): Promise<void> {
    const { store, runtime } = this.deps;
    const group = this.groupOf(topicId);
    if (!group) throw new GroupError('这不是群聊话题');
    if (this.running.has(topicId)) throw new GroupError('群里还有人在说话，先停止或等一下');
    const first = !store.loadGroupMessages(topicId).some((m) => m.kind === 'user');
    // 图片存在这条发言的附加信息里：显示用，也交给轮到的成员（各自按自己的模型决定直接看还是先转述）
    store.appendGroupMessage(topicId, { speaker: 'user', kind: 'user', text, ...(images.length ? { meta: { images } } : {}) });
    if (first) void runtime.title(topicId, text, '新话题');
    const members = this.members(group);
    const note = (t: string) => {
      store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'notice', text: t });
      emit({ type: 'notice', text: t });
    };
    if (!members.length) {
      note('群里还没有成员，先在群设置里拉几个 Agent 进来');
      emit({ type: 'done' });
      return;
    }
    const { all, ids } = parseMentions(text, members);
    let queue: Queued[];
    let everyone = false;
    if (all || (!ids.length && group.mode === 'all')) {
      everyone = true;
      queue = members.map((m) => ({ id: m.id, reason: { kind: 'all' } }));
    } else if (ids.length) {
      queue = ids.map((id) => ({ id, reason: { kind: 'mention' } }));
    } else if (group.mode === 'mention') {
      note('没有 @ 人：这个群设成了只回应 @ 的，在消息里 @ 一个成员就行');
      emit({ type: 'done' });
      return;
    } else {
      const r = await this.route(topicId, members, text);
      store.appendGroupMessage(topicId, { speaker: r.id, kind: 'route', text: r.why });
      emit({ type: 'route', speaker: r.id, why: r.why });
      queue = [{ id: r.id, reason: { kind: 'route', why: r.why } }];
    }
    await this.loop(topicId, group, queue, everyone, emit);
  }

  /** 接力到上限后，用户点了「继续接力」 */
  async resume(topicId: string, capSeq: number, emit: (e: ChatEvent) => void): Promise<void> {
    const { store } = this.deps;
    const group = this.groupOf(topicId);
    if (!group) throw new GroupError('这不是群聊话题');
    if (this.running.has(topicId)) throw new GroupError('群里还有人在说话');
    const cap = store.loadGroupMessages(topicId, capSeq)[0];
    if (!cap || cap.kind !== 'cap' || cap.meta.done) throw new GroupError('这次接力已经处理过了');
    store.setGroupMessageMeta(topicId, capSeq, { ...cap.meta, done: '你选了继续接力' });
    const queue = (cap.meta.queue as { id: string; from: string }[]).map((q) => ({ id: q.id, reason: { kind: 'relay', from: q.from } as TurnReason }));
    await this.loop(topicId, group, queue, false, emit);
  }

  /** 接力到上限后，用户点了「先到这里」 */
  endRelay(topicId: string, capSeq: number) {
    const cap = this.deps.store.loadGroupMessages(topicId, capSeq)[0];
    if (cap?.kind === 'cap' && !cap.meta.done) this.deps.store.setGroupMessageMeta(topicId, capSeq, { ...cap.meta, done: '你选了先到这里' });
  }

  private async loop(topicId: string, group: GroupInfo, queue: Queued[], everyone: boolean, emit: (e: ChatEvent) => void) {
    const { store, runtime } = this.deps;
    const state: Running = { stop: false, current: null };
    this.running.set(topicId, state);
    const members = this.members(group);
    const topic = store.getSession(topicId)!;
    let relays = 0;
    try {
      while (queue.length && !state.stop) {
        const { id, reason } = queue.shift()!;
        const agent = members.find((m) => m.id === id);
        if (!agent) continue;
        emit({ type: 'turn', speaker: id, ...(reason.kind === 'relay' ? { relayFrom: reason.from } : {}), ...(queue[0] ? { next: queue[0].id } : {}) });
        const hidden = this.memberSession(topicId, agent, group, topic.workspace);
        const seen = store.getSeen(hidden);
        const fresh = store.loadGroupMessages(topicId, seen);
        const delta = renderDelta({ me: agent, members, messages: fresh, reason, notice: this.noticeFor(group, hidden) });
        const images = fresh.flatMap((m) => (m.kind === 'user' && Array.isArray(m.meta.images) ? (m.meta.images as ImageContent[]) : []));
        state.current = hidden;
        let error: string | null = null;
        try {
          await runtime.chat(hidden, delta, (e) => {
            if (e.type === 'done') return;
            if (e.type === 'error') error = e.message;
            emit(e);
          }, { hidden: true, ...(images.length ? { images } : {}) });
        } catch (e) {
          error = (e as Error).message;
          emit({ type: 'error', message: error });
        }
        state.current = null;
        const turns = runtime.displayMessages(hidden);
        const reply = turns.at(-1)?.role === 'assistant' && turns.at(-2)?.role === 'user' ? turns.at(-1)! : null;
        const text = reply?.text.trim() ?? '';
        if (!reply || (!text && !reply.activity?.length)) {
          if (!state.stop && error) store.appendGroupMessage(topicId, { speaker: id, kind: 'notice', text: `${agent.name} 没能回答：${error}` });
          continue;
        }
        let seq: number;
        if (isPass(text)) {
          seq = store.appendGroupMessage(topicId, { speaker: id, kind: 'pass', text: '没有补充' });
          emit({ type: 'pass', speaker: id });
        } else {
          seq = store.appendGroupMessage(topicId, {
            speaker: id, kind: 'agent', text, label: label(agent),
            meta: {
              ...(reason.kind === 'relay' ? { relayFrom: reason.from } : {}),
              ...(reply.activity?.length ? { activity: reply.activity } : {}),
              ...(reply.tools?.length ? { tools: reply.tools } : {}),
              ...(reply.thinking ? { thinking: reply.thinking } : {}),
              ...(reply.usage ? { usage: reply.usage } : {}),
            },
          });
        }
        store.setSeen(hidden, seq + 1);
        if (state.stop || everyone) continue;
        // 发言里 @ 了别的成员：排到队尾接着做；接力满了就停下来问用户
        const next = parseMentions(text, members.filter((m) => m.id !== id)).ids.filter((n) => !queue.some((q) => q.id === n));
        for (const n of next) {
          if (relays >= group.relayCap) {
            const pending = [{ id: n, from: id }, ...next.slice(next.indexOf(n) + 1).map((x) => ({ id: x, from: id }))];
            const capSeq = store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'cap', text: '', meta: { queue: pending, count: relays } });
            emit({ type: 'cap', seq: capSeq, next: n, count: relays });
            queue = [];
            break;
          }
          relays++;
          queue.push({ id: n, reason: { kind: 'relay', from: id } });
        }
      }
      if (state.stop) {
        const left = queue.map((q) => members.find((m) => m.id === q.id)?.name).filter(Boolean);
        const t = left.length ? `已停止，${left.join('、')} 不再发言` : '已停止';
        store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'notice', text: t });
        emit({ type: 'notice', text: t });
      }
    } finally {
      this.running.delete(topicId);
      emit({ type: 'done' });
      this.deps.onRoundEnd?.(topicId);
    }
  }

  /** 成员在这个话题里背后的对话，没有就建一个（绑定话题的工作文件夹） */
  private memberSession(topicId: string, agent: AgentInfo, group: GroupInfo, workspace: string | null): string {
    const found = this.deps.store.childSessions(topicId).find((s) => s.agentId === agent.id);
    if (found) return found.id;
    return this.deps.store.createSession(agent.id, `群聊「${group.name}」`, workspace, topicId).id;
  }

  /** 群公告有变化（或这个成员还没看过）就附上全文 */
  private noticeFor(group: GroupInfo, hidden: string): { path: string; text: string } | null {
    const vault = this.deps.notes.vault;
    if (!vault) return null;
    const path = noticePath(group.folder);
    const text = (vault.read(path)?.text ?? '').slice(0, 4000);
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const key = `group-notice:${hidden}`;
    if (this.deps.store.kvGet(key) === hash) return null;
    this.deps.store.kvSet(key, hash);
    return { path, text };
  }

  /** 没 @ 人：小模型挑一个；只有一个成员或出错时直接交给第一位 */
  private async route(topicId: string, members: AgentInfo[], text: string): Promise<{ id: string; why: string }> {
    const fallback = { id: members[0].id, why: members.length === 1 ? '群里只有它' : '先请第一位成员回答' };
    if (members.length === 1) return fallback;
    const { gateway, store } = this.deps;
    const byId = new Map(members.map((m) => [m.id, m]));
    const recent = store.loadGroupMessages(topicId).filter((m) => m.kind === 'user' || m.kind === 'agent').slice(-7, -1)
      .map((m) => `${m.kind === 'user' ? '用户' : byId.get(m.speaker)?.name ?? '成员'}：${m.text.replace(/\s+/g, ' ').slice(0, 120)}`);
    const info = members.map((m) => ({ id: m.id, name: m.name, role: m.role, intro: this.introOf(m) }));
    try {
      const model = gateway.resolve('kaze-small');
      const res = await gateway.models.completeSimple(
        model,
        { systemPrompt: ROUTE_PROMPT, messages: [{ role: 'user', content: routeInput(info, recent, text), timestamp: Date.now() }] },
        { apiKey: gateway.apiKey(model.provider), maxTokens: 120, signal: AbortSignal.timeout(20_000) },
      );
      gateway.record(res, 'route', 'kaze-small', topicId);
      const out = parseJson<{ who?: string; why?: string }>(res.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join(''));
      const hit = members.find((m) => m.name === out?.who?.trim()) ?? members.find((m) => out?.who?.includes(m.name));
      return hit ? { id: hit.id, why: (out?.why ?? '').trim().slice(0, 20) || '最对口' } : fallback;
    } catch {
      return fallback;
    }
  }

  private introOf(a: AgentInfo): string {
    try {
      return introOf(this.deps.runtime.memoryOf(a).read('persona'));
    } catch {
      return '';
    }
  }

  /** 给界面看的群聊话题 */
  display(topicId: string): DisplayMessage[] {
    return this.deps.store.loadGroupMessages(topicId).map((m): DisplayMessage => {
      const meta = m.meta as { relayFrom?: string; activity?: DisplayMessage['activity']; tools?: string[]; usage?: DisplayMessage['usage']; thinking?: string; queue?: { id: string }[]; count?: number; done?: string };
      switch (m.kind) {
        case 'user': return { role: 'user', seq: m.seq, text: m.text, ...(Array.isArray(m.meta.images) ? { images: (m.meta.images as ImageContent[]).map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}) };
        case 'agent': return {
          role: 'assistant', seq: m.seq, speaker: m.speaker, text: m.text,
          ...(meta.relayFrom ? { relayFrom: meta.relayFrom } : {}), ...(meta.activity ? { activity: meta.activity } : {}),
          ...(meta.tools ? { tools: meta.tools } : {}), ...(meta.usage ? { usage: meta.usage } : {}), ...(meta.thinking ? { thinking: meta.thinking } : {}),
        };
        case 'route': return { role: 'notice', kind: 'route', seq: m.seq, speaker: m.speaker, text: m.text };
        case 'pass': return { role: 'notice', kind: 'pass', seq: m.seq, speaker: m.speaker, text: '没有补充' };
        case 'cap': return { role: 'notice', kind: 'cap', seq: m.seq, text: `已经接力 ${meta.count ?? 0} 次`, next: meta.queue?.[0]?.id, ...(meta.done ? { done: meta.done } : {}) };
        default: return { role: 'notice', seq: m.seq, text: m.text };
      }
    });
  }

  // ---------- 建群、删群 ----------

  /**
   * 建群：template 是群模板（产品小组、写作工作室），模板里的角色按名字找已有的 Agent，没有就按角色模板新建；
   * 连着笔记文件夹就写好群公告。
   */
  createGroup(input: { name: string; members?: string[]; template?: string; roles?: string[]; goal?: string; workspace?: string | null }): { group: GroupInfo; created: AgentInfo[] } {
    const { agents, groups, notes } = this.deps;
    const created: AgentInfo[] = [];
    const members = [...(input.members ?? [])];
    for (const key of input.roles ?? []) {
      const t = ROLE_TEMPLATES.find((r) => r.key === key);
      if (!t) continue;
      const existing = agents.list().find((a) => a.name === t.name);
      if (existing) {
        if (!members.includes(existing.id)) members.push(existing.id);
        continue;
      }
      const a = agents.create({ name: t.name, role: t.role, avatar: t.avatar, color: t.color, template: t.key }, (f) => this.agentFolderUsed(f));
      if (notes.vault) this.deps.runtime.memoryOf(a).replace('persona', personaText(a.name, t.key), { reason: `建群时新建 Agent「${a.name}」`, tool: 'panel', actor: 'user', summary: `新建 Agent「${a.name}」的人格` });
      created.push(a);
      members.push(a.id);
    }
    for (const id of members) if (!agents.get(id)) throw new GroupError('有成员不存在了，刷新一下再试');
    const workspace = input.workspace ? new Workspace(input.workspace).root : null;
    const group = groups.create({ name: input.name, members, workspace }, (f) => !!notes.vault && existsSync(join(notes.vault.root, noticePath(f))));
    this.writeNotice(group, noticeTemplate(group.name, input.goal), `新建群「${group.name}」`);
    return { group, created };
  }

  private agentFolderUsed(folder: string) {
    const v = this.deps.notes.vault;
    return !!v && existsSync(join(v.root, KAZE_AREA, 'Agents', folder));
  }

  readNotice(group: GroupInfo): { path: string; content: string } | null {
    const vault = this.deps.notes.vault;
    if (!vault) return null;
    const path = noticePath(group.folder);
    return { path, content: vault.read(path)?.text ?? noticeTemplate(group.name) };
  }

  /** 写群公告（经过写入日志，能在改动记录里撤销）；没连笔记文件夹就不写 */
  writeNotice(group: GroupInfo, content: string, summary: string) {
    const vault = this.deps.notes.vault;
    if (!vault) return;
    const path = noticePath(group.folder);
    if ((vault.read(path)?.text ?? null) === content) return;
    this.deps.journal.write(vault, { path, after: content, summary, reason: summary, actor: 'user', tool: 'panel' });
    this.deps.notes.reindexSoon(200);
  }

  /** 删掉一个话题：成员背后的对话一起删 */
  deleteTopic(topicId: string): string | null {
    if (this.running.has(topicId)) return '群里还有人在说话，先停止再删除';
    for (const c of this.deps.store.childSessions(topicId)) this.deps.runtime.deleteSession(c.id);
    return this.deps.runtime.deleteSession(topicId);
  }

  /** 删群：所有话题一起删；群公告留在笔记文件夹里 */
  deleteGroup(id: string): string | null {
    const topics = this.deps.store.listSessions(id, 10_000);
    if (topics.some((t) => this.running.has(t.id))) return '群里还有人在说话，先停止再删除';
    for (const t of topics) this.deleteTopic(t.id);
    this.deps.groups.remove(id);
    return null;
  }

  /** 改群的设置；改了成员，成员背后的对话下一轮按新名单重建提示词 */
  updateGroup(id: string, patch: { name?: string; members?: string[]; workspace?: string | null; mode?: GroupMode; relayCap?: number }): GroupInfo {
    if (patch.members) for (const m of patch.members) if (!this.deps.agents.get(m)) throw new GroupError('有成员不存在了，刷新一下再试');
    const workspace = patch.workspace ? new Workspace(patch.workspace).root : patch.workspace;
    const g = this.deps.groups.update(id, { ...patch, ...(workspace !== undefined ? { workspace } : {}) });
    // 成员名单和群名写在成员的系统提示词里；接力上限、回答方式不在提示词里，改了不用重建（不打掉缓存）
    if (patch.members || patch.name) {
      for (const t of this.deps.store.listSessions(id, 10_000)) for (const c of this.deps.store.childSessions(t.id)) this.deps.runtime.reload(c.id);
    }
    return g;
  }
}
