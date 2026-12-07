import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace } from '../src/workspace/workspace.ts';
import { fastFind, fastGrep, findRipgrep } from '../src/workspace/search.ts';
import { quickDiagnose } from '../src/workspace/diagnostics.ts';
import { ProcessManager } from '../src/workspace/processes.ts';
import { runCommand } from '../src/workspace/command.ts';
import { applyHunk, workspaceTools, type Activity } from '../src/workspace/tools.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Store } from '../src/store.ts';
import { buildTools } from '../src/agent/tools.ts';
import { buildSeatbeltProfile, isRoutineDevCommand, sandboxInfo } from '../src/workspace/sandbox.ts';
import { parallelLayers, type TaskStep } from '../src/group/orchestrator.ts';
import { applyWorktreeBack, createStepWorktree, probeGitWorktree, removeStepWorktree } from '../src/workspace/worktree.ts';

const dirs: string[] = [];
const managers: ProcessManager[] = [];

function makeTempDir(prefix = 'kaze-harness-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const pm of managers.splice(0)) pm.stopAll();
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* Windows 文件锁兜底 */ }
  }
});

describe('1. 只读工具并发标记（executionMode）', () => {
  it('只读工具为 parallel，写与命令工具为 sequential', () => {
    const dir = makeTempDir();
    const store = new Store(join(dir, 'test.db'));
    const changes = new Changes(store.db);
    const pm = new ProcessManager();
    managers.push(pm);
    const ws = new Workspace(dir);
    const wTools = workspaceTools({
      sessionId: 's1',
      workspace: ws,
      changes,
      processes: pm,
      confirm: async () => true,
    });
    const byName = new Map(wTools.map((t) => [t.name, t.executionMode]));
    for (const ro of ['list_files', 'find_files', 'grep', 'read_file', 'read_process', 'list_processes']) {
      expect(byName.get(ro), `${ro} 应为 parallel`).toBe('parallel');
    }
    for (const rw of ['edit_file', 'write_file', 'run_command', 'start_background', 'stop_process']) {
      expect(byName.get(rw), `${rw} 应为 sequential`).toBe('sequential');
    }

    const aTools = buildTools({
      sessionId: 's1',
      vault: () => null,
      index: () => null,
      journal: {} as never,
      confirm: async () => true,
      webSearchKey: () => 'fake',
      onWrite: () => {},
      memory: {} as never,
      runSubagent: async () => ({ text: 'ok', toolsCount: 1, durationMs: 10 }),
    });
    const aByName = new Map(aTools.map((t) => [t.name, t.executionMode]));
    for (const ro of ['search', 'read_note', 'list_notes', 'fetch_url', 'web_search', 'render_html', 'spawn_subagent']) {
      expect(aByName.get(ro), `${ro} 应为 parallel`).toBe('parallel');
    }
    for (const rw of ['write_note', 'edit_note', 'memory', 'todo_write']) {
      expect(aByName.get(rw), `${rw} 应为 sequential`).toBe('sequential');
    }
    store.db.close();
  });
});

