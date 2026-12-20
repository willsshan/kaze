import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Store } from '../src/store.ts';
import { ConfigStore } from '../src/config.ts';
import { ModelGateway } from '../src/llm/gateway.ts';
import { Runtime } from '../src/agent/runtime.ts';
import { Approvals, taskGrant, type ApprovalRequest, type TaskGrant } from '../src/agent/approvals.ts';
import { TASK_PREFIX, stripTaskPrefix } from '../src/agent/prompt.ts';
import { MemoryService } from '../src/memory/memory.ts';
import { Agents } from '../src/agent/agents.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import type { Notes } from '../src/vault/notes.ts';
import { Scheduler } from '../src/schedule/schedule.ts';
import { Changes } from '../src/workspace/changes.ts';

const cmd = (command: string, cwd = '.'): ApprovalRequest => ({ kind: 'command', command, cwd, reason: '', prefix: command.split(' ')[0] });

describe('定时任务的授权按什么记', () => {
  it('命令按整条原文加完整的文件夹，服务器上的不能提前允许', () => {
    const home = homedir();
    expect(taskGrant(cmd('python3 todo.py'), home)).toEqual({ key: `command:${home}\npython3 todo.py`, what: '运行命令', target: 'python3 todo.py', where: undefined });
    expect(taskGrant(cmd('python3 todo.py', '~/scripts'), join(home, 'scripts'))!.where).toBe(join('~', 'scripts'));
    expect(taskGrant(cmd('python3 todo.py', 'tools'), '/opt/proj/tools')).toMatchObject({ key: 'command:/opt/proj/tools\npython3 todo.py', where: '/opt/proj/tools' });
    // 同一个程序换了参数不算同一条
    expect(taskGrant(cmd('python3 other.py'), home)!.key).not.toBe(taskGrant(cmd('python3 todo.py'), home)!.key);
    expect(taskGrant({ kind: 'fetch_url', url: 'https://a.com/?q=x', host: 'a.com', path: 'fetch:a.com', why: '' }, home)).toMatchObject({ key: 'fetch_url:fetch:a.com', target: 'a.com' });
    expect(taskGrant({ kind: 'server_file', server: 's', serverName: 's', env: 'prod', path: '/etc/x', summary: '', reason: '', diff: '', isNew: false }, home)).toBeNull();
  });
});

describe('授权单', () => {
  const setup = () => {
    const store = new Store(':memory:');
    const sch = new Scheduler(store.db, async () => {});
    const s = sch.add({ kind: 'task', title: '本周待办', prompt: '整理本周待办', repeat: { type: 'weekly', days: [1], time: '09:00' } });
    return { store, sch, s };
  };
  const hit = (target: string) => ({ key: `command:/h\n${target}`, what: '运行命令', target });

  it('每次运行换掉上次拦下的，允许和不允许的留着，同一条只记一次', () => {
    const { sch, s } = setup();
    expect(s.grants).toEqual([]);
    expect(sch.recordBlocked(s.id, [hit('a'), hit('a'), hit('b')]).map((g) => g.target)).toEqual(['a', 'b']);
    sch.setGrant(s.id, hit('a').key, 'allowed');
    sch.setGrant(s.id, hit('b').key, 'denied');
    // 这次只碰到 c：a、b 的处理结果留着
    expect(sch.recordBlocked(s.id, [hit('c')]).map((g) => g.target)).toEqual(['c']);
    expect(sch.get(s.id)!.grants.map((g) => [g.target, g.state])).toEqual([['c', 'blocked'], ['a', 'allowed'], ['b', 'denied']]);
    // 下一次什么都没拦：c 不再提
    expect(sch.recordBlocked(s.id, [])).toEqual([]);
    expect(sch.get(s.id)!.grants.map((g) => g.target)).toEqual(['a', 'b']);
    // 收回：删掉，下次碰到再问
    sch.setGrant(s.id, hit('a').key, null);
    expect(sch.get(s.id)!.grants.map((g) => g.target)).toEqual(['b']);
    expect(() => sch.setGrant(s.id, hit('a').key, 'allowed')).toThrow('已经不在');
  });

  it('模型换着写法反复试，一次最多记 5 条', () => {
    const { sch, s } = setup();
    expect(sch.recordBlocked(s.id, Array.from({ length: 9 }, (_, i) => hit(`v${i}`)))).toHaveLength(5);
  });

  it('开场说明带上授权单，界面显示时整段去掉', () => {
    const g = (target: string, state: TaskGrant['state'], where?: string): TaskGrant => ({ key: target, state, what: '运行命令', target, where, at: 0 });
    const prefix = TASK_PREFIX('本周待办', [g('python3 todo.py', 'allowed', '~/scripts'), g('rm -rf build', 'denied'), g('npm test', 'blocked'), g('echo a\n\necho b', 'allowed')]);
    expect(prefix).toContain('- 运行命令：python3 todo.py（在 ~/scripts）');
    expect(prefix).toContain('不让这个任务做');
    expect(prefix).toContain('- 运行命令：rm -rf build');
    expect(prefix).not.toContain('npm test');
    expect(prefix).toContain('- 运行命令：echo a echo b');
    expect(stripTaskPrefix(`${prefix}整理本周待办\n\n第二段`)).toBe('整理本周待办\n\n第二段');
    // 没有授权单的、以前存下的老格式也照样去掉
    expect(stripTaskPrefix(`${TASK_PREFIX('晨报')}整理日程`)).toBe('整理日程');
    expect(stripTaskPrefix('【定时任务「晨报」自动运行中。用户现在不在电脑前。】\n请直接完成下面的事。\n\n整理日程')).toBe('整理日程');
  });
});

