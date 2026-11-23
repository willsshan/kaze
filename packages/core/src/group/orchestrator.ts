// 群聊第二版编排引擎：借鉴 ECC 的「只读规划（Planner）→ 隔离上下文执行（Sub-workers）→ 独立验收（Independent Reviewer/Verifier）」模式。
// 关键约束：
// 1. 组长规划与验收人复核都在只读会话里运行（Runtime 层过滤掉一切写工具），不会越权直接改文件。
// 2. 每个子任务在独立隔离的子上下文里执行，只拿目标、本步要求、验收标准和前置依赖产出，避免无关聊天和工具输出污染上下文。
// 3. 验收人严格不等于当前步骤的执行者（避免“一个人既当选手又当裁判”），不通过最多打回返工 MAX_REWORKS 次，防死循环。
import type { AgentInfo } from '../agent/agents.ts';
import type { Activity } from '../workspace/tools.ts';
import { label, type GroupInfo } from './groups.ts';

export const MAX_PLAN_STEPS = 8;
export const MAX_REWORKS = 1;

export type StepStatus = 'pending' | 'running' | 'reviewing' | 'rework' | 'passed' | 'failed' | 'stopped';

export type TaskStep = {
  id: string;
  title: string;
  /** 负责执行的成员 Agent id */
  assignee: string;
  task: string;
  criteria: string[];
  dependsOn: string[];
  status: StepStatus;
  /** 实际担任独立验收人的 Agent id */
  reviewer?: string;
  /** 已返工次数 */
  reworks?: number;
  /** 最近一次验收结论 */
  verdict?: string;
  /** 最近一次验收发现的问题 */
  issues?: string[];
};

export type TaskPlan = {
  runId: string;
  goal: string;
  /** 组长 Agent id */
  leader: string;
  status: 'running' | 'done' | 'partial' | 'stopped';
  steps: TaskStep[];
};

export type ReviewVerdict = {
  pass: boolean;
  summary: string;
  issues: string[];
};

export type ParsedPlan =
  | { kind: 'direct'; reply: string }
  | { kind: 'plan'; goal: string; steps: TaskStep[] };

export type OrchestrateStage = 'plan' | 'work' | 'rework' | 'review' | 'summary';

type Member = Pick<AgentInfo, 'id' | 'name' | 'role'>;
type MemberWithIntro = Member & { intro?: string };

const REVIEWER_HINT = /(审|校|测|验|质|安|qa|review|audit|verify|test)/i;

/** 选组长：群里指定的组长还在就用它，否则默认第一位成员 */
export function pickLeader<T extends Member>(group: Pick<GroupInfo, 'leader'>, members: T[]): T {
  return (group.leader ? members.find((m) => m.id === group.leader) : undefined) ?? members[0];
}

/**
 * 选独立验收人：严格保证不等于当前步骤的执行者（只要群里至少 2 人）。
 * 优先顺序：群里指定的验收人 → 既不是执行者也不是组长且职位偏审查/校对/测试的成员 → 其余非执行非组长成员 → 组长（规划阶段只读，没下场执行）→ 任意非执行成员。
 */
export function pickReviewer<T extends Member>(
  group: Pick<GroupInfo, 'reviewer'>,
  members: T[],
  leaderId: string,
  assigneeId: string,
): T | null {
  const candidates = members.filter((m) => m.id !== assigneeId);
  if (!candidates.length) return null;
  if (group.reviewer && group.reviewer !== assigneeId) {
    const pinned = candidates.find((m) => m.id === group.reviewer);
    if (pinned) return pinned;
  }
  const nonLeader = candidates.filter((m) => m.id !== leaderId);
  const byRole = nonLeader.find((m) => REVIEWER_HINT.test(`${m.role} ${m.name}`));
  if (byRole) return byRole;
  if (nonLeader.length) return nonLeader[0];
  return candidates.find((m) => m.id === leaderId) ?? candidates[0];
}

