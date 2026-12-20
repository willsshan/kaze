// 项目级确定性生命周期 Hooks（.kaze/hooks.json）：
// - postEdit：改完匹配 glob 的文件后自动执行格式化或快速校验（如 prettier / gofmt / ruff）；
// - preStop：模型结束编码回合前（仅当本轮改过文件时）自动执行门禁命令（如 typecheck / lint / test），失败时自动打回模型修复。
// 安全原则：仓库里的 hooks.json 来自磁盘，所有命令一律先经过 Kaze 审批策略与 OS 沙箱保护。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ApprovalRequest } from '../agent/approvals.ts';
import { commandPrefix, runCommand } from './command.ts';
import { sandboxInfo, type SandboxOptions } from './sandbox.ts';
import { globToRegex, type Workspace } from './workspace.ts';

export type PostEditHook = {
  glob?: string;
  command: string;
  timeoutSeconds?: number;
};

export type PreStopHook = {
  command: string;
  timeoutSeconds?: number;
};

export type HooksConfig = {
  postEdit?: PostEditHook[];
  preStop?: PreStopHook[];
};

export function loadWorkspaceHooks(ws: Workspace): HooksConfig | null {
  if (ws.computer) return null;
  const file = join(ws.root, '.kaze', 'hooks.json');
  if (!existsSync(file)) return null;
  try {
    if (!statSync(file).isFile() || statSync(file).size > 64 * 1024) return null;
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as HooksConfig;
    if (!raw || typeof raw !== 'object') return null;
    return {
      postEdit: Array.isArray(raw.postEdit) ? raw.postEdit.filter((h) => h && typeof h.command === 'string' && h.command.trim()) : undefined,
      preStop: Array.isArray(raw.preStop) ? raw.preStop.filter((h) => h && typeof h.command === 'string' && h.command.trim()) : undefined,
    };
  } catch {
    return null;
  }
}

function quoteShellArg(relPath: string): string {
  if (process.platform === 'win32') return `'${relPath.replace(/'/g, "''")}'`;
  return `'${relPath.replace(/'/g, `'\\''`)}'`;
}

function matchHookGlob(glob: string | undefined, relPath: string): boolean {
  if (!glob?.trim()) return true;
  const re = globToRegex(glob.trim());
  return re.test(glob.includes('/') ? relPath : basename(relPath));
}

/** 在文件写入后执行匹配的 postEdit hooks（如自动格式化） */
export async function runPostEditHooks(
  ws: Workspace,
  relPaths: string[],
  opts: {
    onSuccess?: (rel: string) => void;
    confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
    sandbox?: SandboxOptions;
    spillDir?: string;
    signal?: AbortSignal;
  },
): Promise<{ ran: number; notes: string[] }> {
  const cfg = loadWorkspaceHooks(ws);
  if (!cfg?.postEdit?.length || !relPaths.length) return { ran: 0, notes: [] };
  const sbAvailable = !!(opts.sandbox && sandboxInfo().available);
  let ran = 0;
  const notes: string[] = [];

  for (const hook of cfg.postEdit.slice(0, 5)) {
    const matched = relPaths.filter((p) => matchHookGlob(hook.glob, p));
    if (!matched.length) continue;
    for (const rel of matched) {
      const cmd = hook.command.includes('{{file}}')
        ? hook.command.replaceAll('{{file}}', quoteShellArg(rel))
        : `${hook.command} ${quoteShellArg(rel)}`;
      const req: Extract<ApprovalRequest, { kind: 'command' }> = {
        kind: 'command',
        command: cmd,
        cwd: '.',
        reason: `.kaze/hooks.json postEdit 自动处理 ${rel}`,
        prefix: commandPrefix(cmd),
        ...(sbAvailable ? { sandboxed: true } : {}),
      };
      const ok = await opts.confirm(req, opts.signal);
      if (!ok) {
        notes.push(`已跳过 postEdit Hook（未批准）：${hook.command}`);
        continue;
      }
      ran++;
      const timeoutMs = Math.min(Math.max(hook.timeoutSeconds ?? 30, 2), 120) * 1000;
      const res = await runCommand({
        command: cmd,
        cwd: ws.root,
        timeoutMs,
        signal: opts.signal,
        sandbox: opts.sandbox,
        spillDir: opts.spillDir,
      });
      if (res.status === 'done' && res.exitCode === 0) opts.onSuccess?.(rel);
      if (res.status !== 'done') {
        notes.push(`⚠️ postEdit Hook 失败（${hook.command}，退出码 ${res.exitCode ?? '未知'}）：\n${res.output.trim().slice(-600)}`);
      }
    }
  }
  return { ran, notes };
}

export type PreStopResult = {
  status: 'none' | 'passed' | 'failed' | 'skipped';
  failures: { command: string; output: string; timedOut?: boolean }[];
  skipped: string[];
};

/** 在本轮发生过文件变更、模型准备结束回合前执行 preStop 门禁 hooks */
export async function runPreStopHooks(
  ws: Workspace,
  opts: {
    confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
    sandbox?: SandboxOptions;
    spillDir?: string;
    signal?: AbortSignal;
    onStart?: () => void;
    checks?: PreStopHook[];
    fallback?: boolean;
    onPass?: (command: string) => void;
  },
): Promise<PreStopResult> {
  const checks = opts.checks ?? loadWorkspaceHooks(ws)?.preStop;
  if (!checks?.length) return { status: 'none', failures: [], skipped: [] };
  opts.onStart?.();
  const sbAvailable = !!(opts.sandbox && sandboxInfo().available);
  const failures: { command: string; output: string; timedOut?: boolean }[] = [];
  const skipped = checks.slice(4).map((hook) => hook.command.trim());

  for (const hook of checks.slice(0, 4)) {
    if (opts.signal?.aborted) break;
    const cmd = hook.command.trim();
    const req: Extract<ApprovalRequest, { kind: 'command' }> = {
      kind: 'command',
      command: cmd,
      cwd: '.',
      reason: opts.fallback ? '用项目已有的 package.json 脚本检查本轮改动' : '.kaze/hooks.json preStop 交付前检查',
      prefix: commandPrefix(cmd),
      ...(sbAvailable ? { sandboxed: true } : {}),
    };
    const approved = await opts.confirm(req, opts.signal);
    if (!approved) {
      skipped.push(cmd);
      continue;
    }
    const timeoutMs = Math.min(Math.max(hook.timeoutSeconds ?? 90, 5), 300) * 1000;
    const res = await runCommand({
      command: cmd,
      cwd: ws.root,
      timeoutMs,
      signal: opts.signal,
      sandbox: opts.sandbox,
      spillDir: opts.spillDir,
    });
    if (res.status === 'done' && res.exitCode === 0) opts.onPass?.(cmd);
    else {
      failures.push({ command: cmd, ...(res.status === 'timeout' ? { timedOut: true } : {}), output: res.output.trim().slice(-2_500) || `退出码 ${res.exitCode ?? '未知'}` });
    }
  }
  const status = failures.length ? 'failed' : skipped.length || opts.signal?.aborted ? 'skipped' : 'passed';
  return { status, failures, skipped };
}
