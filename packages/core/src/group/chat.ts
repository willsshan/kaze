// 群聊的发言规则：谁被 @ 谁说；没 @ 时让小模型挑一个最合适的；一次只有一个人说话，后说的看得到前面所有人的发言；
// 发言里 @ 了别的成员就排到队尾接着做，一条消息最多接力 relayCap 次，到了停下来问用户。
// 每个成员用它在这个话题里背后的对话（Runtime 里的一个普通对话）发言，人格、记忆、模型、工具、审批都照旧。
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Runtime, ChatEvent, DisplayMessage } from '../agent/runtime.ts';
import { DEFAULT_CODING_TEAM, ROLE_TEMPLATES, type AgentInfo, type Agents } from '../agent/agents.ts';
import type { ModelGateway } from '../llm/gateway.ts';
import type { ImageContent } from '@earendil-works/pi-ai';
import { parseJson } from '../memory/background.ts';
import type { Store } from '../store.ts';
import type { Notes } from '../vault/notes.ts';
import type { Journal } from '../vault/journal.ts';
import type { Skills } from '../skills/skills.ts';
import { findPreset } from '../skills/presets.ts';
import { KAZE_AREA } from '../vault/vault.ts';
import { Workspace } from '../workspace/workspace.ts';
import { applyWorktreeBack, createStepWorktree, probeGitWorktree, removeStepWorktree, type StepWorktree } from '../workspace/worktree.ts';
import {
  GroupError, ROUTE_PROMPT, introOf, isPass, label, noticePath, noticeTemplate, parseMentions, renderDelta, routeInput,
  type GroupInfo, type GroupMode, type Groups, type TurnReason,
} from './groups.ts';
import {
  MAX_REWORKS, formatActivitySummary, parallelLayers, parsePlan, parseVerdict, pickLeader, pickReviewer,
  renderPlanBrief, renderReviewBrief, renderReworkBrief, renderSummaryBrief, renderWorkerBrief,
  type OrchestrateStage, type TaskPlan, type TaskStep,
} from './orchestrator.ts';

type Queued = { id: string; reason: TurnReason };
type Running = { stop: boolean; active: Set<string> };

