// 单聊一等公民 Git 工作流：查询分支与未提交状态、生成完整 Diff、提交改动、以及创建/销毁独立分支 Worktree。
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_FILE_BYTES, toLf } from './workspace.ts';

function git(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile('git', args, { cwd, encoding: 'utf-8', timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolvePromise({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? (err?.message ?? '') });
    });
  });
}

export type GitFileStatus = {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | '?';
  staged: boolean;
  added?: number;
  removed?: number;
};

export type GitStatusInfo = {
  isRepo: boolean;
  branch: string | null;
  clean: boolean;
  staged: number;
  modified: number;
  untracked: number;
  ahead: number;
  behind: number;
  isWorktree: boolean;
  repoRoot?: string;
  files: GitFileStatus[];
};

/** 读取目录的 Git 分支、同步状态与变更文件清单 */
export async function gitStatus(dir: string): Promise<GitStatusInfo> {
  if (!dir || !existsSync(dir)) {
    return { isRepo: false, branch: null, clean: true, staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, isWorktree: false, files: [] };
  }
  const rev = await git(dir, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']);
  if (!rev.ok) {
    return { isRepo: false, branch: null, clean: true, staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, isWorktree: false, files: [] };
  }
  const [topRaw, gitDirRaw, commonDirRaw] = toLf(rev.stdout).trim().split('\n');
  const safeReal = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const normCmp = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const repoRoot = topRaw ? safeReal(topRaw) : dir;
  const absGitDir = safeReal(resolve(dir, gitDirRaw ?? '.git'));
  const absCommonDir = safeReal(resolve(dir, commonDirRaw ?? '.git'));
  const isWorktree = normCmp(absGitDir) !== normCmp(absCommonDir);

  const st = await git(repoRoot, ['status', '--porcelain=v1', '-b', '-uall', '-z']);
  if (!st.ok) {
    return { isRepo: true, branch: null, clean: true, staged: 0, modified: 0, untracked: 0, ahead: 0, behind: 0, isWorktree, repoRoot, files: [] };
  }

  const tokens = st.stdout.split('\0');
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];
  let staged = 0;
  let modified = 0;
  let untracked = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (i === 0 && t.startsWith('## ')) {
      const headLine = t.slice(3).trim();
      const aheadMatch = /ahead (\d+)/.exec(headLine);
      const behindMatch = /behind (\d+)/.exec(headLine);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const br = headLine.replace(/\s*\[.*\]$/, '').split('...')[0].trim();
      branch = br.startsWith('No commits yet on ')
        ? br.slice('No commits yet on '.length)
        : br === 'HEAD (no branch)' ? 'HEAD' : br;
      continue;
    }
    if (t.length < 4) continue;
    const x = t[0];
    const y = t[1];
    const path = t.slice(3).replace(/\\/g, '/');
    if (x === 'R' || x === 'C') i++; // 跳过重命名的原路径项
    if (x === '?' && y === '?') {
      untracked++;
      files.push({ path, status: '?', staged: false });
      continue;
    }
    const isStaged = x !== ' ' && x !== '?';
    if (isStaged) staged++;
    if (y !== ' ' && y !== '?') modified++;
    const code: GitFileStatus['status'] =
      x === 'D' || y === 'D' ? 'D' :
      x === 'A' ? 'A' :
      x === 'R' ? 'R' : 'M';
    files.push({ path, status: code, staged: isStaged });
  }

  // 附带每个文件的增删行数统计（供 Diff 侧栏展示 +N -M，失败时静默降级）
  if (files.length > 0) {
    const numstatRes = await git(repoRoot, ['diff', '--numstat', '-z', 'HEAD']);
    const rawNumstat = numstatRes.ok ? numstatRes.stdout : (await git(repoRoot, ['diff', '--numstat', '-z'])).stdout;
    if (rawNumstat) {
      const statMap = new Map<string, { added: number; removed: number }>();
      const parts = rawNumstat.split('\0');
      for (let i = 0; i < parts.length; i++) {
        const entry = parts[i];
        if (!entry) continue;
        const tab1 = entry.indexOf('\t');
        const tab2 = tab1 >= 0 ? entry.indexOf('\t', tab1 + 1) : -1;
        if (tab1 < 0 || tab2 < 0) continue;
        const a = Number(entry.slice(0, tab1));
        const r = Number(entry.slice(tab1 + 1, tab2));
        let p = entry.slice(tab2 + 1);
        if (!p) {
          // 重命名在 -z 模式下格式为 "a\tr\t\0old\0new"
          p = parts[i + 2] ?? '';
          i += 2;
        }
        if (p && Number.isFinite(a) && Number.isFinite(r)) {
          statMap.set(p.replace(/\\/g, '/'), { added: a, removed: r });
        }
      }
      for (const f of files) {
        const hit = statMap.get(f.path);
        if (hit) {
          f.added = hit.added;
          f.removed = hit.removed;
        }
      }
    }
    for (const f of files.filter((x) => x.status === '?').slice(0, 40)) {
      const abs = join(repoRoot, f.path);
      try {
        const s = statSync(abs);
        if (s.isFile() && s.size <= 128 * 1024) {
          const raw = readFileSync(abs);
          if (!raw.subarray(0, 4000).includes(0)) {
            const txt = toLf(raw.toString('utf-8'));
            f.added = txt ? txt.split('\n').length - (txt.endsWith('\n') ? 1 : 0) : 0;
            f.removed = 0;
          }
        }
      } catch { /* ignore */ }
    }
  }

  return {
    isRepo: true,
    branch,
    clean: files.length === 0,
    staged,
    modified,
    untracked,
    ahead,
    behind,
    isWorktree,
    repoRoot,
    files: files.slice(0, 300),
  };
}

