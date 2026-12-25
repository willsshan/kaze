import type { Workspace } from '../workspace/workspace.ts';
import { outsideScope, type EditScope } from './edit-scope.ts';
import { encodeWork, type Checkpoint, type ProjectMode } from './checkpoint.ts';
import { mutationTool, type Delivery } from './delivery.ts';

// 生命周期由运行时事件驱动。进度只记录目标、限制和交付证据，绝不保存可重放的工具参数。
export class ProjectTask {
  private closed = false;
  private interrupted = false;
  private failedWrites = new Set<string>();

  constructor(
    private identity: Pick<Checkpoint, 'root' | 'agent' | 'goal'>,
    private mode: ProjectMode,
    private delivery: Delivery | undefined,
    private persist: (work: string | null) => void,
    private steps: Checkpoint['steps'] = [],
  ) {}

  private save(phase: Checkpoint['phase'] | null) {
    if (this.closed) return;
    if (phase !== 'active') this.closed = true;
    const { files, steps } = this.delivery?.progress ?? { files: [], steps: this.steps };
    const work = phase && encodeWork({ ...this.identity, version: 2, mode: this.mode, files, steps, phase });
    try { this.persist(work); }
    catch { console.warn('未能保存任务进度'); }
  }

  // 初次推理前即落库，覆盖尚未产生文件或计划就退出的情形。
  snapshot() { this.save('active'); }
  cancel() { this.save(null); }
  interrupt() { this.interrupted = true; }

  plan(steps: Checkpoint['steps']) {
    this.steps = steps;
    this.snapshot();
  }

  // 仅本轮在内存里关联写入结果，避免文件 B 成功时抹掉文件 A 的失败。
  writeResult(name: string, args: unknown, success: boolean, workspace: Workspace, scope?: EditScope) {
    if (!mutationTool.test(name)) return;
    const { path, from_path, operations } = args as { path?: string; from_path?: string; operations?: { path?: string }[] };
    const targets = name === 'apply_patch' && Array.isArray(operations) ? operations.map(op => op.path) : [path ?? from_path];
    for (const target of targets) {
      // 越界尝试不能成为待续做的任务。
      if (!target) continue;
      try {
        const { rel, abs } = workspace.resolve(target);
        if (scope && outsideScope(scope, rel, abs)) continue;
        if (success) this.failedWrites.delete(rel);
        else this.failedWrites.add(rel);
      } catch { /* 路径不在当前项目可用范围内 */ }
    }
    if (!success) this.snapshot();
  }

  finish(paused: boolean) {
    if (this.closed) return;
    if (paused || this.interrupted) return this.save('paused');
    if (this.failedWrites.size || this.delivery?.verified?.state === 'failed') return this.save('failed');
    const unfinished = this.delivery?.unfinished ?? this.steps.some(step => step.status !== 'completed');
    this.save(unfinished ? 'skipped' : null);
  }
}