describe('定时任务真跑一遍', () => {
  it('没允许的命令拦下记在任务上；允许后照做；不允许的不再记', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-grants-'));
    const root = join(dir, 'notes');
    mkdirSync(root);
    const store = new Store(':memory:');
    const config = new ConfigStore(dir, null);
    const gateway = new ModelGateway(config, store);
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'm' }] });
    gateway.models.setProvider(faux.provider);
    const journal = new Journal(store.db, join(dir, 'blobs'));
    const notes = { vault: Vault.init(root), available: true, index: null, reindexSoon: () => {}, reindexNow: () => {} } as unknown as Notes;
    const scheduler = new Scheduler(store.db, async () => {});
    const runtime = new Runtime({ gateway, store, config, notes, journal, approvals: new Approvals(), memory: new MemoryService(notes, journal), agents: new Agents(store.db), schedules: scheduler, changes: new Changes(store.db), dataDir: dir });

    const task = scheduler.add({ kind: 'task', title: '本周待办', prompt: '运行脚本整理本周待办', repeat: { type: 'weekly', days: [1], time: '09:00' } });
    const session = store.createSession();
    store.setSessionModel(session.id, 'faux/m', null);
    scheduler.setSession(task.id, session.id);

    // printf 不在只读清单里，定时任务里要授权才能跑；在主目录跑，不改任何东西
    const command = 'printf kaze-grant-ok';
    // 每次运行都记在同一个对话里：只看最后一条任务消息和最后一次命令的结果
    let asked = '';
    let result = '';
    const script = () => faux.setResponses([
      fauxAssistantMessage(fauxToolCall('run_command', { command, reason: '取本周待办' }), { stopReason: 'toolUse' }),
      (ctx) => {
        const ms = ctx.messages as { role: string; content: unknown }[];
        asked = JSON.stringify(ms.filter((m) => m.role === 'user').at(-1)?.content);
        result = JSON.stringify(ms.filter((m) => m.role === 'toolResult').at(-1)?.content);
        return fauxAssistantMessage('好了');
      },
    ]);

    script();
    const first = await runtime.runTask(scheduler.get(task.id)!);
    expect(first.blocked).toEqual([{ key: `command:${homedir()}\n${command}`, what: '运行命令', target: command, where: undefined }]);
    expect(result).toContain('当前审批策略未授权此命令');
    expect(result).not.toContain('用户没有同意执行这条命令');
    expect(scheduler.recordBlocked(task.id, first.blocked)).toHaveLength(1);

    scheduler.setGrant(task.id, first.blocked[0].key, 'allowed');
    script();
    const second = await runtime.runTask(scheduler.get(task.id)!);
    expect(second.blocked).toEqual([]);
    // 开场说明里告诉模型已允许哪条命令；命令真的跑了，输出回到了模型
    expect(asked).toContain(`- 运行命令：${command}`);
    expect(result).toContain('退出码 0');
    expect(result).toContain('kaze-grant-ok');

    scheduler.setGrant(task.id, first.blocked[0].key, 'denied');
    script();
    const third = await runtime.runTask(scheduler.get(task.id)!);
    expect(third.blocked).toEqual([]);
    expect(asked).toContain('用户不让这个任务做');
    expect(result).toContain('用户没有同意执行这条命令');
  });
});