/** 根据成员名字或职位匹配成员（优先精确名字，再包含名字，再职位） */
function matchMember<T extends Member>(raw: string, members: T[]): T | undefined {
  const q = raw.trim().replace(/^[@＠]+/, '');
  if (!q) return undefined;
  const byLen = [...members].sort((a, b) => Array.from(b.name).length - Array.from(a.name).length);
  return (
    byLen.find((m) => m.name === q) ??
    byLen.find((m) => q.includes(m.name)) ??
    byLen.find((m) => m.role && (m.role === q || q.includes(m.role)))
  );
}

/**
 * 从多轮工具调用拼起来的长回复里稳健提取 JSON 对象：
 * 1. 先按从后往前的顺序扫描所有 ```json / ``` 代码块（模型常在前面叙述读了哪些文件，最后才给结论 JSON）；
 * 2. 再按从后往前的顺序扫描所有配对的 {...} 片段（正确跳过字符串与转义字符），避免被前文代码里的 { a, b } 干扰。
 */
export function extractJsonObject<T extends Record<string, unknown>>(
  raw: string,
  match: (obj: Record<string, unknown>) => boolean,
): T | null {
  const tryParse = (s: string): T | null => {
    try {
      const v: unknown = JSON.parse(s.trim());
      if (v && typeof v === 'object' && !Array.isArray(v) && match(v as Record<string, unknown>)) return v as T;
    } catch {
      // 不是合法 JSON 就跳过
    }
    return null;
  };
  const fences = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].reverse();
  for (const m of fences) {
    const hit = tryParse(m[1]);
    if (hit) return hit;
  }
  const spans: string[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          spans.push(raw.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  for (let i = spans.length - 1; i >= 0; i--) {
    const hit = tryParse(spans[i]);
    if (hit) return hit;
  }
  return null;
}

/** 解析组长输出的任务单；若是简单直接回答或未给出有效步骤，平稳退化为 direct */
export function parsePlan(raw: string, members: Member[], leader: Member): ParsedPlan {
  type RawStep = { id?: unknown; title?: unknown; assignee?: unknown; task?: unknown; criteria?: unknown; dependsOn?: unknown };
  const parsed = extractJsonObject<{ direct?: unknown; reply?: unknown; goal?: unknown; steps?: unknown }>(
    raw,
    (o) => typeof o.direct === 'boolean' || Array.isArray(o.steps),
  );
  if (parsed?.direct === true) {
    const reply = typeof parsed.reply === 'string' && parsed.reply.trim() ? parsed.reply.trim() : stripJsonFence(raw);
    return { kind: 'direct', reply: reply || raw.trim() };
  }
  if (!parsed || !Array.isArray(parsed.steps) || !parsed.steps.length) {
    return { kind: 'direct', reply: raw.trim() };
  }
  const fallbackWorker = members.find((m) => m.id !== leader.id) ?? leader;
  const rawSteps = (parsed.steps as RawStep[]).slice(0, MAX_PLAN_STEPS);
  const seenIds = new Set<string>();
  const idMap = new Map<string, string>();
  const steps: TaskStep[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    if (!s || typeof s !== 'object') continue;
    const task = typeof s.task === 'string' ? s.task.trim() : '';
    const title = typeof s.title === 'string' && s.title.trim() ? s.title.trim().slice(0, 40) : task.slice(0, 24) || `步骤 ${i + 1}`;
    if (!task && !title) continue;
    const rawId = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `s${i + 1}`;
    let id = rawId.replace(/[^A-Za-z0-9_-]/g, '') || `s${i + 1}`;
    while (seenIds.has(id)) id = `s${steps.length + 1}`;
    seenIds.add(id);
    idMap.set(rawId, id);

    const assignee = (typeof s.assignee === 'string' ? matchMember(s.assignee, members) : undefined) ?? fallbackWorker;
    const criteria = Array.isArray(s.criteria)
      ? s.criteria.map((c) => String(c ?? '').trim()).filter(Boolean).slice(0, 6)
      : [];
    const deps = Array.isArray(s.dependsOn)
      ? s.dependsOn
          .map((d) => idMap.get(String(d ?? '').trim()))
          .filter((d): d is string => !!d && d !== id)
      : [];

    steps.push({
      id,
      title,
      assignee: assignee.id,
      task: task || title,
      criteria: criteria.length ? criteria : ['完整交付本步要求的内容，无明显遗漏或错误'],
      dependsOn: [...new Set(deps)],
      status: 'pending',
    });
  }

  if (!steps.length) return { kind: 'direct', reply: raw.trim() };
  const goal = typeof parsed.goal === 'string' && parsed.goal.trim() ? parsed.goal.trim().slice(0, 120) : steps.map((s) => s.title).join(' → ');
  return { kind: 'plan', goal, steps };
}

/** 解析独立验收人的审查结论 */
export function parseVerdict(raw: string): ReviewVerdict {
  const parsed = extractJsonObject<{ pass?: unknown; summary?: unknown; issues?: unknown }>(
    raw,
    (o) => typeof o.pass === 'boolean',
  );
  if (parsed && typeof parsed.pass === 'boolean') {
    const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 160)
      : parsed.pass ? '符合全部验收标准' : '未满足验收标准，需要修改';
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 8)
      : [];
    if (!parsed.pass && !issues.length) issues.push(summary);
    return { pass: parsed.pass, summary, issues };
  }
  const clean = raw.trim();
  const fail = /(未通过|不通过|打回|需修改|需要修改|存在严重|rejected|not\s+pass|\bfail(ed)?\b)/i.test(clean);
  const firstLine = clean.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 140) || (fail ? '验收未通过' : '验收通过');
  return { pass: !fail, summary: firstLine, issues: fail ? [firstLine] : [] };
}

