import { afterEach, describe, expect, it } from 'vitest';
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
import { PLAN_MODE_TOOLS, classifyPrematureStop, isRetryableStreamError } from '../src/agent/runtime.ts';
import { LspManager } from '../src/workspace/lsp.ts';
import { createSessionWorktree, gitCommit, gitDiff, gitStatus, inspectManagedWorktree, removeSessionWorktree } from '../src/workspace/git.ts';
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
    expect(gateFail.ok).toBe(false);

    // 紧接着第二次 edit_file 修复（验证 postEdit 没有破坏 readHashes）
    await editTool.execute('e2', {
      path: 'packages/web/view.ts',
      old_text: 'export const color = "FORBIDDEN";',
      new_text: 'export const color = "var(--text)";',
    });
    const gatePass = await runPreStopHooks(ws, { confirm: async () => true });
    expect(gatePass.ok).toBe(true);
    store.db.close();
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
    expect(classifyPrematureStop(mkMsg({ content: [{ type: 'thinking', thinking: 'Let me think...' }], stopReason: 'length' }))?.kind).toBe('empty');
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
});
