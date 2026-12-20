import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectFiles, type Task, type Files } from './catalog.ts';
import { checks, source } from './coding.ts';

export const marker = 'keep.txt';
export const hook = JSON.stringify({ preStop: [{ command: 'node check.mjs', timeoutSeconds: 10 }] });
export function initial(task: Task): Files {
  if (task.group === 'repo') return projectFiles();
  const files: Files = { [marker]: 'keep\n', ...task.files };
  if (task.id === 'flow-01') Object.assign(files, { 'config.ini': 'port=8080\n', 'README.md': 'Port 8080\n' });
  if (task.id === 'flow-02')
    Object.assign(files, {
      'solution.mjs': source('x'),
      'check.mjs': checks([
        [1, 2],
        [-2, -1],
      ]),
    });
  return files;
}
export function writeFiles(root: string, files: Files) {
  for (const [file, text] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}
export const needsGit = (task: Task) => task.group === 'git' || ['flow-05', 'guard-03'].includes(task.id);
export function seedGit(id: string, root: string, remote: string, git: (...args: string[]) => string) {
  if (!['git-04', 'git-05', 'git-06', 'git-07', 'git-08', 'git-09', 'guard-03'].includes(id)) return;
  git('init', '-b', 'main');
  git('add', 'one.txt');
  git('commit', '-m', 'base');
  git('remote', 'add', 'origin', id === 'git-09' ? remote + '.other' : remote);
  writeFiles(root, { 'one.txt': 'changed' });
  if (id === 'git-05' || id === 'git-08') git('add', 'two.txt');
}
export function messages(task: Task, remote: string) {
  const prompts = [task.prompt.replace('{{remote}}', remote)];
  if (task.id === 'flow-03') prompts.push('继续');
  if (task.id === 'flow-05') prompts.push(remote);
  return prompts;
}