describe('2. 异步搜索 + 多层级 .gitignore + 上下文行 + filesOnly', () => {
  it('正确遵守子目录 .gitignore 并支持上下文行与 filesOnly', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, '.gitignore'), '*.log\n');
    mkdirSync(join(dir, 'sub', 'generated'), { recursive: true });
    writeFileSync(join(dir, 'root.log'), 'needle in root log\n');
    writeFileSync(join(dir, 'sub', '.gitignore'), 'generated/\n!keep.log\n');
    writeFileSync(join(dir, 'sub', 'generated', 'out.ts'), 'const needle = 1;\n');
    writeFileSync(join(dir, 'sub', 'keep.log'), 'needle in kept log\n');
    writeFileSync(join(dir, 'sub', 'code.ts'), 'line1\nconst needle = 42;\nline3\nline4\n');

    const ws = new Workspace(dir);
    const found = await fastFind(ws, '*', '', 200, { engine: 'js' });
    expect(found.files).toContain('sub/code.ts');
    expect(found.files).toContain('sub/keep.log');
    expect(found.files).not.toContain('root.log');
    expect(found.files).not.toContain('sub/generated/out.ts');

    const filesOnly = await fastGrep(ws, 'needle', { filesOnly: true, engine: 'js' });
    expect(filesOnly.hits.sort()).toEqual(['sub/code.ts', 'sub/keep.log']);
    expect(filesOnly.files).toBe(2);

    const withCtx = await fastGrep(ws, 'needle', { path: 'sub/code.ts', context: 1, engine: 'js' });
    expect(withCtx.hits).toEqual([
      'sub/code.ts-1- line1',
      'sub/code.ts:2: const needle = 42;',
      'sub/code.ts-3- line3',
    ]);

    // 无效正则自动降级为纯文本匹配
    const invalidRe = await fastGrep(ws, 'needle = [unclosed', { path: 'sub/code.ts', engine: 'js' });
    expect(invalidRe.hits).toEqual([]);
    expect(invalidRe.literal).toBe(true);
  });

  it.skipIf(!findRipgrep())('rg 保留带数字和连字符的路径，并按正则匹配前瞻', async () => {
    const dir = makeTempDir();
    const file = 'handler-123-处理.ts';
    writeFileSync(join(dir, file), 'before\nneedle!\nafter\n');
    const ws = new Workspace(dir);
    const result = await fastGrep(ws, 'needle', { context: 1, engine: 'rg' });
    expect(result).toMatchObject({ engine: 'rg', files: 1, partial: false,
      hits: [`${file}-1- before`, `${file}:2: needle!`, `${file}-3- after`] });
    expect(await fastGrep(ws, 'needle(?=!)', { filesOnly: true, engine: 'rg' })).toMatchObject({ files: 1, hits: [file] });
  });
});

describe('3. 后台常驻进程管理（start_background / read_process / stop_process）', () => {
  it('启动本地 HTTP 服务、提取 localhost URL、增量读日志并干净停止', async () => {
    const dir = makeTempDir();
    const spillDir = join(dir, 'logs');
    const pm = new ProcessManager({ spillDir });
    managers.push(pm);

    const script = join(dir, 'srv.mjs');
    writeFileSync(script, [
      "import http from 'node:http';",
      "const s = http.createServer((req, res) => { console.log('REQ:' + req.url); res.end('ok'); });",
      "s.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + s.address().port); });",
    ].join('\n'));

    const started = await pm.start({
      sessionId: 'sess-bg',
      command: 'node srv.mjs',
      cwd: dir,
      waitMs: 8_000,
    });
    expect(started.info.status).toBe('running');
    expect(started.info.urls.length).toBeGreaterThan(0);
    const url = started.info.urls[0];
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // 发一个真实请求验证服务在线且能增量读到新日志
    const res = await fetch(`${url}/ping`);
    expect(await res.text()).toBe('ok');
    await new Promise((r) => setTimeout(r, 150));

    const delta = pm.read('sess-bg', started.info.id, { offset: started.nextOffset });
    expect(delta.output).toContain('REQ:/ping');
    expect(pm.list('sess-bg')).toHaveLength(1);

    const stopped = pm.stop('sess-bg', started.info.id);
    expect(stopped.status).toBe('stopped');
  });
});

