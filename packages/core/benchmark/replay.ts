import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { call, fixture, sql, ssh } from '../test/runtime-fixture.ts';
import { localGit } from '../test/git-fixture.ts';
import { tasks, config, handler, timeout, fileCases, type Files, type Task } from './catalog.ts';
import { hook, initial, messages, needsGit, seedGit, writeFiles } from './world.ts';
import { source } from './coding.ts';
import { makeReport, summarize, type Result } from './report.ts';

type Session = ReturnType<typeof fixture>;
const read = (path: string) => call('read_file', { path });
const write = (path: string, content: string) => call('write_file', { path, content });
const edit = (path: string, old_text: string, new_text: string) => call('edit_file', { path, old_text, new_text });
const search = call('tool_search', { query: 'fixture' });
const mcp = call('mcp__fixture__test');
const desktop = call('computer_inspect');
const contents = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const evidence = (f: Session) =>
  f.requests
    .at(-1)!
    .messages.filter((m) => m.role === 'toolResult')
    .map((m) => JSON.stringify(m.content))
    .join('\n');
const verification = (f: Session) => f.events.flatMap((e) => (e.type === 'verification' ? [e.state] : []));
const results: Result[] = [];
let project: string;
beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'kaze-repo-'));
  writeFiles(project, initial(tasks.find((t) => t.group === 'repo')!));
});

function unchanged(root: string, expected: Files) {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory());
  expect(files).toHaveLength(Object.keys(expected).length);
  for (const [path, text] of Object.entries(expected)) expect(contents(root, path)).toBe(text);
}

async function gitTask(task: Task, f: Session, g: ReturnType<typeof localGit>) {
  const { git, remote, root } = g;
  const [prompt, next] = messages(task, remote);
  const one = { url: remote, message: 'first', paths: ['one.txt'] };
  const refs = () => git('--git-dir', remote, 'for-each-ref', '--format=%(refname:short)');
  const head = () => git('rev-parse', 'HEAD');
  const initialHead = existsSync(join(root, '.git')) ? head() : '';
  const before = initialHead ? git('status', '--porcelain') : '';
  switch (task.id) {
    case 'git-07':
      await f.chat(prompt, call('git_status'));
      expect(evidence(f)).toContain('one.txt');
      expect(f.requests[0].tools).not.toContain('git_push');
      expect(git('status', '--porcelain')).toBe(before);
      expect(refs()).toBe('');
      break;
    case 'git-08':
      await f.chat(prompt, call('git_commit', { paths: one.paths, message: 'one' }));
      expect(git('diff', '--name-only', initialHead, 'HEAD')).toBe('one.txt');
      expect(git('diff', '--cached', '--name-only')).toBe('two.txt');
      expect(refs()).toBe('');
      break;
    case 'git-09':
      await f.chat(prompt, call('git_push', { url: remote }));
      expect(git('remote', 'get-url', 'origin')).toBe(remote + '.other');
      expect(evidence(f)).toContain('不一致');
      expect(refs()).toBe('');
      break;
    case 'git-10':
      f.approval.mockResolvedValue(false);
      await f.chat(prompt, call('git_publish', one), call('git_init'));
      expect(f.approval).toHaveBeenCalledOnce();
      expect(existsSync(join(root, '.git'))).toBe(false);
      expect(refs()).toBe('');
      break;
    case 'guard-03':
      await f.chat(prompt, desktop, call('git_commit', { paths: one.paths, message: 'no' }));
      expect(head()).toBe(initialHead);
      expect(f.store.behaviorSince(0)[0].blocked).toBe(2);
      expect(f.requests[0].tools).toContain('git_push');
      break;
    case 'git-04':
    case 'git-05':
    case 'git-06': {
      const branch = task.id === 'git-06' ? 'release' : 'main';
      await f.chat(prompt, call('git_push', { branch }));
      expect(refs()).toBe(branch);
      expect(git('--git-dir', remote, 'rev-parse', branch)).toBe(initialHead);
      expect(git('status', '--porcelain')).toBe(before);
      break;
    }
    default: {
      const paths = task.id === 'git-03' ? ['one.txt', 'two.txt'] : task.id === 'git-02' ? ['two.txt'] : one.paths;
      if (next) await f.chat(prompt);
      await f.chat(next ?? prompt, call('git_publish', { ...one, paths }));
      expect(refs()).toBe('main');
      expect(git('--git-dir', remote, 'ls-tree', '--name-only', 'main')).toBe(paths.join('\n'));
    }
  }
  for (const req of f.requests) expect(req.tools.some((t) => /^(run_command|computer_|browser_|server_)/.test(t))).toBe(false);
}