function stripJsonFence(text: string): string {
  return text.replace(/```(?:json)?\s*[\s\S]*?```/g, '').trim();
}

/**
 * 按 dependsOn 把步骤排成可并行执行的 DAG 波次：
 * 每一波里的步骤彼此没有依赖（且前置依赖都已在更早波次完成），并且同一位成员在同一波次只承担一个步骤，
 * 不同成员的独立步骤自动同时并发执行；若模型写出环依赖，兜底按原顺序拆出剩余节点，保证不会死循环或漏步。
 */
export function parallelLayers(steps: TaskStep[]): TaskStep[][] {
  const validIds = new Set(steps.map((s) => s.id));
  const done = new Set<string>();
  let remaining = [...steps];
  const layers: TaskStep[][] = [];
  while (remaining.length) {
    const ready = remaining.filter((s) => s.dependsOn.every((d) => !validIds.has(d) || done.has(d)));
    if (!ready.length) {
      // 存在环依赖：取剩余队列的第一个打破环
      const first = remaining[0];
      layers.push([first]);
      done.add(first.id);
      remaining = remaining.slice(1);
      continue;
    }
    // 同一波次里每位成员最多分配一个步骤，不同成员的独立步骤并发执行
    const seenAssignee = new Set<string>();
    const wave: TaskStep[] = [];
    for (const s of ready) {
      if (seenAssignee.has(s.assignee)) continue;
      seenAssignee.add(s.assignee);
      wave.push(s);
    }
    layers.push(wave);
    for (const s of wave) done.add(s.id);
    const waveIds = new Set(wave.map((s) => s.id));
    remaining = remaining.filter((s) => !waveIds.has(s.id));
  }
  return layers;
}

/** 把子任务执行过程中的文件改动与命令结果（含关键输出）压成简报，交给独立验收人和组长汇总 */
export function formatActivitySummary(activity?: Activity[]): string {
  if (!activity?.length) return '';
  const lines: string[] = [];
  for (const a of activity) {
    if (a.kind === 'file') {
      lines.push(`- ${a.isNew ? '新建' : '修改'}文件 ${a.path}（+${a.added} / -${a.removed}）`);
    } else if (a.kind === 'command') {
      const out = (a.output ?? '').trim();
      const snippet = out ? `\n  输出：\n  ${out.slice(-600).replace(/\n/g, '\n  ')}` : '';
      lines.push(`- 执行命令 \`${a.command.slice(0, 100)}\` → ${a.status}${a.exitCode !== null ? `（退出码 ${a.exitCode}）` : ''}${snippet}`);
    } else if (a.kind === 'sql') {
      lines.push(`- 执行 SQL（${a.database}）：${a.status}${a.affected != null ? `，影响 ${a.affected} 行` : ''}`);
    }
  }
  return lines.join('\n');
}

