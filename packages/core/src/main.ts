// Kaze Core 启动入口。可以被 Electron 以 utilityProcess 拉起，也可以直接 `npm run core` 单独运行。
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { ConfigStore } from './config.ts';
import { dataDir } from './paths.ts';
import { Store } from './store.ts';
import { ModelGateway } from './llm/gateway.ts';
import { Runtime } from './agent/runtime.ts';
import { createApp } from './server.ts';
import { Approvals } from './agent/approvals.ts';
import { Changes } from './workspace/changes.ts';
import { Servers } from './ssh/servers.ts';
import { Ssh } from './ssh/ssh.ts';
import { remoteFiles } from './ssh/tools.ts';
import { Vision } from './vision/vision.ts';
import { Journal } from './vault/journal.ts';
import { Notes } from './vault/notes.ts';
import { MemoryService } from './memory/memory.ts';
import { Background } from './memory/background.ts';
import { Agents } from './agent/agents.ts';
import { Groups } from './group/groups.ts';
import { GroupChat } from './group/chat.ts';
import { Skills } from './skills/skills.ts';
import { McpManager } from './mcp/mcp.ts';
import { Scheduler, whenText } from './schedule/schedule.ts';
import { TodoReminders, Todos } from './todos/todos.ts';
import { Databases } from './databases/databases.ts';
import { DbClients } from './databases/client.ts';
import { BrowserManager } from './browser/browser.ts';
import { ComputerUseManager } from './computer/manager.ts';
import { PreviewStore } from './rich/preview.ts';
import { ProcessManager } from './workspace/processes.ts';
import { LspManager } from './workspace/lsp.ts';
import { Questions } from './agent/questions.ts';

export type CoreInfo = { port: number; token: string; dataDir: string; pid: number };
/** 要弹的系统通知。Core 自己弹不了，交给桌面端（Electron 主进程）去弹 */
/** 点通知打开哪里：sessionId 打开那个对话；view 打开那一页；都没有就是「提醒」页 */
export type Notice = { title: string; body: string; sessionId?: string; scheduleId?: string; view?: string };
export type CoreOptions = { notify?: (n: Notice) => void };

