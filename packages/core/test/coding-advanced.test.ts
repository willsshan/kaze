import { afterEach, describe, expect, it } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Workspace, projectInstructions } from '../src/workspace/workspace.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Store } from '../src/store.ts';
import { parsePathWithRange, workspaceTools, type Activity } from '../src/workspace/tools.ts';
import { buildTools } from '../src/agent/tools.ts';
import { Questions } from '../src/agent/questions.ts';
import { PLAN_MODE_TOOLS, Runtime, classifyPrematureStop, isRetryableStreamError, type ChatEvent, type RuntimeDeps } from '../src/agent/runtime.ts';
import { LspManager } from '../src/workspace/lsp.ts';
import { createSessionWorktree, gitCommit, gitDiff, gitPull, gitStatus, inspectManagedWorktree, removeSessionWorktree } from '../src/workspace/git.ts';
import { gitPushBranch } from '../src/workspace/forge.ts';
import { runPreStopHooks } from '../src/workspace/hooks.ts';
import { createApp } from '../src/server.ts';

const dirs: string[] = [];
const lsps: LspManager[] = [];

function makeTempDir(prefix = 'kaze-adv-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const l of lsps.splice(0)) l.stopAll();
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 文件锁兜底 */ }
  }
});

describe('1. 单聊规划模式（Plan Mode）与结构化提问（ask_user）', () => {
  it('PLAN_MODE_TOOLS 允许只读工具、ask_user 与子代理，物理隔绝写文件与命令工具', () => {
    for (const ok of ['read_file', 'grep', 'find_files', 'lsp_diagnostics', 'ask_user', 'todo_write', 'spawn_subagent']) {
      expect(PLAN_MODE_TOOLS.has(ok), `${ok} 应在规划模式可用`).toBe(true);
    }
    for (const blocked of ['edit_file', 'write_file', 'delete_file', 'move_file', 'apply_patch', 'run_command', 'start_background']) {
      expect(PLAN_MODE_TOOLS.has(blocked), `${blocked} 应在规划模式锁定`).toBe(false);
    }
  });

  it('ask_user 挂起等待用户选择并生成结构化问答记录卡片', async () => {
    const questions = new Questions();
    let pendingId = '';
    const tools = buildTools({
      sessionId: 's1',
      vault: () => null,
      index: () => null,
      journal: {} as never,
      confirm: async () => true,
      webSearchKey: () => undefined,
      onWrite: () => {},
      memory: {} as never,
      askUser: (qs, sig) => questions.ask('s1', qs, (e) => { pendingId = e.id; }, sig),
    });
    const askTool = tools.find((t) => t.name === 'ask_user')!;
    const promise = askTool.execute('q1', {
      questions: [
        { question: '鉴权方式选哪种？', options: ['JWT（推荐）', 'Session Cookie'] },
        { question: '需要支持哪些端？', options: ['Web', 'Desktop', 'Mobile'], multi_select: true },
      ],
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(pendingId).toBeTruthy();
    expect(questions.answer(pendingId, {
      '鉴权方式选哪种？': ['JWT（推荐）'],
      '需要支持哪些端？': ['Web', 'Desktop'],
    })).toBe(true);

    const res = await promise;
    const outText = (res.content[0] as { text: string }).text;
    expect(outText).toContain('JWT（推荐）');
    expect(outText).toContain('Web、Desktop');
    const act = (res.details as { activity?: Activity }).activity;
    expect(act?.kind).toBe('question');
  });
});

describe('2. 行号区间引用（path:start-end / #Lstart-Lend）', () => {
  it('正确解析行段且兼容 Windows 盘符，read_file 按区间返回对应行', async () => {
    expect(parsePathWithRange('src/app.ts:10-25')).toEqual({ path: 'src/app.ts', offset: 10, limit: 16 });
    expect(parsePathWithRange('src/app.ts#L5-L8')).toEqual({ path: 'src/app.ts', offset: 5, limit: 4 });
    expect(parsePathWithRange('C:\\repo\\app.ts')).toEqual({ path: 'C:\\repo\\app.ts' });

    const dir = makeTempDir();
    writeFileSync(join(dir, 'demo.ts'), 'line1\nline2\nline3\nline4\nline5\n');
    const store = new Store(join(dir, 't.db'));
    const tools = workspaceTools({
      sessionId: 's1',
      workspace: new Workspace(dir),
      changes: new Changes(store.db),
      confirm: async () => true,
    });
    const readTool = tools.find((t) => t.name === 'read_file')!;
    const res = await readTool.execute('r1', { path: 'demo.ts:2-4' });
    const body = (res.content[0] as { text: string }).text;
    expect(body).toContain('2\tline2');
    expect(body).toContain('4\tline4');
    expect(body).not.toContain('1\tline1');

    writeFileSync(join(dir, 'long.ts'), `${'x'.repeat(2100)}LAST_BRANCH\nnextLine`);
    const firstPage = (await readTool.execute('r2', { path: 'long.ts' })).content[0];
    expect(firstPage).toMatchObject({ text: expect.stringContaining('offset: 1, column: 2001') });
    const nextPage = (await readTool.execute('r3', { path: 'long.ts', offset: 1, column: 2001 })).content[0];
    expect(nextPage).toMatchObject({ text: expect.stringContaining('LAST_BRANCH\n    2\tnextLine') });
    store.db.close();
  });
});

describe('3. 按轮次一键回滚（Rewind）与会话分叉（Fork）', () => {
  it('回退到指定用户轮次之前：同步逆序恢复新建、多次修改与删除的文件，并支持分叉会话', async () => {
    const dir = makeTempDir();
    const store = new Store(join(dir, 'rewind.db'));
    const changes = new Changes(store.db);
    const ws = new Workspace(dir);
    const sess = store.createSession('kaze', '重构测试', dir);

    writeFileSync(join(dir, 'keep.ts'), 'v1\n');
    writeFileSync(join(dir, 'todelete.ts'), 'important\n');

    // 第 0 条系统消息 + 第 1 轮（seq 1, 2）
    store.appendMessages(sess.id, [
      { role: 'system', content: 'sys', timestamp: 1000 } as never,
      { role: 'user', content: '第一轮问题', timestamp: 1001 },
      { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }], timestamp: 1002 } as never,
    ], 0);

    await new Promise((r) => setTimeout(r, 40));

    // 第 2 轮（seq 3, 4）：在这轮里改了 2 次 keep.ts、新建了 added.ts、删掉了 todelete.ts
    store.appendMessages(sess.id, [
      { role: 'user', content: '第二轮把文件全改坏了', timestamp: Date.now() },
      { role: 'assistant', content: [{ type: 'text', text: '已大改' }], timestamp: Date.now() } as never,
    ], 3);

    const tools = workspaceTools({ sessionId: sess.id, workspace: ws, changes, confirm: async () => true });
    const editTool = tools.find((t) => t.name === 'edit_file')!;
    const writeTool = tools.find((t) => t.name === 'write_file')!;
    const delTool = tools.find((t) => t.name === 'delete_file')!;

    await editTool.execute('e1', { path: 'keep.ts', old_text: 'v1', new_text: 'v2' });
    await editTool.execute('e2', { path: 'keep.ts', old_text: 'v2', new_text: 'v3' });
    await writeTool.execute('w1', { path: 'added.ts', content: 'new file\n' });
    await delTool.execute('d1', { path: 'todelete.ts' });

    expect(readFileSync(join(dir, 'keep.ts'), 'utf-8')).toBe('v3\n');
    expect(existsSync(join(dir, 'added.ts'))).toBe(true);
    expect(existsSync(join(dir, 'todelete.ts'))).toBe(false);

    // 先测试从 seq=3 分叉：保留第 1 轮，原会话不受影响
    const forked = store.forkSession(sess.id, 3);
    expect(forked.draftText).toBe('第二轮把文件全改坏了');
    expect(store.loadMessages(forked.session.id)).toHaveLength(3);

    // 再回退原会话到 seq=3 之前
    const rw = store.rewindSession(sess.id, 3);
    expect(rw.restoredText).toBe('第二轮把文件全改坏了');
    const rev = changes.revertSince(sess.id, rw.turnCreatedAt!);
    expect(rev.revertedFiles).toBe(3);
    expect(rev.skippedFiles).toEqual([]);

    expect(store.loadMessages(sess.id)).toHaveLength(3);
    expect(readFileSync(join(dir, 'keep.ts'), 'utf-8')).toBe('v1\n');
    expect(existsSync(join(dir, 'added.ts'))).toBe(false);
    expect(readFileSync(join(dir, 'todelete.ts'), 'utf-8')).toBe('important\n');
    store.db.close();
  });
});

