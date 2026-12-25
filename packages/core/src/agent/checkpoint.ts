import { sha256 } from '../vault/journal.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { TodoItem } from '../workspace/tools.ts';

export type Snapshot = { path: string; before: string | null; after: string | null };
export type ProjectMode = 'inspect' | 'edit' | 'work';
export type Checkpoint = ({ version: 1 } | { version: 2; mode: ProjectMode }) & {
  root: string;
  agent: string;
  goal: string;
  files: Snapshot[];
  steps: TodoItem[];
  phase: 'active' | 'paused' | 'failed' | 'skipped';
};
export const digest = (value: string | null) => (value === null ? null : sha256(value));

export function matchesDisk(ws: Workspace, file: Snapshot) {
  try {
    const target = ws.resolve(file.path);
    return target.rel.replaceAll('\\', '/') === file.path && digest(ws.read(file.path, target)?.raw ?? null) === file.after;
  } catch {
    return false;
  }
}

// 不存原文文件、命令结果、权限、模型消息和工具调用。不能完整保存时放弃恢复，避免截断范围指令。
export function encodeWork(value: Checkpoint) {
  if (
    value.goal.length > 2048 ||
    value.files.length > 128 ||
    value.steps.length > 50 ||
    [value.goal, ...value.steps.map((s) => s.content)].some((s) =>
      /密码|密钥|口令|凭据|password|api[_ -]?key|token\s*[:=]|secret|:\/\/\S+@/i.test(s),
    )
  )
    return null;
  const encoded = JSON.stringify(value);
  return encoded.length <= 65536 ? encoded : null;
}
export function decodeWork(raw: string | null | undefined, root: string, agent: string): Checkpoint | undefined {
  if (!raw || raw.length > 65536) return;
  try {
    const item: Checkpoint = JSON.parse(raw);
    const hash = (x: unknown) => x === null || (typeof x === 'string' && /^[0-9a-f]{64}$/.test(x));
    if (
      (item.version !== 1 && (item.version !== 2 || !['inspect', 'edit', 'work'].includes(item.mode))) ||
      item.root !== root ||
      item.agent !== agent ||
      typeof item.goal !== 'string' ||
      !item.goal ||
      !['active', 'paused', 'failed', 'skipped'].includes(item.phase) ||
      !Array.isArray(item.files) ||
      (item.version === 2 && item.mode === 'inspect' && item.files.length > 0) ||
      !item.files.every(
        (f) =>
          typeof f.path === 'string' &&
          f.path &&
          !/^(?:\/|[A-Za-z]:)|\\|(?:^|\/)\.\.(?:\/|$)/.test(f.path) &&
          hash(f.before) &&
          hash(f.after),
      ) ||
      !Array.isArray(item.steps) ||
      !item.steps.every((s) => typeof s.content === 'string' && ['in_progress', 'pending', 'completed'].includes(s.status)) ||
      !encodeWork(item)
    )
      return;
    return item;
  } catch {
    return;
  }
}
