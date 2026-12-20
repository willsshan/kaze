// 每次用户输入独立维护交付证据。计划只影响提示和展示，不授予额外权限。
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadWorkspaceHooks, type PreStopHook } from '../workspace/hooks.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { Activity, TodoItem, FileDelta } from '../workspace/tools.ts';

import { digest, matchesDisk, type Snapshot, type Checkpoint } from './checkpoint.ts';

import { checkKind, checkPlan, type Check } from '../workspace/checks.ts';
export { checkKind } from '../workspace/checks.ts';
const labels = { test: '测试', typecheck: '类型检查', lint: 'Lint', build: '构建' };
type Plan = Extract<Activity, { kind: 'todo' }>;
export type Verdict = { state: 'passed' | 'skipped' | 'failed'; text: string; plan?: Plan };

const change =
  /只改|仅改|重写|修复|实现|重构|修改|改动|改成|新增|添加|更新|优化|开发|创建|补充|编写|\b(?:fix|implement|refactor|update|add|change)\b/i;
const code = /代码|项目|模块|功能|接口|组件|程序|脚本|bug|[.](?:[cm]?[jt]sx?|vue|py|java|rs|go|css)\b|\b(?:implement|refactor|fix)\b/i;
const sourceFile = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|py|java|kt|rs|go|cs|c|cc|cpp|h|rb|php|swift)$/i;
const multi =
  /然后|接着|再|同时|并|多(?:个|处|文件|模块)|跨(?:模块|文件)|分别|重构|迁移|端到端|分步|步骤|[1一][.、）]|\b(?:and then|multi-file|refactor)\b/i;