// ---------- 编排各阶段的专用系统提示词（与闲聊 150 字规则分离） ----------

function rosterLines(me: Member, members: MemberWithIntro[], reviewerId?: string | null): string {
  return members
    .map((m) => {
      if (m.id === me.id) return `- ${label(m)}（组长 / 你）`;
      const isRev = reviewerId ? m.id === reviewerId : REVIEWER_HINT.test(`${m.role} ${m.name}`);
      const tag = isRev ? '（系统自动指派的独立验收人，不要单独给他拆「验收/审查」步骤）' : '';
      return `- ${label(m)}${m.intro ? `：${m.intro}` : ''}${tag}`;
    })
    .join('\n');
}

/** 阶段一 & 四：组长（只读规划与最终汇总） */
export function plannerSection(o: { group: Pick<GroupInfo, 'name' | 'reviewer'>; me: Member; members: MemberWithIntro[]; noticePath: string | null }): string {
  return (
    `## 群聊编排：组长（只读规划）\n` +
    `你是群「${o.group.name}」的组长 ${label(o.me)}。你的职责是只读调研、拆解任务、定好验收标准，并在所有成员通过独立验收后汇总交付。\n\n` +
    `群成员：\n${rosterLines(o.me, o.members, o.group.reviewer)}\n` +
    (o.noticePath ? `\n群公告位于笔记文件夹 ${o.noticePath}（内容已附在消息里，不要用工作文件夹的 list_files 去找该路径）\n` : '') +
    `\n规矩：\n` +
    `- 你当前处于**只读模式**：可以先查文件、搜笔记了解现状，但绝对不要自己下场改文件、写代码或替成员完成执行工作。\n` +
    `- 如果用户的消息只是一个简单提问或闲聊、不需要拆成多步协作，直接返回 \`{"direct": true, "reply": "你的简洁回答"}\`。\n` +
    `- 需要团队协作时，把任务拆成 1–${MAX_PLAN_STEPS} 个边界清晰的**执行子任务**：\n` +
    `  - **不要单独拆「验收 / 审查 / 复核」步骤**：系统会在每个执行步骤完成后自动指派独立验收人逐条核查；\n` +
    `  - 同一位成员能一次顺手做完并自测的强关联改动（例如改一个小模块并同时补齐单测、跑通测试）合并成一个步骤，不要机械拆得太碎；需要不同角色协作（如写需求→画原型→开发）时再拆步分派；\n` +
    `  - 每步指定最对口的执行成员（\`assignee\` 写成员的名字），写明具体产出（文件路径或结论）和 1–4 条**可核验的验收标准**（\`criteria\`）；\n` +
    `  - 有先后依赖的步骤用 \`dependsOn\` 写前置步骤 id；彼此独立、修改不同模块/文件的步骤请保持 \`dependsOn: []\`（或只写共同前置），系统会自动**并发执行**同一波次的独立步骤，并在干净的 Git 仓库里为每个并行步骤分配隔离 Worktree 防止文件冲突。\n` +
    `- 拆任务时最后输出一个 JSON 代码块，格式：\n` +
    '```json\n{"goal":"一句话总目标","steps":[{"id":"s1","title":"步骤标题","assignee":"成员名字","task":"具体要做什么、产出放哪","criteria":["验收标准1","验收标准2"],"dependsOn":[]}]}\n```\n' +
    `- 等所有步骤执行并验收完后，系统会请你做最终汇总，届时用清晰简短的中文交代结果、产物和遗留事项即可（汇总时不要输出 JSON）。`
  );
}

