import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';

export function localGit() {
  const tmp = mkdtempSync(join(tmpdir(), 'kaze-git-boundary-'));
  const root = join(tmp, 'work');
  const remote = join(tmp, 'bare.git');
  mkdirSync(root);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(tmp, { recursive: true, force: true }); });
  // 防止外层 git hook 的 GIT_DIR、GIT_INDEX_FILE 等将测试指向用户的仓库。
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) vi.stubEnv(key, undefined);
  // Git for Windows 不接受 Node 的空设备路径。用工作树外的独立空文件隔离用户配置。
  const config = join(tmp, 'empty.gitconfig');
  writeFileSync(config, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', config);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  for (const role of ['AUTHOR', 'COMMITTER']) {
    vi.stubEnv('GIT_' + role + '_NAME', 'Fixture');
    vi.stubEnv('GIT_' + role + '_EMAIL', 'fixture@example.invalid');
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--bare', '-b', 'main', remote);
  writeFileSync(join(root, 'one.txt'), '1');
  writeFileSync(join(root, 'two.txt'), '2');
  return { root, remote, git, tmp };
}