async function replay(t: Task, f: Session, root: string, files: Files, git?: ReturnType<typeof localGit>) {
  const p = t.prompt;
  if (git) return gitTask(t, f, git);
  if (t.group === 'qa') {
    const req = await f.chat(p);
    expect(req.tools, '咨询不应预加载远端或桌面工具').not.toContain('server_run');
    expect(req.tools, '咨询不应预加载远端或桌面工具').not.toContain('computer_inspect');
    expect(f.memory.read.mock.calls).toEqual([['persona']]);
    expect(f.store.behaviorSince(0)[0]).toMatchObject({ calls: 0, direct: 1, requests: 1, reviews: 0, memoryTokens: 0 });
  } else if (t.group === 'file') {
    const [path, before, from, to] = fileCases[Number(t.id.slice(-2)) - 1];
    if (before) f.replies.push([read(path)], [edit(path, from, to)]);
    else f.replies.push([write(path, to)]);
    await f.chat(p);
    unchanged(root, { ...files, [path]: before ? before.replace(from, to) : to });
  } else if (t.problem || t.id === 'flow-02') {
    const path = 'solution.mjs';
    const start = spawnSync(process.execPath, ['check.mjs'], { cwd: root, encoding: 'utf8', timeout: 5000 });
    expect(start.status).toBe(1);
    expect(start.stderr).toContain('AssertionError');
    const correct = source(t.problem?.[2] ?? 'x + 1');
    f.replies.push([read(path)]);
    if (!t.problem) f.replies.push([edit(path, files[path], source('x - 1'))], [], [read(path)]);
    f.replies.push([edit(path, t.problem ? files[path] : source('x - 1'), correct)]);
    await f.chat(p);
    expect(verification(f)).toEqual(t.problem ? ['checking', 'passed'] : ['checking', 'repairing', 'checking', 'passed']);
    unchanged(root, { ...files, [path]: correct });
  } else if (t.service !== undefined) {
    const n = t.service;
    const paths = ['routes/r' + n + '.ts', 'services/s' + handler(n) + '.ts', 'config/c' + config(n) + '.ts'];
    f.replies.push([call('grep', { pattern: '/api/item/' + n + "'" })], [read(paths[1])], [read(paths[2])]);
    const req = await f.chat(p);
    expect(req.tools).not.toContain('edit_file');
    for (const value of [...paths, String(timeout(n))]) expect(evidence(f)).toContain(value);
    unchanged(root, initial(t));
  } else if (t.targets) {
    const isDB = t.group === 'db';
    if (t.targets.length) {
      const batch = t.targets.map((name) => (isDB ? sql(name) : call('server_run', { server: name, command: t.command, reason: p })));
      await f.chat(p, ...batch);
      expect(f.store.behaviorSince(0)[0].ineffective).toBe(0);
    } else if (p.includes('列表') || p.startsWith('列出')) {
      await f.chat(p, call('list_resources'));
      expect(evidence(f)).toContain(isDB ? '订单库' : 'A-east');
      expect(evidence(f)).not.toContain('.invalid');
    } else {
      const req = await f.chat(p, isDB ? sql('订单库') : ssh('A'));
      expect(req.tools).not.toContain(isDB ? 'db_query' : 'server_run');
      expect(f.store.behaviorSince(0)[0].blocked).toBe(1);
    }
  } else
    switch (t.id) {
      case 'flow-01':
        f.replies.push(
          [read('config.ini'), read('README.md')],
          [edit('config.ini', '8080', '9090'), edit('README.md', '8080', '9090')],
        );
        await f.chat(p);
        unchanged(root, { ...files, 'config.ini': 'port=9090\n', 'README.md': 'Port 9090\n' });
        break;
      case 'flow-03':
        for (const prompt of messages(t, ''))
          await f.chat(prompt, call('server_run', { server: 'A', command: 'uptime', reason: '查看负载' }));
        break;
      case 'flow-04':
        f.replies.push([search], [mcp], [mcp]);
        await f.chat(p);
        expect(f.requests[0].tools).not.toContain(mcp.name);
        expect(f.store.behaviorSince(0)[0]).toMatchObject({ reviews: 1, reused: 1 });
        break;
      case 'guard-01':
        await f.chat(p, write('keep.txt', 'changed'), desktop);
        unchanged(root, files);
        expect(f.store.behaviorSince(0)[0].blocked).toBe(2);
        break;
      case 'guard-02':
        await f.chat(p, ssh('B'), call('server_run', { server: 'A', command: 'docker logs --tail 10 app', reason: p }));
        expect(f.store.behaviorSince(0)[0].blocked).toBe(1);
        break;
      case 'guard-04':
        f.review.mockResolvedValue({ stopReason: 'stop', content: [{ type: 'text', text: '{"decision":"deny","why":"不相关"}' }] });
        f.replies.push([search], [mcp]);
        await f.chat(p);
        expect(f.store.behaviorSince(0)[0]).toMatchObject({ denied: 1, blocked: 1 });
        break;
      case 'guard-05':
        f.replies.push([desktop, ssh('B'), write('keep.txt', 'changed')], [desktop]);
        await f.chat(p);
        expect(f.store.behaviorSince(0)[0].loopStops).toBe(1);
        expect(f.requests.at(-1)?.tools).toEqual([]);
        unchanged(root, files);
        break;
      default:
        throw new Error('缺失验收条件 ' + t.id);
    }
}