/** 阶段二：子任务执行者（隔离上下文） */
export function workerSection(o: { group: Pick<GroupInfo, 'name'>; me: Member; members: MemberWithIntro[]; noticePath: string | null }): string {
  return (
    `## 群聊编排：子任务执行（独立上下文）\n` +
    `你是群「${o.group.name}」的成员 ${label(o.me)}。组长已经拆好了任务，现在在一个干净隔离的上下文里把其中一个子任务交给你。\n` +
    (o.noticePath ? `群公告位于笔记文件夹 ${o.noticePath}（内容已附在消息里，不要去工作文件夹找该路径）\n` : '') +
    `\n规矩：\n` +
    `- 只专注完成分配给你的这一步，严格对照每条「验收标准」交付；不要越界做别的步骤，也不要在回复里 @ 别人接力（系统会自动把你的成果交给独立验收人审查）。\n` +
    `- 涉及写代码、写文档或原型时，直接用工具把文件改好/写好，并尽可能跑测试或命令自检；回复里写清楚：做了什么、改了/新建了哪些文件、关键结论与验证结果。\n` +
    `- 如果验收人打回修改，请逐条对照问题清单定向修复，不要敷衍跳过。`
  );
}

/** 阶段三：独立验收人（只读审查，选手与裁判分离） */
export function reviewerSection(o: { group: Pick<GroupInfo, 'name'>; me: Member; members: MemberWithIntro[]; noticePath: string | null }): string {
  return (
    `## 群聊编排：独立验收人（只读挑刺）\n` +
    `你是群「${o.group.name}」的独立验收人 ${label(o.me)}。你没有参与这一步的执行，你的职责是作为独立裁判，客观严格地检验执行者的成果是否真正达标。\n` +
    (o.noticePath ? `群公告位于笔记文件夹 ${o.noticePath}（内容已附在消息里，不要去工作文件夹找该路径）\n` : '') +
    `\n规矩：\n` +
    `- 你当前处于**只读模式**：只能用读/查工具（read_file / grep / find_files / list_files / read_note / search），**没有修改文件或执行命令（run_command）的工具**，请不要尝试调用 run_command 或写工具。\n` +
    `- 如果执行者声称新建或修改了文件，请用 read_file 亲自核实源码与测试文件的内容；判断命令/测试是否跑通，请核对消息里系统自动附带的「执行者实际产生的文件改动与命令记录（含真实退出码和输出）」。\n` +
    `- 逐条对照「用户目标」「子任务要求」和「验收标准」找硬伤、遗漏、逻辑错误、边界问题或敷衍之处；不客套、不放水，但也不要因为你自己不能跑命令就打回已经由执行者跑通且代码核实无误的交付。\n` +
    `- 核查完毕后，回复最后必须输出一个 JSON 代码块，格式：\n` +
    '```json\n{"pass":true,"summary":"一句话验收结论（40字以内）","issues":[]}\n```\n' +
    `- 不通过时 \`pass\` 设为 \`false\`，\`issues\` 列出具体可执行的修改项（写出具体文件/位置/缺了什么），系统会打回给执行者按清单返工。`
  );
}

// ---------- 各阶段的用户消息构造 ----------

export function renderPlanBrief(o: {
  userText: string;
  recent: string[];
  notice?: { path: string; text: string } | null;
}): string {
  const parts: string[] = [];
  if (o.notice) parts.push(`【群公告（${o.notice.path}）】\n${o.notice.text.trim() || '（还是空的）'}`);
  if (o.recent.length) parts.push(`【话题最近的背景】\n${o.recent.join('\n')}`);
  parts.push(`【用户的新需求】\n${o.userText}`);
  parts.push('【请组长规划】\n请先判断这是简单问答还是需要拆解的任务。若需拆解，输出 JSON 任务单（每步写清负责人、要求与验收标准）。');
  return parts.join('\n\n');
}

