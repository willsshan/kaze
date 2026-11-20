import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore } from '../src/config.ts';
import { Skills, parseSkill, renderSkill } from '../src/skills/skills.ts';
import { SKILL_PRESETS } from '../src/skills/presets.ts';
import { screen } from '../src/memory/memory.ts';
import { McpManager } from '../src/mcp/mcp.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import { needsApproval, type ApprovalRequest } from '../src/agent/approvals.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'kaze-ext-'));

describe('技能', () => {
  it('解析和生成 SKILL.md', () => {
    const md = renderSkill('写周报', '用户要写周报时: 按模板整理', '1. 先 search 本周笔记');
    expect(md).toContain('description: "用户要写周报时: 按模板整理"');
    expect(parseSkill(md)).toEqual({ name: '写周报', description: '用户要写周报时: 按模板整理', body: '\n1. 先 search 本周笔记\n' });
  });

  it('新建、停用、导入、读附带文件、删除', () => {
    const dir = tmp();
    const skills = new Skills(dir, new ConfigStore(dir));
    const s = skills.create('写周报', '要写周报时用', '按 templates/w.md 的格式写');
    expect(skills.active().map((x) => x.name)).toEqual(['写周报']);
    skills.setEnabled(s.id, false);
    expect(skills.active()).toHaveLength(0);
    expect(new ConfigStore(dir).get().skills.disabled).toEqual([s.id]);
    skills.setEnabled(s.id, true);

    // 导入一个包含两个技能的文件夹，其中一个带附带文件
    const src = tmp();
    mkdirSync(join(src, 'pdf', 'templates'), { recursive: true });
    writeFileSync(join(src, 'pdf', 'SKILL.md'), '---\nname: pdf\ndescription: 处理 PDF\n---\n看 templates/a.md');
    writeFileSync(join(src, 'pdf', 'templates', 'a.md'), '模板内容');
    mkdirSync(join(src, 'nodesc'));
    writeFileSync(join(src, 'nodesc', 'SKILL.md'), '没有 frontmatter');
    const added = skills.import(src);
    expect(added.map((x) => x.id).sort()).toEqual(['nodesc', 'pdf']);
    expect(added.find((x) => x.id === 'nodesc')!.error).toContain('description');
    expect(skills.active().map((x) => x.name).sort()).toEqual(['pdf', '写周报']);
    expect(skills.find('pdf')!.files).toEqual(['templates/a.md']);
    expect(skills.readFile('pdf', 'templates/a.md')).toBe('模板内容');
    expect(() => skills.readFile('pdf', '../写周报/SKILL.md')).toThrow();
    expect(() => skills.import(tmp())).toThrow('SKILL.md');

    skills.remove('pdf');
    expect(skills.list().map((x) => x.id).sort()).toEqual(['nodesc', s.id].sort());
  });

  it('提示词里每个技能只占一行；专属技能带【专属】标记排在前面', () => {
    const p = buildSystemPrompt({ vaultConnected: true, webSearch: false, skills: [{ name: '写周报', description: '要写周报时用' }], mcp: ['GitHub'] });
    expect(p).toContain('## 技能');
    expect(p).toContain('- 写周报：要写周报时用');
    expect(p).not.toContain('【专属】');
    expect(p).toContain('MCP）：GitHub');
    expect(buildSystemPrompt({ vaultConnected: true, webSearch: false })).not.toContain('## 技能');

    const pinned = buildSystemPrompt({
      vaultConnected: true,
      webSearch: false,
      skills: [
        { name: '前端工程规范', description: '前端开发时用', pinned: true },
        { name: '写周报', description: '要写周报时用' },
      ],
    });
    expect(pinned).toContain('- 【专属】前端工程规范：前端开发时用');
    expect(pinned).toContain('- 写周报：要写周报时用');
    expect(pinned).toContain('标有【专属】的是为你这个角色专门配备的技能');
  });
});