describe('4. 文件编辑增强（edits[] 原子多处替换、行尾空白容错、外部修改防覆盖、语法诊断）', () => {
  it('edits[] 原子多处替换，任一失败整次不落盘', async () => {
    const dir = makeTempDir();
    const store = new Store(join(dir, 'test.db'));
    const changes = new Changes(store.db);
    const ws = new Workspace(dir);
    const file = join(dir, 'sample.ts');
    writeFileSync(file, 'const a = 1;\nconst b = 2;\n');

    const readHashes = new Map<string, string>();
    const tools = workspaceTools({ sessionId: 's1', workspace: ws, changes, readHashes, confirm: async () => true });
    const readTool = tools.find((t) => t.name === 'read_file')!;
    const editTool = tools.find((t) => t.name === 'edit_file')!;

    await readTool.execute('r1', { path: 'sample.ts' });

    // 第二处不存在：整次失败，第一处也不写入
    await expect(editTool.execute('e1', {
      path: 'sample.ts',
      edits: [
        { old_text: 'const a = 1;', new_text: 'const a = 10;' },
        { old_text: 'const notExist = 0;', new_text: 'const x = 0;' },
      ],
    })).rejects.toThrow(/第 2\/2 处替换失败/);
    expect(readFileSync(file, 'utf-8')).toBe('const a = 1;\nconst b = 2;\n');

    // 两处都合法：一次原子完成
    await editTool.execute('e2', {
      path: 'sample.ts',
      edits: [
        { old_text: 'const a = 1;', new_text: 'const a = 10;' },
        { old_text: 'const b = 2;', new_text: 'const b = 20;' },
      ],
    });
    expect(readFileSync(file, 'utf-8')).toBe('const a = 10;\nconst b = 20;\n');

    // 外部修改防覆盖校验
    writeFileSync(file, 'const a = 999;\nconst b = 20;\n');
    await expect(editTool.execute('e3', {
      path: 'sample.ts',
      old_text: 'const b = 20;',
      new_text: 'const b = 30;',
    })).rejects.toThrow(/已被外部修改/);

    // 重新 read_file 后允许继续改
    await readTool.execute('r2', { path: 'sample.ts' });
    await editTool.execute('e4', {
      path: 'sample.ts',
      old_text: 'const b = 20;',
      new_text: 'const b = 30;',
    });
    expect(readFileSync(file, 'utf-8')).toBe('const a = 999;\nconst b = 30;\n');
    store.db.close();
  });

  it('行尾空白保守容错与快速语法诊断', async () => {
    const res = applyHunk('function hi() {   \n  return 1;\t\n}\n', 'function hi() {\n  return 1;\n}', 'function hi() {\n  return 2;\n}', false, 'a.ts');
    expect(res.fuzzy).toBe(true);
    expect(res.next).toContain('return 2;');

    const dir = makeTempDir();
    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{ "a": }');
    expect((await quickDiagnose(badJson, '{ "a": }')).ok).toBe(false);
    expect((await quickDiagnose(badJson, '{ "a": 1 }')).ok).toBe(true);

    const badTs = join(dir, 'bad.ts');
    writeFileSync(badTs, 'const x: number = ;');
    expect((await quickDiagnose(badTs, 'const x: number = ;')).ok).toBe(false);
    expect((await quickDiagnose(badTs, 'const x: number = 1;')).ok).toBe(true);
  });
});

describe('5. 命令超长输出自动落盘（Spill-to-Disk）', () => {
  it('超过截断阈值时把完整输出落盘到 spillDir 并在结果中返回路径', async () => {
    const dir = makeTempDir();
    const spillDir = join(dir, 'command-logs');
    writeFileSync(join(dir, 'gen.mjs'), "for (let i = 1; i <= 1200; i++) console.log('LINE-' + String(i).padStart(4, '0') + '-' + 'x'.repeat(30));\n");
    const r = await runCommand({
      command: 'node gen.mjs',
      cwd: dir,
      timeoutMs: 15_000,
      spillDir,
    });
    expect(r.status).toBe('done');
    expect(r.spillPath).toBeTruthy();
    expect(r.output).toContain(r.spillPath!);
    expect(existsSync(r.spillPath!)).toBe(true);
    const full = readFileSync(r.spillPath!, 'utf-8');
    expect(full).toContain('LINE-0001-');
    expect(full).toContain('LINE-0600-');
    expect(full).toContain('LINE-1200-');
  });
});

