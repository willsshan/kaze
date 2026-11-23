// Git Worktree 隔离与合并：供群聊并行编排波次为每个并行子任务分配独立工作目录，避免互相踩文件，验收通过后再回合并清理。
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

function git(cwd: string, args: string[], timeoutMs = 20_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? (err?.message ?? '') });
    });
  });
}

export type WorktreeProbe = {
  ready: boolean;
  repoRoot?: string;
  /** 绑定的工作文件夹相对仓库根的子目录（通常是 ''） */
  subDir?: string;
  reason?: string;
};

/**
 * 检查目录是否适合启用 Git Worktree 并行隔离：
 * 必须是 Git 仓库、已有至少一次提交，且默认要求主工作区干净（避免把用户未提交的改动漏进隔离目录或回写时覆盖）。
 */
export async function probeGitWorktree(dir: string, opts: { allowDirty?: boolean } = {}): Promise<WorktreeProbe> {
  const top = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) return { ready: false, reason: '不是 Git 仓库' };
  const repoRoot = realpathSync(top.stdout.trim());
  const head = await git(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok) return { ready: false, reason: '仓库还没有提交记录' };
  if (!opts.allowDirty) {
    const st = await git(repoRoot, ['status', '--porcelain']);
    if (!st.ok) return { ready: false, reason: '无法读取 Git 状态' };
    if (st.stdout.trim()) return { ready: false, reason: '工作区存在未提交改动' };
  }
  const realDir = realpathSync(dir);
  const subDir = relative(repoRoot, realDir).split(sep).join('/');
  return { ready: true, repoRoot, subDir: subDir && !subDir.startsWith('..') ? subDir : '' };
}

export type StepWorktree = {
  repoRoot: string;
  worktreeRoot: string;
  /** 传给子任务会话的 workspace 路径（若用户绑定的是仓库子目录，这里也指向对应的子目录） */
  workspacePath: string;
};

/** 为并行子任务创建独立的 detached worktree */
export async function createStepWorktree(repoRoot: string, baseDir: string, label: string, subDir = ''): Promise<StepWorktree> {
  mkdirSync(baseDir, { recursive: true });
  const safe = label.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'step';
  const worktreeRoot = join(baseDir, `${safe}-${randomUUID().slice(0, 8)}`);
  const res = await git(repoRoot, ['worktree', 'add', '--detach', worktreeRoot, 'HEAD']);
  if (!res.ok) throw new Error(`创建 Git Worktree 失败：${res.stderr.trim() || res.stdout.trim()}`);
  const realWt = realpathSync(worktreeRoot);
  const workspacePath = subDir ? join(realWt, subDir) : realWt;
  return { repoRoot, worktreeRoot: realWt, workspacePath };
}

export type WorktreeChanges = {
  added: string[];
  modified: string[];
  deleted: string[];
};

/** 收集 worktree 相对于 HEAD 的新增、修改和删除文件（相对 repoRoot 的 POSIX 路径） */
export async function collectWorktreeChanges(worktreeRoot: string): Promise<WorktreeChanges> {
  const res = await git(worktreeRoot, ['status', '--porcelain', '-uall', '-z']);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  if (!res.ok || !res.stdout) return { added, modified, deleted };
  const entries = res.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const path = entry.slice(3).replace(/\\/g, '/');
    if (x === 'R' || x === 'C') {
      // 重命名/复制格式：XY new\0old
      const oldPath = entries[++i]?.replace(/\\/g, '/');
      if (x === 'R' && oldPath) deleted.push(oldPath);
      added.push(path);
      continue;
    }
    if (x === '?' && y === '?') added.push(path);
    else if (x === 'D' || y === 'D') deleted.push(path);
    else if (x === 'A' || y === 'A') added.push(path);
    else modified.push(path);
  }
  return { added, modified, deleted };
}

export type MergeWorktreeResult = {
  applied: string[];
  deleted: string[];
  conflicts: string[];
};

/**
 * 将 worktree 里的改动合并回主仓库。
 * 如果同一波次的其他并行步骤已经修改了同一个文件（记录在 alreadyTouched 里），跳过该文件并报告冲突，避免静默覆盖。
 */
export async function applyWorktreeBack(
  repoRoot: string,
  worktreeRoot: string,
  alreadyTouched: Set<string> = new Set(),
): Promise<MergeWorktreeResult> {
  const changes = await collectWorktreeChanges(worktreeRoot);
  const applied: string[] = [];
  const deleted: string[] = [];
  const conflicts: string[] = [];

  for (const rel of [...changes.added, ...changes.modified]) {
    if (alreadyTouched.has(rel)) {
      conflicts.push(rel);
      continue;
    }
    const src = join(worktreeRoot, rel);
    const dst = join(repoRoot, rel);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    alreadyTouched.add(rel);
    applied.push(rel);
  }

  for (const rel of changes.deleted) {
    if (alreadyTouched.has(rel)) {
      conflicts.push(rel);
      continue;
    }
    const dst = join(repoRoot, rel);
    if (existsSync(dst)) rmSync(dst, { force: true });
    alreadyTouched.add(rel);
    deleted.push(rel);
  }

  return { applied, deleted, conflicts };
}

/** 清理临时 worktree（失败时兜底删目录并 prune） */
export async function removeStepWorktree(repoRoot: string, worktreeRoot: string): Promise<void> {
  const res = await git(repoRoot, ['worktree', 'remove', '--force', worktreeRoot]);
  if (!res.ok) {
    try { rmSync(worktreeRoot, { recursive: true, force: true }); } catch { /* Windows 文件锁兜底 */ }
    await git(repoRoot, ['worktree', 'prune']);
  }
}