describe('MCP', () => {
  it('粘贴 README 里的配置', () => {
    const dir = tmp();
    const mcp = new McpManager(new ConfigStore(dir));
    const added = mcp.importJson(JSON.stringify({
      mcpServers: {
        filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
        'remote-api': { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
      },
    }));
    // 立即断开，避免测试里真的去跑 npx
    void mcp.close();
    expect(added.map((s) => [s.id, s.transport])).toEqual([['filesystem', 'stdio'], ['remote_api', 'http']]);
    expect(new ConfigStore(dir).get().mcp[1].headers).toEqual({ Authorization: 'Bearer x' });
    expect(() => mcp.importJson('{"a":1}')).toThrow('没有在这段配置里找到服务');
    expect(() => mcp.importJson('不是 json')).toThrow('JSON');
  });

  it('Token 加密存盘，读出来是原文；以前明文存的自动改成加密', () => {
    const dir = tmp();
    const key = Buffer.alloc(32, 7);
    const server = { id: 'gh', name: 'GitHub', enabled: true, transport: 'stdio' as const, command: 'npx', env: { GITHUB_TOKEN: 'ghp_secret123' }, confirm: false };
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ mcp: [server] }));
    expect(new ConfigStore(dir, key).get().mcp[0].env).toEqual({ GITHUB_TOKEN: 'ghp_secret123' });
    const disk = readFileSync(join(dir, 'config.json'), 'utf-8');
    expect(disk).not.toContain('ghp_secret123');
    expect(disk).toContain('enc:v1:');
    if (process.platform !== 'win32') expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
    const store = new ConfigStore(dir, key);
    store.update({ mcp: [{ ...server, id: 'api', transport: 'http', url: 'https://x', headers: { Authorization: 'Bearer tok_9' } }] });
    expect(readFileSync(join(dir, 'config.json'), 'utf-8')).not.toContain('tok_9');
    expect(new ConfigStore(dir, key).get().mcp[0].headers).toEqual({ Authorization: 'Bearer tok_9' });
    // 密钥不对：解不开就保持密文，不会崩
    expect(new ConfigStore(dir, Buffer.alloc(32, 1)).get().mcp[0].headers?.Authorization).toMatch(/^enc:v1:/);
  });

  it('连接本地服务、列工具、调用、确认和报错', async () => {
    const dir = tmp();
    const mcp = new McpManager(new ConfigStore(dir));
    const fixture = join(import.meta.dirname, 'fixtures', 'echo-mcp.mjs');
    const cfg = mcp.add({ name: 'Echo', transport: 'stdio', command: process.execPath, args: [fixture], enabled: false });
    await mcp.update(cfg.id, { enabled: true });
    const st = mcp.status()[0];
    expect(st.state, st.error).toBe('connected');
    expect(st.tools.map((t) => t.name)).toEqual(['add', 'boom']);
    expect(st.tokens).toBeGreaterThan(0);

    const asked: ApprovalRequest[] = [];
    let allow = false;
    const tools = mcp.agentTools(async (r) => { asked.push(r); return allow; });
    const add = tools.find((t) => t.name === 'mcp__echo__add')!;
    await expect(add.execute('1', { a: 2, b: 3 })).rejects.toThrow('没有同意');
    expect(asked[0]).toMatchObject({ kind: 'mcp_tool', server: 'Echo', tool: 'add' });
    allow = true;
    const r = await add.execute('2', { a: 2, b: 3 });
    expect(r.content[0]).toEqual({ type: 'text', text: '和是 5' });
    await expect(tools.find((t) => t.name === 'mcp__echo__boom')!.execute('3', {})).rejects.toThrow('坏了');

    expect(asked[0]).toMatchObject({ required: true });
    expect(needsApproval('auto', asked[0])).toBe(true);
    expect(needsApproval('full', asked[0])).toBe(false);

    // 关掉单个工具、关掉确认：要不要问交给审批方式，「自动」下不问，「每次问我」还是要问
    await mcp.update(cfg.id, { disabledTools: ['boom'], confirm: false });
    const t2 = mcp.agentTools(async (r) => {
      expect(needsApproval('ask', r)).toBe(true);
      return !needsApproval('auto', r);
    });
    expect(t2.map((t) => t.name)).toEqual(['mcp__echo__add']);
    expect((await t2[0].execute('4', { a: 1, b: 1 })).content[0]).toEqual({ type: 'text', text: '和是 2' });
    await mcp.close();
  }, 30_000);

  it('还在连接时断开，启动到一半的子进程也会被结束', async () => {
    const dir = tmp();
    const pidFile = join(dir, 'pid');
    const mcp = new McpManager(new ConfigStore(dir));
    // 一个永远不回应握手的「服务」：只记下自己的进程号然后挂着
    const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const cfg = mcp.add({ name: 'hang', transport: 'stdio', command: process.execPath, args: ['-e', script], enabled: false });
    void mcp.update(cfg.id, { enabled: true });
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); return ok(); };
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    expect(mcp.status()[0].state).toBe('connecting');
    await mcp.close();
    expect(await until(() => !alive(pid))).toBe(true);
  }, 30_000);

  it('命令不存在时给出人话', async () => {
    const dir = tmp();
    const mcp = new McpManager(new ConfigStore(dir));
    const cfg = mcp.add({ name: 'x', transport: 'stdio', command: 'kaze-no-such-cmd', enabled: false });
    await mcp.update(cfg.id, { enabled: true });
    expect(mcp.status()[0]).toMatchObject({ state: 'error' });
    expect(mcp.status()[0].error).toContain('找不到命令');
    await mcp.close();
  }, 30_000);
});