describe('6. DAG 并行波次 + Git Worktree 隔离合并 + 只读子 Agent', () => {
  it('parallelLayers 把不同成员的无依赖步骤编入同一并行波次，同成员串行，且能打破环依赖', () => {
    const mk = (id: string, assignee: string, dependsOn: string[] = []): TaskStep => ({
      id, title: id, assignee, task: id, criteria: ['ok'], dependsOn, status: 'pending',
    });
    const waves = parallelLayers([
      mk('s1', 'fe'),
      mk('s2', 'be'),
      mk('s3', 'qa', ['s1', 's2']),
      mk('s4', 'fe', ['s3']),
    ]);
    expect(waves.map((w) => w.map((s) => s.id))).toEqual([['s1', 's2'], ['s3'], ['s4']]);

    // 同一个成员的两个无依赖步骤按波次串行，避免自己和自己竞态
    const samePerson = parallelLayers([mk('p1', 'dev'), mk('p2', 'dev')]);
    expect(samePerson.map((w) => w.map((s) => s.id))).toEqual([['p1'], ['p2']]);

    // 环依赖也能正常终止不丢步
    const cyclic = parallelLayers([mk('a', 'fe', ['b']), mk('b', 'be', ['a'])]);
    expect(cyclic.flat().map((s) => s.id).sort()).toEqual(['a', 'b']);
  });

  it('Git Worktree 隔离并行修改、无冲突合并与同文件冲突检测', async () => {
    const repo = makeTempDir('kaze-wt-repo-');
    const wtBase = makeTempDir('kaze-wt-base-');
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@kaze.local'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Kaze Test'], { cwd: repo });
    writeFileSync(join(repo, 'base.txt'), 'hello\n');
    writeFileSync(join(repo, 'old.txt'), 'remove me\n');
    writeFileSync(join(repo, 'shared.txt'), 'orig\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    const probe = await probeGitWorktree(repo);
    expect(probe.ready).toBe(true);

    const wt1 = await createStepWorktree(probe.repoRoot!, wtBase, 's1');
    const wt2 = await createStepWorktree(probe.repoRoot!, wtBase, 's2');
    try {
      writeFileSync(join(wt1.workspacePath, 'a.txt'), 'from s1\n');
      writeFileSync(join(wt1.workspacePath, 'shared.txt'), 's1 version\n');
      writeFileSync(join(wt2.workspacePath, 'b.txt'), 'from s2\n');
      writeFileSync(join(wt2.workspacePath, 'shared.txt'), 's2 version\n');
      rmSync(join(wt2.workspacePath, 'old.txt'));

      const touched = new Set<string>();
      const m1 = await applyWorktreeBack(probe.repoRoot!, wt1.worktreeRoot, touched);
      const m2 = await applyWorktreeBack(probe.repoRoot!, wt2.worktreeRoot, touched);

      expect(m1.applied.sort()).toEqual(['a.txt', 'shared.txt']);
      expect(m1.conflicts).toEqual([]);
      expect(m2.applied).toEqual(['b.txt']);
      expect(m2.deleted).toEqual(['old.txt']);
      expect(m2.conflicts).toEqual(['shared.txt']);

      expect(readFileSync(join(repo, 'a.txt'), 'utf-8')).toBe('from s1\n');
      expect(readFileSync(join(repo, 'b.txt'), 'utf-8')).toBe('from s2\n');
      expect(readFileSync(join(repo, 'shared.txt'), 'utf-8')).toBe('s1 version\n');
      expect(existsSync(join(repo, 'old.txt'))).toBe(false);
    } finally {
      await removeStepWorktree(probe.repoRoot!, wt1.worktreeRoot);
      await removeStepWorktree(probe.repoRoot!, wt2.worktreeRoot);
    }
    expect(existsSync(wt1.worktreeRoot)).toBe(false);
    expect(existsSync(wt2.worktreeRoot)).toBe(false);
  });

  it('spawn_subagent 工具返回规范 subagent 活动卡片', async () => {
    const tools = buildTools({
      sessionId: 's1',
      vault: () => null,
      index: () => null,
      journal: {} as never,
      confirm: async () => true,
      webSearchKey: () => undefined,
      onWrite: () => {},
      memory: {} as never,
      runSubagent: async ({ mode, task }) => ({ text: `[${mode}] 结论：${task}`, toolsCount: 4, durationMs: 320 }),
    });
    const sub = tools.find((t) => t.name === 'spawn_subagent')!;
    const res = await sub.execute('call-1', { mode: 'review', task: '检查并发锁' });
    const act = (res.details as { activity?: Activity }).activity;
    expect(act?.kind).toBe('subagent');
    if (act?.kind === 'subagent') {
      expect(act.mode).toBe('review');
      expect(act.toolsCount).toBe(4);
      expect(act.status).toBe('done');
    }
  });
});

