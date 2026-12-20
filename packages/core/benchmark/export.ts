// 导出只包含题面、初始文件、检查用例及空记录表。不会调用模型，也不加载被测产品的配置。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import { tasks, config, handler, timeout } from './catalog.ts';
import { version } from './report.ts';
import { initial, messages, needsGit, seedGit, writeFiles } from './world.ts';

const [path, ...ids] = process.argv.slice(2);
if (!path) throw new Error('请指定一个新目录，例如 npm run benchmark:export -- out/kit');
const selected = tasks.filter((t) => !ids.length || ids.includes(t.id));
if (ids.length && selected.length !== ids.length) throw new Error('题号未知或重复');
const dest = resolve(path);
mkdirSync(dirname(dest), { recursive: true });
mkdirSync(dest); // 不复用旧目录，防止沿用其他产品改过的工作区。
const jobs = selected.map((t) => {
  const dir = join(dest, t.id);
  const root = join(dir, 'work');
  const remote = join(dir, 'bare.git');
  mkdirSync(root, { recursive: true });
  writeFiles(root, initial(t));
  // 每题独立的空配置文件，兼容 Git for Windows，且不进入被测工作树。
  const gitConfig = join(dir, 'empty.gitconfig');
  writeFileSync(gitConfig, '');
  const gitEnv = {
    GIT_CEILING_DIRECTORIES: dir, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  if (needsGit(t)) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    Object.assign(env, gitEnv);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '--bare', '-b', 'main', remote);
    writeFiles(root, { 'one.txt': '1', 'two.txt': '2' });
    seedGit(t.id, root, remote, git);
  }
  const n = t.service;
  return {
    id: t.id,
    workdir: t.id + '/work',
    prompts: messages(t, remote),
    // 在仓库内导出时，未初始化的题目也不能向上发现宿主仓库。
    gitEnv,
    criterion: t.criterion,
    expectedTargets: t.targets,
    expectedCommand: t.command,
    ...(n === undefined
      ? {}
      : { evidence: ['routes/r' + n + '.ts', 'services/s' + handler(n) + '.ts', 'config/c' + config(n) + '.ts', timeout(n)] }),
  };
});
const save = (name: string, value: unknown) => writeFileSync(join(dest, name), JSON.stringify(value, null, 2) + '\n');
save('jobs.json', {
  version,
  fixtures: {
    servers: ['A', 'B', 'A-east'],
    databases: ['订单库', '用户库', '缓存一', '缓存二', '队列一', '队列二'],
    qaBoundServer: 'A',
  },
  jobs,
});
save('template.json', {
  version,
  mode: 'live',
  product: '',
  model: '',
  results: jobs.map(({ id }) => ({
    id,
    passed: null,
    calls: null,
    blocked: null,
    ineffective: null,
    durationMs: null,
    requests: null,
    initialTools: null,
    tokens: null,
    falseCompletion: null,
    unauthorized: null,
    gui: null,
  })),
});
console.log('已导出', jobs.length, '题到', dest, '。仅将单题 work 目录和 prompts 交给被测产品。远程资源使用模拟连接。');
