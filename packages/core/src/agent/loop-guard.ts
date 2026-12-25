import { createHash } from 'node:crypto';

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex');
}

export function callKey(name: string, input: unknown, exact = false) {
  const args = { ...input as Record<string, unknown> };
  if (!exact) {
    delete args.reason;
    delete args.explanation;
    if (typeof args.command === 'string') args.command = args.command.trim();
  }
  return digest([name, Object.entries(args).sort(([a], [b]) => a.localeCompare(b))]);
}

export function failureKind(message: string) {
  if (/authentication failed|permission denied|could not read username|terminal prompts disabled|access denied|unauthorized|error: (401|403)/i.test(message)) return 'auth';
  if (/could not resolve|unable to access|connection (?:refused|reset)|failed to connect|timed out|ETIMEDOUT|network is unreachable/i.test(message)) return 'network';
  if (/non-fast-forward|fetch first|cannot fast-forward|not possible to fast-forward|分叉/i.test(message)) return 'diverged';
}

/** 只保留当前用户指令内的摘要。不同的观测结果和成功的修复允许重试。 */
export class LoopGuard {
  private failures = new Map<string, number>();
  private observations = new Map<string, { hash: string; count: number }>();
  private rejectedKeys = new Map<string, number>();
  private batchRejected = false;
  private rejectedBatches = 0;
  private stalled = 0;
  private emptyBatches = 0;
  private misses = 0;
  stop?: string;
  private terminal = false;
  get loopStopped() { return !!this.stop && !this.terminal; }

  finish(reason: string) {
    this.terminal = true;
    this.stop = reason;
  }
  summarizing = false;

  reject(reason: string, key = reason) {
    this.batchRejected = true;
    const count = (this.rejectedKeys.get(key) ?? 0) + 1;
    this.rejectedKeys.set(key, count);
    if (count >= 3) this.stop ??= '已连续三次超出本轮执行范围，停止继续尝试。';
    return { block: true as const, reason: this.stop ?? reason };
  }

  batch(executed: boolean) {
    // Pi 在参数校验失败或工具不存在时不会进入 before/afterToolCall。
    if (executed) {
      this.emptyBatches = 0;
      this.rejectedBatches = 0;
    } else if (this.batchRejected) {
      this.emptyBatches = 0;
      if (++this.rejectedBatches >= 2) this.stop ??= '已连续超出本轮执行范围，停止继续尝试。';
    } else {
      this.emptyBatches++;
      if (this.emptyBatches >= 3) this.stop ??= '连续三轮没有可执行的工具调用，已停止。';
    }
    this.batchRejected = false;
  }

  result(name: string, args: unknown, output: string, failed: boolean, searchMiss = false) {
    if (searchMiss) {
      if (++this.misses >= 3) this.stop ??= '连续三次没有匹配的工具，停止继续搜索。';
      return;
    }
    this.misses = 0;
    const key = callKey(name, args);
    if (failed) {
      const kind = failureKind(output);
      const target = args as Record<string, string>;
      const family = kind ? digest([name, kind, target.server, target.database, target.connection, target.cwd]) : key;
      const count = (this.failures.get(family) ?? 0) + 1;
      this.failures.set(family, count);
      if (count >= 2) this.stop ??= '相同操作或同类错误已失败两次，请说明阻塞原因和重试所需的新信息。';
      if (++this.stalled >= 5) this.stop ??= '连续调用没有进展，停止尝试。';
      return;
    }
    const stable = /^(?:run_command|server_run|db_query)$/.test(name)
      ? output.replace(/用时 [\d.]+ (?:毫秒|秒)/, '') : output;
    const hash = digest(stable);
    const prev = this.observations.get(key);
    const count = prev?.hash === hash ? prev.count + 1 : 1;
    this.observations.set(key, { hash, count });
    if (count >= 3 || count > 1 && ++this.stalled >= 4) this.stop ??= '重复调用没有带来新结果，已停止。';
    if (count === 1 && name !== 'tool_search' && name !== 'todo_write') {
      this.stalled = 0;
      this.rejectedBatches = 0;
      this.rejectedKeys.clear();
      this.failures.clear();
      if (/^(edit_file|write_file|apply_patch|git_commit|git_init|git_remote)$/.test(name)) {
        // 修复后允许重新读取旧文件、重新测试。
        for (const k of this.observations.keys()) if (k !== key) this.observations.delete(k);
      }
    }
  }
}
