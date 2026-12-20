import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseRemoteRepo,
  prCiLogs,
  prCreate,
  prMerge,
  prReply,
  prStatus,
  setForgeRunnerForTest,
  stripAnsi,
  type CliExecResult,
} from '../src/workspace/forge.ts';
import { Workspace } from '../src/workspace/workspace.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Store } from '../src/store.ts';
import { workspaceTools, type Activity } from '../src/workspace/tools.ts';
import { PLAN_MODE_TOOLS } from '../src/agent/runtime.ts';
import { createApp } from '../src/server.ts';
import { createSessionWorktree, removeSessionWorktree } from '../src/workspace/git.ts';

const dirs: string[] = [];

function makeTempDir(prefix = 'kaze-forge-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function initGitRepo(remoteUrl: string, featureBranch = 'feat/pr-loop'): string {
  const repo = makeTempDir('kaze-forge-repo-');
  const gitQuiet = { cwd: repo, stdio: 'pipe' as const };
  execFileSync('git', ['init'], gitQuiet);
  execFileSync('git', ['checkout', '-b', 'main'], gitQuiet);
  execFileSync('git', ['config', 'user.email', 'test@kaze.local'], gitQuiet);
  execFileSync('git', ['config', 'user.name', 'Kaze Test'], gitQuiet);
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], gitQuiet);
  writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], gitQuiet);
  execFileSync('git', ['commit', '-m', 'init'], gitQuiet);
  if (featureBranch !== 'main') {
    execFileSync('git', ['checkout', '-b', featureBranch], gitQuiet);
    writeFileSync(join(repo, 'app.ts'), 'export const v = 2;\n');
    execFileSync('git', ['add', '.'], gitQuiet);
    execFileSync('git', ['commit', '-m', 'feat: bump v'], gitQuiet);
  }
  return repo;
}

afterEach(() => {
  setForgeRunnerForTest(null);
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 文件锁兜底 */ }
  }
});

describe('1. 远端仓库地址解析与 ANSI 清洗', () => {
  it('兼容 GitHub / GitLab 的 SSH、HTTPS、端口与多层嵌套子组', () => {
    expect(parseRemoteRepo('git@github.com:willsshan/kaze.git')).toEqual({
      provider: 'github',
      host: 'github.com',
      repoSlug: 'willsshan/kaze',
    });
    expect(parseRemoteRepo('https://github.enterprise.corp/org/service.git')).toEqual({
      provider: 'github',
      host: 'github.enterprise.corp',
      repoSlug: 'org/service',
    });
    expect(parseRemoteRepo('ssh://git@gitlab.company.io:2222/team/sub/project.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.company.io',
      repoSlug: 'team/sub/project',
    });
    expect(stripAnsi('\x1b[31mError: test failed\x1b[0m\r\nline 2')).toBe('Error: test failed\nline 2');
  });
});