describe('4. 跨文件原子补丁（apply_patch）与受控删移（delete_file / move_file）', () => {
  it('支持 Codex *** Begin Patch 增删改移，可逐项撤销；局部失败时整批零写入', async () => {
    const dir = makeTempDir();
    const store = new Store(join(dir, 'patch.db'));
    const changes = new Changes(store.db);
    const ws = new Workspace(dir);
    writeFileSync(join(dir, 'old.ts'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'legacy.ts'), 'obsolete\n');

    const tools = workspaceTools({ sessionId: 's1', workspace: ws, changes, confirm: async () => true });
    const patchTool = tools.find((t) => t.name === 'apply_patch')!;

    // 故意写错第二处上下文：验证整批原子零写入
    await expect(patchTool.execute('p-fail', {
      patch: [
        '*** Begin Patch',
        '*** Add File: created.ts',
        '+export const ok = true;',
        '*** Update File: old.ts',
        '@@',
        '-export const DOES_NOT_EXIST = 999;',
        '+export const x = 2;',
        '*** End Patch',
      ].join('\n'),
    })).rejects.toThrow(/未找到匹配的补丁上下文/);
    expect(existsSync(join(dir, 'created.ts'))).toBe(false);
    expect(readFileSync(join(dir, 'old.ts'), 'utf-8')).toBe('export const x = 1;\n');

    // 合法的跨文件增 + 改并重命名 + 删
    const res = await patchTool.execute('p-ok', {
      patch: [
        '*** Begin Patch',
        '*** Add File: src/new.ts',
        '+export const hello = "world";',
        '*** Update File: old.ts',
        '*** Move to: src/renamed.ts',
        '@@',
        '-export const x = 1;',
        '+export const x = 42;',
        '*** Delete File: legacy.ts',
        '*** End Patch',
      ].join('\n'),
    });

    expect(readFileSync(join(dir, 'src', 'new.ts'), 'utf-8')).toBe('export const hello = "world";');
    expect(readFileSync(join(dir, 'src', 'renamed.ts'), 'utf-8')).toBe('export const x = 42;\n');
    expect(existsSync(join(dir, 'old.ts'))).toBe(false);
    expect(existsSync(join(dir, 'legacy.ts'))).toBe(false);

    const act = (res.details as { activity?: Activity }).activity;
    expect(act?.kind).toBe('patch');
    // 撤销删除的 legacy.ts 验证一键恢复
    const allChanges = changes.list('s1');
    const delChange = allChanges.find((c) => c.path === 'legacy.ts' && c.isDeleted)!;
    expect(delChange).toBeTruthy();
    await changes.revert(delChange.id);
    expect(readFileSync(join(dir, 'legacy.ts'), 'utf-8')).toBe('obsolete\n');
    store.db.close();
  });
});