export function startCore(opts: CoreOptions = {}): Promise<CoreInfo> {
  const dir = dataDir();
  const config = new ConfigStore(dir);
  const store = new Store(join(dir, 'kaze.db'));
  const gateway = new ModelGateway(config, store);
  const notes = new Notes(dir);
  const vault = config.get().vault;
  if (vault) notes.open(vault);
  const journal = new Journal(store.db, join(dir, 'blobs'));
  // 启动时清理过期的改动记录和用不到的旧版本全文
  journal.prune();
  const approvals = new Approvals();
  const memory = new MemoryService(notes, journal);
  const agents = new Agents(store.db);
  const groups = new Groups(store.db);
  // 测试时可以把空闲等待调短
  const background = new Background({ store, gateway, memory, agents, groups }, process.env.KAZE_REVIEW_IDLE_MS ? { idleMs: Number(process.env.KAZE_REVIEW_IDLE_MS) } : {});
  background.start();
  const skills = new Skills(dir, config, notes, journal);
  // MCP 连上或断开后，空闲的对话下一轮换上新的工具清单
  let runtime: Runtime | undefined;
  const mcp = new McpManager(config, () => runtime?.invalidate());
  const notify = opts.notify ?? ((n: Notice) => console.log(`[kaze] 通知：${n.title} — ${n.body}`));
  // 提醒到点只发通知；定时任务交给 Kaze 跑一遍，把结论发通知
  const scheduler: Scheduler = new Scheduler(store.db, async (s, late) => {
    const who = agents.resolve(s.agentId).name;
    if (s.kind === 'remind') {
      const body = late && s.nextRun ? `${s.title}\n（原定 ${whenText(s.nextRun)}，当时电脑没开或在睡眠）` : s.title;
      notify({ title: `${who} 提醒你`, body, scheduleId: s.id });
      scheduler.setResult(s.id, '已提醒');
      return;
    }
    try {
      const r = await runtime!.runTask(s);
      if (r.sessionId !== s.sessionId) scheduler.setSession(s.id, r.sessionId);
      scheduler.setResult(s.id, r.text);
      const blocked = scheduler.recordBlocked(s.id, r.blocked);
      if (blocked.length) {
        // 有一步要用户点头：通知说清楚是哪一步，点开去「提醒」页（不带对话，桌面端就打开提醒页）
        const g = blocked[0];
        const more = blocked.length > 1 ? `等 ${blocked.length} 步` : '';
        notify({ title: `${who} · ${s.title}：有一步要你允许`, body: `「${g.what} ${g.target.split('\n')[0].slice(0, 80)}」${more}没有做。去「提醒」页允许后，下次就能做。`, scheduleId: s.id });
        return;
      }
      notify({ title: `${who} · ${s.title}`, body: r.text.replace(/\s+/g, ' ').slice(0, 200) || '已完成', sessionId: r.sessionId, scheduleId: s.id });
    } catch (e) {
      notify({ title: `${who} · ${s.title} 没有完成`, body: e instanceof Error ? e.message : String(e), scheduleId: s.id });
      throw e;
    }
  });
  const todos = new Todos({ vault: () => notes.vault, journal, onWrite: () => notes.reindexSoon(200) });
  const todoReminders = new TodoReminders(todos, store, (n) => notify({ ...n, view: 'todos' }));
  const changes = new Changes(store.db);
  const servers = new Servers(store.db, join(dir, 'ssh'));
  const ssh = new Ssh(servers);
  changes.remote = remoteFiles(servers, ssh);
  const databases = new Databases(store.db);
  const dbClients = new DbClients(databases, servers, ssh);
  const browser = new BrowserManager(dir, () => config.get().browser);
  // 电脑控制（Computer Use）：原生驱动或 DSH MCP；DSH 连上/断开后重建空闲会话
  const computer = new ComputerUseManager(() => config.get().computer, { onChange: () => runtime?.invalidate() });
  const preview = new PreviewStore();
  const processes = new ProcessManager({ spillDir: join(dir, 'command-logs') });
  const lsp = new LspManager();
  const questions = new Questions();
  runtime = new Runtime({ gateway, store, config, notes, journal, approvals, questions, memory, agents, groups, skills, mcp, schedules: scheduler, changes, servers, ssh, databases, dbClients, browser, computer, processes, lsp, todos, vision: new Vision(store.db, gateway), dataDir: dir, onTurnEnd: (id) => background.touch(id) });
  mcp.start();
  scheduler.start();
  todoReminders.start();
  void computer.refresh();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { processes.stopAll(); lsp.stopAll(); dbClients.closeAll(); void Promise.allSettled([browser.close(), mcp.close(), computer.close()]).finally(() => process.exit(0)); });
  const token = process.env.KAZE_CORE_TOKEN ?? randomBytes(24).toString('hex');
  const groupChat = new GroupChat({ store, runtime, groups, agents, gateway, notes, journal, skills, onRoundEnd: (id) => background.touch(id) });
  // 首次启动预置开箱即用的「代码团队」（小架/小前/小后/小测/小审）及各自专属技能
  groupChat.ensurePresetCodingTeam();
  const app = createApp({ token, store, runtime, config, notes, journal, approvals, questions, memory, background, gateway, skills, mcp, scheduler, todos, changes, agents, groups, groupChat, servers, ssh, databases, dbClients, browser, computer, preview, dataDir: dir });
  return new Promise((resolve) => {
    serve({ fetch: app.fetch, hostname: '127.0.0.1', port: Number(process.env.KAZE_CORE_PORT ?? 0) }, (addr) => {
      const info = { port: addr.port, token, dataDir: dir, pid: process.pid };
      // 开发调试用：其他本地工具可以读这个文件连上正在运行的 Core
      writeFileSync(join(dir, 'core.json'), JSON.stringify(info), { mode: 0o600 });
      resolve(info);
    });
  });
}