describe('2. GitHub（gh）PR · CI · 行级评论 · Worktree 安全合并全链路闭环', () => {
  it('自动推送分支提 PR、拉取失败 Actions 日志、按 comment_id 回复行级 Review，并在独立 Worktree 中安全合并', { timeout: 30_000 }, async () => {
    const repo = initGitRepo('git@github.com:acme/webapp.git', 'main');
    const wtRoot = makeTempDir('kaze-wt-pr-');
    const wt = await createSessionWorktree(repo, wtRoot, 'kaze/fix-ci');
    writeFileSync(join(wt.worktreePath, 'app.ts'), 'export const v = 3;\n');
    execFileSync('git', ['add', '.'], { cwd: wt.worktreePath });
    execFileSync('git', ['commit', '-m', 'fix: handle edge case'], { cwd: wt.worktreePath });

    const calls: string[] = [];
    let prCreated = false;

    setForgeRunnerForTest(async (bin, args, cwd): Promise<CliExecResult> => {
      if (bin === 'git') {
        if (args[0] === 'push') {
          calls.push(`git ${args.join(' ')}`);
          return { ok: true, stdout: 'Branch pushed', stderr: '', code: 0 };
        }
        try {
          const out = execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
          return { ok: true, stdout: out, stderr: '', code: 0 };
        } catch (e) {
          return { ok: false, stdout: '', stderr: (e as Error).message, code: 1 };
        }
      }
      if (bin === 'gh') {
        calls.push(`gh ${args.join(' ')}`);
        if (args[0] === '--version') return { ok: true, stdout: 'gh version 2.65.0', stderr: '', code: 0 };
        if (args[0] === 'auth') return { ok: true, stdout: 'Logged in', stderr: '', code: 0 };
        if (args[0] === 'pr' && args[1] === 'view') {
          if (!prCreated) return { ok: false, stdout: '', stderr: 'no pull requests found for branch "kaze/fix-ci"', code: 1 };
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              number: 88,
              title: 'fix: handle edge case',
              body: 'Fixes CI regression',
              state: 'OPEN',
              isDraft: false,
              url: 'https://github.com/acme/webapp/pull/88',
              headRefName: 'kaze/fix-ci',
              baseRefName: 'main',
              author: { login: 'jayton' },
              mergeable: 'MERGEABLE',
              statusCheckRollup: [
                {
                  name: 'build (windows-latest)',
                  workflowName: 'CI',
                  status: 'COMPLETED',
                  conclusion: 'FAILURE',
                  detailsUrl: 'https://github.com/acme/webapp/actions/runs/5001/job/9009',
                },
                {
                  name: 'build (macos-latest)',
                  workflowName: 'CI',
                  status: 'COMPLETED',
                  conclusion: 'SUCCESS',
                  detailsUrl: 'https://github.com/acme/webapp/actions/runs/5001/job/9008',
                },
              ],
              comments: [{ id: 'c-top', author: { login: 'pm' }, body: '请确认 Windows 兼容性', createdAt: '2026-11-24T01:00:00Z' }],
              reviews: [],
            }),
          };
        }
        if (args[0] === 'pr' && args[1] === 'create') {
          prCreated = true;
          return { ok: true, stdout: 'https://github.com/acme/webapp/pull/88\n', stderr: '', code: 0 };
        }
        if (args[0] === 'api' && args.some((a) => a.includes('/pulls/88/comments?'))) {
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              {
                id: 7712,
                path: 'app.ts',
                line: 1,
                user: { login: 'reviewer1' },
                body: '这里建议加上显式返回类型',
                created_at: '2026-11-24T01:05:00Z',
                html_url: 'https://github.com/acme/webapp/pull/88#discussion_r7712',
              },
            ]),
          };
        }
        if (args[0] === 'run' && args[1] === 'view' && args.includes('--job') && args.includes('9009')) {
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: '\x1b[31mFAIL test/win.spec.ts > Path casing mismatch\x1b[0m\nAssertionError: expected C:\\temp to equal c:\\temp',
          };
        }
        if (args[0] === 'api' && args.some((a) => a.includes('/pulls/88/comments/7712/replies'))) {
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify({ html_url: 'https://github.com/acme/webapp/pull/88#discussion_r9999' }),
          };
        }
        if (args[0] === 'api' && args.includes('PUT') && args.some((a) => a.includes('/pulls/88/merge'))) {
          return { ok: true, code: 0, stderr: '', stdout: JSON.stringify({ merged: true }) };
        }
      }
      return { ok: false, stdout: '', stderr: `unexpected call: ${bin} ${args.join(' ')}`, code: 1 };
    });

    // 1. PLAN_MODE_TOOLS 校验：pr_view / ci_logs 允许只读模式，写操作工具物理隔绝
    expect(PLAN_MODE_TOOLS.has('pr_view')).toBe(true);
    expect(PLAN_MODE_TOOLS.has('ci_logs')).toBe(true);
    expect(PLAN_MODE_TOOLS.has('pr_create')).toBe(false);
    expect(PLAN_MODE_TOOLS.has('pr_comment')).toBe(false);
    expect(PLAN_MODE_TOOLS.has('pr_merge')).toBe(false);

    // 2. 通过 Agent 工具执行完整闭环（均跑在独立 Worktree 内）
    const store = new Store(join(wtRoot, 't.db'));
    const tools = workspaceTools({
      sessionId: 's1',
      workspace: new Workspace(wt.worktreePath),
      changes: new Changes(store.db),
      confirm: async () => true,
      spillDir: join(wtRoot, 'logs'),
    });

    const createTool = tools.find((t) => t.name === 'pr_create')!;
    const viewTool = tools.find((t) => t.name === 'pr_view')!;
    const logsTool = tools.find((t) => t.name === 'ci_logs')!;
    const commentTool = tools.find((t) => t.name === 'pr_comment')!;
    const mergeTool = tools.find((t) => t.name === 'pr_merge')!;

    // 创建 PR（自动 git push 分支）
    const createdRes = await createTool.execute('c1', { title: 'fix: handle edge case', body: 'Fixes CI regression' });
    expect((createdRes.content[0] as { text: string }).text).toContain('#88');
    expect(((createdRes.details as { activity: Activity }).activity).kind).toBe('pr');
    expect(calls).toContain('git push -u -- origin HEAD:refs/heads/kaze/fix-ci');

    // 本轮已经单独推送时，PR 工具不再推送。若目标或提交有变也不自动补推。
    const prior = {
      remote: 'origin', branch: 'kaze/fix-ci', url: 'git@github.com:acme/webapp.git',
      sha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.worktreePath, encoding: 'utf8' }).trim(),
    };
    const afterPush = workspaceTools({
      sessionId: 's2', workspace: new Workspace(wt.worktreePath), changes: new Changes(store.db),
      priorPush: () => prior, confirm: async (req) => req.kind === 'command' && !req.command.includes('git push'),
    }).find((tool) => tool.name === 'pr_create')!;
    const reused = await afterPush.execute('c2', { title: 'fix: handle edge case', body: 'Fixes CI regression' });
    expect((reused.content[0] as { text: string }).text).toContain('#88');
    await expect(prCreate(wt.worktreePath, { title: 'stale' }, { ...prior, sha: 'stale' })).rejects.toThrow('提交');
    await expect(prCreate(wt.worktreePath, { title: 'wrong target' }, { ...prior, remote: 'wrong' })).rejects.toThrow('仓库');
    expect(calls.filter((c) => c.startsWith('git push'))).toHaveLength(1);

    // 查看 PR：同时拿到 CI 失败 job_id 与行级评论 comment_id=7712
    const viewText = ((await viewTool.execute('v1', {})).content[0] as { text: string }).text;
    expect(viewText).toContain('失败 1');
    expect(viewText).toContain('job_id=9009');
    expect(viewText).toContain('[comment_id=7712] @reviewer1 [app.ts:1]');

    // 拉取失败 CI 日志：自动匹配失败 job 9009 并去除 ANSI 控制符
    const logText = ((await logsTool.execute('l1', {})).content[0] as { text: string }).text;
    expect(logText).toContain('FAIL test/win.spec.ts > Path casing mismatch');
    expect(logText).not.toContain('\x1b[');

    // 回复行级 Review 线程（comment_id=7712）
    const replyRes = await commentTool.execute('r1', { comment_id: '7712', body: '已补充显式返回类型并通过单测' });
    expect((replyRes.content[0] as { text: string }).text).toContain('#88');
    expect(calls.some((c) => c.includes('repos/acme/webapp/pulls/88/comments/7712/replies'))).toBe(true);

    // 在独立 Worktree 中直接调 REST Merge 接口合并 PR，不触发本地 checkout main 冲突
    const mergeRes = await mergeTool.execute('m1', { method: 'squash' });
    expect((mergeRes.content[0] as { text: string }).text).toContain('已成功合并 #88');
    expect(calls.some((c) => c.includes('PUT repos/acme/webapp/pulls/88/merge'))).toBe(true);

    store.db.close();
    await removeSessionWorktree(wt.worktreePath, wtRoot);
  });
});