describe('5. 跨文件语义/类型诊断（LspManager / lsp_diagnostics）', () => {
  it('捕获真实跨文件 TypeScript 类型不匹配并在修复后清零', async () => {
    const dir = makeTempDir('kaze-lsp-');
    // 链接当前仓库已安装的 node_modules 以复用 typescript（兼容 TS 5 与 TS 7 tsgo），零网络开销
    const repoModules = resolve(process.cwd(), 'node_modules');
    expect(existsSync(join(repoModules, 'typescript', 'package.json'))).toBe(true);
    symlinkSync(repoModules, join(dir, 'node_modules'), 'junction');

    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', noEmit: true },
      include: ['*.ts'],
    }));
    writeFileSync(join(dir, 'math.ts'), 'export function add(a: number, b: number): number { return a + b; }\n');
    writeFileSync(join(dir, 'app.ts'), "import { add } from './math';\nexport const broken: string = add(1, 'wrong');\n");

    const lsp = new LspManager();
    lsps.push(lsp);

    // 额外通过软链别名路径访问（模拟 macOS /var/folders -> /private/var/folders 软链场景）
    const aliasParent = makeTempDir('kaze-lsp-alias-');
    const aliasDir = join(aliasParent, 'linked-ws');
    symlinkSync(dir, aliasDir, 'junction');

    const bad = await lsp.checkFiles(aliasDir, [{ absPath: join(aliasDir, 'app.ts') }], { timeoutMs: 10_000 });
    expect(bad.available).toBe(true);
    expect(bad.diagnostics.length).toBeGreaterThan(0);
    expect(bad.diagnostics.map((d) => d.code)).toContain(2345);

    // 传入修复后的内存内容立即增量复检（毫秒级）
    const fixed = await lsp.checkFiles(
      aliasDir,
      [{ absPath: join(aliasDir, 'app.ts'), content: "import { add } from './math';\nexport const ok: number = add(1, 2);\n" }],
      { timeoutMs: 5_000 },
    );
    expect(fixed.diagnostics).toEqual([]);
  });
});

describe('6. 单聊一等公民 Git 工作流与独立分支 Worktree', () => {
  it('查询分支状态、生成包含未追踪文件的 Diff、提交改动并创建/清理会话 Worktree', async () => {
    const repo = makeTempDir('kaze-git-');
    const wtRoot = makeTempDir('kaze-sess-wt-');
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@kaze.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Kaze Test'], { cwd: repo });
    writeFileSync(join(repo, 'index.ts'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: repo });

    writeFileSync(join(repo, 'index.ts'), 'export const v = 2;\n');
    writeFileSync(join(repo, 'extra.ts'), 'export const extra = true;\n');

    const st = await gitStatus(repo);
    expect(st.isRepo).toBe(true);
    expect(st.clean).toBe(false);
    expect(st.modified).toBe(1);
    expect(st.untracked).toBe(1);
    expect(st.files.find((f) => f.path === 'index.ts')?.added).toBe(1);
    expect(st.files.find((f) => f.path === 'index.ts')?.removed).toBe(1);
    expect(st.files.find((f) => f.path === 'extra.ts')?.added).toBe(1);

    const diff = await gitDiff(repo);
    expect(diff).toContain('+export const v = 2;');
    expect(diff).toContain('diff --git a/extra.ts b/extra.ts');
    expect(diff).toContain('+export const extra = true;');

    const committed = await gitCommit(repo, 'feat: update v and add extra');
    expect(committed.sha).toBeTruthy();
    expect((await gitStatus(repo)).clean).toBe(true);

    const wt = await createSessionWorktree(repo, wtRoot, 'kaze/feature-demo');
    expect(wt.branch).toBe('kaze/feature-demo');
    const wtStatus = await gitStatus(wt.worktreePath);
    expect(wtStatus.isWorktree).toBe(true);
    expect(wtStatus.branch).toBe('kaze/feature-demo');

    // 验证反推主项目路径与分支名（供历史 Worktree 会话自动归回主项目文件夹）
    const inspected = inspectManagedWorktree(wt.worktreePath, wtRoot);
    expect(inspected?.parent).toBe(wt.repoRoot);
    expect(inspected?.branch).toBe('kaze/feature-demo');

    // 验证子目录创建 Worktree 时保持相对路径，且 Store 分叉保留归属与引用计数保护
    mkdirSync(join(repo, 'apps', 'web'), { recursive: true });
    writeFileSync(join(repo, 'apps', 'web', 'page.ts'), 'export const page = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add web app'], { cwd: repo });
    const subWt = await createSessionWorktree(join(repo, 'apps', 'web'), wtRoot);
    expect(subWt.worktreePath.endsWith(join('apps', 'web'))).toBe(true);
    expect(existsSync(join(subWt.worktreePath, 'page.ts'))).toBe(true);
    const subInspected = inspectManagedWorktree(subWt.worktreePath, wtRoot);
    expect(subInspected?.parent).toBe(join(subWt.repoRoot, 'apps', 'web'));
    expect(subInspected?.branch).toBe(subWt.branch);

    const dbDir = makeTempDir('kaze-wt-store-');
    const store = new Store(join(dbDir, 'kaze.db'));
    const s1 = store.createSession('kaze', '新对话', subWt.worktreePath, null, null, null, { parent: join(subWt.repoRoot, 'apps', 'web'), branch: subWt.branch });
    expect(s1.worktreeParent).toBe(join(subWt.repoRoot, 'apps', 'web'));
    expect(s1.worktreeBranch).toBe(subWt.branch);
    const forked = store.forkSession(s1.id);
    expect(forked.session.worktreeParent).toBe(s1.worktreeParent);
    expect(forked.session.worktreeBranch).toBe(s1.worktreeBranch);
    expect(store.countSessionsByWorkspace(subWt.worktreePath)).toBe(2);
    store.deleteSession(forked.session.id);
    expect(store.countSessionsByWorkspace(subWt.worktreePath)).toBe(1);
    store.deleteSession(s1.id);
    expect(store.countSessionsByWorkspace(subWt.worktreePath)).toBe(0);
    store.db.close();

    await removeSessionWorktree(subWt.worktreePath, wtRoot);
    expect(existsSync(subWt.worktreeRoot)).toBe(false);
    await removeSessionWorktree(wt.worktreePath, wtRoot);
    expect(existsSync(wt.worktreePath)).toBe(false);
  });
});