const MAX_DIFF_CHARS = 180_000;

/** 把未追踪的新文本文件包装成带标准 diff --git 文件头的统一补丁，避免与其它文件混叠 */
function formatNewFileDiff(relPath: string, body: string): string {
  const clean = relPath.replace(/\\/g, '/');
  const norm = toLf(body);
  const lines = norm === '' ? [] : norm.endsWith('\n') ? norm.slice(0, -1).split('\n') : norm.split('\n');
  const header = [
    `diff --git a/${clean} b/${clean}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${clean}`,
  ];
  if (lines.length === 0) return header.join('\n');
  return [...header, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');
}

/** 生成工作区（或指定文件）相对于 HEAD 的完整统一 Diff（含未追踪的新文本文件预览） */
export async function gitDiff(dir: string, filePath?: string): Promise<string> {
  const st = await gitStatus(dir);
  if (!st.isRepo || !st.repoRoot) throw new Error('当前目录不是 Git 仓库');
  const root = st.repoRoot;
  const hasHead = (await git(root, ['rev-parse', '--verify', 'HEAD'])).ok;

  const parts: string[] = [];
  if (filePath) {
    const target = st.files.find((f) => f.path === filePath);
    if (target?.status === '?') {
      const abs = join(root, filePath);
      if (existsSync(abs) && statSync(abs).isFile() && statSync(abs).size <= MAX_FILE_BYTES) {
        const raw = readFileSync(abs);
        if (!raw.subarray(0, 4000).includes(0)) {
          parts.push(formatNewFileDiff(filePath, raw.toString('utf-8')));
        } else {
          parts.push(`diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nBinary files /dev/null and b/${filePath} differ`);
        }
      }
    } else {
      const d = await git(root, hasHead ? ['diff', 'HEAD', '--', filePath] : ['diff', '--cached', '--', filePath]);
      if (d.stdout.trim()) parts.push(toLf(d.stdout));
      else {
        const d2 = await git(root, ['diff', '--', filePath]);
        if (d2.stdout.trim()) parts.push(toLf(d2.stdout));
      }
    }
  } else {
    const d = await git(root, hasHead ? ['diff', 'HEAD'] : ['diff', '--cached']);
    if (d.stdout.trim()) parts.push(toLf(d.stdout));
    if (!hasHead) {
      const unstaged = await git(root, ['diff']);
      if (unstaged.stdout.trim()) parts.push(toLf(unstaged.stdout));
    }
    for (const f of st.files.filter((x) => x.status === '?').slice(0, 20)) {
      const abs = join(root, f.path);
      try {
        const s = statSync(abs);
        if (s.isFile() && s.size <= 128 * 1024) {
          const raw = readFileSync(abs);
          if (!raw.subarray(0, 4000).includes(0)) {
            parts.push(formatNewFileDiff(f.path, raw.toString('utf-8')));
          } else {
            parts.push(`diff --git a/${f.path} b/${f.path}\nnew file mode 100644\nBinary files /dev/null and b/${f.path} differ`);
          }
        }
      } catch { /* ignore */ }
    }
  }
  const joined = parts.join('\n');
  return joined.length > MAX_DIFF_CHARS ? `${joined.slice(0, MAX_DIFF_CHARS)}\n…（Diff 过长已截断）` : joined;
}

/** 暂存并提交当前工作区改动到本地分支 */
export async function gitCommit(dir: string, message: string, paths?: string[]): Promise<{ sha: string; branch: string | null; summary: string }> {
  const msg = message.trim();
  if (!msg) throw new Error('提交说明不能为空');
  const st = await gitStatus(dir);
  if (!st.isRepo || !st.repoRoot) throw new Error('当前目录不是 Git 仓库');
  if (st.clean) throw new Error('当前没有未提交的改动');

  const addArgs = paths?.length ? ['add', '--', ...paths] : ['add', '-A'];
  const added = await git(st.repoRoot, addArgs);
  if (!added.ok) throw new Error(`git add 失败：${added.stderr.trim() || added.stdout.trim()}`);

  const committed = await git(st.repoRoot, ['commit', '-m', msg]);
  if (!committed.ok) throw new Error(`git commit 失败：${committed.stderr.trim() || committed.stdout.trim()}`);

  const shaRes = await git(st.repoRoot, ['rev-parse', '--short', 'HEAD']);
  return {
    sha: shaRes.stdout.trim() || '',
    branch: st.branch,
    summary: toLf(committed.stdout).trim().split('\n')[0] ?? msg,
  };
}

function canonicalPath(p: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    try { return realpathSync(p); } catch { return resolve(p); }
  }
}

