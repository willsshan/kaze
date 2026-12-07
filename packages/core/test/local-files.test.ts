import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Store } from '../src/store.ts';
import { ConfigStore } from '../src/config.ts';
import { ModelGateway } from '../src/llm/gateway.ts';
import { Runtime, type ChatEvent } from '../src/agent/runtime.ts';
import { Approvals } from '../src/agent/approvals.ts';
import { MemoryService } from '../src/memory/memory.ts';
import { Agents } from '../src/agent/agents.ts';
import { Vault } from '../src/vault/vault.ts';
import { Journal } from '../src/vault/journal.ts';
import type { Notes } from '../src/vault/notes.ts';
import { Changes } from '../src/workspace/changes.ts';
import { Servers } from '../src/ssh/servers.ts';
import type { Ssh } from '../src/ssh/ssh.ts';

const tempDirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kaze-local-'));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('服务器会话同时访问本机和绑定的服务器', () => {
  it('在本机读写并执行命令，再把本机生成的文件上传到绑定的服务器', async () => {
    const dir = temp();
    const root = join(dir, 'notes');
    mkdirSync(root);
    // 放在 Kaze 的数据文件夹外面（数据文件夹本身不让碰）
    const files = temp();
    const input = join(files, 'input.txt');
    const artifact = join(files, 'artifact.tar');
    const protectedFile = join(dir, 'private.txt');
    writeFileSync(input, 'local input');
    writeFileSync(protectedFile, 'private data');

    const store = new Store(':memory:');
    const config = new ConfigStore(dir, null);
    const gateway = new ModelGateway(config, store);
    const faux = fauxProvider({ provider: 'faux', models: [{ id: 'm' }] });
    gateway.models.setProvider(faux.provider);
    const journal = new Journal(store.db, join(dir, 'blobs'));
    const notes = { vault: Vault.init(root), available: true, index: null, reindexSoon: () => {}, reindexNow: () => {} } as unknown as Notes;
    const servers = new Servers(store.db, dir);
    const srv = servers.add({ name: 'web', alias: null, host: '203.0.113.10', user: 'deploy', port: 22, env: 'test', perm: 'ask', hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:x' });
    const approvals = new Approvals();
    const events: ChatEvent[] = [];
    const onEvent = (event: ChatEvent) => {
      events.push(event);
      if (event.type === 'approval') approvals.answer(event.id, true);
    };
    const upload = vi.fn(async (_server, local: string) => {
      expect(readFileSync(local, 'utf8')).toBe('generated locally');
      return { status: 'done' as const, backup: null, durationMs: 1 };
    });
    const exec = vi.fn(async () => ({ status: 'done' as const, exitCode: 0, output: 'remote ok', durationMs: 1 }));
    const ssh = {
      probeUpload: async () => ({ path: '/tmp/artifact.tar', existing: null, free: 1024, writable: true }),
      upload,
      exec,
    } as unknown as Ssh;
    const make = () => {
      const r = new Runtime({ gateway, store, config, notes, journal, approvals, memory: new MemoryService(notes, journal), agents: new Agents(store.db), changes: new Changes(store.db), servers, ssh, dataDir: dir });
      // 不去请小模型起标题
      (r as unknown as { title: () => Promise<void> }).title = async () => {};
      return r;
    };
    const session = store.createSession('kaze', '新对话', null, null, srv.id);
    store.setSessionModel(session.id, 'faux/m', null);
    store.setSessionApproval(session.id, 'ask');

    const results: string[] = [];
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    const after = (next = fauxAssistantMessage('完成')) => (ctx: { messages: unknown[] }) => {
      const messages = ctx.messages as { role: string; content: unknown }[];
      results.push(JSON.stringify(messages.filter((m) => m.role === 'toolResult').at(-1)?.content));
      return next;
    };
    const push = call('server_upload', { local_path: artifact, path: '/tmp/artifact.tar', reason: '上传本机产物' });
    try {
      faux.setResponses([
        call('read_file', { path: input }),
        after(call('run_command', { command: 'node --version', cwd: files, reason: '检查本机运行环境' })),
        after(call('write_file', { path: artifact, content: 'generated locally' })),
        after(push),
        after(call('server_run', { command: 'pwd', reason: '检查服务器环境' })),
        after(),
      ] as never);
      await make().chat(session.id, '在本机准备产物并上传到这台服务器', onEvent);
      expect(results[0]).toContain('local input');
      expect(results[1]).toContain('退出码 0');
      expect(results[4]).toContain('remote ok');
      expect(upload).toHaveBeenCalledOnce();
      expect(upload).toHaveBeenCalledWith(expect.objectContaining({ id: srv.id }), expect.stringContaining('artifact.tar'), '/tmp/artifact.tar', expect.anything());
      expect(exec).toHaveBeenCalledWith(expect.objectContaining({ id: srv.id }), 'pwd', expect.anything());
      const requests = events.filter((event) => event.type === 'approval');
      expect(requests.map((event) => event.kind)).toEqual(['command', 'file_write', 'server_file']);
      expect(requests.at(-1)).toMatchObject({ server: srv.id, upload: { from: expect.stringContaining('artifact.tar') } });

      store.setSessionServerPerm(session.id, 'read');
      faux.setResponses([push, after(call('server_upload', { local_path: protectedFile, path: '/tmp/private.txt', reason: '边界测试' })), after()] as never);
      await make().chat(session.id, '再次上传产物', onEvent);
      expect(results[5]).toContain('只看');
      expect(results[6]).toContain('Kaze 不能访问');
      expect(upload).toHaveBeenCalledOnce();
    } finally {
      store.db.close();
    }
  });
});