describe('Git 工作台同步和勾选提交', () => {
  const runGit = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const identify = (cwd: string) => {
    runGit(cwd, 'config', 'user.name', 'Kaze Test');
    runGit(cwd, 'config', 'user.email', 'test@kaze.local');
  };

  it('根据勾选文件生成提交消息，保留原来的 HEAD 和暂存区', async () => {
    const repo = makeTempDir();
    runGit(repo, 'init', '-b', 'main');
    identify(repo);
    writeFileSync(join(repo, 'app.ts'), 'export const limit = 1;\n');
    await gitCommit(repo, 'initial', ['app.ts']);
    writeFileSync(join(repo, 'app.ts'), 'export const limit = 5;\nconst token = "sk-123456789012345678901234";\n');
    writeFileSync(join(repo, 'unselected.ts'), 'export const unselected = true;\n');
    writeFileSync(join(repo, '.env'), 'PRIVATE_VALUE=not-for-the-model');
    runGit(repo, 'add', 'unselected.ts');
    const before = runGit(repo, 'status', '--short');
    const head = runGit(repo, 'rev-parse', 'HEAD');
    const store = new Store(':memory:');
    try {
      const session = store.createSession('kaze', 'fixture', repo);
      const requests: string[] = [];
      const usage: unknown[][] = [];
      const app = createApp({
        token: 'test-token', store,
        gateway: {
          resolve: () => ({ provider: 'fixture' }),
          apiKey: () => 'fixture-key',
          record: (_response: unknown, ...args: unknown[]) => usage.push(args),
          models: {
            completeSimple: async (_model: unknown, context: { messages: { content: string }[] }) => {
              requests.push(context.messages[0].content);
              return { stopReason: 'stop', content: [{ type: 'text', text: '```text\n提高应用限额\n```' }] };
            },
          },
        },
      } as unknown as Parameters<typeof createApp>[0]);
      const draft = (paths: string[]) => app.request(`/sessions/${session.id}/git/commit-message`, {
        method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
        body: JSON.stringify({ paths }),
      });
      expect((await draft([])).status).toBe(400);
      expect((await draft(['stale.ts'])).status).toBe(400);
      const response = await draft(['app.ts', '.env']);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ message: '提高应用限额' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain('+export const limit = 5;');
      expect(requests[0]).not.toContain('sk-123456');
      expect(requests[0]).not.toContain('unselected.ts');
      expect(requests[0]).not.toContain('not-for-the-model');
      expect(usage).toEqual([['commit-message', 'kaze-small', session.id]]);
      expect(runGit(repo, 'rev-parse', 'HEAD')).toBe(head);
      expect(runGit(repo, 'status', '--short')).toBe(before);
    } finally {
      store.db.close();
    }
  });

  it('只提交勾选的修改、重命名和新文件，保留原本的暂存及未选文件', async () => {
    const repo = makeTempDir();
    runGit(repo, 'init', '-b', 'main');
    identify(repo);
    for (const file of ['other.ts', 'original.ts', 'selected.ts']) writeFileSync(join(repo, file), `${file}\n`);
    runGit(repo, 'add', '-A');
    runGit(repo, 'commit', '-m', 'initial');
    runGit(repo, 'mv', 'original.ts', '重命名.ts');
    writeFileSync(join(repo, 'other.ts'), 'staged change\n');
    runGit(repo, 'add', 'other.ts');
    writeFileSync(join(repo, 'selected.ts'), 'selected change\n');
    writeFileSync(join(repo, 'new [1].ts'), 'selected new file\n');
    writeFileSync(join(repo, 'new 1.ts'), 'unselected new file\n');

    expect((await gitStatus(repo)).files.find((file) => file.path === '重命名.ts')).toMatchObject({ previousPath: 'original.ts', status: 'R', staged: true });
    await expect(gitCommit(repo, 'empty selection', [])).rejects.toThrow('勾选');
    await gitCommit(repo, 'only selected files', ['selected.ts', '重命名.ts', 'new [1].ts']);

    expect(runGit(repo, 'show', 'HEAD:other.ts')).toBe('other.ts');
    expect(runGit(repo, 'diff', '--cached', '--name-only')).toBe('other.ts');
    expect(runGit(repo, 'show', 'HEAD:selected.ts')).toBe('selected change');
    expect(runGit(repo, 'show', 'HEAD:重命名.ts')).toBe('original.ts');
    expect(runGit(repo, 'show', 'HEAD:new [1].ts')).toBe('selected new file');
    expect(runGit(repo, 'ls-tree', '--name-only', 'HEAD')).not.toContain('original.ts');
    expect(runGit(repo, 'ls-files', '--others', '--exclude-standard')).toBe('new 1.ts');

    runGit(repo, 'config', 'commit.gpgsign', 'true');
    runGit(repo, 'config', 'gpg.program', 'kaze-test-missing-gpg');
    await expect(gitCommit(repo, 'forced signing error', ['new 1.ts'])).rejects.toThrow('提交失败');
    expect(runGit(repo, 'diff', '--cached', '--name-only')).toBe('other.ts');
    expect(runGit(repo, 'ls-files', '--others', '--exclude-standard')).toBe('new 1.ts');
  });

  it('对本地远端拉取快进、保留重叠文件，并向配置的上游分支推送', async () => {
    const remote = makeTempDir();
    const local = makeTempDir();
    const peer = makeTempDir();
    runGit(remote, 'init', '--bare', '-b', 'main');
    runGit(local, 'init', '-b', 'work');
    identify(local);
    runGit(local, 'remote', 'add', 'team', remote);
    await expect(gitPull(local)).rejects.toThrow('没有上游');
    writeFileSync(join(local, 'app.ts'), 'initial');
    await gitCommit(local, 'initial', ['app.ts']);
    runGit(local, 'push', '-u', 'team', 'work:main');
    runGit(peer, 'clone', remote, '.');
    identify(peer);
    writeFileSync(join(peer, 'app.ts'), 'remote one');
    await gitCommit(peer, 'remote edit', ['app.ts']);
    runGit(peer, 'push');

    expect(await gitPull(local)).toEqual({ branch: 'work', upstream: 'team/main', updated: true });
    expect(await gitPull(local)).toMatchObject({ updated: false });
    expect(readFileSync(join(local, 'app.ts'), 'utf8')).toBe('remote one');

    writeFileSync(join(local, 'app.ts'), 'local working change');
    writeFileSync(join(peer, 'app.ts'), 'remote two');
    await gitCommit(peer, 'remote edit again', ['app.ts']);
    runGit(peer, 'push');
    await expect(gitPull(local)).rejects.toThrow('重叠');
    expect(readFileSync(join(local, 'app.ts'), 'utf8')).toBe('local working change');
    expect((await gitStatus(local)).behind).toBe(1);

    await gitCommit(local, 'local edit', ['app.ts']);
    await expect(gitPull(local)).rejects.toThrow('分叉');
    runGit(local, 'merge', '-s', 'ours', 'team/main');
    expect(await gitPushBranch(local)).toMatchObject({ remote: 'team', branch: 'main' });
    expect(runGit(remote, 'rev-parse', 'main')).toBe(runGit(local, 'rev-parse', 'HEAD'));
    expect(runGit(local, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('team/main');
  }, process.platform === 'win32' ? 60_000 : 20_000);
});

describe('7. 层级化项目规范（.claude/rules + 子目录 AGENTS.md）与确定性 Hooks', () => {
  it('加载根目录 .claude/rules、按需单次注入子目录 AGENTS.md，并执行 postEdit / preStop Hooks', async () => {
    const dir = makeTempDir('kaze-rules-');
    writeFileSync(join(dir, 'AGENTS.md'), '全局根规范：使用 TypeScript');
    mkdirSync(join(dir, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'rules', 'api.md'), '---\ndescription: API 层规范\n---\n所有路由返回 JSON');
    mkdirSync(join(dir, 'packages', 'web'), { recursive: true });
    writeFileSync(join(dir, 'packages', 'web', 'AGENTS.md'), '前端专属规范：禁止硬编码颜色');
    writeFileSync(join(dir, 'packages', 'web', 'view.ts'), 'export const color = "var(--accent)";\n');

    // 配置 postEdit（自动追加格式化注释）与 preStop 门禁
    mkdirSync(join(dir, '.kaze'), { recursive: true });
    writeFileSync(join(dir, 'fmt.mjs'), "import fs from 'node:fs'; const f = process.argv[2]; const s = fs.readFileSync(f, 'utf-8'); if (!s.endsWith('// formatted\\n')) fs.writeFileSync(f, s.trimEnd() + '\\n// formatted\\n');\n");
    writeFileSync(join(dir, 'gate.mjs'), "import fs from 'node:fs'; if (fs.readFileSync('packages/web/view.ts', 'utf-8').includes('FORBIDDEN')) process.exit(1);\n");
    writeFileSync(join(dir, '.kaze', 'hooks.json'), JSON.stringify({
      postEdit: [{ glob: '*.ts', command: 'node fmt.mjs {{file}}' }],
      preStop: [{ command: 'node gate.mjs' }],
    }));

    const ws = new Workspace(dir);
    const rootRules = projectInstructions(ws);
    expect(rootRules?.text).toContain('全局根规范');
    expect(rootRules?.text).toContain('所有路由返回 JSON');

    const store = new Store(join(dir, 'hooks.db'));
    const changes = new Changes(store.db);
    const readHashes = new Map<string, string>();
    const seenRuleDirs = new Set<string>();
    const tools = workspaceTools({
      sessionId: 's1',
      workspace: ws,
      changes,
      readHashes,
      seenRuleDirs,
      confirm: async () => true,
    });
    const readTool = tools.find((t) => t.name === 'read_file')!;
    const editTool = tools.find((t) => t.name === 'edit_file')!;

    // 第一次读子目录文件注入子目录 AGENTS.md，第二次不再重复注入
    const r1 = (await readTool.execute('r1', { path: 'packages/web/view.ts' })).content[0] as { text: string };
    expect(r1.text).toContain('前端专属规范：禁止硬编码颜色');
    const r2 = (await readTool.execute('r2', { path: 'packages/web/view.ts' })).content[0] as { text: string };
    expect(r2.text).not.toContain('前端专属规范：禁止硬编码颜色');

    // 编辑文件触发 postEdit 自动格式化，且更新 readHashes 后可紧接着继续第二次编辑而不误报外部覆盖
    await editTool.execute('e1', {
      path: 'packages/web/view.ts',
      old_text: 'export const color = "var(--accent)";',
      new_text: 'export const color = "FORBIDDEN";',
    });
    expect(readFileSync(join(dir, 'packages', 'web', 'view.ts'), 'utf-8')).toContain('// formatted');

    // 此时 preStop 门禁会拦截 FORBIDDEN
    const gateFail = await runPreStopHooks(ws, { confirm: async () => true });
    expect(gateFail.status).toBe('failed');
    expect(await runPreStopHooks(ws, { confirm: async () => false })).toEqual({ status: 'skipped', failures: [], skipped: ['node gate.mjs'] });

    // 紧接着第二次 edit_file 修复（验证 postEdit 没有破坏 readHashes）
    await editTool.execute('e2', {
      path: 'packages/web/view.ts',
      old_text: 'export const color = "FORBIDDEN";',
      new_text: 'export const color = "var(--text)";',
    });
    const gatePass = await runPreStopHooks(ws, { confirm: async () => true });
    expect(gatePass.status).toBe('passed');
    store.db.close();
  });
});

describe('工程会话从引用文件到交付复验', () => {
  it.each([true, false])('首个模型请求已收到引用，第二次修复后复验（通过：%s）', async (passes) => {
    const dir = makeTempDir();
    mkdirSync(join(dir, '.kaze'));
    writeFileSync(join(dir, 'input.ts'), 'const omitted = 1;\nconst selected = 2;\nconst after = 3;');
    writeFileSync(join(dir, 'verify.mjs'), [
      'import { appendFileSync, readFileSync } from "node:fs";',
      'appendFileSync("checks.log", "checked\\n");',
      'if (readFileSync("output.txt", "utf8") !== "fixed") process.exit(1);',
    ].join('\n'));
    writeFileSync(join(dir, '.kaze', 'hooks.json'), JSON.stringify({ preStop: [{ command: 'node verify.mjs' }] }));

    const store = new Store(':memory:');
    const model = { api: 'openai-completions', provider: 'fixture', id: 'fixture', name: 'fixture', input: ['text'], contextWindow: 128_000, maxTokens: 16_000 } as Model<'openai-completions'>;
    const events: ChatEvent[] = [];
    const requests: string[] = [];
    const replies: AssistantMessage['content'][] = [
      [{ type: 'thinking', thinking: '核对指定行段' }, { type: 'text', text: '先读取对应行。' },
        { type: 'toolCall', id: 'read', name: 'read_file', arguments: { path: 'input.ts:2-2' } }],
      ...['first', 'repair 1', passes ? 'fixed' : 'repair 2'].flatMap((content, i): AssistantMessage['content'][] => [
        [{ type: 'toolCall', id: `write-${i}`, name: 'write_file', arguments: { path: 'output.txt', content } }],
        [{ type: 'text', text: `回复 ${i}` }],
      ]),
    ];
    const gateway = {
      apiKey: () => undefined, resolveRef: () => model, clampThinking: () => 'off', record() {},
      streamFn(_model: unknown, context: unknown) {
        requests.push(JSON.stringify(context));
        const content = replies.shift()!;
        const stopReason = content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop';
        const message: AssistantMessage = {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id, content, stopReason,
          usage: { input: requests.length, output: 1, cacheRead: 2, cacheWrite: 3, totalTokens: requests.length + 6, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(),
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        content.forEach((part, contentIndex) => {
          if (part.type === 'text') stream.push({ type: 'text_delta', contentIndex, delta: part.text, partial: message });
          if (part.type === 'thinking') stream.push({ type: 'thinking_delta', contentIndex, delta: part.thinking, partial: message });
        });
        stream.push({ type: 'done', reason: stopReason, message });
        return stream;
      },
    };
    try {
      const deps = {
        store, changes: new Changes(store.db), gateway,
        config: { get: () => ({ approval: 'full', thinking: 'off', sandbox: { enabled: false } }) },
        notes: {}, journal: {}, approvals: { request: async () => true }, memory: { agent: 'Kaze', snapshot: () => null },
      } as unknown as RuntimeDeps;
      const runtime = new Runtime(deps);
      const session = store.createSession('kaze', 'fixture', dir);
      const userText = '读取引用并输出结果\n\n引用的文件：\n- input.ts:2-2\n- missing.ts';
      await runtime.chat(session.id, userText, (event) => events.push(event));

      expect(requests[0]).toContain('const selected = 2;');
      expect(requests[0]).not.toContain('const omitted');
      expect(requests[0]).not.toContain('const after');
      expect(requests[0]).toContain('读取失败');
      expect(readFileSync(join(dir, 'checks.log'), 'utf8')).toBe('checked\nchecked\nchecked\n');
      const result = passes ? 'passed' : 'failed';
      expect(events.filter((e) => e.type === 'verification').map((e) => e.state)).toEqual([
        'checking', 'repairing', 'checking', 'repairing', 'checking', result,
      ]);
      expect(events.at(-1)?.type).toBe('done');
      const history = new Runtime(deps).displayMessages(session.id);
      // 工具往返合并成一轮，窗口用量只取最后一次调用，含缓存读写。
      expect(events.filter((e) => e.type === 'usage').at(-1)?.lastCallTokens).toBe(requests.length + 6);
      expect(history.at(-1)?.usage?.lastCallTokens).toBe(requests.length + 6);
      expect(history.at(-1)?.usage?.output).toBe(requests.length);
      expect(history.filter((m) => m.role === 'user').map((m) => m.text)).toEqual([userText]);
      expect(history.at(-1)?.verification?.state).toBe(result);
      expect(history.at(-1)?.text).toContain('回复 2');
      expect(history.at(-1)?.parts?.slice(0, 4)).toMatchObject([
        { kind: 'thinking', text: '核对指定行段' }, { kind: 'text', text: '先读取对应行。' },
        { kind: 'tool', name: 'read_file', status: 'done', path: 'input.ts:2', detail: '第 2–2 行，共 3 行' },
        { kind: 'tool', name: 'write_file', status: 'done' },
      ]);
    } finally {
      store.db.close();
    }
  });
});

describe('8. @ 文件模糊搜索路由与运行中插话纠偏接口（/files /mode /steer）', () => {
  it('支持子序列模糊匹配、保留 :start-end 行号后缀，并正确切换会话模式与返回插话空闲提示', async () => {
    const dir = makeTempDir('kaze-http-');
    mkdirSync(join(dir, 'src', 'workspace'), { recursive: true });
    writeFileSync(join(dir, 'src', 'workspace', 'tools.ts'), 'export const ok = 1;\n');
    writeFileSync(join(dir, 'src', 'app.tsx'), 'export const App = () => null;\n');

    const store = new Store(join(dir, 'http.db'));
    const sess = store.createSession('kaze', 'HTTP 测试', dir);
    const reloaded: string[] = [];
    const app = createApp({
      token: 'test-tok',
      store,
      runtime: {
        reload: (id: string) => { reloaded.push(id); },
        steer: () => false,
      } as never,
      groupChat: { groupOf: () => undefined } as never,
      agents: { resolve: () => ({ id: 'kaze' }) } as never,
    } as never);
    const auth = { authorization: 'Bearer test-tok' };

    // 字符子序列模糊搜索 wksptl + 行段后缀 :10-25
    const rFiles = await app.request(`/sessions/${sess.id}/files?q=${encodeURIComponent('@wksptl:10-25')}`, { headers: auth });
    expect(rFiles.status).toBe(200);
    const { files } = await rFiles.json() as { files: string[] };
    expect(files).toContain('src/workspace/tools.ts:10-25');

    // 切换 Plan Mode
    const rMode = await app.request(`/sessions/${sess.id}/mode`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'plan' }),
    });
    expect(rMode.status).toBe(200);
    expect(store.getSession(sess.id)?.interactionMode).toBe('plan');
    expect(reloaded).toEqual([sess.id]);

    // 空闲时调用 /steer 返回 idle: true，让前端平滑回退为新开一轮发送
    const rSteer = await app.request(`/sessions/${sess.id}/steer`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '顺便把单测也补了', mode: 'steer' }),
    });
    expect(rSteer.status).toBe(200);
    expect(await rSteer.json()).toEqual({ ok: false, idle: true, mode: 'steer' });
    store.db.close();
  });

  it('同一个 Worktree 下支持开多个对话、查分支并整组删除清理目录', async () => {
    const repo = makeTempDir('kaze-wt-http-repo-');
    const dataDir = makeTempDir('kaze-wt-http-data-');
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@kaze.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Kaze Test'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), '# demo\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const store = new Store(join(dataDir, 'kaze.db'));
    const app = createApp({
      token: 'wt-tok',
      store,
      dataDir,
      runtime: {
        isBusy: () => false,
        deleteSession: (id: string) => { store.deleteSession(id); return null; },
      } as never,
      groupChat: { groupOf: () => undefined } as never,
      agents: { resolve: () => ({ id: 'kaze' }) } as never,
    } as never);
    const auth = { authorization: 'Bearer wt-tok', 'content-type': 'application/json' };

    // 1. 查询本地分支列表
    const rBranches = await app.request(`/git/branches?workspace=${encodeURIComponent(repo)}`, { headers: auth });
    expect(rBranches.status).toBe(200);
    const branchInfo = await rBranches.json() as { isRepo: boolean; current: string | null; branches: string[] };
    expect(branchInfo.isRepo).toBe(true);
    expect(branchInfo.branches.length).toBeGreaterThan(0);

    // 2. 创建独立 Worktree（自定义分支名与基于分支）
    const rCreate1 = await app.request('/sessions', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ workspace: repo, worktree: true, branch: 'feat/multi-chat', baseRef: branchInfo.current ?? undefined }),
    });
    expect(rCreate1.status).toBe(200);
    const s1 = await rCreate1.json() as { id: string; workspace: string; worktreeParent: string | null; worktreeBranch: string | null };
    expect(s1.worktreeBranch).toBe('feat/multi-chat');
    expect(s1.worktreeParent).toBeTruthy();
    expect(existsSync(s1.workspace)).toBe(true);

    // 3. 在同一个已有 Worktree 目录下开第二个会话（不传 worktree: true）
    const rCreate2 = await app.request('/sessions', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ workspace: s1.workspace }),
    });
    expect(rCreate2.status).toBe(200);
    const s2 = await rCreate2.json() as { id: string; workspace: string; worktreeParent: string | null; worktreeBranch: string | null };
    expect(s2.workspace).toBe(s1.workspace);
    expect(s2.worktreeParent).toBe(s1.worktreeParent);
    expect(s2.worktreeBranch).toBe('feat/multi-chat');
    expect(store.countSessionsByWorkspace(s1.workspace)).toBe(2);

    // 4. 整组删除 Worktree 及其下全部会话并清理目录
    const rDel = await app.request('/worktrees', {
      method: 'DELETE',
      headers: auth,
      body: JSON.stringify({ workspace: s1.workspace }),
    });
    expect(rDel.status).toBe(200);
    expect(await rDel.json()).toEqual({ ok: true, deletedSessions: 2 });
    expect(store.countSessionsByWorkspace(s1.workspace)).toBe(0);
    expect(existsSync(s1.workspace)).toBe(false);
    store.db.close();
  });
});