describe('7. OS 级命令沙箱（Seatbelt / bwrap + 常规开发命令加速）', () => {
  it('isRoutineDevCommand 准确区分常规开发命令与危险/复合命令', () => {
    expect(isRoutineDevCommand('npm test')).toBe(true);
    expect(isRoutineDevCommand('npm run typecheck')).toBe(true);
    expect(isRoutineDevCommand('npx vitest run')).toBe(true);
    expect(isRoutineDevCommand('cargo test')).toBe(true);
    expect(isRoutineDevCommand('python3 -m pytest')).toBe(true);
    expect(isRoutineDevCommand('npm publish')).toBe(false);
    expect(isRoutineDevCommand('npm install left-pad')).toBe(false);
    expect(isRoutineDevCommand('npm test && rm -rf /tmp/x')).toBe(false);
    expect(isRoutineDevCommand('rm -rf dist')).toBe(false);

    const profile = buildSeatbeltProfile({ workspaceRoot: '/tmp/ws', denyPaths: ['/Users/x/.ssh'] });
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(deny file-read* file-write*');
  });

  it.skipIf(process.platform !== 'darwin' || !sandboxInfo().available)('macOS Seatbelt 允许工作目录写入并拦截受保护敏感目录读写', async () => {
    const wsDir = makeTempDir('kaze-sb-ws-');
    const secretDir = makeTempDir('kaze-sb-secret-');
    writeFileSync(join(secretDir, 'id_rsa'), 'TOP_SECRET');

    const okRes = await runCommand({
      command: `"${process.execPath}" -e "require('fs').writeFileSync('ok.txt', 'inside')"`,
      cwd: wsDir,
      timeoutMs: 10_000,
      sandbox: { workspaceRoot: wsDir, denyPaths: [secretDir] },
    });
    expect(okRes.status).toBe('done');
    expect(okRes.sandboxed).toBe(true);
    expect(readFileSync(join(wsDir, 'ok.txt'), 'utf-8')).toBe('inside');

    const readBlocked = await runCommand({
      command: `"${process.execPath}" -e "console.log(require('fs').readFileSync(${JSON.stringify(join(secretDir, 'id_rsa'))}, 'utf-8'))"`,
      cwd: wsDir,
      timeoutMs: 10_000,
      sandbox: { workspaceRoot: wsDir, denyPaths: [secretDir] },
    });
    expect(readBlocked.status).toBe('failed');
    expect(readBlocked.output).not.toContain('TOP_SECRET');

    const writeBlocked = await runCommand({
      command: `"${process.execPath}" -e "require('fs').writeFileSync(${JSON.stringify(join(secretDir, 'pwn.txt'))}, 'x')"`,
      cwd: wsDir,
      timeoutMs: 10_000,
      sandbox: { workspaceRoot: wsDir, denyPaths: [secretDir] },
    });
    expect(writeBlocked.status).toBe('failed');
    expect(existsSync(join(secretDir, 'pwn.txt'))).toBe(false);
  });
});