describe('3. GitLab（glab）MR · Pipeline Trace · HTTP 路由闭环', () => {
  it('兼容多层子组 GitLab 仓库并打通 /sessions/:id/git/pr 与 /ci-logs HTTP 接口', { timeout: 30_000 }, async () => {
    const repo = initGitRepo('git@gitlab.com:org/platform/api-server.git', 'feat/gitlab-mr');
    mkdirSync(join(repo, 'src'), { recursive: true });
    let createArgs: string[] | undefined;

    setForgeRunnerForTest(async (bin, args, cwd): Promise<CliExecResult> => {
      if (bin === 'git') {
        if (args[0] === 'push') return { ok: true, stdout: 'pushed', stderr: '', code: 0 };
        try {
          return { ok: true, stdout: execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '', code: 0 };
        } catch (e) {
          return { ok: false, stdout: '', stderr: (e as Error).message, code: 1 };
        }
      }
      if (bin === 'glab') {
        if (args[0] === '--version') return { ok: true, stdout: 'glab 1.51.0', stderr: '', code: 0 };
        if (args[0] === 'auth') return { ok: true, stdout: 'Logged in', stderr: '', code: 0 };
        if (args[0] === 'mr' && args[1] === 'view') {
          if (!createArgs) return { ok: false, code: 1, stderr: 'no merge request found', stdout: '' };
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              iid: 23,
              title: 'feat: gitlab mr loop',
              description: 'MR desc',
              state: 'opened',
              draft: false,
              web_url: 'https://gitlab.com/org/platform/api-server/-/merge_requests/23',
              source_branch: 'feat/gitlab-mr',
              target_branch: 'main',
              author: { username: 'alice' },
              detailed_merge_status: 'mergeable',
              head_pipeline: { id: 301, status: 'failed' },
            }),
          };
        }
        if (args[0] === 'api' && args.some((a) => a.includes('/pipelines/301/jobs'))) {
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              { id: 8801, name: 'unit-test', stage: 'test', status: 'failed', web_url: 'https://gitlab.com/job/8801' },
            ]),
          };
        }
        if (args[0] === 'api' && args.some((a) => a.includes('/merge_requests/23/notes'))) {
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify([
              {
                id: 512,
                system: false,
                author: { username: 'bob' },
                body: '请补一下边界判断',
                created_at: '2026-11-24T02:00:00Z',
                position: { new_path: 'src/handler.ts', new_line: 18 },
              },
            ]),
          };
        }
        if (args[0] === 'api' && args.some((a) => a.includes('/jobs/8801/trace'))) {
          return { ok: true, code: 0, stderr: '', stdout: 'ERROR: expected 200 got 500 in handler.spec.ts' };
        }
        if (args[0] === 'mr' && args[1] === 'create') {
          createArgs = [...args];
          return { ok: true, code: 0, stderr: '', stdout: 'https://gitlab.com/org/platform/api-server/-/merge_requests/23' };
        }
        if (args[0] === 'mr' && args[1] === 'note') {
          return { ok: true, code: 0, stderr: '', stdout: 'note added' };
        }
        if (args[0] === 'api' && args.includes('PUT') && args.some((a) => a.includes('/merge_requests/23/merge'))) {
          return { ok: true, code: 0, stderr: '', stdout: JSON.stringify({ state: 'merged' }) };
        }
      }
      return { ok: false, stdout: '', stderr: 'unexpected', code: 1 };
    });

    const created = await prCreate(repo, { title: 'feat: gitlab mr loop', base: 'main', draft: true });
    expect(created.number).toBe(23);
    expect(createArgs).toEqual(['mr', 'create', '--repo', 'org/platform/api-server', '--source-branch', 'feat/gitlab-mr', '--target-branch', 'main', '--title', 'feat: gitlab mr loop', '--description', '', '--draft', '--yes']);

    const ov = await prStatus(repo);
    expect(ov.forge.provider).toBe('gitlab');
    expect(ov.forge.repoSlug).toBe('org/platform/api-server');
    expect(ov.pr?.number).toBe(23);
    expect(ov.pr?.checksSummary.failed).toBe(1);
    expect(ov.pr?.comments[0]?.path).toBe('src/handler.ts');
    expect(ov.pr?.comments[0]?.line).toBe(18);

    const ci = await prCiLogs(repo);
    expect(ci.checkName).toBe('unit-test');
    expect(ci.log).toContain('expected 200 got 500');

    const replied = await prReply(repo, { body: '已补充边界判断' });
    expect(replied.provider).toBe('gitlab');

    const merged = await prMerge(repo, { method: 'squash' });
    expect(merged.provider).toBe('gitlab');

    // 验证 Core HTTP 路由端到端联通
    const store = new Store(join(repo, 'srv.db'));
    const sess = store.createSession('kaze', 'GitLab 测试', repo);
    const app = createApp({
      token: 'tok',
      store,
      runtime: {} as never,
      groupChat: { groupOf: () => undefined } as never,
      agents: { resolve: () => ({ id: 'kaze' }) } as never,
    } as never);
    const auth = { authorization: 'Bearer tok' };

    const rPr = await app.request(`/sessions/${sess.id}/git/pr`, { headers: auth });
    expect(rPr.status).toBe(200);
    expect(((await rPr.json()) as { pr: { number: number } }).pr.number).toBe(23);

    const rLogs = await app.request(`/sessions/${sess.id}/git/ci-logs`, { headers: auth });
    expect(rLogs.status).toBe(200);
    expect(((await rLogs.json()) as { log: string }).log).toContain('handler.spec.ts');

    store.db.close();
  });

  it('自建非 gitlab 域名（如 git.example.com）：即使 glab auth status 因其他 host 返回退出码 1，只要目标 host 已登录仍能准确识别并透传 GITLAB_HOST', async () => {
    const repo = initGitRepo('git@git.example.com:team/backend.git', 'feat/self-hosted');
    const seenEnvHosts: string[] = [];

    setForgeRunnerForTest(async (bin, args, cwd, _timeout, extraEnv): Promise<CliExecResult> => {
      if (bin === 'git') {
        try {
          return { ok: true, stdout: execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '', code: 0 };
        } catch (e) {
          return { ok: false, stdout: '', stderr: (e as Error).message, code: 1 };
        }
      }
      if (bin === 'glab') {
        if (extraEnv?.GITLAB_HOST) seenEnvHosts.push(extraEnv.GITLAB_HOST);
        if (args[0] === '--version') return { ok: true, stdout: 'glab 1.53.0', stderr: '', code: 0 };
        if (args[0] === 'auth') {
          // 模拟 glab auth status 输出到 stderr 且因 gitlab.com 未登录而返回非 0 退出码
          return {
            ok: false,
            code: 1,
            stdout: '',
            stderr: 'git.example.com\n  ✓ Logged in to git.example.com as alice\n  ✓ Git operations for git.example.com configured to use ssh protocol.\ngitlab.com\n  x No token provided',
          };
        }
        if (args[0] === 'mr' && args[1] === 'view') {
          return { ok: false, code: 1, stdout: '', stderr: 'no open merge request available for branch' };
        }
      }
      return { ok: false, stdout: '', stderr: 'not found', code: 1 };
    });

    const ov = await prStatus(repo);
    expect(ov.forge.provider).toBe('gitlab');
    expect(ov.forge.host).toBe('git.example.com');
    expect(ov.forge.cliAvailable).toBe(true);
    expect(ov.forge.authOk).toBe(true);
    expect(seenEnvHosts).toContain('git.example.com');
  });
});
