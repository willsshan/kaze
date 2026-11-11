// 连着服务器的对话里，用户在消息里贴出电脑上的文件路径，Kaze 就能看、能传；没贴过的、只在工具结果里出现的不行
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Store } from '../src/store.ts';
import { ConfigStore } from '../src/config.ts';
import { ModelGateway } from '../src/llm/gateway.ts';
import { Runtime } from '../src/agent/runtime.ts';
import { Approvals } from '../src/agent/approvals.ts';
import { MemoryService } from '../src/memory/memory.ts';
import { Agents } from '../src/agent/agents.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import type { Notes } from '../src/vault/notes.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Servers } from '../src/ssh/servers.ts';
import type { Ssh } from '../src/ssh/ssh.ts';

describe('服务器对话里贴出来的电脑上的文件', () => {
  it('贴过路径的能读（重新打开对话也行）；没贴过的、只在文件内容里提到的不行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-local-'));
    const root = join(dir, 'notes');
    mkdirSync(root);
    // 放在 Kaze 的数据文件夹外面（数据文件夹本身不让碰）
    const files = mkdtempSync(join(tmpdir(), 'kaze-mac-'));
    const named = join(files, 'app-dump 2026.sql');
    const other = join(files, 'other.sql');
    writeFileSync(named, `-- 另见 ${other}\nCREATE TABLE t (id int);\n`);
    writeFileSync(other, 'DROP TABLE t;\n');

    const store = new Store(':memory:');
    const config = new ConfigStore(dir, null);
    const gateway = new ModelGateway(config, store);
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'm' }] });
    gateway.models.setProvider(faux.provider);
    const journal = new Journal(store.db, join(dir, 'blobs'));
    const notes = { vault: Vault.init(root), available: true, index: null, reindexSoon: () => {}, reindexNow: () => {} } as unknown as Notes;
    const servers = new Servers(store.db, dir);
    const srv = servers.add({ name: 'web', alias: null, host: '203.0.113.10', user: 'deploy', port: 22, env: 'test', perm: 'ask', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x' });
    const make = () => {
      const r = new Runtime({ gateway, store, config, notes, journal, approvals: new Approvals(), memory: new MemoryService(notes, journal), agents: new Agents(store.db), changes: new Changes(store.db), servers, ssh: {} as Ssh, dataDir: dir });
      // 不去请小模型起标题
      (r as unknown as { title: () => Promise<void> }).title = async () => {};
      return r;
    };
    const session = store.createSession('kaze', '新对话', null, null, srv.id);
    store.setSessionModel(session.id, 'faux/m', null);

    const results: string[] = [];
    const read = (path: string) => [
      fauxAssistantMessage(fauxToolCall('local_read_file', { path }), { stopReason: 'toolUse' }),
      (ctx: { messages: unknown[] }) => {
        const ms = ctx.messages as { role: string; content: unknown }[];
        results.push(JSON.stringify(ms.filter((m) => m.role === 'toolResult').at(-1)?.content));
        return fauxAssistantMessage('好');
      },
    ];

    faux.setResponses([...read(named), ...read(other)] as never);
    const first = make();
    await first.chat(session.id, `帮我看看 ${named}，然后导入到服务器`, () => {});
    expect(results[0]).toContain('CREATE TABLE t');
    // 文件内容里提到的路径不是用户说的
    await first.chat(session.id, '再看看它提到的那个文件', () => {});
    expect(results[1]).toContain('不是用户在这个对话里给你的文件');

    // 重新打开（新的 Runtime 从库里读回来）：之前贴过的照样能读
    faux.setResponses(read(named) as never);
    await make().chat(session.id, '刚才那个文件再看一眼', () => {});
    expect(results[2]).toContain('CREATE TABLE t');
  });
});