/** 列出仓库的本地分支（供新建 Worktree 时选择基准分支） */
export async function listGitBranches(dir: string): Promise<{ isRepo: boolean; current: string | null; branches: string[] }> {
  if (!dir || !existsSync(dir)) return { isRepo: false, current: null, branches: [] };
  const top = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) return { isRepo: false, current: null, branches: [] };
  const repoRoot = canonicalPath(top.stdout.trim());
  const [curRes, listRes] = await Promise.all([
    git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(repoRoot, ['branch', '--format=%(refname:short)']),
  ]);
  const current = curRes.ok && curRes.stdout.trim() && curRes.stdout.trim() !== 'HEAD' ? curRes.stdout.trim() : null;
  const raw = listRes.ok ? toLf(listRes.stdout).split('\n').map((s) => s.trim()).filter(Boolean) : [];
  const branches = current ? [current, ...raw.filter((b) => b !== current)] : raw;
  return { isRepo: true, current, branches };
}

/** 为新单聊会话创建独立分支的 Git Worktree（主仓库必须已有至少一次提交；支持子目录工作区保持相对路径） */
export async function createSessionWorktree(
  dir: string,
  baseDir: string,
  requestedBranch?: string,
  baseRef?: string,
): Promise<{ repoRoot: string; worktreeRoot: string; worktreePath: string; branch: string }> {
  const realDir = canonicalPath(dir);
  const top = await git(realDir, ['rev-parse', '--show-toplevel', '--show-prefix']);
  if (!top.ok || !top.stdout.trim()) throw new Error('该文件夹不是 Git 仓库，无法创建独立 Worktree');
  const [topLine, prefixLine = ''] = toLf(top.stdout).split('\n');
  const repoRoot = canonicalPath(topLine.trim());
  const head = await git(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok) throw new Error('该 Git 仓库还没有初始提交（HEAD），请先提交一次后再创建 Worktree');

  const shortId = randomUUID().slice(0, 6);
  const cleanSlug = (requestedBranch ?? '')
    .trim()
    .replace(/[^A-Za-z0-9/_-]+/g, '-')
    .replace(/^\/+|\/+$/g, '')
    .slice(0, 40);
  const branch = cleanSlug || `kaze/work-${shortId}`;
  const repoSlug = basename(repoRoot).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'repo';
  const dirLabel = cleanSlug ? `${cleanSlug.replace(/\//g, '-')}-${shortId}` : `work-${shortId}`;
  const wtDir = join(baseDir, `${repoSlug}-${dirLabel}`);
  mkdirSync(dirname(wtDir), { recursive: true });

  // 若分支已存在则直接检出该分支，否则基于 baseRef（默认 HEAD）新建分支
  const branchExists = (await git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  const startPoint = (baseRef ?? '').trim() || 'HEAD';
  const args = branchExists
    ? ['worktree', 'add', wtDir, branch]
    : ['worktree', 'add', '-b', branch, wtDir, startPoint];
  const res = await git(repoRoot, args);
  if (!res.ok) throw new Error(`创建 Worktree 失败：${res.stderr.trim() || res.stdout.trim()}`);

  const worktreeRoot = canonicalPath(wtDir);
  const relParts = prefixLine.trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const worktreePath = relParts.length ? join(worktreeRoot, ...relParts) : worktreeRoot;
  return { repoRoot, worktreeRoot, worktreePath, branch };
}

function isInsideDir(target: string, base: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const a = norm(target);
  const b = norm(base).replace(/[\\/]+$/, '');
  return a === b || a.startsWith(b + sep) || a.startsWith(b + '/');
}

/** 同步检查某个路径是否属于 Kaze 管理的 Git Worktree，并反推出主项目目录与当前分支（供历史会话自动修复归组） */
export function inspectManagedWorktree(
  workspacePath: string,
  managedRoot: string,
): { parent: string; branch: string | null; worktreeRoot: string } | null {
  if (!workspacePath || !existsSync(workspacePath)) return null;
  let realWs: string;
  let realBase: string;
  try {
    realWs = canonicalPath(workspacePath);
    realBase = existsSync(managedRoot) ? canonicalPath(managedRoot) : resolve(managedRoot);
  } catch {
    return null;
  }
  if (!isInsideDir(realWs, realBase)) return null;

  // 向上查找到含 .git 文件的 worktree 根目录（不超过 managedRoot）
  let wtRoot = realWs;
  while (isInsideDir(wtRoot, realBase) && wtRoot !== realBase) {
    const dotGit = join(wtRoot, '.git');
    try {
      if (existsSync(dotGit) && statSync(dotGit).isFile()) {
        const content = readFileSync(dotGit, 'utf-8');
        const m = /^gitdir:\s*(.+)$/m.exec(content);
        if (!m) return null;
        const gitDir = resolve(wtRoot, m[1].trim());
        const commonFile = join(gitDir, 'commondir');
        let commonGitDir: string | null = null;
        if (existsSync(commonFile)) {
          commonGitDir = resolve(gitDir, readFileSync(commonFile, 'utf-8').trim());
        } else {
          // 兜底：<repo>/.git/worktrees/<name>
          commonGitDir = dirname(dirname(gitDir));
        }
        if (!commonGitDir) return null;
        const repoRoot = dirname(commonGitDir);
        const parentRepo = existsSync(repoRoot) ? canonicalPath(repoRoot) : repoRoot;
        const rel = relative(wtRoot, realWs);
        const parent = rel && !rel.startsWith('..') ? join(parentRepo, rel) : parentRepo;
        let branch: string | null = null;
        try {
          const headText = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim();
          if (headText.startsWith('ref: refs/heads/')) branch = headText.slice('ref: refs/heads/'.length).trim() || null;
        } catch { /* ignore */ }
        return { parent, branch, worktreeRoot: wtRoot };
      }
    } catch { /* continue */ }
    const up = dirname(wtRoot);
    if (up === wtRoot) break;
    wtRoot = up;
  }
  return null;
}

/** 删除会话绑定的独立 Worktree（仅在目录位于 Kaze 管理的 worktrees 目录下时调用） */
export async function removeSessionWorktree(worktreePath: string, managedRoot: string): Promise<void> {
  if (!worktreePath || !existsSync(worktreePath)) return;
  const realWs = canonicalPath(worktreePath);
  const realBase = existsSync(managedRoot) ? canonicalPath(managedRoot) : resolve(managedRoot);
  if (!isInsideDir(realWs, realBase)) return;

  const info = inspectManagedWorktree(realWs, realBase);
  const realWt = info?.worktreeRoot ?? realWs;

  const common = await git(realWt, ['rev-parse', '--git-common-dir']);
  const mainGitDir = common.ok && common.stdout.trim() ? resolve(realWt, common.stdout.trim()) : null;
  const mainRepo = mainGitDir ? dirname(mainGitDir) : null;
  if (mainRepo && existsSync(mainRepo)) {
    const rm = await git(mainRepo, ['worktree', 'remove', '--force', realWt]);
    if (rm.ok) return;
    try { rmSync(realWt, { recursive: true, force: true }); } catch { /* ignore */ }
    await git(mainRepo, ['worktree', 'prune']);
  } else {
    try { rmSync(realWt, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
