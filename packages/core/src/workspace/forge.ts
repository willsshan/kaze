// GitHub / GitLab 远端 PR（Merge Request）与 CI 闭环服务：
// 自动识别仓库远端（GitHub / GitLab，含自建域名与多层子组），复用本机 gh / glab CLI 完成：
// 1. 分支安全推送（git push -u origin HEAD，绝不强制覆盖）
// 2. 查询当前分支关联 PR/MR 状态、可合并性、CI 检查项与行级 Review 评论
// 3. 一键推送并创建 PR/MR（支持草稿与目标分支）
// 4. 拉取失败的 GitHub Actions / GitLab CI 任务日志并清洗 ANSI 控制符
// 5. 回复 PR/MR 总评或行级代码审查线程（inline review thread）
// 6. Worktree 安全的远端合并（直接调平台 REST Merge 接口，避免在 git worktree 内切换本地主干报错）
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { commandEnv } from './command.ts';
import { toLf } from './workspace.ts';

export type ForgeProvider = 'github' | 'gitlab' | 'unknown';

export type ForgeInfo = {
  provider: ForgeProvider;
  host: string | null;
  /** GitHub: owner/repo；GitLab: group/subgroup/repo */
  repoSlug: string | null;
  remoteName: string | null;
  remoteUrl: string | null;
  cli: 'gh' | 'glab' | null;
  cliAvailable: boolean;
  authOk: boolean;
  hint?: string;
};

export type PrCheckItem = {
  name: string;
  workflow?: string;
  status: 'pass' | 'fail' | 'pending' | 'skipped';
  conclusion?: string;
  detailsUrl?: string;
  runId?: string;
  jobId?: string;
};

export type PrReviewComment = {
  id: string;
  kind: 'comment' | 'review' | 'inline';
  author: string;
  body: string;
  path?: string;
  line?: number;
  createdAt: string;
  url?: string;
  replyToId?: string;
};

export type PullRequestInfo = {
  number: number;
  title: string;
  body: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  url: string;
  headBranch: string;
  baseBranch: string;
  author: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  checksSummary: { total: number; passed: number; failed: number; pending: number };
  checks: PrCheckItem[];
  comments: PrReviewComment[];
};

export type PullRequestOverview = {
  forge: ForgeInfo;
  branch: string | null;
  defaultBranch: string;
  ahead: number;
  behind: number;
  hasUpstream: boolean;
  pr: PullRequestInfo | null;
};

export type PrCreateInput = {
  title: string;
  body?: string;
  base?: string;
  draft?: boolean;
  /** 创建前是否自动将当前分支推送到远端（默认 true） */
  autoPush?: boolean;
};

export type PrCreateResult = {
  provider: 'github' | 'gitlab';
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  pushed: boolean;
};

export type PrMergeMethod = 'squash' | 'merge' | 'rebase';

export type CliExecResult = { ok: boolean; stdout: string; stderr: string; code: number | null };
export type ForgeRunner = (bin: string, args: string[], cwd: string, timeoutMs?: number) => Promise<CliExecResult>;

const defaultRunner: ForgeRunner = (bin, args, cwd, timeoutMs = 25_000) =>
  new Promise((resolvePromise) => {
    execFile(
      bin,
      args,
      {
        cwd,
        encoding: 'utf-8',
        timeout: timeoutMs,
        maxBuffer: 15 * 1024 * 1024,
        env: { ...commandEnv(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? ((err as unknown as { code: number }).code)
          : err ? 1 : 0;
        resolvePromise({
          ok: !err,
          stdout: stdout ?? '',
          stderr: stderr ?? (err?.message ?? ''),
          code,
        });
      },
    );
  });

let activeRunner: ForgeRunner = defaultRunner;

/** 仅供自动化测试注入模拟的 git / gh / glab 执行器 */
export function setForgeRunnerForTest(runner: ForgeRunner | null) {
  activeRunner = runner ?? defaultRunner;
}

const run = (bin: string, args: string[], cwd: string, timeoutMs?: number) => activeRunner(bin, args, cwd, timeoutMs);

/** 去除 CI 日志中的 ANSI 颜色/光标控制序列 */
export function stripAnsi(input: string): string {
  return toLf(input).replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

/** 解析 Git 远端地址（兼容 HTTPS、SCP 风格 git@host:path、ssh://git@host:port/path 及多层 GitLab 子组） */
export function parseRemoteRepo(remoteUrl: string): { provider: ForgeProvider; host: string; repoSlug: string } | null {
  const raw = (remoteUrl ?? '').trim();
  if (!raw) return null;

  let host = '';
  let pathPart = '';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      host = u.hostname.toLowerCase();
      pathPart = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    } catch {
      return null;
    }
  } else {
    // SCP 风格：git@github.com:owner/repo.git
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(raw);
    if (!scp) return null;
    host = scp[1].toLowerCase();
    pathPart = scp[2].replace(/^\/+/, '');
  }

  const repoSlug = pathPart.replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!host || !repoSlug || !repoSlug.includes('/')) return null;

  const provider: ForgeProvider =
    host === 'github.com' || host.includes('github.')
      ? 'github'
      : host === 'gitlab.com' || host.includes('gitlab.')
        ? 'gitlab'
        : 'unknown';

  return { provider, host, repoSlug };
}

