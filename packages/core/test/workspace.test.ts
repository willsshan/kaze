import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Workspace, globToRegex, projectInstructions } from '../src/workspace/workspace.ts';
import { Changes } from '../src/workspace/changes.ts';
import { workspaceTools, type Activity } from '../src/workspace/tools.ts';
import { commandEnv, commandPrefix, isSafeCommand, runCommand } from '../src/workspace/command.ts';
import { Approvals, needsApproval, type ApprovalRequest } from '../src/agent/approvals.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import { Store } from '../src/store.ts';

const WIN = process.platform === 'win32';
const tmp = () => mkdtempSync(join(tmpdir(), 'kaze-ws-'));

/** 一个小项目：源码、测试、依赖目录、被忽略的构建产物、一个 CRLF 文件 */
function project() {
  const root = tmp();
  mkdirSync(join(root, 'src', 'lib'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'dist/\n*.log\n');
  writeFileSync(join(root, 'src', 'app.ts'), 'export function login(user: string) {\n  return `hi ${user}`;\n}\n');
  writeFileSync(join(root, 'src', 'lib', 'util.ts'), 'export const add = (a: number, b: number) => a + b;\n// TODO: sub\n');
  writeFileSync(join(root, 'src', 'win.txt'), 'line one\r\nline two\r\n');
  writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = login;\n');
  writeFileSync(join(root, 'dist', 'app.js'), 'function login() {}\n');
  writeFileSync(join(root, 'debug.log'), 'login failed\n');
  writeFileSync(join(root, 'README.md'), '# demo\n');
  return root;
}

function setup(answer: (r: ApprovalRequest) => boolean = () => true) {
  const root = project();
  const ws = new Workspace(root);
  const store = new Store(':memory:');
  const changes = new Changes(store.db);
  const asked: ApprovalRequest[] = [];
  const tools = workspaceTools({ sessionId: 's1', workspace: ws, changes, confirm: async (r) => { asked.push(r); return answer(r); } });
  const run = async (name: string, args: Record<string, unknown>, onUpdate?: (p: unknown) => void) => {
    const t = tools.find((x) => x.name === name) as AgentTool<any>;
    const r = await t.execute(`call-${name}`, args, undefined, onUpdate as never);
    return { text: (r.content[0] as { text: string }).text, details: r.details as { activity?: Activity } | null };
  };
  return { root, ws, changes, asked, run };
}

describe('工作文件夹：路径和浏览', () => {
  it('路径出不了文件夹：../、文件夹外的绝对路径、指向外面的链接', () => {
    const root = project();
    const ws = new Workspace(root);
    expect(ws.resolve('src/app.ts').rel).toBe('src/app.ts');
    expect(ws.resolve(join(root, 'src', 'app.ts')).rel).toBe('src/app.ts');
    expect(() => ws.resolve('../secret')).toThrow('以外');
    expect(() => ws.resolve(tmpdir())).toThrow('以外');
    const outside = tmp();
    writeFileSync(join(outside, 'secret.txt'), 'key');
    symlinkSync(outside, join(root, 'escape'), WIN ? 'junction' : 'dir');
    expect(() => ws.resolve('escape/secret.txt')).toThrow('链接');
  });

  it('浏览、找文件、搜内容都跳过依赖和 .gitignore 里的东西', () => {
    const { ws } = setup();
    const list = ws.list('', 3);
    expect(list).toContain('src/');
    expect(list).toContain('src/lib/util.ts');
    expect(list).not.toContain('node_modules');
    expect(list).not.toContain('dist');
    expect(list).not.toContain('debug.log');
    expect(ws.find('*.ts').files).toEqual(['src/app.ts', 'src/lib/util.ts']);
    expect(ws.find('src/**/*.ts').files).toEqual(['src/app.ts', 'src/lib/util.ts']);
    expect(ws.find('src/*.ts').files).toEqual(['src/app.ts']);
    const g = ws.grep('login');
    expect(g.hits).toEqual(['src/app.ts:1: export function login(user: string) {']);
    expect(ws.grep('todo', { ignoreCase: true, glob: '*.ts' }).hits).toEqual(['src/lib/util.ts:2: // TODO: sub']);
    // 无效的正则按普通文字搜
    expect(ws.grep('login(').hits).toHaveLength(1);
  });

  it('通配符', () => {
    expect(globToRegex('*.{ts,tsx}').test('a.tsx')).toBe(true);
    expect(globToRegex('src/**/x.ts').test('src/x.ts')).toBe(true);
    expect(globToRegex('src/**/x.ts').test('src/a/b/x.ts')).toBe(true);
    expect(globToRegex('*.ts').test('a/b.ts')).toBe(false);
  });

  it('项目说明 AGENTS.md 进提示词', () => {
    const root = project();
    writeFileSync(join(root, 'AGENTS.md'), '测试用 npm test，提交信息用中文。');
    const ws = new Workspace(root);
    const prompt = buildSystemPrompt({ vaultConnected: false, webSearch: false, workspace: { root: ws.root, name: ws.name, shell: 'zsh', instructions: projectInstructions(ws) } });
    expect(prompt).toContain(`绑定了工作文件夹「${ws.name}」`);
    expect(prompt).toContain('### 项目说明（AGENTS.md）\n测试用 npm test');
    expect(buildSystemPrompt({ vaultConnected: false, webSearch: false, workspace: { root: '/gone', name: 'gone', shell: '', missing: true } })).toContain('现在不存在了');
  });
});

describe('工作文件夹：读写和撤销', () => {
  it('读文件带行号，可以分段读', async () => {
    const { run } = setup();
    expect((await run('read_file', { path: 'src/app.ts' })).text).toContain('    1\texport function login');
    const part = await run('read_file', { path: 'src/app.ts', offset: 2, limit: 1 });
    expect(part.text).toContain('    2\t  return');
    expect(part.text).toContain('接着读用 offset: 3');
  });

  it('改文件：要唯一、保持 CRLF、记下改动，能撤销', async () => {
    const { root, run, changes, asked } = setup();
    await expect(run('edit_file', { path: 'src/app.ts', old_text: 'nope', new_text: 'x' })).rejects.toThrow('没找到');
    const r = await run('edit_file', { path: 'src/app.ts', old_text: 'return `hi ${user}`;', new_text: 'return `hello ${user}`;' });
    expect(r.text).toContain('已修改 src/app.ts（+1 −1）');
    expect(readFileSync(join(root, 'src', 'app.ts'), 'utf-8')).toContain('hello ${user}');
    expect(asked[0]).toMatchObject({ kind: 'file_write', path: 'src/app.ts', isNew: false });
    expect(r.details?.activity).toMatchObject({ kind: 'file', path: 'src/app.ts', added: 1, removed: 1 });

    // CRLF 文件改完还是 CRLF
    await run('edit_file', { path: 'src/win.txt', old_text: 'line two', new_text: 'line 2' });
    expect(readFileSync(join(root, 'src', 'win.txt'), 'utf-8')).toBe('line one\r\nline 2\r\n');

    // 新建文件，撤销就删掉
    const created = await run('write_file', { path: 'docs/notes.md', content: '# 笔记\n' });
    const newId = (created.details!.activity as { changeId: number }).changeId;
    expect(existsSync(join(root, 'docs', 'notes.md'))).toBe(true);
    changes.revert(newId);
    expect(existsSync(join(root, 'docs', 'notes.md'))).toBe(false);
    expect(() => changes.revert(newId)).toThrow('已经撤销');

    // 之后又被改过的，不能直接撤销
    const firstId = (r.details!.activity as { changeId: number }).changeId;
    writeFileSync(join(root, 'src', 'app.ts'), 'changed by user\n');
    expect(changes.list('s1').find((c) => c.id === firstId)?.canRevert).toBe(false);
    expect(() => changes.revert(firstId)).toThrow('又被改过');
  });

  it('多处相同要么带上下文，要么 replace_all', async () => {
    const { root, run } = setup();
    writeFileSync(join(root, 'twice.txt'), 'a\nb\na\n');
    await expect(run('edit_file', { path: 'twice.txt', old_text: 'a', new_text: 'z' })).rejects.toThrow('出现了 2 次');
    await run('edit_file', { path: 'twice.txt', old_text: 'a', new_text: 'z', replace_all: true });
    expect(readFileSync(join(root, 'twice.txt'), 'utf-8')).toBe('z\nb\nz\n');
  });

  it('用户不同意就不写', async () => {
    const { root, run } = setup(() => false);
    const r = await run('write_file', { path: 'src/app.ts', content: 'gone' });
    expect(r.text).toContain('没有同意');
    expect(readFileSync(join(root, 'src', 'app.ts'), 'utf-8')).toContain('login');
  });
});

describe('审批方式', () => {
  const write: ApprovalRequest = { kind: 'file_write', path: 'a.ts', summary: '', diff: '', isNew: false };
  const note: ApprovalRequest = { kind: 'edit_note', path: 'n.md', summary: '', reason: '', diff: '', isNew: false };
  const cmd = (command: string): ApprovalRequest => ({ kind: 'command', command, cwd: '.', reason: '', prefix: commandPrefix(command) });

  it('三档：每次问我 / 自动 / 完全放行', () => {
    expect(needsApproval('ask', write)).toBe(true);
    expect(needsApproval('auto', write)).toBe(false);
    expect(needsApproval('auto', note)).toBe(true);
    expect(needsApproval('auto', cmd('git status'))).toBe(false);
    expect(needsApproval('auto', cmd('npm test'))).toBe(true);
    expect(needsApproval('ask', cmd('ls'))).toBe(true);
    for (const r of [write, note, cmd('rm -rf build')]) expect(needsApproval('full', r)).toBe(false);
  });

  it('只读命令才算安全', () => {
    for (const c of ['ls -la', 'git status', 'git diff HEAD~1', 'git log --oneline -5', 'cat src/app.ts', 'grep -rn TODO src', 'node --version', 'git branch -a', 'Get-ChildItem src', 'find . -name "*.ts"'])
      expect(isSafeCommand(c), c).toBe(true);
    for (const c of ['rm -rf x', 'npm test', 'git commit -m x', 'git push', 'cat ~/.ssh/id_rsa', 'cat /etc/passwd', 'cat ../secret', 'ls | sh', 'echo hi > a.txt', 'ls; rm x', 'echo $HOME', 'find . -delete', 'git branch -D main', './script.sh --version', 'sort -o out.txt a', 'type C:\\Users\\x'])
      expect(isSafeCommand(c), c).toBe(false);
  });

  it('「本次对话内不再询问」按命令开头记住，复合命令不记', async () => {
    const approvals = new Approvals();
    const events: { id: string }[] = [];
    const ask = (r: ApprovalRequest) => approvals.request('s', r, (e) => events.push(e));
    const first = ask(cmd('npm test -- --watch=false'));
    approvals.answer(events[0].id, true, true);
    expect(await first).toBe(true);
    expect(await ask(cmd('npm test src/a.test.ts'))).toBe(true);
    expect(events).toHaveLength(1);
    // 换了子命令、或者带了 && 的，还要问
    void ask(cmd('npm publish'));
    void ask(cmd('npm test && rm -rf /'));
    expect(events).toHaveLength(3);
    expect(commandPrefix('git commit -m "x"')).toBe('git commit');
    expect(commandPrefix('python scripts/a.py')).toBe('python');
  });
});

describe('执行命令', () => {
  it('输出、退出码、在子目录执行', async () => {
    const root = tmp();
    mkdirSync(join(root, 'sub'));
    const ok = await runCommand({ command: WIN ? 'Write-Output "你好"; Get-Location | Select-Object -ExpandProperty Path' : 'echo 你好 && pwd', cwd: join(root, 'sub'), timeoutMs: 20_000 });
    expect(ok.status).toBe('done');
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toContain('你好');
    expect(ok.output).toContain('sub');
    const bad = await runCommand({ command: WIN ? 'node -e "process.exit(3)"' : 'exit 3', cwd: root, timeoutMs: 20_000 });
    expect(bad.status).toBe('failed');
    expect(bad.exitCode).toBe(3);
  }, 30_000);

  it('超时和停止会把进程结束掉', async () => {
    const root = tmp();
    const slow = WIN ? 'Start-Sleep -Seconds 30' : 'sleep 30';
    const t0 = Date.now();
    const r = await runCommand({ command: slow, cwd: root, timeoutMs: 800 });
    expect(r.status).toBe('timeout');
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    const s = await runCommand({ command: slow, cwd: root, timeoutMs: 20_000, signal: ctrl.signal });
    expect(s.status).toBe('stopped');
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it('命令拿不到 Kaze 的 API Key', () => {
    const env = commandEnv({ PATH: '/bin', DEEPSEEK_API_KEY: 'sk-x', KAZE_HOME: '/x', HOME: '/h' });
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.KAZE_HOME).toBeUndefined();
    expect(env.HOME).toBe('/h');
    expect(env.GIT_PAGER).toBe('cat');
  });

  it('run_command：过审批、边跑边推输出、被拒绝时记下来', async () => {
    const { run, asked } = setup();
    const chunks: string[] = [];
    const r = await run('run_command', { command: WIN ? 'Write-Output hello' : 'echo hello', reason: '试一下' }, (p) => chunks.push((p as { details: { output: string } }).details.output));
    expect(asked[0]).toMatchObject({ kind: 'command', reason: '试一下', cwd: '.' });
    expect(r.text).toContain('退出码 0');
    expect(chunks.join('')).toContain('hello');
    expect(r.details?.activity).toMatchObject({ kind: 'command', status: 'done', exitCode: 0 });

    const denied = setup(() => false);
    const d = await denied.run('run_command', { command: 'echo no', reason: 'x' });
    expect(d.text).toContain('没有同意');
    expect(d.details?.activity).toMatchObject({ status: 'denied' });
  }, 30_000);
});

describe('会话绑定文件夹', () => {
  it('建会话时记下文件夹，审批方式可以单独设', () => {
    const store = new Store(':memory:');
    const s = store.createSession('kaze', '新对话', '/tmp/proj');
    expect(store.getSession(s.id)).toMatchObject({ workspace: '/tmp/proj', approval: null });
    store.setSessionApproval(s.id, 'full');
    expect(store.getSession(s.id)?.approval).toBe('full');
    expect(store.createSession().workspace).toBeNull();
  });
});