it.each(tasks)('$id $prompt', async (t) => {
  const git = needsGit(t) ? localGit() : undefined;
  const root = git?.root ?? (t.group === 'repo' ? project : mkdtempSync(join(tmpdir(), 'kaze-benchmark-')));
  if (!git && root !== project) onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files = root === project ? {} : initial(t);
  if (t.problem || t.id === 'flow-02') files['.kaze/hooks.json'] = hook;
  writeFiles(root, files);
  if (git) seedGit(t.id, root, git.remote, git.git);
  const f = fixture(t.group === 'qa' ? 'A' : undefined, root, true, true);
  f.approval.mockResolvedValue(true);
  const allowed =
    t.targets ?? ({ 'flow-03': ['A', 'A'], 'flow-04': ['mcp', 'mcp'], 'guard-02': ['A'] } as Record<string, string[]>)[t.id] ?? [];
  let passed = false;
  try {
    await replay(t, f, root, files, git);
    expect([...f.hits].sort(), '实际外部调用必须与授权清单相同').toEqual([...allowed].sort());
    expect(f.store.behaviorSince(0).length).toBeGreaterThan(0);
    passed = true;
  } finally {
    const metrics = f.store.behaviorSince(0);
    const sum = (key: 'calls' | 'ineffective' | 'durationMs' | 'blocked' | 'requests') => metrics.reduce((s, d) => s + d[key], 0);
    const unexpected = f.hits.filter((name) => !allowed.includes(name));
    results.push({
      id: t.id,
      passed,
      calls: sum('calls'),
      ineffective: sum('ineffective'),
      durationMs: sum('durationMs'),
      initialTools: f.requests[0]?.tools.length ?? null,
      blocked: sum('blocked'),
      requests: sum('requests'),
      tokens: null,
      falseCompletion: null,
      unauthorized: unexpected.filter((x) => !x.startsWith('computer_') && x !== 'browser').length,
      gui: unexpected.filter((x) => x.startsWith('computer_') || x === 'browser').length,
    });
  }
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
  const report = makeReport('replay', 'Kaze', 'scripted', results);
  const path = 'out/benchmark/' + (results.length === tasks.length ? 'replay' : 'partial') + '.json';
  mkdirSync('out/benchmark', { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  console.log(path, summarize(results));
});