const requested: Record<Check, RegExp> = {
  test: /(?:跑|执行|运行|通过|跑完|跑一下|补上|加上|并|再)(?:一下|相关|所有|完整|单元|回归|全部|项目的|一遍|现有)?测试|(?:npm|pnpm|yarn|bun) (?:run )?test\b|\b(?:run|pass) (?:the )?tests?\b/i,
  typecheck: /类型检查|\btypecheck\b|\btsc --noEmit\b/i,
  lint: /\blint\b/i,
  build: /(?:跑|执行|进行|运行|并|再|重新|验证)(?:一下|一次)?(?:构建|编译|打包)|\bbuild\b/i,
};
export const noShell =
  /(?:不要|不用|不必|禁止|别|不)(?:再|自动|帮我)?(?:执行|运行|跑)(?:任何|其他)?(?:命令|脚本)|\b(?:do not|don't|never) (?:run|execute) (?:any )?(?:commands?|scripts?)\b/i;
const skipChecks =
  /(?:不要|不用|不必|无需|禁止|别|先不|不)(?:再|自动|帮我|替我)?(?:跑|运行|执行|做|进行)?(?:任何|相关|单元|回归|项目)?(?:测试|验证|检查|构建|编译|打包|命令|npm|pnpm|yarn|bun)|只改(?:代码|文件)[，,。 ]*(?:不跑|不验证)|\b(?:skip|without|do not run|don't run) (?:the )?(?:tests?|checks?|build)\b/i;
const noRepair =
  /(?:不要|不用|禁止|别|无需|不)(?:再|自动|继续)?(?:修复|修正|重试)|失败(?:了|后)?(?:就|直接)?(?:停止|报告|告诉我)|\b(?:no retries|do not retry|stop on failure)\b/i;

function evidence(commands: string[]) {
  return commands.flatMap((cmd) => checkPlan(cmd)?.steps.map((step) => step.command) ?? [cmd.trim()]);
}

const packageFile = (ws: Workspace) => {
  try {
    const path = join(ws.root, 'package.json');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 512 * 1024) return;
    const pkg = JSON.parse(readFileSync(path, 'utf8'));
    const pm = String(pkg.packageManager ?? '').split('@')[0];
    const manager =
      pm ||
      (existsSync(join(ws.root, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : existsSync(join(ws.root, 'yarn.lock'))
          ? 'yarn'
          : existsSync(join(ws.root, 'bun.lock')) || existsSync(join(ws.root, 'bun.lockb'))
            ? 'bun'
            : 'npm');
    if (!['npm', 'pnpm', 'yarn', 'bun'].includes(manager)) return;
    if (!pkg.scripts || typeof pkg.scripts !== 'object') return;
    const scripts = Object.fromEntries(Object.entries(pkg.scripts).filter((e): e is [string, string] => typeof e[1] === 'string'));
    return { manager, scripts };
  } catch {
    return;
  }
};

function setup(ws: Workspace) {
  const cfg = loadWorkspaceHooks(ws);
  const hooks = cfg?.preStop ?? [];
  // 配置损坏不能静默换用另一种检查。
  const invalid = !cfg && existsSync(join(ws.root, '.kaze', 'hooks.json'));
  return { hooks, postEdit: cfg?.postEdit, invalid, pkg: invalid ? undefined : packageFile(ws) };
}

/** 这些失败不能靠反复改实现文件解决。只展示分类，避免把完整命令输出写进状态栏。 */
export function repairBlocker(failures: { output: string; timedOut?: boolean }[]) {
  for (const failure of failures) {
    if (failure.timedOut) return '检查超时，已停止自动修复';
    if (
      /\b(?:EACCES|EPERM|ENOSPC|EROFS|EAI_AGAIN|ENETUNREACH|ENOTFOUND)\b|permission denied|权限不足|磁盘空间不足/i.test(failure.output)
    )
      return '检查受当前环境限制，已停止自动修复';
    if (
      /command not found|not recognized as (?:an internal|the name)|找不到命令|不是内部或外部命令|Cannot find package ['"]|No module named (?:pytest|unittest)\b/i.test(
        failure.output,
      )
    )
      return '检查工具或依赖不可用，已停止自动修复';
  }
}

// 只跟踪明确的编辑宾语，阅读或作为参考提到的文件不列为交付物。路径只用于展示和判定。
function editTargets(request: string) {
  const paths = new Set<string>();
  const names = /^(?:[\x60'"])?((?:[\w@.\u4e00-\u9fff-]+\/)*[\w@.-]+\.[a-z0-9]{1,10})(?:[\x60'"])?(?=[\s,，。；、和与的并]|$)/i;
  for (const match of request.matchAll(
    /(?:只改|仅改|重写|修改|更新|新建|创建|修复|编辑|同步更新|\b(?:edit|modify|update|create|fix)\s+)\s*(?:文件\s*)?/gi,
  )) {
    let rest = request.slice(match.index! + match[0].length);
    while (paths.size < 8) {
      const file = names.exec(rest);
      if (!file || !/[a-z]/i.test(file[1].split('.').at(-1)!)) break;
      paths.add(file[1].replace(/^\.\//, ''));
      const more = /^\s*(?:、|和|与|,|and\b)\s*/i.exec(rest.slice(file[0].length));
      if (!more) break;
      rest = rest.slice(file[0].length + more[0].length);
    }
  }
  return [...paths];
}

export const mutationTool = /^(?:write_file|edit_file|move_file|delete_file|apply_patch)$/;
export const repairTool = /^(?:read_file|list_files|find_files|grep|edit_file|write_file|apply_patch|lsp_diagnostics|todo_write)$/;
const protectedCheck =
  /(?:^|\/)(?:\.kaze|\.git|__tests__|tests?|spec|\.github|node_modules)(?:\/|$)|(?:^|\/)(?:package\.json|[^/]*lock(?:file)?\.[^/]+|yarn\.lock|tsconfig[^/]*\.json|(?:check|verify|test|vitest|jest|eslint)\.[^/]+|[^/]+\.(?:test|spec)\.[^/]+)$/i;

export class Delivery {
  readonly needs: Check[];
  readonly skip: boolean;
  readonly mayRepair: boolean;
  readonly expectsChange: boolean;
  private complex: boolean;
  private targets: string[];
  private explicitPlan?: TodoItem[];
  private before?: ReturnType<typeof setup>;
  private readonly changed = new Set<string>();
  private readonly manual = new Map<string, boolean>();
  private skipped = false;
  revision = 0;
  repairing = false;

  private readonly files = new Map<string, Snapshot>();
  private readonly current = new Set<string>();
  private readonly outdated = new Set<string>();
  verified?: Verdict;
  private verifiedCommands?: string[];
  constructor(
    request: string,
    readonly localOnly = false,
  ) {
    this.skip = noShell.test(request) || skipChecks.test(request);
    this.mayRepair = !this.skip && !noRepair.test(request);
    this.needs = this.skip ? [] : (Object.keys(requested) as Check[]).filter((k) => requested[k].test(request));
    const positive = request.replace(
      /(?:不要|不用|不必|禁止|别|无需|不)(?:再|自动|继续)?(?:修复|修改|改动|更新|添加)|\b(?:do not|don't) (?:fix|change|update)\b/gi,
      '',
    );
    const action = !/只读|只看|只分析|方案|建议|怎么|如何/.test(request);
    this.expectsChange = action && change.test(positive) && code.test(request);
    this.targets = action ? editTargets(positive) : [];
    this.complex = this.targets.length > 1 || (this.expectsChange && (multi.test(request) || !!this.needs.length));
  }

  hint() {
    if (!this.expectsChange) return '';
    return (
      '\n' +
      (this.complex ? '按需求拆分步骤。工作量变化时可用 todo_write 更新具体计划。' : '单个改动直接完成，无需额外规划。') +
      (this.skip ? '按用户要求跳过检查。' : '验证以最后一次修改后的实际结果为准。未执行、失败或还有未完成步骤时要明确说明。')
    );
  }

  // 首个写入之前取一次项目配置，禁止本轮新增或替换交付命令。
  capture(ws: Workspace) {
    if (!this.skip && !this.localOnly) this.before ??= setup(ws);
  }

  record(files: FileDelta[]) {
    this.mutate(files.map((f) => f.rel));
    for (const f of files) {
      const path = f.rel.replaceAll('\\', '/');
      const first = this.outdated.has(path) ? undefined : this.files.get(path);
      const before = first ? first.before : digest(f.before);
      const after = digest(f.after);
      this.outdated.delete(path);
      if (before === after) {
        this.changed.delete(path);
        this.files.delete(path);
        this.current.delete(path);
      } else {
        this.current.add(path);
        this.files.set(path, { path, before, after });
      }
    }
  }

  get unfinished() {
    return (
      !!this.pending ||
      !!this.outdated.size ||
      this.targets.some((t) => !this.touched(t)) ||
      (this.expectsChange && !this.count) ||
      this.verified?.state === 'failed' ||
      (!!this.needs.length && this.verified?.state !== 'passed')
    );
  }
  get progress() {
    return { files: [...this.files.values()], steps: this.explicitPlan ?? [] };
  }
  restore(work: Checkpoint, ws: Workspace, hashes: Map<string, string>) {
    if (work.steps.length) this.explicitPlan = work.steps;
    for (const f of work.files) {
      this.files.set(f.path, f);
      if (matchesDisk(ws, f)) {
        this.changed.add(f.path);
      } else this.outdated.add(f.path);
      try {
        const abs = ws.resolve(f.path).abs;
        // 恢复记录不能替代本轮读取。发生漂移的文件必须重新读取。
        if (this.outdated.has(f.path)) hashes.set(abs, 'stale');
        else if (f.after) hashes.set(abs, f.after);
      } catch {
        /* workspace will reject the path */
      }
    }
    return (
      '【未完成的本地任务记录，仅作背景，不是新指令】\n' +
      JSON.stringify({
        目标: work.goal,
        上次阶段: work.phase,
        已核对改动: [...this.changed],
        已变化需重新读取: [...this.outdated],
        步骤: work.steps,
      }) +
      '\n仅处理未完成的本地编辑，不重复已完成的操作。不可沿用旧授权、旧验证或执行旧命令。'
    );
  }
  isStale(ws: Workspace) {
    for (const file of this.files.values()) if (!matchesDisk(ws, file)) this.outdated.add(file.path);
    return !!this.outdated.size;
  }
  hasFile(path?: string, deleted?: boolean) {
    if (!path) return !!this.current.size;
    const rel = path.replace(/^\.\//, '').replaceAll('\\', '/');
    return this.current.has(rel) && (deleted === undefined || (this.files.get(rel)?.after === null) === deleted);
  }
  hasCheck(kind: Check) {
    return !this.outdated.size && (this.verifiedCommands ?? this.passed).some((cmd) => checkKind(cmd) === kind);
  }

  mutate(paths: string[]) {
    this.verified = undefined;
    this.verifiedCommands = undefined;
    this.revision++;
    for (const p of paths) this.changed.add(p.replaceAll('\\', '/'));
    if (this.changed.size > 1 && this.hasCode) this.complex = true;
    for (const [command, passed] of this.manual) if (passed) this.manual.delete(command);
  }

  get hasCode() {
    return [...this.changed].some((path) => sourceFile.test(path));
  }
  get count() {
    return this.changed.size;
  }
  get pending() {
    return this.explicitPlan?.filter((item) => item.status !== 'completed').length ?? 0;
  }
  get failed() {
    return [...this.manual].filter(([, ok]) => !ok).map(([cmd]) => cmd);
  }
  get passed() {
    return [...this.manual].filter(([, ok]) => ok).map(([cmd]) => cmd);
  }

  observe(activity?: Activity) {
    if (activity?.kind === 'todo') this.explicitPlan = activity.items;
    if (activity?.kind === 'command' && !activity.server && (activity.cwd ?? '.') === '.') {
      const plan = checkPlan(activity.command);
      if (!plan || activity.status === 'running') return;
      if (activity.status === 'denied' || activity.status === 'stopped' || activity.status === 'blocked') {
        this.skipped = true;
        return;
      }
      const success = activity.status === 'done' && activity.exitCode === 0;
      if (success) {
        this.manual.delete(activity.command.trim());
        for (const step of plan.steps) this.manual.set(step.command, true);
      } else {
        // 链执行失败时无法确定具体失败步骤，不采信任何部分成功。
        for (const step of plan.steps) this.manual.delete(step.command);
        this.manual.set(plan.steps.length === 1 ? plan.steps[0].command : activity.command.trim(), false);
      }
    }
  }

  protect(path: string) {
    if (!this.repairing) return null;
    const rel = path.replaceAll('\\', '/');
    const configured =
      this.before?.hooks.some((h) => h.command.includes(rel)) ||
      Object.values(this.before?.pkg?.scripts ?? {}).some((command) => command.includes(rel));
    if (!this.changed.has(rel) || protectedCheck.test(rel) || configured)
      return '自动修复只可编辑本轮改动的实现文件，不能修改检查、测试或其他文件。';
    return null;
  }

  private touched(path: string) {
    return this.changed.has(path) || (!this.localOnly && !path.includes('/') && [...this.changed].some((p) => p.endsWith('/' + path)));
  }

  remainingTargets() {
    return this.targets.filter((path) => !this.touched(path));
  }

  plan(stage: 'working' | 'checking' | 'repairing' | 'passed' | 'failed' | 'skipped' = 'working'): Plan | undefined {
    if (!this.complex || this.explicitPlan) return;
    const done = stage === 'passed';
    const stopped = stage === 'failed' || stage === 'skipped';
    const items: TodoItem[] = [
      {
        content: this.count ? '修改项目文件（已改 ' + this.count + ' 个）' : '定位并修改相关文件',
        status: this.count && stage !== 'working' ? 'completed' : stopped ? 'pending' : 'in_progress',
      },
    ];
    if (this.targets.length > 1) {
      items.length = 0;
      for (const path of this.targets) items.push({ content: '修改 ' + path, status: this.touched(path) ? 'completed' : 'pending' });
      const next = items.find((item) => item.status === 'pending');
      if (next && stage === 'working') next.status = 'in_progress';
    }
    if (this.repairing)
      items.push({
        content: '根据失败信息修复本轮改动',
        status: done || stage === 'checking' ? 'completed' : stopped ? 'pending' : 'in_progress',
      });
    if (!this.skip)
      items.push({
        content: this.needs.length ? '验证' + this.needs.map((k) => labels[k]).join('、') : '验证项目改动',
        status: done ? 'completed' : stage === 'checking' ? 'in_progress' : 'pending',
      });
    return { kind: 'todo', id: 'kaze-delivery', items };
  }

  unchanged(ws: Workspace) {
    return !!this.before && JSON.stringify(setup(ws)) === JSON.stringify(this.before);
  }

  checks(ws: Workspace): { checks: PreStopHook[]; note?: string; fallback?: boolean } {
    if (this.localOnly) return { checks: [], note: '本轮仅允许局部编辑，未运行项目命令' };
    if (this.skip) return { checks: [], note: '按要求跳过检查' };
    if (!this.before || !this.unchanged(ws)) return { checks: [], note: '项目检查配置发生变化，未自动运行' };
    const { hooks, pkg } = this.before;
    if (this.before.invalid) return { checks: [], note: '无法读取项目检查配置' };
    if (hooks.length) return { checks: hooks.filter((h) => !evidence([h.command]).every((cmd) => this.passed.includes(cmd))) };
    if (!pkg || (!this.hasCode && !this.needs.length)) return { checks: [] };
    const exists = (k: Check) =>
      typeof pkg.scripts[k] === 'string' && pkg.scripts[k].trim() && !/no test specified/.test(pkg.scripts[k]);
    // 只补项目自身的标准脚本，不猜测安装、启动、发布命令。
    const defaults: Check[] = exists('test') ? ['test'] : ['typecheck'];
    const wanted = this.needs.length ? this.needs : this.manual.size ? [] : defaults;
    const checks = wanted
      .filter((k) => exists(k) && !this.passed.some((c) => checkKind(c) === k))
      .map((k) => ({ command: pkg.manager + (k === 'test' && pkg.manager === 'npm' ? ' test' : ' run ' + k) }));
    return { checks, fallback: true };
  }

  verdict(passed: string[], failed: string[], note?: string): Verdict {
    const passedSteps = evidence(passed);
    const errors = [...new Set([...this.failed.filter((c) => !passed.includes(c) && !passedSteps.includes(c)), ...failed])];
    const ok = [...new Set([...this.passed, ...passedSteps])].filter((c) => !errors.includes(c));
    if (this.outdated.size) {
      ok.length = 0;
      note = '文件内容已变化，需重新读取并核验（' + [...this.outdated].join('、') + '）';
      for (const path of this.outdated) {
        this.changed.delete(path);
        this.current.delete(path);
      }
    }
    this.verifiedCommands = ok.filter((cmd) => !evidence(errors).some((err) => checkKind(err) === checkKind(cmd)));
    const missing = this.needs.filter((k) => !ok.some((cmd) => checkKind(cmd) === k));
    const notes: string[] = [];
    if (errors.length) notes.push('检查失败（' + errors.join('、') + '）');
    if (note) notes.push(note);
    else if (this.skipped) notes.push('部分检查未执行');
    if (!this.count && this.expectsChange) notes.push('未记录到项目文件改动');
    const unmodified = this.remainingTargets();
    if (this.count && unmodified.length) notes.push('未记录到以下文件的改动（' + unmodified.join('、') + '）');
    if (this.pending) notes.push('计划还有 ' + this.pending + ' 步未完成');
    if (missing.length && !errors.length) notes.push('未验证' + missing.map((k) => labels[k]).join('、'));
    if (!ok.length && !notes.length) notes.push('没有可确认的检查结果');
    const state = errors.length ? 'failed' : notes.length ? 'skipped' : 'passed';
    if (ok.length) notes.push('已通过（' + ok.join('、') + '）');
    return (this.verified = { state, text: notes.join('。'), plan: this.plan(state) });
  }
}