async function resolveRepoRoot(dir: string): Promise<string | null> {
  if (!dir || !existsSync(dir)) return null;
  const rev = await run('git', ['rev-parse', '--show-toplevel'], dir);
  if (!rev.ok || !rev.stdout.trim()) return null;
  const p = rev.stdout.trim();
  try { return realpathSync(p); } catch { return resolve(p); }
}

async function branchSyncInfo(repoRoot: string): Promise<{
  branch: string | null;
  defaultBranch: string;
  ahead: number;
  behind: number;
  hasUpstream: boolean;
}> {
  // 合并为 2 次轻量本地 git 调用，大幅降低 Windows 下进程拉起开销
  const [stRes, refsRes] = await Promise.all([
    run('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=no'], repoRoot),
    run('git', ['for-each-ref', '--format=%(refname:short)\t%(symref:short)', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master'], repoRoot),
  ]);

  let branch: string | null = null;
  let hasUpstream = false;
  let ahead = 0;
  let behind = 0;
  if (stRes.ok) {
    for (const line of toLf(stRes.stdout).split('\n')) {
      if (line.startsWith('# branch.head ')) {
        const h = line.slice('# branch.head '.length).trim();
        branch = h && h !== '(detached)' ? h : null;
      } else if (line.startsWith('# branch.upstream ')) {
        hasUpstream = true;
      } else if (line.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(line);
        if (m) {
          ahead = Number(m[1]) || 0;
          behind = Number(m[2]) || 0;
        }
      }
    }
  }

  let defaultBranch = 'main';
  if (refsRes.ok && refsRes.stdout.trim()) {
    const lines = toLf(refsRes.stdout).trim().split('\n');
    let symTarget = '';
    const names = new Set<string>();
    for (const l of lines) {
      const [ref, sym] = l.split('\t');
      if (ref) names.add(ref.trim());
      if (ref?.trim() === 'origin/HEAD' && sym?.trim()) symTarget = sym.trim();
    }
    if (symTarget) defaultBranch = symTarget.replace(/^origin\//, '') || 'main';
    else if (!names.has('origin/main') && names.has('origin/master')) defaultBranch = 'master';
  }

  return { branch, defaultBranch, ahead, behind, hasUpstream };
}

/** 识别当前仓库的托管平台（GitHub / GitLab）以及对应 CLI 安装与登录状态 */
export async function detectForge(dir: string, knownRoot?: string): Promise<ForgeInfo> {
  const root = knownRoot ?? (await resolveRepoRoot(dir));
  if (!root) {
    return { provider: 'unknown', host: null, repoSlug: null, remoteName: null, remoteUrl: null, cli: null, cliAvailable: false, authOk: false, hint: '当前目录不是 Git 仓库' };
  }

  const remotesRes = await run('git', ['remote', '-v'], root);
  const lines = toLf(remotesRes.stdout).split('\n').map((l) => l.trim()).filter(Boolean);
  let remoteName: string | null = null;
  let remoteUrl: string | null = null;
  for (const line of lines) {
    const m = /^(\S+)\s+(\S+)\s+\(push\)$/.exec(line) ?? /^(\S+)\s+(\S+)/.exec(line);
    if (!m) continue;
    if (m[1] === 'origin' || !remoteName) {
      remoteName = m[1];
      remoteUrl = m[2];
      if (m[1] === 'origin') break;
    }
  }

  if (!remoteUrl) {
    return { provider: 'unknown', host: null, repoSlug: null, remoteName: null, remoteUrl: null, cli: null, cliAvailable: false, authOk: false, hint: '尚未配置 Git 远端仓库（origin）' };
  }

  const parsed = parseRemoteRepo(remoteUrl);
  if (!parsed) {
    return { provider: 'unknown', host: null, repoSlug: null, remoteName, remoteUrl, cli: null, cliAvailable: false, authOk: false, hint: `无法解析远端地址：${remoteUrl}` };
  }

  let provider = parsed.provider;
  // 自建域名未包含 github/gitlab 关键字时，自动探测 gh 或 glab 是否认识该仓库
  if (provider === 'unknown') {
    const ghVer = await run('gh', ['--version'], root, 5_000);
    if (ghVer.ok) {
      const ghAuth = await run('gh', ['auth', 'status', '--hostname', parsed.host], root, 8_000);
      if (ghAuth.ok) provider = 'github';
    }
    if (provider === 'unknown') {
      const glabVer = await run('glab', ['--version'], root, 5_000);
      if (glabVer.ok) {
        const glabAuth = await run('glab', ['auth', 'status', '--hostname', parsed.host], root, 8_000);
        if (glabAuth.ok) provider = 'gitlab';
      }
    }
  }

  if (provider === 'github') {
    const ver = await run('gh', ['--version'], root, 5_000);
    if (!ver.ok) {
      const installCmd = process.platform === 'darwin' ? 'brew install gh' : process.platform === 'win32' ? 'winget install GitHub.cli' : 'sudo apt install gh';
      return {
        provider, host: parsed.host, repoSlug: parsed.repoSlug, remoteName, remoteUrl,
        cli: 'gh', cliAvailable: false, authOk: false,
        hint: `未检测到 GitHub CLI（gh），请先在终端执行 \`${installCmd}\` 并运行 \`gh auth login\``,
      };
    }
    const authArgs = parsed.host !== 'github.com' ? ['auth', 'status', '--hostname', parsed.host] : ['auth', 'status'];
    const auth = await run('gh', authArgs, root, 8_000);
    return {
      provider, host: parsed.host, repoSlug: parsed.repoSlug, remoteName, remoteUrl,
      cli: 'gh', cliAvailable: true, authOk: auth.ok,
      ...(auth.ok ? {} : { hint: `GitHub CLI 尚未登录，请在终端运行 \`gh auth login${parsed.host !== 'github.com' ? ` --hostname ${parsed.host}` : ''}\`` }),
    };
  }

  if (provider === 'gitlab') {
    const ver = await run('glab', ['--version'], root, 5_000);
    if (!ver.ok) {
      const installCmd = process.platform === 'darwin' ? 'brew install glab' : process.platform === 'win32' ? 'winget install GLab.GLab' : 'brew install glab';
      return {
        provider, host: parsed.host, repoSlug: parsed.repoSlug, remoteName, remoteUrl,
        cli: 'glab', cliAvailable: false, authOk: false,
        hint: `未检测到 GitLab CLI（glab），请先安装（\`${installCmd}\`）并运行 \`glab auth login\``,
      };
    }
    const authArgs = parsed.host !== 'gitlab.com' ? ['auth', 'status', '--hostname', parsed.host] : ['auth', 'status'];
    const auth = await run('glab', authArgs, root, 8_000);
    return {
      provider, host: parsed.host, repoSlug: parsed.repoSlug, remoteName, remoteUrl,
      cli: 'glab', cliAvailable: true, authOk: auth.ok,
      ...(auth.ok ? {} : { hint: `GitLab CLI 尚未登录，请在终端运行 \`glab auth login${parsed.host !== 'gitlab.com' ? ` --hostname ${parsed.host}` : ''}\`` }),
    };
  }

  return {
    provider: 'unknown',
    host: parsed.host,
    repoSlug: parsed.repoSlug,
    remoteName,
    remoteUrl,
    cli: null,
    cliAvailable: false,
    authOk: false,
    hint: `暂未识别托管平台（${parsed.host}），目前支持 GitHub（gh）与 GitLab（glab）`,
  };
}

/** 安全推送当前分支到远端（绝不使用 --force） */
export async function gitPushBranch(dir: string): Promise<{ branch: string; remote: string; summary: string }> {
  const root = await resolveRepoRoot(dir);
  if (!root) throw new Error('当前目录不是 Git 仓库');
  const sync = await branchSyncInfo(root);
  if (!sync.branch) throw new Error('当前处于游离 HEAD 状态，请先切到具体分支再推送');
  const forge = await detectForge(root);
  const remote = forge.remoteName ?? 'origin';

  const res = await run('git', ['push', '-u', remote, `HEAD:refs/heads/${sync.branch}`], root, 45_000);
  if (!res.ok) {
    throw new Error(`推送失败：${(res.stderr || res.stdout).trim()}`);
  }
  return {
    branch: sync.branch,
    remote,
    summary: toLf(`${res.stdout}\n${res.stderr}`).trim().split('\n').pop() || `已推送到 ${remote}/${sync.branch}`,
  };
}

function parseGithubCheckIds(detailsUrl?: string): { runId?: string; jobId?: string } {
  if (!detailsUrl) return {};
  const m = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(detailsUrl);
  if (!m) return {};
  return { runId: m[1], ...(m[2] ? { jobId: m[2] } : {}) };
}

function normalizeGithubChecks(rollup: unknown[]): PrCheckItem[] {
  const out: PrCheckItem[] = [];
  for (const raw of Array.isArray(rollup) ? rollup : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const name = String(item.name ?? item.context ?? 'check');
    const workflow = item.workflowName ? String(item.workflowName) : undefined;
    const rawStatus = String(item.status ?? item.state ?? '').toUpperCase();
    const conclusion = item.conclusion ? String(item.conclusion).toUpperCase() : undefined;
    const detailsUrl = typeof item.detailsUrl === 'string' ? item.detailsUrl : typeof item.targetUrl === 'string' ? item.targetUrl : undefined;

    let status: PrCheckItem['status'] = 'pending';
    if (conclusion) {
      if (conclusion === 'SUCCESS') status = 'pass';
      else if (conclusion === 'NEUTRAL' || conclusion === 'SKIPPED') status = 'skipped';
      else if (['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(conclusion)) status = 'fail';
    } else if (rawStatus === 'SUCCESS') {
      status = 'pass';
    } else if (rawStatus === 'FAILURE' || rawStatus === 'ERROR') {
      status = 'fail';
    } else if (rawStatus === 'COMPLETED') {
      status = 'pass';
    }

    out.push({
      name,
      ...(workflow ? { workflow } : {}),
      status,
      ...(conclusion ? { conclusion } : {}),
      ...(detailsUrl ? { detailsUrl } : {}),
      ...parseGithubCheckIds(detailsUrl),
    });
  }
  return out;
}

function summarizeChecks(checks: PrCheckItem[]) {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const c of checks) {
    if (c.status === 'pass' || c.status === 'skipped') passed++;
    else if (c.status === 'fail') failed++;
    else pending++;
  }
  return { total: checks.length, passed, failed, pending };
}

function ghRepoApiPrefix(forge: ForgeInfo): string[] {
  if (!forge.repoSlug) return [];
  const hostArgs = forge.host && forge.host !== 'github.com' ? ['--hostname', forge.host] : [];
  return [...hostArgs];
}

async function fetchGithubPr(root: string, forge: ForgeInfo, prNumber?: number): Promise<PullRequestInfo | null> {
  const fields = 'number,title,body,state,isDraft,url,headRefName,baseRefName,author,mergeable,statusCheckRollup,comments,reviews';
  const target = prNumber ? [String(prNumber)] : [];
  const repoArg = forge.host && forge.host !== 'github.com' && forge.repoSlug
    ? ['-R', `${forge.host}/${forge.repoSlug}`]
    : forge.repoSlug ? ['-R', forge.repoSlug] : [];

  const view = await run('gh', ['pr', 'view', ...target, ...repoArg, '--json', fields], root);
  if (!view.ok) {
    const errLower = (view.stderr || view.stdout).toLowerCase();
    if (errLower.includes('no pull requests found') || errLower.includes('could not resolve to a pullrequest')) return null;
    throw new Error(`读取 GitHub PR 失败：${(view.stderr || view.stdout).trim()}`);
  }

  const data = JSON.parse(view.stdout) as Record<string, unknown>;
  const num = Number(data.number);
  const checks = normalizeGithubChecks(data.statusCheckRollup as unknown[]);
  const comments: PrReviewComment[] = [];

  for (const c of Array.isArray(data.comments) ? data.comments : []) {
    const r = c as Record<string, unknown>;
    const body = String(r.body ?? '').trim();
    if (!body) continue;
    comments.push({
      id: String(r.id ?? randomUUID()),
      kind: 'comment',
      author: String((r.author as { login?: string } | undefined)?.login ?? 'unknown'),
      body,
      createdAt: String(r.createdAt ?? ''),
      ...(typeof r.url === 'string' ? { url: r.url } : {}),
    });
  }

  for (const rv of Array.isArray(data.reviews) ? data.reviews : []) {
    const r = rv as Record<string, unknown>;
    const body = String(r.body ?? '').trim();
    const state = String(r.state ?? '');
    if (!body && state !== 'CHANGES_REQUESTED') continue;
    comments.push({
      id: String(r.id ?? randomUUID()),
      kind: 'review',
      author: String((r.author as { login?: string } | undefined)?.login ?? 'unknown'),
      body: body || `（提交了 ${state} 审查结论）`,
      createdAt: String(r.submittedAt ?? ''),
    });
  }

  // 拉取行级代码 Review 评论（pulls/:num/comments），以便直接定位文件行号并按 commentId 回复线程
  if (forge.repoSlug && num) {
    const inlineRes = await run(
      'gh',
      ['api', ...ghRepoApiPrefix(forge), `repos/${forge.repoSlug}/pulls/${num}/comments?per_page=50`],
      root,
    );
    if (inlineRes.ok && inlineRes.stdout.trim()) {
      try {
        const arr = JSON.parse(inlineRes.stdout) as Record<string, unknown>[];
        for (const ic of Array.isArray(arr) ? arr : []) {
          const body = String(ic.body ?? '').trim();
          if (!body) continue;
          const line = typeof ic.line === 'number' ? ic.line : typeof ic.original_line === 'number' ? ic.original_line : undefined;
          comments.push({
            id: String(ic.id),
            kind: 'inline',
            author: String((ic.user as { login?: string } | undefined)?.login ?? 'unknown'),
            body,
            ...(typeof ic.path === 'string' ? { path: ic.path } : {}),
            ...(line ? { line } : {}),
            createdAt: String(ic.created_at ?? ''),
            ...(typeof ic.html_url === 'string' ? { url: ic.html_url } : {}),
            ...(ic.in_reply_to_id ? { replyToId: String(ic.in_reply_to_id) } : {}),
          });
        }
      } catch { /* ignore malformed inline comments */ }
    }
  }

  comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const stateRaw = String(data.state ?? 'OPEN').toUpperCase();
  const state: PullRequestInfo['state'] = stateRaw === 'MERGED' ? 'MERGED' : stateRaw === 'CLOSED' ? 'CLOSED' : 'OPEN';
  const mergeRaw = String(data.mergeable ?? 'UNKNOWN').toUpperCase();
  const mergeable: PullRequestInfo['mergeable'] = mergeRaw === 'MERGEABLE' ? 'MERGEABLE' : mergeRaw === 'CONFLICTING' ? 'CONFLICTING' : 'UNKNOWN';

  return {
    number: num,
    title: String(data.title ?? ''),
    body: String(data.body ?? ''),
    state,
    isDraft: !!data.isDraft,
    url: String(data.url ?? ''),
    headBranch: String(data.headRefName ?? ''),
    baseBranch: String(data.baseRefName ?? ''),
    author: String((data.author as { login?: string } | undefined)?.login ?? ''),
    mergeable,
    checksSummary: summarizeChecks(checks),
    checks,
    comments,
  };
}

async function fetchGitlabMr(root: string, forge: ForgeInfo, mrNumber?: number): Promise<PullRequestInfo | null> {
  const target = mrNumber ? [String(mrNumber)] : [];
  const view = await run('glab', ['mr', 'view', ...target, '-F', 'json'], root);
  if (!view.ok) {
    const errLower = (view.stderr || view.stdout).toLowerCase();
    if (errLower.includes('no open merge request') || errLower.includes('no merge request available') || errLower.includes('404')) return null;
    throw new Error(`读取 GitLab MR 失败：${(view.stderr || view.stdout).trim()}`);
  }

  const data = JSON.parse(view.stdout) as Record<string, unknown>;
  const iid = Number(data.iid ?? data.id);
  const encProject = encodeURIComponent(forge.repoSlug ?? '');
  const hostArgs = forge.host && forge.host !== 'gitlab.com' ? ['--hostname', forge.host] : [];

  const checks: PrCheckItem[] = [];
  const headPipeline = data.head_pipeline as { id?: number; status?: string; web_url?: string } | undefined;
  if (encProject && headPipeline?.id) {
    const jobsRes = await run('glab', ['api', ...hostArgs, `projects/${encProject}/pipelines/${headPipeline.id}/jobs?per_page=50`], root);
    if (jobsRes.ok && jobsRes.stdout.trim()) {
      try {
        const jobs = JSON.parse(jobsRes.stdout) as Record<string, unknown>[];
        for (const j of Array.isArray(jobs) ? jobs : []) {
          const st = String(j.status ?? '').toLowerCase();
          const status: PrCheckItem['status'] =
            st === 'success' ? 'pass'
              : st === 'failed' || st === 'canceled' ? 'fail'
                : st === 'skipped' || st === 'manual' ? 'skipped' : 'pending';
          checks.push({
            name: String(j.name ?? 'job'),
            ...(j.stage ? { workflow: String(j.stage) } : {}),
            status,
            conclusion: st.toUpperCase(),
            ...(typeof j.web_url === 'string' ? { detailsUrl: j.web_url } : {}),
            runId: String(headPipeline.id),
            jobId: String(j.id ?? ''),
          });
        }
      } catch { /* ignore */ }
    }
  }

  const comments: PrReviewComment[] = [];
  if (encProject && iid) {
    const notesRes = await run('glab', ['api', ...hostArgs, `projects/${encProject}/merge_requests/${iid}/notes?per_page=50`], root);
    if (notesRes.ok && notesRes.stdout.trim()) {
      try {
        const notes = JSON.parse(notesRes.stdout) as Record<string, unknown>[];
        for (const n of Array.isArray(notes) ? notes : []) {
          if (n.system) continue;
          const body = String(n.body ?? '').trim();
          if (!body) continue;
          const pos = n.position as { new_path?: string; old_path?: string; new_line?: number; old_line?: number } | undefined;
          const path = pos?.new_path ?? pos?.old_path;
          const line = pos?.new_line ?? pos?.old_line;
          comments.push({
            id: String(n.id),
            kind: path ? 'inline' : 'comment',
            author: String((n.author as { username?: string } | undefined)?.username ?? 'unknown'),
            body,
            ...(path ? { path } : {}),
            ...(line ? { line } : {}),
            createdAt: String(n.created_at ?? ''),
          });
        }
      } catch { /* ignore */ }
    }
  }
  comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const stRaw = String(data.state ?? 'opened').toLowerCase();
  const state: PullRequestInfo['state'] = stRaw === 'merged' ? 'MERGED' : stRaw === 'closed' ? 'CLOSED' : 'OPEN';
  const mergeStatus = String(data.detailed_merge_status ?? data.merge_status ?? '').toLowerCase();
  const mergeable: PullRequestInfo['mergeable'] =
    mergeStatus.includes('conflict') || mergeStatus === 'cannot_be_merged'
      ? 'CONFLICTING'
      : mergeStatus === 'mergeable' || mergeStatus === 'can_be_merged'
        ? 'MERGEABLE'
        : 'UNKNOWN';

  return {
    number: iid,
    title: String(data.title ?? ''),
    body: String(data.description ?? ''),
    state,
    isDraft: !!(data.draft ?? data.work_in_progress),
    url: String(data.web_url ?? ''),
    headBranch: String(data.source_branch ?? ''),
    baseBranch: String(data.target_branch ?? ''),
    author: String((data.author as { username?: string } | undefined)?.username ?? ''),
    mergeable,
    checksSummary: summarizeChecks(checks),
    checks,
    comments,
  };
}

/** 获取当前分支（或指定编号）的远端 PR / MR 全景状态、CI 检查结果与 Review 评论 */
export async function prStatus(dir: string, prNumber?: number): Promise<PullRequestOverview> {
  const root = await resolveRepoRoot(dir);
  if (!root) {
    const forge = await detectForge(dir);
    return { forge, branch: null, defaultBranch: 'main', ahead: 0, behind: 0, hasUpstream: false, pr: null };
  }
  const [forge, sync] = await Promise.all([detectForge(root, root), branchSyncInfo(root)]);
  if (!forge.cliAvailable || !forge.authOk || forge.provider === 'unknown') {
    return { forge, ...sync, pr: null };
  }
  if (!prNumber && (!sync.branch || sync.branch === sync.defaultBranch)) {
    // 在主干分支未显式指定 PR 号时仍尝试查一下，若没有直接返回 null
    try {
      const pr = forge.provider === 'github' ? await fetchGithubPr(root, forge) : await fetchGitlabMr(root, forge);
      return { forge, ...sync, pr };
    } catch {
      return { forge, ...sync, pr: null };
    }
  }
  const pr = forge.provider === 'github'
    ? await fetchGithubPr(root, forge, prNumber)
    : await fetchGitlabMr(root, forge, prNumber);
  return { forge, ...sync, pr };
}

/** 推送当前分支并创建 GitHub PR / GitLab MR（若当前分支已有打开的 PR 则直接返回） */
export async function prCreate(dir: string, input: PrCreateInput): Promise<PrCreateResult> {
  const title = (input.title ?? '').trim();
  if (!title) throw new Error('PR 标题不能为空');
  const root = await resolveRepoRoot(dir);
  if (!root) throw new Error('当前目录不是 Git 仓库');
  const [forge, sync] = await Promise.all([detectForge(root, root), branchSyncInfo(root)]);
  if (forge.provider === 'unknown' || !forge.cliAvailable || !forge.authOk) {
    throw new Error(forge.hint ?? '当前仓库未配置可用的 GitHub（gh）或 GitLab（glab）CLI');
  }
  if (!sync.branch) throw new Error('当前处于游离 HEAD 状态，请先创建并切换到功能分支');
  const base = (input.base ?? '').trim() || sync.defaultBranch;
  if (sync.branch === base) {
    throw new Error(`当前正在默认主干分支「${base}」上，请先新建独立功能分支或使用 Worktree 会话后再提 PR`);
  }

  let pushed = false;
  if (input.autoPush !== false && (!sync.hasUpstream || sync.ahead > 0)) {
    await gitPushBranch(root);
    pushed = true;
  }

  // 若当前分支已有 OPEN PR，直接复用返回
  const existing = forge.provider === 'github'
    ? await fetchGithubPr(root, forge).catch(() => null)
    : await fetchGitlabMr(root, forge).catch(() => null);
  if (existing && existing.state === 'OPEN') {
    return { provider: forge.provider, number: existing.number, title: existing.title, url: existing.url, isDraft: existing.isDraft, pushed };
  }

  if (forge.provider === 'github') {
    const repoArg = forge.host && forge.host !== 'github.com' && forge.repoSlug
      ? ['-R', `${forge.host}/${forge.repoSlug}`]
      : forge.repoSlug ? ['-R', forge.repoSlug] : [];
    const args = [
      'pr', 'create',
      ...repoArg,
      '--head', sync.branch,
      '--base', base,
      '--title', title,
      '--body', input.body ?? '',
      ...(input.draft ? ['--draft'] : []),
    ];
    const res = await run('gh', args, root, 30_000);
    if (!res.ok) throw new Error(`创建 GitHub PR 失败：${(res.stderr || res.stdout).trim()}`);
    const created = await fetchGithubPr(root, forge);
    const urlMatch = /https?:\/\/\S+/.exec(res.stdout);
    return {
      provider: 'github',
      number: created?.number ?? Number(/\/pull\/(\d+)/.exec(urlMatch?.[0] ?? '')?.[1] ?? 0),
      title: created?.title ?? title,
      url: created?.url ?? urlMatch?.[0] ?? '',
      isDraft: created?.isDraft ?? !!input.draft,
      pushed,
    };
  }

  const args = [
    'mr', 'create',
    '--source-branch', sync.branch,
    '--target-branch', base,
    '--title', title,
    '--description', input.body ?? '',
    ...(input.draft ? ['--draft'] : []),
    '--yes',
  ];
  const res = await run('glab', args, root, 30_000);
  if (!res.ok) throw new Error(`创建 GitLab MR 失败：${(res.stderr || res.stdout).trim()}`);
  const created = await fetchGitlabMr(root, forge);
  const urlMatch = /https?:\/\/\S+/.exec(`${res.stdout}\n${res.stderr}`);
  return {
    provider: 'gitlab',
    number: created?.number ?? Number(/merge_requests\/(\d+)/.exec(urlMatch?.[0] ?? '')?.[1] ?? 0),
    title: created?.title ?? title,
    url: created?.url ?? urlMatch?.[0] ?? '',
    isDraft: created?.isDraft ?? !!input.draft,
    pushed,
  };
}

/** 拉取失败的 CI 任务日志（自动剥离 ANSI 颜色码，超长日志支持完整落盘并返回尾部关键报错） */
export async function prCiLogs(
  dir: string,
  opts: { prNumber?: number; runId?: string; jobId?: string; checkName?: string; tailLines?: number; spillDir?: string } = {},
): Promise<{ checkName: string; log: string; truncated: boolean; spillPath?: string }> {
  const root = await resolveRepoRoot(dir);
  if (!root) throw new Error('当前目录不是 Git 仓库');
  const overview = await prStatus(root, opts.prNumber);
  const { forge, pr, branch } = overview;
  if (forge.provider === 'unknown' || !forge.cliAvailable || !forge.authOk) {
    throw new Error(forge.hint ?? '未配置可用的 gh / glab CLI');
  }

  const tailLines = Math.min(Math.max(opts.tailLines ?? 200, 30), 600);
  let targetCheck: PrCheckItem | undefined;
  if (pr?.checks.length) {
    if (opts.jobId) targetCheck = pr.checks.find((c) => c.jobId === opts.jobId);
    if (!targetCheck && opts.checkName) {
      const q = opts.checkName.toLowerCase();
      targetCheck = pr.checks.find((c) => c.name.toLowerCase() === q) ?? pr.checks.find((c) => c.name.toLowerCase().includes(q));
    }
    if (!targetCheck) targetCheck = pr.checks.find((c) => c.status === 'fail');
  }

  const jobId = opts.jobId ?? targetCheck?.jobId;
  let runId = opts.runId ?? targetCheck?.runId;
  const checkName = targetCheck?.name ?? opts.checkName ?? (jobId ? `job #${jobId}` : runId ? `run #${runId}` : 'CI 失败日志');

  let rawLog = '';
  if (forge.provider === 'github') {
    const repoArg = forge.host && forge.host !== 'github.com' && forge.repoSlug
      ? ['-R', `${forge.host}/${forge.repoSlug}`]
      : forge.repoSlug ? ['-R', forge.repoSlug] : [];

    if (!jobId && !runId && branch) {
      const listRes = await run('gh', ['run', 'list', ...repoArg, '--branch', branch, '--limit', '5', '--json', 'databaseId,conclusion,name'], root);
      if (listRes.ok && listRes.stdout.trim()) {
        try {
          const runs = JSON.parse(listRes.stdout) as { databaseId?: number; conclusion?: string }[];
          const failedRun = runs.find((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out') ?? runs[0];
          if (failedRun?.databaseId) runId = String(failedRun.databaseId);
        } catch { /* ignore */ }
      }
    }

    if (jobId) {
      const res = await run('gh', ['run', 'view', ...repoArg, ...(runId ? [runId] : []), '--job', jobId, '--log-failed'], root, 35_000);
      if (res.ok && res.stdout.trim()) rawLog = res.stdout;
      else if (forge.repoSlug) {
        const apiRes = await run('gh', ['api', ...ghRepoApiPrefix(forge), `repos/${forge.repoSlug}/actions/jobs/${jobId}/logs`], root, 35_000);
        if (apiRes.ok) rawLog = apiRes.stdout;
      }
    } else if (runId) {
      const res = await run('gh', ['run', 'view', ...repoArg, runId, '--log-failed'], root, 35_000);
      if (res.ok && res.stdout.trim()) rawLog = res.stdout;
      else {
        const full = await run('gh', ['run', 'view', ...repoArg, runId, '--log'], root, 35_000);
        if (full.ok) rawLog = full.stdout;
      }
    } else {
      throw new Error('未找到失败的 GitHub Actions 运行记录');
    }
  } else {
    const encProject = encodeURIComponent(forge.repoSlug ?? '');
    const hostArgs = forge.host && forge.host !== 'gitlab.com' ? ['--hostname', forge.host] : [];
    if (!jobId) throw new Error('未找到失败的 GitLab CI Job');
    const res = await run('glab', ['api', ...hostArgs, `projects/${encProject}/jobs/${jobId}/trace`], root, 35_000);
    if (!res.ok) throw new Error(`拉取 GitLab Job 日志失败：${(res.stderr || res.stdout).trim()}`);
    rawLog = res.stdout;
  }

  const clean = stripAnsi(rawLog).trim();
  if (!clean) {
    return { checkName, log: '（未提取到失败步骤日志输出，可能任务仍在排队或日志已过期）', truncated: false };
  }

  const lines = clean.split('\n');
  const truncated = lines.length > tailLines;
  let spillPath: string | undefined;
  if (truncated && opts.spillDir) {
    try {
      mkdirSync(opts.spillDir, { recursive: true });
      spillPath = join(opts.spillDir, `ci-${Date.now()}-${randomUUID().slice(0, 6)}.log`);
      writeFileSync(spillPath, clean, 'utf-8');
    } catch {
      spillPath = undefined;
    }
  }

  const tail = truncated ? lines.slice(-tailLines).join('\n') : clean;
  return { checkName, log: tail, truncated, ...(spillPath ? { spillPath } : {}) };
}

/** 在 PR / MR 下发表评论，或针对某条行级 Review 评论（commentId）直接回复线程 */
export async function prReply(
  dir: string,
  input: { prNumber?: number; body: string; commentId?: string | number },
): Promise<{ provider: 'github' | 'gitlab'; number: number; url: string; repliedInline: boolean }> {
  const body = (input.body ?? '').trim();
  if (!body) throw new Error('回复内容不能为空');
  const root = await resolveRepoRoot(dir);
  if (!root) throw new Error('当前目录不是 Git 仓库');
  const overview = await prStatus(root, input.prNumber);
  const { forge, pr } = overview;
  if (forge.provider === 'unknown' || !forge.cliAvailable || !forge.authOk) {
    throw new Error(forge.hint ?? '未配置可用的 gh / glab CLI');
  }
  const num = input.prNumber ?? pr?.number;
  if (!num) throw new Error('当前分支没有关联的打开 PR / MR');

  if (forge.provider === 'github') {
    if (input.commentId != null && String(input.commentId).trim() && forge.repoSlug) {
      const cid = String(input.commentId).trim();
      const res = await run(
        'gh',
        ['api', ...ghRepoApiPrefix(forge), `repos/${forge.repoSlug}/pulls/${num}/comments/${cid}/replies`, '-f', `body=${body}`],
        root,
      );
      if (!res.ok) throw new Error(`回复行级评论失败：${(res.stderr || res.stdout).trim()}`);
      let url = pr?.url ?? '';
      try {
        const parsed = JSON.parse(res.stdout) as { html_url?: string };
        if (parsed.html_url) url = parsed.html_url;
      } catch { /* ignore */ }
      return { provider: 'github', number: num, url, repliedInline: true };
    }
    const repoArg = forge.host && forge.host !== 'github.com' && forge.repoSlug
      ? ['-R', `${forge.host}/${forge.repoSlug}`]
      : forge.repoSlug ? ['-R', forge.repoSlug] : [];
    const res = await run('gh', ['pr', 'comment', String(num), ...repoArg, '--body', body], root);
    if (!res.ok) throw new Error(`发表 PR 评论失败：${(res.stderr || res.stdout).trim()}`);
    return { provider: 'github', number: num, url: res.stdout.trim() || pr?.url || '', repliedInline: false };
  }

  const res = await run('glab', ['mr', 'note', String(num), '-m', body], root);
  if (!res.ok) throw new Error(`发表 MR 评论失败：${(res.stderr || res.stdout).trim()}`);
  return { provider: 'gitlab', number: num, url: pr?.url ?? '', repliedInline: false };
}

/**
 * Worktree 安全地合并远端 PR / MR：
 * 直接调用 GitHub / GitLab REST Merge 接口在服务端完成合并，不在本地执行 checkout main，
 * 因此即使当前会话跑在独立 Git Worktree 子目录中也绝不会报「分支已在主仓库检出」冲突。
 */
export async function prMerge(
  dir: string,
  input: { prNumber?: number; method?: PrMergeMethod; deleteRemoteBranch?: boolean } = {},
): Promise<{ provider: 'github' | 'gitlab'; number: number; url: string; method: PrMergeMethod }> {
  const root = await resolveRepoRoot(dir);
  if (!root) throw new Error('当前目录不是 Git 仓库');
  const overview = await prStatus(root, input.prNumber);
  const { forge, pr } = overview;
  if (forge.provider === 'unknown' || !forge.cliAvailable || !forge.authOk) {
    throw new Error(forge.hint ?? '未配置可用的 gh / glab CLI');
  }
  const num = input.prNumber ?? pr?.number;
  if (!num) throw new Error('当前分支没有可合并的 PR / MR');
  if (pr && pr.state !== 'OPEN') throw new Error(`PR #${num} 当前状态为 ${pr.state}，无法合并`);
  if (pr?.isDraft) throw new Error(`PR #${num} 仍是草稿（Draft），请先解除草稿状态后再合并`);

  const method: PrMergeMethod = input.method ?? 'squash';

  if (forge.provider === 'github') {
    if (!forge.repoSlug) throw new Error('无法识别 GitHub 仓库路径');
    const res = await run(
      'gh',
      ['api', ...ghRepoApiPrefix(forge), '-X', 'PUT', `repos/${forge.repoSlug}/pulls/${num}/merge`, '-f', `merge_method=${method}`],
      root,
      30_000,
    );
    if (!res.ok) throw new Error(`合并 GitHub PR #${num} 失败：${(res.stderr || res.stdout).trim()}`);
    if (input.deleteRemoteBranch && pr?.headBranch && pr.headBranch !== overview.defaultBranch) {
      await run('gh', ['api', ...ghRepoApiPrefix(forge), '-X', 'DELETE', `repos/${forge.repoSlug}/git/refs/heads/${pr.headBranch}`], root).catch(() => {});
    }
    return { provider: 'github', number: num, url: pr?.url ?? '', method };
  }

  const encProject = encodeURIComponent(forge.repoSlug ?? '');
  const hostArgs = forge.host && forge.host !== 'gitlab.com' ? ['--hostname', forge.host] : [];
  const glabArgs = [
    'api', ...hostArgs, '-X', 'PUT',
    `projects/${encProject}/merge_requests/${num}/merge`,
    ...(method === 'squash' ? ['-F', 'squash=true'] : []),
    ...(input.deleteRemoteBranch ? ['-F', 'should_remove_source_branch=true'] : []),
  ];
  const res = await run('glab', glabArgs, root, 30_000);
  if (!res.ok) throw new Error(`合并 GitLab MR !${num} 失败：${(res.stderr || res.stdout).trim()}`);
  return { provider: 'gitlab', number: num, url: pr?.url ?? '', method };
}