export type GroupChatDeps = {
  store: Store; runtime: Runtime; groups: Groups; agents: Agents; gateway: ModelGateway; notes: Notes; journal: Journal;
  /** 建群或预置代码团队时自动安装角色附带的精选技能 */
  skills?: Skills;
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

  busyIds() {
    return Array.from(this.running.keys());
  }

  isBusy(topicId: string): boolean {
    return this.running.has(topicId);
  }

  /** 停掉整个接力或全部并行子任务：正在说的全部停下，排队的不再说 */
  abort(topicId: string) {
    const r = this.running.get(topicId);
    if (!r) return;
    r.stop = true;
    for (const sid of r.active) this.deps.runtime.abort(sid);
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
    } else if (group.mode === 'lead') {
      await this.orchestrate(topicId, group, members, text, images, emit);
      return;
    } else {
      const r = await this.route(topicId, members, text);
      store.appendGroupMessage(topicId, { speaker: r.id, kind: 'route', text: r.why });
      emit({ type: 'route', speaker: r.id, why: r.why });
      queue = [{ id: r.id, reason: { kind: 'route', why: r.why } }];
    }
    await this.loop(topicId, group, queue, everyone, emit);
  }

  /**
   * 组长拆任务编排：
   * 1. 组长在只读会话里拆解任务单（若只是简单问答，平滑退化为直接回答）；
   * 2. 每个子任务在独立隔离的子上下文里执行（只带目标、要求、验收标准和前置依赖产出）；
   * 3. 每步完成后交给严格不同于执行者的独立验收人（只读会话）逐条验收，不通过最多打回同一子上下文返工 MAX_REWORKS 次；
   * 4. 全部完成后由组长在只读会话里做最终汇总交付。
   */
  private async orchestrate(
    topicId: string,
    group: GroupInfo,
    members: AgentInfo[],
    text: string,
    images: ImageContent[],
    emit: (e: ChatEvent) => void,
  ): Promise<void> {
    const { store, runtime } = this.deps;
    const state: Running = { stop: false, active: new Set() };
    this.running.set(topicId, state);
    const topic = store.getSession(topicId)!;
    const leader = pickLeader(group, members);
    const runId = randomUUID().slice(0, 8);
    const byId = new Map(members.map((m) => [m.id, m]));
    const notice = this.readNoticeRaw(group);
    const recent = store
      .loadGroupMessages(topicId)
      .filter((m) => m.kind === 'user' || m.kind === 'agent')
      .slice(-7, -1)
      .map((m) => `${m.kind === 'user' ? '用户' : label(byId.get(m.speaker) ?? { id: m.speaker, name: '成员', role: '' })}：${m.text.replace(/\s+/g, ' ').slice(0, 160)}`);

    const invoke = async (
      sessionId: string,
      prompt: string,
      opts: { readOnly?: boolean; images?: ImageContent[]; hideDelta?: boolean; turnKey?: string },
    ): Promise<{ reply: DisplayMessage | null; text: string; error: string | null }> => {
      state.active.add(sessionId);
      let error: string | null = null;
      const before = runtime.displayMessages(sessionId).length;
      try {
        await runtime.chat(
          sessionId,
          prompt,
          (e) => {
            if (e.type === 'done') return;
            if (opts.hideDelta && (e.type === 'correction' || e.type === 'delta' || e.type === 'thinking')) return;
            if (e.type === 'error') error = e.message;
            emit(opts.turnKey ? { ...e, turnKey: opts.turnKey } : e);
          },
          { hidden: true, userRequest: text, ...(opts.readOnly ? { readOnly: true } : {}), ...(opts.images?.length ? { images: opts.images } : {}) },
        );
      } catch (e) {
        error = (e as Error).message;
        emit({ type: 'error', message: error });
      } finally {
        state.active.delete(sessionId);
        if (opts.turnKey) emit({ type: 'assistant_end', turnKey: opts.turnKey });
      }
      const turns = runtime.displayMessages(sessionId);
      const added = turns.slice(before);
      const reply = added.at(-1)?.role === 'assistant' ? added.at(-1)! : null;
      return { reply, text: reply?.text.trim() ?? '', error };
    };

    const saveAgent = (agent: AgentInfo, reply: DisplayMessage | null, body: string, extra: Record<string, unknown>) =>
      store.appendGroupMessage(topicId, {
        speaker: agent.id,
        kind: 'agent',
        text: body,
        label: label(agent),
        meta: {
          ...extra,
          ...(reply?.activity?.length ? { activity: reply.activity } : {}),
          ...(reply?.tools?.length ? { tools: reply.tools } : {}),
          ...(reply?.thinking ? { thinking: reply.thinking } : {}),
          ...(reply?.parts && body === reply.text.trim() ? { parts: reply.parts } : {}),
          ...(reply?.usage ? { usage: reply.usage } : {}),
          ...(reply?.verification ? { verification: reply.verification } : {}),
        },
      });

    let plan: TaskPlan | null = null;
    let planSeq = -1;
    const syncPlan = () => {
      if (!plan || planSeq < 0) return;
      const snap: TaskPlan = { ...plan, steps: plan.steps.map((s) => ({ ...s, criteria: [...s.criteria], dependsOn: [...s.dependsOn], ...(s.issues ? { issues: [...s.issues] } : {}) })) };
      store.setGroupMessageMeta(topicId, planSeq, { plan: snap });
      emit({ type: 'plan', seq: planSeq, speaker: leader.id, plan: snap });
    };

    const isFatalApiError = (err: string | null) => !!err && /\b(401|402|403)\b|insufficient[_ ]balance|invalid[_ ]api[_ ]key|authentication/i.test(err);
    const fatal: { error: string | null } = { error: null };

    try {
      // ---------- 阶段一：组长只读规划 ----------
      const planSession = store.createSession(leader.id, `[plan:${runId}]`, topic.workspace, topicId).id;
      emit({ type: 'turn', speaker: leader.id, stage: 'plan' });
      const planned = await invoke(planSession, renderPlanBrief({ userText: text, recent, notice }), { readOnly: true, images, hideDelta: true });
      if (state.stop) {
        const t = '已停止，未开始执行任务';
        store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'notice', text: t });
        emit({ type: 'notice', text: t });
        return;
      }
      if (planned.error || !planned.text) {
        const t = `${leader.name} 规划失败：${planned.error || '没有返回内容'}`;
        store.appendGroupMessage(topicId, { speaker: leader.id, kind: 'notice', text: t });
        emit({ type: 'notice', text: t });
        return;
      }
      const parsed = parsePlan(planned.text, members, leader);
      if (parsed.kind === 'direct') {
        emit({ type: 'delta', text: parsed.reply });
        saveAgent(leader, planned.reply, parsed.reply, {});
        return;
      }

      plan = { runId, goal: parsed.goal, leader: leader.id, status: 'running', steps: parsed.steps };
      planSeq = store.appendGroupMessage(topicId, { speaker: leader.id, kind: 'plan', text: plan.goal, meta: { plan } });
      syncPlan();

      // ---------- 阶段二 & 三：DAG 并行波次执行（干净 Git 仓库自动启用 Worktree 隔离）+ 独立只读验收 ----------
      const outputs = new Map<string, { text: string; activity: string }>();
      const stepIndexMap = new Map(plan.steps.map((s, idx) => [s.id, idx]));
      const waves = parallelLayers(plan.steps);
      const wtBase = join(tmpdir(), 'kaze-worktrees', runId);

      const runOneStep = async (step: TaskStep, stepWorkspace: string | null, parallelWave: boolean) => {
        if (state.stop || fatal.error) return;
        const worker = byId.get(step.assignee) ?? members[0];
        const reviewer = pickReviewer(group, members, leader.id, worker.id);
        step.reviewer = reviewer?.id;
        step.status = 'running';
        syncPlan();

        const workerSession = store.createSession(worker.id, `[task:${runId}:${step.id}] ${step.title}`, stepWorkspace, topicId).id;
        const deps = step.dependsOn
          .map((depId) => {
            const prev = plan!.steps.find((s) => s.id === depId);
            const out = outputs.get(depId);
            if (!prev || !out) return null;
            const prevAgent = byId.get(prev.assignee);
            return { id: prev.id, title: prev.title, assigneeName: prevAgent ? label(prevAgent) : '成员', output: out.text, activity: out.activity };
          })
          .filter((x): x is NonNullable<typeof x> => !!x);

        const workKey = parallelWave ? workerSession : undefined;
        emit({ type: 'turn', turnKey: workKey, speaker: worker.id, stage: 'work', stepTitle: step.title, ...(reviewer ? { next: reviewer.id } : {}) });
        const workerBrief = renderWorkerBrief({ goal: plan!.goal, userText: text, step, stepIndex: stepIndexMap.get(step.id) ?? 0, totalSteps: plan!.steps.length, deps, notice });
        const worked = await invoke(workerSession, workerBrief, { images, turnKey: workKey });
        if (state.stop) return;
        if (worked.error) {
          step.status = 'failed';
          step.verdict = `执行出错：${worked.error}`;
          syncPlan();
          const t = `${worker.name} 执行「${step.title}」出错：${worked.error}`;
          store.appendGroupMessage(topicId, { speaker: worker.id, kind: 'notice', text: t });
          emit({ type: 'notice', text: t, turnKey: workKey });
          if (isFatalApiError(worked.error)) fatal.error = worked.error;
          return;
        }
        const workBody = worked.text || (worked.reply?.activity?.length ? '已完成操作，详见下方记录。' : '');
        if (workBody) saveAgent(worker, worked.reply, workBody, { stage: 'work' as OrchestrateStage, planSeq, stepId: step.id, stepTitle: step.title });

        outputs.set(step.id, { text: workBody, activity: formatActivitySummary(worked.reply?.activity) });

        if (!reviewer) {
          step.status = workBody ? 'passed' : 'failed';
          syncPlan();
          return;
        }

        const reviewSession = store.createSession(reviewer.id, `[review:${runId}:${step.id}] ${step.title}`, stepWorkspace, topicId).id;
        let attempt = 1;
        while (!state.stop && !fatal.error) {
          step.status = 'reviewing';
          syncPlan();
          const reviewKey = parallelWave ? `${reviewSession}:${attempt}` : undefined;
          emit({ type: 'turn', turnKey: reviewKey, speaker: reviewer.id, stage: 'review', stepTitle: step.title });
          const curOut = outputs.get(step.id) ?? { text: '', activity: '' };
          const reviewBrief = renderReviewBrief({
            goal: plan!.goal, userText: text, step, workerName: label(worker),
            workerOutput: curOut.text, activitySummary: curOut.activity, attempt,
          });
          const reviewed = await invoke(reviewSession, reviewBrief, { readOnly: true, hideDelta: true, turnKey: reviewKey });
          if (state.stop) break;
          // 只要验收调用本身出错，一律按失败处理，绝不能把「（出错了：…）」送进 parseVerdict 误判成验收通过
          if (reviewed.error || !reviewed.text) {
            const errMsg = reviewed.error || '验收人没有返回结论';
            step.status = 'failed';
            step.verdict = `验收出错：${errMsg}`;
            syncPlan();
            const t = `${reviewer.name} 验收「${step.title}」出错：${errMsg}`;
            store.appendGroupMessage(topicId, { speaker: reviewer.id, kind: 'notice', text: t });
            emit({ type: 'notice', text: t, turnKey: reviewKey });
            if (isFatalApiError(reviewed.error)) fatal.error = reviewed.error;
            break;
          }
          const verdict = parseVerdict(reviewed.text);
          step.verdict = verdict.summary;
          step.issues = verdict.issues;
          const reviewSeq = store.appendGroupMessage(topicId, {
            speaker: reviewer.id,
            kind: 'review',
            text: verdict.summary,
            meta: { planSeq, stepId: step.id, stepTitle: step.title, worker: worker.id, pass: verdict.pass, summary: verdict.summary, issues: verdict.issues, attempt },
          });
          emit({ type: 'review', turnKey: reviewKey, seq: reviewSeq, speaker: reviewer.id, stepId: step.id, stepTitle: step.title, worker: worker.id, pass: verdict.pass, summary: verdict.summary, issues: verdict.issues, attempt });

          if (verdict.pass) {
            step.status = 'passed';
            syncPlan();
            break;
          }
          if (attempt > MAX_REWORKS) {
            step.status = 'failed';
            syncPlan();
            break;
          }
          // 独立验收不通过：打回到同一个隔离执行会话定向返工，保留执行者刚读过的文件上下文
          step.reworks = (step.reworks ?? 0) + 1;
          step.status = 'rework';
          syncPlan();
          const reworkKey = parallelWave ? `${workerSession}:${attempt}` : undefined;
          emit({ type: 'turn', turnKey: reworkKey, speaker: worker.id, stage: 'rework', stepTitle: step.title, next: reviewer.id });
          const reworked = await invoke(workerSession, renderReworkBrief({ reviewerName: label(reviewer), verdict, attempt }), { turnKey: reworkKey });
          if (state.stop) break;
          if (reworked.error) {
            step.status = 'failed';
            step.verdict = `返工出错：${reworked.error}`;
            syncPlan();
            const t = `${worker.name} 返工「${step.title}」出错：${reworked.error}`;
            store.appendGroupMessage(topicId, { speaker: worker.id, kind: 'notice', text: t });
            emit({ type: 'notice', text: t, turnKey: reworkKey });
            if (isFatalApiError(reworked.error)) fatal.error = reworked.error;
            break;
          }
          const reworkBody = reworked.text || (reworked.reply?.activity?.length ? '已按验收意见修改，详见下方记录。' : '');
          if (reworkBody) saveAgent(worker, reworked.reply, reworkBody, { stage: 'rework' as OrchestrateStage, planSeq, stepId: step.id, stepTitle: step.title });
          const reworkActivity = formatActivitySummary(reworked.reply?.activity);
          outputs.set(step.id, {
            text: reworkBody || curOut.text,
            activity: [curOut.activity, reworkActivity].filter(Boolean).join('\n'),
          });
          attempt++;
        }
      };

      for (const wave of waves) {
        if (state.stop || fatal.error) break;
        if (wave.length === 1) {
          await runOneStep(wave[0], topic.workspace, false);
          continue;
        }
        // 多步骤并行波次：若在干净 Git 仓库中，为每步创建独立 Worktree 隔离，波次结束后统一回合并清理
        const wtProbe = topic.workspace ? await probeGitWorktree(topic.workspace) : { ready: false };
        const worktrees = new Map<string, StepWorktree>();
        try {
          if (wtProbe.ready && wtProbe.repoRoot) {
            for (const s of wave) {
              try {
                const wt = await createStepWorktree(wtProbe.repoRoot, wtBase, s.id, wtProbe.subDir ?? '');
                worktrees.set(s.id, wt);
              } catch {
                // 个别 worktree 创建失败时回退共享工作目录
              }
            }
          }
          const waveNotice = `开始并行执行 ${wave.length} 个独立步骤：${wave.map((s) => `「${s.title}」`).join('、')}${worktrees.size === wave.length ? '（已启用 Git Worktree 隔离）' : ''}`;
          store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'notice', text: waveNotice });
          emit({ type: 'notice', text: waveNotice });

          await Promise.all(wave.map((s) => runOneStep(s, worktrees.get(s.id)?.workspacePath ?? topic.workspace, true)));

          if (wtProbe.ready && wtProbe.repoRoot && worktrees.size) {
            const touched = new Set<string>();
            const allConflicts: string[] = [];
            for (const s of wave) {
              const wt = worktrees.get(s.id);
              if (!wt || s.status !== 'passed') continue;
              const merged = await applyWorktreeBack(wtProbe.repoRoot, wt.worktreeRoot, touched);
              if (merged.conflicts.length) allConflicts.push(`${s.title}（${merged.conflicts.join('、')}）`);
            }
            if (allConflicts.length) {
              const conflictMsg = `并行 Worktree 合并时发现同文件冲突，已保留先完成步骤的版本，请复核：${allConflicts.join('；')}`;
              store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'notice', text: conflictMsg });
              emit({ type: 'notice', text: conflictMsg });
            }
          }
        } finally {
          for (const wt of worktrees.values()) {
            await removeStepWorktree(wt.repoRoot, wt.worktreeRoot);
          }
        }
      }

      // ---------- 阶段四：停止/致命错误收尾 或 组长只读汇总 ----------
      if (state.stop || fatal.error) {
        let left = 0;
        for (const s of plan.steps) {
          if (s.status !== 'passed' && s.status !== 'failed') {
            s.status = 'stopped';
            left++;
          }
        }
        plan.status = fatal.error ? 'partial' : 'stopped';
        syncPlan();
        const t = fatal.error
          ? `模型调用中止，后续步骤未继续执行（${fatal.error.slice(0, 120)}）`
          : left ? `已停止，剩余 ${left} 个子任务不再执行` : '已停止';
        store.appendGroupMessage(topicId, { speaker: 'kaze', kind: 'notice', text: t });
        emit({ type: 'notice', text: t });
        return;
      }

      plan.status = plan.steps.every((s) => s.status === 'passed') ? 'done' : 'partial';
      syncPlan();
      emit({ type: 'turn', speaker: leader.id, stage: 'summary' });
      const summarized = await invoke(planSession, renderSummaryBrief({ plan, members, outputs }), { readOnly: true });
      if (!summarized.error && summarized.text) saveAgent(leader, summarized.reply, summarized.text, { stage: 'summary' as OrchestrateStage, planSeq });
      else if (summarized.error) {
        const t = `${leader.name} 汇总失败：${summarized.error}`;
        store.appendGroupMessage(topicId, { speaker: leader.id, kind: 'notice', text: t });
        emit({ type: 'notice', text: t });
      }
    } finally {
      this.running.delete(topicId);
      emit({ type: 'done', stopped: state.stop });
      this.deps.onRoundEnd?.(topicId);
    }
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
    const state: Running = { stop: false, active: new Set() };
    this.running.set(topicId, state);
    const members = this.members(group);
    const topic = store.getSession(topicId)!;
    const userRequest = store.loadGroupMessages(topicId).findLast((m) => m.kind === 'user')?.text ?? '';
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
        state.active.add(hidden);
        let error: string | null = null;
        try {
          await runtime.chat(hidden, delta, (e) => {
            if (e.type === 'done') return;
            if (e.type === 'error') error = e.message;
            emit(e);
          }, { hidden: true, userRequest, ...(images.length ? { images } : {}) });
        } catch (e) {
          error = (e as Error).message;
          emit({ type: 'error', message: error });
        } finally {
          state.active.delete(hidden);
        }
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
              ...(reply.parts ? { parts: reply.parts } : {}),
              ...(reply.usage ? { usage: reply.usage } : {}),
              ...(reply.verification ? { verification: reply.verification } : {}),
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
      emit({ type: 'done', stopped: state.stop });
      this.deps.onRoundEnd?.(topicId);
    }
  }

  /** 成员在这个话题里背后的对话（跳过编排用的隔离任务子会话），没有就建一个 */
  private memberSession(topicId: string, agent: AgentInfo, group: GroupInfo, workspace: string | null): string {
    const found = this.deps.store.childSessions(topicId).find((s) => s.agentId === agent.id && !s.title.startsWith('['));
    if (found) return found.id;
    return this.deps.store.createSession(agent.id, `群聊「${group.name}」`, workspace, topicId).id;
  }

  /** 读取当前群公告原文（供隔离任务子上下文使用，不更新持久会话的已读哈希） */
  private readNoticeRaw(group: GroupInfo): { path: string; text: string } | null {
    const vault = this.deps.notes.vault;
    if (!vault) return null;
    const path = noticePath(group.folder);
    const text = (vault.read(path)?.text ?? '').slice(0, 4000);
    return { path, text };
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
      const meta = m.meta as {
        relayFrom?: string; stage?: OrchestrateStage; stepTitle?: string;
        activity?: DisplayMessage['activity']; tools?: string[]; usage?: DisplayMessage['usage']; thinking?: string;
        verification?: DisplayMessage['verification'];
        parts?: DisplayMessage['parts'];
        queue?: { id: string }[]; count?: number; done?: string;
        plan?: TaskPlan;
        stepId?: string; worker?: string; pass?: boolean; summary?: string; issues?: string[]; attempt?: number;
      };
      switch (m.kind) {
        case 'user': return { role: 'user', seq: m.seq, text: m.text, ...(Array.isArray(m.meta.images) ? { images: (m.meta.images as ImageContent[]).map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}) };
        case 'agent': return {
          role: 'assistant', seq: m.seq, speaker: m.speaker, text: m.text,
          ...(meta.relayFrom ? { relayFrom: meta.relayFrom } : {}), ...(meta.stage ? { stage: meta.stage } : {}),
          ...(meta.stepTitle ? { stepTitle: meta.stepTitle } : {}), ...(meta.activity ? { activity: meta.activity } : {}),
          ...(meta.tools ? { tools: meta.tools } : {}), ...(meta.usage ? { usage: meta.usage } : {}), ...(meta.thinking ? { thinking: meta.thinking } : {}),
          ...(meta.verification ? { verification: meta.verification } : {}),
          ...(meta.parts ? { parts: meta.parts } : {}),
        };
        case 'route': return { role: 'notice', kind: 'route', seq: m.seq, speaker: m.speaker, text: m.text };
        case 'pass': return { role: 'notice', kind: 'pass', seq: m.seq, speaker: m.speaker, text: '没有补充' };
        case 'cap': return { role: 'notice', kind: 'cap', seq: m.seq, text: `已经接力 ${meta.count ?? 0} 次`, next: meta.queue?.[0]?.id, ...(meta.done ? { done: meta.done } : {}) };
        case 'plan': return { role: 'notice', kind: 'plan', seq: m.seq, speaker: m.speaker, text: m.text, ...(meta.plan ? { plan: meta.plan } : {}) };
        case 'review': return {
          role: 'notice', kind: 'review', seq: m.seq, speaker: m.speaker, text: m.text,
          review: {
            stepId: meta.stepId ?? '', stepTitle: meta.stepTitle ?? '', worker: meta.worker ?? '',
            pass: !!meta.pass, summary: meta.summary ?? m.text, issues: meta.issues ?? [], attempt: meta.attempt ?? 1,
          },
        };
        default: return { role: 'notice', seq: m.seq, text: m.text };
      }
    });
  }

  // ---------- 建群、删群 ----------

  /**
   * 建群：template 是群模板（代码团队、开发小队、产品小组、写作工作室），模板里的角色按名字找已有的 Agent，没有就按角色模板新建；
   * 角色模板附带的精选技能会自动安装（已装的幂等跳过）；连着笔记文件夹就写好群公告。
   */
  createGroup(input: { name: string; members?: string[]; template?: string; roles?: string[]; goal?: string; workspace?: string | null; mode?: GroupMode; leader?: string | null; reviewer?: string | null }): { group: GroupInfo; created: AgentInfo[] } {
    const { agents, groups, notes } = this.deps;
    const created: AgentInfo[] = [];
    const members = [...(input.members ?? [])];
    const roleIds = new Map<string, string>();
    const neededSkills = new Set<string>();
    for (const key of input.roles ?? []) {
      const t = ROLE_TEMPLATES.find((r) => r.key === key);
      if (!t) continue;
      for (const s of t.skills ?? []) if (findPreset(s)) neededSkills.add(s);
      const existing = agents.list().find((a) => a.name === t.name);
      if (existing) {
        if (!existing.skills.length && t.skills?.length) agents.update(existing.id, { skills: t.skills });
        roleIds.set(t.key, existing.id);
        if (!members.includes(existing.id)) members.push(existing.id);
        continue;
      }
      const a = agents.create({ name: t.name, role: t.role, avatar: t.avatar, color: t.color, template: t.key, skills: t.skills }, (f) => this.agentFolderUsed(f));
      if (notes.vault) this.deps.runtime.memoryOf(a).replace('persona', a.persona, { reason: `建群时新建 Agent「${a.name}」`, tool: 'panel', actor: 'user', summary: `新建 Agent「${a.name}」的人格` });
      created.push(a);
      roleIds.set(t.key, a.id);
      members.push(a.id);
    }
    if (neededSkills.size && this.deps.skills) {
      this.deps.skills.installPresets([...neededSkills]);
      this.deps.runtime.invalidate();
    }
    for (const id of members) if (!agents.get(id)) throw new GroupError('有成员不存在了，刷新一下再试');
    const workspace = input.workspace ? new Workspace(input.workspace).root : null;
    const leader = input.leader !== undefined
      ? input.leader
      : (input.mode === 'lead' ? (roleIds.get('lead') ?? members.find((id) => /负责人|架构|组长/.test(agents.get(id)?.role ?? '')) ?? null) : null);
    const reviewer = input.reviewer !== undefined
      ? input.reviewer
      : (input.mode === 'lead' ? (roleIds.get('reviewer') ?? members.find((id) => id !== leader && /审查|评审|验收/.test(agents.get(id)?.role ?? '')) ?? null) : null);
    const group = groups.create({ name: input.name, members, workspace, mode: input.mode, leader, reviewer }, (f) => !!notes.vault && existsSync(join(notes.vault.root, noticePath(f))));
    this.writeNotice(group, noticeTemplate(group.name, input.goal), `新建群「${group.name}」`);
    return { group, created };
  }

  /**
   * 开箱即用的预置「代码团队」：仅首次初始化一次（用 kv 标记），
   * 建好 5 位各司其职的研发 Agent（小架/小前/小后/小测/小审）并自动装好每位角色的专属技能。
   * 如果用户之后主动改名或删除了「代码团队」，下次启动不会强行重建。
   */
  ensurePresetCodingTeam(): GroupInfo | null {
    const KEY = 'seed:coding-team:v1';
    if (this.deps.store.kvGet(KEY) === '1') return null;
    const existing = this.deps.groups.list().find((g) => g.name === DEFAULT_CODING_TEAM.name);
    if (existing) {
      this.deps.store.kvSet(KEY, '1');
      return existing;
    }
    const { group } = this.createGroup({
      name: DEFAULT_CODING_TEAM.name,
      roles: DEFAULT_CODING_TEAM.roles,
      goal: DEFAULT_CODING_TEAM.goal,
      mode: DEFAULT_CODING_TEAM.mode,
    });
    this.deps.store.kvSet(KEY, '1');
    return group;
  }

  /**
   * 刚连接笔记文件夹后调用：把启动预置的技能、Agent 人格文件和群公告同步落盘到笔记文件夹，
   * 让用户在 Obsidian、记忆面板和「技能与工具」里立刻看得到、改得了。
   */
  syncVaultFiles() {
    const vault = this.deps.notes.vault;
    if (!vault) return;
    // 触发 <dataDir>/skills/ 自动迁移进 Kaze/Skills/
    this.deps.skills?.list();
    for (const a of this.deps.agents.list()) {
      if (!a.persona.trim()) continue;
      const m = this.deps.runtime.memoryOf(a);
      if (!vault.read(m.path('persona'))) {
        try {
          m.replace('persona', a.persona, { reason: `同步 Agent「${a.name}」的预置人格`, tool: 'panel', actor: 'user', summary: `初始化 Agent「${a.name}」的人格` });
        } catch {
          // 历史自定义人格超长时不阻塞整个笔记库连接
        }
      }
    }
    for (const g of this.deps.groups.list()) {
      if (!vault.read(noticePath(g.folder))) {
        const goal = g.name === DEFAULT_CODING_TEAM.name ? DEFAULT_CODING_TEAM.goal : undefined;
        this.writeNotice(g, noticeTemplate(g.name, goal), `初始化群「${g.name}」的群公告`);
      }
    }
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
    const topics = this.deps.store.listSessions(id);
    if (topics.some((t) => this.running.has(t.id))) return '群里还有人在说话，先停止再删除';
    for (const t of topics) this.deleteTopic(t.id);
    this.deps.groups.remove(id);
    return null;
  }

  /** 改群的设置；改了成员，成员背后的对话下一轮按新名单重建提示词 */
  updateGroup(id: string, patch: { name?: string; members?: string[]; workspace?: string | null; mode?: GroupMode; relayCap?: number; leader?: string | null; reviewer?: string | null }): GroupInfo {
    if (patch.members) for (const m of patch.members) if (!this.deps.agents.get(m)) throw new GroupError('有成员不存在了，刷新一下再试');
    const workspace = patch.workspace ? new Workspace(patch.workspace).root : patch.workspace;
    const g = this.deps.groups.update(id, { ...patch, ...(workspace !== undefined ? { workspace } : {}) });
    // 成员名单和群名写在成员的系统提示词里；接力上限、回答方式不在提示词里，改了不用重建（不打掉缓存）
    if (patch.members || patch.name) {
      for (const t of this.deps.store.listSessions(id)) for (const c of this.deps.store.childSessions(t.id)) this.deps.runtime.reload(c.id);
    }
    return g;
  }
}