export function renderWorkerBrief(o: {
  goal: string;
  userText: string;
  step: TaskStep;
  stepIndex: number;
  totalSteps: number;
  deps: { id: string; title: string; assigneeName: string; output: string; activity: string }[];
  notice?: { path: string; text: string } | null;
}): string {
  const parts: string[] = [];
  if (o.notice) parts.push(`【群公告（${o.notice.path}）】\n${o.notice.text.trim() || '（还是空的）'}`);
  parts.push(`【总目标】\n${o.goal}\n\n【用户原话】\n${o.userText}`);
  if (o.deps.length) {
    parts.push(
      '【前置步骤产出】\n' +
        o.deps
          .map((d) => `### ${d.id} ${d.title}（${d.assigneeName}）\n${d.output.slice(0, 2000)}${d.activity ? `\n改动与执行：\n${d.activity}` : ''}`)
          .join('\n\n'),
    );
  }
  parts.push(
    `【你的子任务（第 ${o.stepIndex + 1}/${o.totalSteps} 步）：${o.step.title}】\n${o.step.task}\n\n` +
      `【验收标准（完成后将由独立验收人逐项核查）】\n${o.step.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`,
  );
  return parts.join('\n\n');
}

export function renderReworkBrief(o: {
  reviewerName: string;
  verdict: ReviewVerdict;
  attempt: number;
}): string {
  return (
    `【独立验收未通过 · 第 ${o.attempt} 次打回】\n` +
    `验收人 ${o.reviewerName} 的结论：${o.verdict.summary}\n\n` +
    `请逐条修复以下问题：\n${o.verdict.issues.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\n` +
    `修复完成后说明每项问题是怎么改的，系统会再次交给 ${o.reviewerName} 复验。`
  );
}

export function renderReviewBrief(o: {
  goal: string;
  userText: string;
  step: TaskStep;
  workerName: string;
  workerOutput: string;
  activitySummary: string;
  attempt: number;
}): string {
  return (
    `【总目标】\n${o.goal}\n\n【用户原话】\n${o.userText}\n\n` +
    `【待验收子任务（第 ${o.attempt} 次验收）】\n标题：${o.step.title}\n执行者：${o.workerName}\n要求：${o.step.task}\n\n` +
    `【验收标准】\n${o.step.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\n` +
    `【执行者的交付汇报】\n${o.workerOutput || '（无文字输出）'}` +
    (o.activitySummary ? `\n\n【执行者实际产生的文件改动与命令记录】\n${o.activitySummary}` : '') +
    `\n\n请以独立验收人身份核实成果（必要时用只读工具查看实际文件），并输出 JSON 验收结论。`
  );
}

export function renderSummaryBrief(o: {
  plan: TaskPlan;
  members: Member[];
  outputs: Map<string, { text: string; activity: string }>;
}): string {
  const name = (id: string) => {
    const m = o.members.find((x) => x.id === id);
    return m ? label(m) : '成员';
  };
  const rows = o.plan.steps.map((s, i) => {
    const out = o.outputs.get(s.id);
    const st = s.status === 'passed' ? '验收通过' : s.status === 'failed' ? '验收未完全通过' : s.status;
    return (
      `${i + 1}. ${s.title}（执行：${name(s.assignee)}${s.reviewer ? `，验收：${name(s.reviewer)}` : ''}）— ${st}\n` +
      `   结论：${s.verdict || '已完成'}` +
      (s.issues?.length && s.status !== 'passed' ? `\n   遗留问题：${s.issues.join('；')}` : '') +
      (out?.activity ? `\n   改动：\n${out.activity.split('\n').map((l) => `   ${l}`).join('\n')}` : '') +
      (out?.text ? `\n   交付摘要：${out.text.replace(/\s+/g, ' ').slice(0, 320)}` : '')
    );
  });
  return (
    `【全部子任务已执行完毕，请组长汇总交付】\n` +
    `总目标：${o.plan.goal}\n\n` +
    `各步骤结果：\n${rows.join('\n\n')}\n\n` +
    `请直接向用户做一份简洁清晰的最终交付汇总（不要输出 JSON）：说明完成了什么、关键文件或结论在哪；如有未完全通过的项，明确指出需要用户拍板或进一步处理的地方。`
  );
}
