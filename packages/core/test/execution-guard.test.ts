import { describe, expect, it } from 'vitest';
import { LoopGuard, failureKind } from '../src/agent/loop-guard.ts';
import { actionSummary } from '../src/agent/reviewer.ts';
import { gitDestinations } from '../src/agent/git-intent.ts';
import { checkCall, available } from '../src/agent/tool-policy.ts';
import { createTurn } from '../src/agent/turn-context.ts';
import { ToolRegistry, toolSearch } from '../src/agent/tool-registry.ts';

describe('无效循环识别', () => {
  it('更换理由、耗时或交替执行同一组命令不算进展', () => {
    const guard = new LoopGuard();
    for (let i = 0; i < 3; i++) {
      guard.result('run_command', { command: 'pwd', reason: String(i) }, '用时 ' + i + ' 秒。\n/dir', false);
      guard.result('run_command', { command: 'ls' }, 'a.txt', false);
    }
    expect(guard.stop).toContain('重复');
  });
  it('观测数据持续变化时可继续，修改后可以重试相同检查', () => {
    const guard = new LoopGuard();
    for (let n = 0; n < 10; n++) {
      guard.result('server_run', { command: 'tail service.log' }, '进度 ' + n, false);
      guard.result('run_command', { command: 'npm test' }, 'failed', true);
      guard.result('edit_file', { path: 'test', content: n }, '已修改', false);
    }
    expect(guard.stop).toBeUndefined();
  });
  it('连接错误按目标和原因归类，不同目标互不影响', () => {
    const guard = new LoopGuard();
    guard.result('server_run', { server: 'A', command: 'ls' }, 'connection refused', true);
    guard.result('server_run', { server: 'B', command: 'ls' }, 'connection refused', true);
    expect(guard.stop).toBeUndefined();
    guard.result('server_run', { server: 'A', command: 'pwd' }, 'connection reset', true);
    expect(guard.stop).toContain('失败两次');
    expect(failureKind('fatal: Authentication failed')).toBe('auth');
    expect(failureKind('fatal: Could not resolve host')).toBe('network');
    expect(failureKind('[rejected] non-fast-forward')).toBe('diverged');
  });
  it('独立审核摘要隐藏凭据和界面输入，保留目标与动作', () => {
    const a = actionSummary('browser_act', { action: 'type', url: 'https://user:pass@example.invalid/path?q=private', text: 'sensitive', nested: { apiKey: 'private' } });
    expect(a).toContain('example.invalid/path');
    expect(a).toContain('type');
    expect(a).not.toMatch(/sensitive|private|pass/);
  });
  it('按实际 MCP 服务名称检索，一次最多五条，同批不激活', () => {
    const turn = createTurn('读取工单', {});
    const search = toolSearch(() => undefined);
    const tools = Array.from({ length: 12 }, (_, i) => ({ ...search, name: 'mcp__id__lookup_' + i, label: '工单系统 · lookup' }));
    const registry = new ToolRegistry(turn, tools);
    expect(registry.declarations(search)).toEqual([search]);
    expect(registry.search('工单系统')).toHaveLength(5);
    expect(turn.allowed.size).toBe(1);
    expect(registry.declarations(search)).toHaveLength(6);
    expect(registry.search('mcp__id__lookup_11')[0].name).toBe('mcp__id__lookup_11');
  });
});

it('验收网址与仓库地址分开处理，不能改用浏览器查看仓库或 PR', () => {
  const request = '推送代码到 git@git.example:team/repo.git，然后打开 https://preview.invalid 验收';
  const turn = createTurn(request, {});
  expect(gitDestinations(request)).toEqual({ remotes: ['git@git.example:team/repo.git'], pages: ['https://preview.invalid'] });
  expect(available(turn, 'browser_open')).toBe(true);
  expect(available(turn, 'pr_create')).toBe(false);
  turn.allowed.add('browser_open');
  expect(checkCall(turn, 'browser_open', { url: 'https://git.example/team/repo/pulls' })).toContain('仓库地址');
  expect(checkCall(turn, 'browser_open', { url: 'https://preview.invalid/' })).toBeUndefined();
});

it('复合任务要求创建 PR 时，先完成指定推送，不能从 PR 工具绕过', () => {
  const turn = createTurn('推送代码到仓库并创建 PR', {});
  expect(available(turn, 'pr_create')).toBe(true);
  turn.allowed.add('pr_create');
  expect(checkCall(turn, 'pr_create', {})).toContain('先通过 Git');
  turn.gitPushed = { sha: 'committed', remote: 'origin', url: 'git@git.example:team/repo.git', branch: 'feature' };
  expect(checkCall(turn, 'pr_create', {})).toBeUndefined();
  expect(available(turn, 'git_push')).toBe(false);
});