describe('技能放在笔记文件夹里', async () => {
  const { Store } = await import('../src/store.ts');
  const { Vault } = await import('../src/vault/vault.ts');
  const { Journal } = await import('../src/vault/journal.ts');
  const { buildTools } = await import('../src/agent/tools.ts');
  const { existsSync, readFileSync } = await import('node:fs');

  const setup = () => {
    const dir = tmp();
    const vault = Vault.init(join(dir, 'notes'));
    const store = new Store(':memory:');
    const journal = new Journal(store.db, join(dir, 'blobs'));
    const notes = { vault: null as unknown, reindexSoon: () => {} };
    const skills = new Skills(dir, new ConfigStore(dir), notes as never, journal);
    return { dir, vault, journal, notes, skills };
  };

  it('连接前建的技能，连接后搬进 Kaze/Skills/；改动进写入日志，能撤销', () => {
    const { dir, vault, journal, notes, skills } = setup();
    skills.create('写周报', '要写周报时用', '写五条');
    expect(existsSync(join(dir, 'skills', '写周报', 'SKILL.md'))).toBe(true);
    notes.vault = vault;
    expect(skills.list().map((s) => s.id)).toEqual(['写周报']);
    expect(existsSync(join(vault.root, 'Kaze/Skills/写周报/SKILL.md'))).toBe(true);
    expect(existsSync(join(dir, 'skills', '写周报'))).toBe(false);

    skills.save('写周报', renderSkill('写周报', '要写周报时用', '只写三条'), { reason: '用户说三条就够', actor: 'kaze' });
    const [entry] = journal.list();
    expect(entry).toMatchObject({ path: 'Kaze/Skills/写周报/SKILL.md', actor: 'kaze', tool: 'skill', reason: '用户说三条就够' });
    journal.revert(vault, entry.id);
    expect(readFileSync(join(vault.root, 'Kaze/Skills/写周报/SKILL.md'), 'utf-8')).toContain('写五条');
  });

  it('Kaze 用 skill 工具新建、小改、重写；含密钥的内容拒绝写入', async () => {
    const { vault, notes, skills } = setup();
    notes.vault = vault;
    const tools = buildTools({ sessionId: 's', skills, vault: () => vault, index: () => null, webSearchKey: () => undefined, onWrite: () => {} } as never);
    const run = async (args: object) => ((await tools.find((t) => t.name === 'skill')!.execute('1', args as never)).content[0] as { text: string }).text;
    expect(await run({ action: 'create', name: '写周报', description: '用户让我写周报时', body: '1. 列出本周完成\n2. 每段不超过 5 条', reason: '用户的固定格式' })).toContain('已新建技能「写周报」');
    expect(await run({ action: 'create', name: '写周报', description: 'x', body: 'y', reason: 'r' })).toContain('已经有');
    expect(await run({ action: 'edit', name: '写周报', old: '每段不超过 5 条', new: '一共只写三条', reason: '用户说三条就够' })).toContain('已修改技能「写周报」');
    expect(skills.read('写周报')).toContain('一共只写三条');
    expect(skills.read('写周报')).toContain('description: 用户让我写周报时');
    expect(await run({ action: 'edit', name: '写周报', old: '不存在的话', new: 'x', reason: 'r' })).toContain('找不到');
    expect(await run({ action: 'rewrite', name: '写周报', body: '只写三条，先结论', reason: '重写' })).toContain('已修改');
    const after = parseSkill(skills.read('写周报'));
    expect(after.description).toBe('用户让我写周报时');
    expect(after.body.trim()).toBe('只写三条，先结论');
    await expect(run({ action: 'create', name: '部署', description: '部署时用', body: '用 sk-abcdefghijklmnopqrstuvwx 登录', reason: 'r' })).rejects.toThrow('密钥');
  });

  it('兼容 ECC / Claude Code 多行 YAML frontmatter 与 skills/ 子目录导入（进改动记录可撤销）', () => {
    const ecc = `\uFEFF---
# ECC 风格的 frontmatter
name: "verification-loop"
description: >-
  Run build, typecheck, lint, tests, and diff review
  before completing a task.
metadata:
  name: should-not-override
  author: affaan-m
---

# Verification Loop
1. Build
`;
    const parsed = parseSkill(ecc);
    expect(parsed.name).toBe('verification-loop');
    expect(parsed.description).toBe('Run build, typecheck, lint, tests, and diff review before completing a task.');
    expect(parsed.body).toContain('# Verification Loop');

    const literal = `---\nname: 'demo''s skill'\ndescription: |\n  第一行\n  第二行\n---\n正文`;
    expect(parseSkill(literal)).toEqual({ name: "demo's skill", description: '第一行\n第二行', body: '正文' });

    // 直接选仓库根目录（下面有 skills/ 子目录）也能导入，并且 SKILL.md 进写入日志可撤销
    const { vault, journal, notes, skills } = setup();
    notes.vault = vault;
    const repo = tmp();
    mkdirSync(join(repo, 'skills', 'verification-loop', 'scripts'), { recursive: true });
    writeFileSync(join(repo, 'skills', 'verification-loop', 'SKILL.md'), ecc);
    writeFileSync(join(repo, 'skills', 'verification-loop', 'scripts', 'check.sh'), 'echo ok');

    const added = skills.import(repo);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ id: 'verification-loop', name: 'verification-loop', enabled: true, files: ['scripts/check.sh'] });
    expect(added[0].error).toBeUndefined();
    expect(skills.readFile('verification-loop', 'scripts/check.sh')).toBe('echo ok');

    const [entry] = journal.list();
    expect(entry).toMatchObject({ path: 'Kaze/Skills/verification-loop/SKILL.md', actor: 'user', tool: 'skill' });
    journal.revert(vault, entry.id);
    expect(existsSync(join(vault.root, 'Kaze/Skills/verification-loop/SKILL.md'))).toBe(false);
  });

  it('内置 ECC 精选技能库：内容安全、可按需单个/批量安装、幂等跳过、进改动记录且可撤销', () => {
    expect(SKILL_PRESETS.length).toBeGreaterThanOrEqual(12);
    for (const id of ['architecture-plan', 'frontend-engineering', 'backend-engineering', 'systematic-debugging', 'code-review-checklist']) {
      expect(SKILL_PRESETS.some((p) => p.id === id), id).toBe(true);
    }
    for (const p of SKILL_PRESETS) {
      expect(p.id && p.name && p.description && p.body && p.upstream).toBeTruthy();
      expect(p.bodyTokens).toBeGreaterThan(0);
      expect(p.residentTokens).toBeGreaterThan(0);
      // 保证 Kaze 后续自己用 skill 工具修改这些技能时不会被安全检查误拦
      expect(screen(`${p.name}\n${p.description}\n${p.body}`), p.id).toBeNull();
      const rt = parseSkill(renderSkill(p.name, p.description, p.body));
      expect(rt.name).toBe(p.name);
      expect(rt.description).toBe(p.description);
    }

    const { vault, journal, notes, skills } = setup();
    notes.vault = vault;
    expect(skills.presets().every((p) => !p.installed && p.installedId === null)).toBe(true);

    // 单个安装
    const one = skills.installPresets(['verification-loop']);
    expect(one.map((s) => s.id)).toEqual(['verification-loop']);
    expect(skills.active().map((s) => s.id)).toEqual(['verification-loop']);
    expect(existsSync(join(vault.root, 'Kaze/Skills/verification-loop/SKILL.md'))).toBe(true);
    expect(skills.presets().find((p) => p.id === 'verification-loop')).toMatchObject({ installed: true, installedId: 'verification-loop' });

    // 批量安装全部：已装的自动跳过，只安装剩下的
    const rest = skills.installPresets(SKILL_PRESETS.map((p) => p.id));
    expect(rest).toHaveLength(SKILL_PRESETS.length - 1);
    expect(skills.presets().every((p) => p.installed)).toBe(true);
    expect(skills.active()).toHaveLength(SKILL_PRESETS.length);

    // 全部进入写入日志，撤销第一条（最新安装的）即可移除对应 SKILL.md
    expect(journal.list().length).toBe(SKILL_PRESETS.length);
    const latest = journal.list()[0];
    journal.revert(vault, latest.id);
    expect(existsSync(join(vault.root, latest.path))).toBe(false);

    // 不存在的精选 ID 给出明确提示
    expect(() => skills.installPresets(['no-such-preset'])).toThrow('没有叫');
  });
});