describe('9. 模型早停（仅吐少量思考/空内容）与流中途断连分类判定', () => {
  const mkMsg = (patch: Record<string, unknown>) => ({
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    usage: { input: 100, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 102, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...patch,
  }) as never;

  it('准确识别仅吐 3 个字思考就停、空内容、流中途断连，且不误判正常回复/工具调用/鉴权错误', () => {
    // 典型现象：仅输出 3 字思考「The」后突然停止（无正文无工具）
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'thinking', thinking: 'The' }], stopReason: 'stop' }))?.kind).toBe('empty');
    // 思考耗尽输出上限
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'thinking', thinking: 'Let me think...' }], stopReason: 'length' }))?.kind).toBe('output_limit');
    // 流中途闪断错误
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'thinking', thinking: 'The' }], stopReason: 'error', errorMessage: 'Stream ended without finish_reason' }))?.kind).toBe('transient_error');
    expect(isRetryableStreamError('Anthropic stream ended before message_stop')).toBe(true);
    expect(isRetryableStreamError('401 Unauthorized: invalid_api_key')).toBe(false);
    // 正常正文、工具调用、用户主动停止、鉴权报错都不应被判定为可重试早停
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'thinking', thinking: 'The' }, { type: 'text', text: '好的，已经整理完毕。' }], stopReason: 'stop' }))).toBeNull();
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'toolCall', id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } }], stopReason: 'toolUse' }))).toBeNull();
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'thinking', thinking: 'The' }], stopReason: 'aborted' }))).toBeNull();
    expect(classifyPrematureStop(mkMsg({ content: [], stopReason: 'error', errorMessage: '401 invalid_api_key' }))).toBeNull();
  });

  it('思考耗尽输出后降档，保留已经完成的工具结果，下一轮恢复原档位', async () => {
    const store = new Store(':memory:');
    const model = { api: 'openai-completions', provider: 'fixture', id: 'fixture', name: 'fixture', reasoning: true, input: ['text'], contextWindow: 128_000, maxTokens: 16_000 } as Model<'openai-completions'>;
    const requests: { reasoning?: string; context: string }[] = [];
    const replies = [
      mkMsg({ content: [{ type: 'toolCall', id: 'todo-1', name: 'todo_write', arguments: { todos: [{ text: '核对数据', status: 'pending' }] } }], stopReason: 'toolUse' }),
      mkMsg({ content: [{ type: 'thinking', thinking: '第一次思考超限' }], stopReason: 'length' }),
      mkMsg({ content: [{ type: 'thinking', thinking: '第二次思考超限' }], stopReason: 'length' }),
      mkMsg({ content: [{ type: 'text', text: '已核对' }] }),
      mkMsg({ content: [{ type: 'text', text: '下一轮' }] }),
    ];
    const gateway = {
      apiKey: () => undefined, resolveRef: () => model, clampThinking: () => 'high', thinkingLevels: () => ['off', 'low', 'high'], record() {},
      streamFn(_model: unknown, context: unknown, options?: { reasoning?: string }) {
        requests.push({ reasoning: options?.reasoning, context: JSON.stringify(context) });
        const message = replies.shift()! as AssistantMessage;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: message.stopReason as 'toolUse' | 'length' | 'stop', message });
        return stream;
      },
    };
    try {
      const session = store.createSession('kaze', 'fixture');
      const runtime = new Runtime({
        store, gateway, config: { get: () => ({ thinking: 'high' }) },
        notes: {}, journal: {}, approvals: {}, memory: { agent: 'Kaze', snapshot: () => null },
      } as unknown as RuntimeDeps);
      const events: ChatEvent[] = [];
      await runtime.chat(session.id, '核对数据', (event) => events.push(event), { hidden: true });
      await runtime.chat(session.id, '下一步', () => {}, { hidden: true });

      expect(requests.map((request) => request.reasoning)).toEqual(['high', 'high', 'low', undefined, 'high']);
      expect(events.filter((event) => event.type === 'tool' && event.state === 'start')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'retry')).toHaveLength(2);
      expect(events.some((event) => event.type === 'error')).toBe(false);
      expect(requests[3].context).toContain('"role":"toolResult"');
      expect(requests[3].context).not.toContain('思考超限');
    } finally { store.db.close(); }
  });
});
