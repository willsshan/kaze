import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Approvals, needsApproval, taskGrant, type ApprovalRequest } from '../src/agent/approvals.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';
import { ComputerUseManager } from '../src/computer/manager.ts';
import { DshComputerBackend, isReadOnlyDshTool, splitCommandLine } from '../src/computer/dsh.ts';
import { defaultExec, lowerMacSteps, lowerWinSteps, MAC_PERMISSION_MSG, MAC_SCREEN_MSG, NativeComputerDriver, pngSize, type ExecFn, type ExecResult } from '../src/computer/native.ts';
import { macFlags, macKey, macTypeChar, parseKeyCombo, winKey, winMods } from '../src/computer/keys.ts';
import { approvalDetail, formatStep, normalizeSteps, stepIsSensitive, stepNeedsApproval } from '../src/computer/steps.ts';
import { describeComputerTool, dshComputerTools, nativeComputerTools } from '../src/computer/tools.ts';
import { pruneOldComputerScreenshots } from '../src/computer/prune.ts';

function fakePng(width: number, height: number): Buffer {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

describe('电脑控制步骤校验与审批规则', () => {
  it('规范化步骤、限制步数与参数范围', () => {
    const steps = normalizeSteps([
      { action: 'click', x: 10.4, y: 20.6, double: true },
      { action: 'scroll', delta_y: 30 },
      { action: 'type', text: '你好' },
      { action: 'wait', ms: 5 },
      { action: 'press', key: 'cmd+c' },
      { action: 'focus', app: 'Safari' },
    ]);
    expect(steps[0]).toEqual({ action: 'click', x: 10, y: 21, double: true });
    expect(steps[3]).toEqual({ action: 'wait', ms: 50 });
    expect(formatStep(steps[0])).toBe('双击 (10, 21)');
    expect(formatStep(steps[3])).toBe('等待 50 毫秒');

    expect(() => normalizeSteps([])).toThrow(/step 或 steps/);
    expect(() => normalizeSteps(Array.from({ length: 13 }, () => ({ action: 'wait', ms: 100 })))).toThrow(/最多执行 12 步/);
    expect(() => normalizeSteps([{ action: 'click', x: 'abc', y: 1 }])).toThrow(/坐标/);
    expect(() => normalizeSteps([{ action: 'scroll', delta_y: 500 }])).toThrow(/滚动量过大/);
    expect(() => normalizeSteps([{ action: 'scroll', delta_y: 10, x: 1 }])).toThrow(/x 和 y/);
    expect(() => normalizeSteps([{ action: 'type', text: '' }])).toThrow(/text/);
    expect(() => normalizeSteps([{ action: 'fly' }])).toThrow(/不支持的动作/);
    expect(() => normalizeSteps([{ action: 'drag', x: 1, y: 1, to_x: 2, to_y: 2, button: 'middle' }])).toThrow(/drag/);
  });

  it('输入文字和按键是敏感操作，审批详情隐藏文字', () => {
    const steps = normalizeSteps([
      { action: 'click', x: 5, y: 6 },
      { action: 'type', text: '我的密码是 123456' },
      { action: 'scroll', delta_y: -20 },
    ]);
    expect(stepNeedsApproval(steps[0])).toBe(true);
    expect(stepNeedsApproval(steps[1])).toBe(true);
    expect(stepNeedsApproval(steps[2])).toBe(false);
    expect(stepIsSensitive(steps[1])).toBe(true);
    expect(stepIsSensitive(steps[0])).toBe(false);
    const detail = approvalDetail(steps);
    expect(detail).not.toContain('123456');
    expect(detail).toContain('内容已隐藏');
  });

  it('computer_action 审批分级、记忆与定时任务', () => {
    const routine: ApprovalRequest = { kind: 'computer_action', action: 'click', detail: '1. 点击 (1, 2)', path: 'computer:desktop' };
    const sensitive: ApprovalRequest = { ...routine, action: 'type', sensitive: true };
    expect(needsApproval('ask', routine)).toBe(true);
    expect(needsApproval('auto', routine)).toBe(false);
    expect(needsApproval('auto', sensitive)).toBe(true);
    expect(needsApproval('full', sensitive)).toBe(false);
    expect(taskGrant(routine)).toBeNull();
    expect(taskGrant(sensitive)).toBeNull();

    const approvals = new Approvals();
    const p1 = approvals.request('s1', routine, () => {});
    const id1 = (approvals as unknown as { pending: Map<string, unknown> }).pending.keys().next().value as string;
    approvals.answer(id1, true, true);
    expect(approvals.isRemembered('s1', routine)).toBe(true);
    expect(approvals.isRemembered('s1', sensitive)).toBe(false);
    void p1;
  });

  it('提示词里的电脑控制路由规则：网页优先浏览器、文件优先文件工具、只读不提操作', () => {
    const p = buildSystemPrompt({ vaultConnected: false, webSearch: false, computerUse: true });
    expect(p).toContain('## 电脑控制（Computer Use）');
    expect(p).toContain('浏览器 CDP 工具');
    expect(p).toContain('文件工具');
    expect(p).toContain('只有需要操作桌面 GUI 应用');
    expect(p).toContain('computer_inspect');
    expect(p).toContain('会按审批方式请用户确认');
    const ro = buildSystemPrompt({ vaultConnected: false, webSearch: false, computerUse: true, readOnly: true });
    expect(ro).toContain('当前是只读模式');
    expect(ro).not.toContain('会按审批方式请用户确认');
    expect(buildSystemPrompt({ vaultConnected: false, webSearch: false })).not.toContain('## 电脑控制');
  });
});

describe('按键与平台键码', () => {
  it('解析组合键', () => {
    expect(parseKeyCombo('Enter')).toEqual({ key: 'enter', mods: [] });
    expect(parseKeyCombo('cmd+shift+t')).toEqual({ key: 't', mods: ['cmd', 'shift'] });
    expect(parseKeyCombo('Ctrl + Alt + Delete')).toEqual({ key: 'delete', mods: ['ctrl', 'alt'] });
    expect(parseKeyCombo('esc')).toEqual({ key: 'escape', mods: [] });
    expect(() => parseKeyCombo('  ')).toThrow();
  });

  it('macOS 键码与修饰键标志', () => {
    expect(macKey('a')?.code).toBe(0);
    expect(macKey('enter')?.code).toBe(36);
    expect(macKey('?')).toEqual({ code: 44, shift: true });
    expect(macKey('nope')).toBeNull();
    expect(macFlags(['cmd', 'shift'])).toBe(1048576 | 131072);
    expect(macTypeChar('a')).toEqual({ code: 0, shift: false });
    expect(macTypeChar('A')).toEqual({ code: 0, shift: true });
    expect(macTypeChar('\n')).toEqual({ code: 36, shift: false });
    expect(macTypeChar('中')).toBeNull();
  });

  it('Windows 虚拟键码与修饰键', () => {
    expect(winKey('a')?.vk).toBe(0x41);
    expect(winKey('enter')?.vk).toBe(0x0d);
    expect(winKey('f5')?.vk).toBe(0x74);
    expect(winKey('unlikely')).toBeNull();
    // Windows 上 cmd 当作 Ctrl
    expect(winMods(['cmd', 'shift'])).toEqual([0x11, 0x10]);
    expect(winMods(['win', 'alt'])).toEqual([0x5b, 0x12]);
  });

  it('步骤翻译成原生操作', () => {
    const steps = normalizeSteps([
      { action: 'click', x: 3, y: 4 },
      { action: 'type', text: 'hi' },
      { action: 'press', key: 'cmd+c' },
      { action: 'press', key: '?' },
      { action: 'focus', app: 'Finder' },
    ]);
    const mac = lowerMacSteps(steps);
    expect(mac.map((o) => o.op)).toEqual(['click', 'typeKeys', 'press', 'press', 'focus']);
    expect(mac[2]).toEqual({ op: 'press', code: 8, flags: 1048576 });
    expect(mac[3]).toEqual({ op: 'press', code: 44, flags: 131072 });

    // 含中文的文字走剪贴板粘贴
    const paste = lowerMacSteps(normalizeSteps([{ action: 'type', text: '中文输入' }]));
    expect(paste).toEqual([{ op: 'paste', text: '中文输入' }]);

    const win = lowerWinSteps(steps);
    expect(win.map((o) => o.op)).toEqual(['click', 'type', 'press', 'press', 'focus']);
    expect(win[2]).toEqual({ op: 'press', mods: [0x11], code: 0x43 });
    expect(win[3]).toEqual({ op: 'press', mods: [0x10], code: 0xbf });

    expect(() => lowerMacSteps(normalizeSteps([{ action: 'press', key: 'notakey' }]))).toThrow(/不支持的按键/);
    expect(() => lowerWinSteps(normalizeSteps([{ action: 'press', key: 'notakey' }]))).toThrow(/不支持的按键/);
  });
});

describe('原生电脑控制驱动', () => {
  it('macOS：状态、窗口、截图缩放（Retina 像素 → 逻辑坐标）与权限错误', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const runPayloads: { mode: string; ops?: unknown[] }[] = [];
    const exec: ExecFn = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'osascript') {
        const payload = JSON.parse(readFileSync(args[3], 'utf-8')) as { mode: string; ops?: unknown[] };
        if (payload.mode === 'status') return { code: 0, stdout: JSON.stringify({ screen: { width: 800, height: 600, scale: 2 }, accessibility: true, frontmost: 'Safari' }), stderr: '' };
        if (payload.mode === 'windows') return { code: 0, stdout: JSON.stringify({ windows: [{ app: 'Safari', title: '首页' }], apps: ['Safari'], accessible: true }), stderr: '' };
        runPayloads.push(payload);
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'screencapture') {
        writeFileSync(args[3], fakePng(1600, 1200));
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'sips') {
        const file = args[3];
        expect(args[1]).toBe('600');
        expect(args[2]).toBe('800');
        writeFileSync(file, fakePng(800, 600));
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    const driver = new NativeComputerDriver({ platform: 'darwin', exec });
    expect(driver.platform).toBe('darwin');
    expect(driver.supported).toBe(true);

    const st = await driver.status();
    expect(st).toEqual({ supported: true, platform: 'darwin', screen: { width: 800, height: 600, scale: 2 }, accessibility: true, frontmost: 'Safari' });

    const wins = await driver.listWindows();
    expect(wins.windows[0]).toEqual({ app: 'Safari', title: '首页' });
    expect(wins.accessible).toBe(true);

    const shot = await driver.screenshot();
    expect(shot.width).toBe(800);
    expect(shot.height).toBe(600);
    expect(pngSize(shot.png)).toEqual({ width: 800, height: 600 });
    expect(calls.some((c) => c.cmd === 'sips')).toBe(true);

    await driver.run(normalizeSteps([{ action: 'click', x: 10, y: 20 }]));
    const runPayload = runPayloads.at(-1)!;
    expect(runPayload.mode).toBe('run');
    expect(runPayload.ops?.[0]).toEqual({ op: 'click', x: 10, y: 20, button: 'left', double: false });
  });

  it('macOS：辅助功能 / 屏幕录制权限不足时给出中文指引', async () => {
    const noAx = async (cmd: string, args: string[]): Promise<ExecResult> => {
      if (cmd === 'osascript') {
        const payload = JSON.parse(readFileSync(args[3], 'utf-8'));
        if (payload.mode === 'run') return { code: 0, stdout: JSON.stringify({ ok: false, error: 'NO_ACCESSIBILITY' }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ screen: { width: 800, height: 600, scale: 1 }, accessibility: false }), stderr: '' };
      }
      if (cmd === 'screencapture') return { code: 1, stdout: '', stderr: 'could not create image from display' };
      return { code: 1, stdout: '', stderr: '' };
    };
    const driver = new NativeComputerDriver({ platform: 'darwin', exec: noAx });
    await expect(driver.run(normalizeSteps([{ action: 'click', x: 1, y: 1 }]))).rejects.toThrow(MAC_PERMISSION_MSG);
    await expect(driver.screenshot()).rejects.toThrow(MAC_SCREEN_MSG);
    const t = await driver.test();
    expect(t.ok).toBe(false);
    expect(t.detail).toContain('辅助功能');
  });

  it('Windows：状态、截图、步骤翻译与 PowerShell 调用', async () => {
    const payloads: Record<string, unknown>[] = [];
    const exec: ExecFn = async (cmd, args) => {
      expect(cmd).toBe('powershell.exe');
      const payload = JSON.parse(readFileSync(args[args.length - 1], 'utf-8')) as Record<string, unknown>;
      payloads.push(payload);
      if (payload.mode === 'status') return { code: 0, stdout: JSON.stringify({ screen: { width: 1920, height: 1080, scale: 1 }, accessibility: true }), stderr: '' };
      if (payload.mode === 'windows') return { code: 0, stdout: JSON.stringify({ windows: [{ app: 'Notepad', title: '记事本' }], apps: ['Notepad'], accessible: true }), stderr: '' };
      if (payload.mode === 'screenshot') {
        writeFileSync(String(payload.path), fakePng(1920, 1080));
        return { code: 0, stdout: JSON.stringify({ ok: true, width: 1920, height: 1080 }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };
    const driver = new NativeComputerDriver({ platform: 'win32', exec });
    expect(driver.platform).toBe('win32');

    const st = await driver.status();
    expect(st.supported).toBe(true);
    expect(st.screen).toEqual({ width: 1920, height: 1080, scale: 1 });
    const shot = await driver.screenshot();
    expect(shot.width).toBe(1920);
    expect(pngSize(shot.png)?.height).toBe(1080);

    await driver.run(normalizeSteps([
      { action: 'click', x: 100, y: 200, button: 'right' },
      { action: 'type', text: '你好' },
      { action: 'press', key: 'ctrl+v' },
    ]));
    const run = payloads.filter((p) => p.mode === 'run').at(-1)!;
    expect(run.ops).toEqual([
      { op: 'click', x: 100, y: 200, button: 'right', double: false },
      { op: 'type', text: '你好' },
      { op: 'press', mods: [0x11], code: 0x56 },
    ]);
  });

  it('Linux 不支持原生驱动；测试脚本执行器能返回结果', async () => {
    const driver = new NativeComputerDriver({ platform: 'linux', exec: async () => ({ code: 0, stdout: '', stderr: '' }) });
    expect(driver.supported).toBe(false);
    const st = await driver.status();
    expect(st.supported).toBe(false);
    expect(st.note).toContain('DSH MCP');
    const t = await driver.test();
    expect(t.ok).toBe(false);
    const r = await defaultExec(process.execPath, ['-e', 'console.log("ok")']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ok');
  });
});

describe('原生电脑控制工具', () => {
  function mockDriver() {
    const ran: unknown[] = [];
    const png = fakePng(800, 600);
    let shots = 0;
    const driver = {
      screenshot: async () => { shots++; return { png, width: 800, height: 600, scale: 1 }; },
      listWindows: async () => ({ windows: [{ app: 'Safari', title: '首页' }], apps: ['Safari'], accessible: true }),
      run: async (steps: unknown[]) => { ran.push(steps); },
      status: async () => ({ supported: true, platform: 'darwin', screen: { width: 800, height: 600, scale: 1 }, accessibility: true }),
      test: async () => ({ ok: true, detail: 'ok' }),
    } as unknown as NativeComputerDriver;
    return { driver, ran, shots: () => shots };
  }

  it('computer_inspect 返回截图和活动卡片，windows 模式列出可见窗口', async () => {
    const { driver } = mockDriver();
    const tools = nativeComputerTools(driver, { confirm: async () => true });
    const inspect = tools.find((t) => t.name === 'computer_inspect')!;
    const shot = await inspect.execute('c1', {});
    expect(shot.content.some((c) => c.type === 'image')).toBe(true);
    const act = (shot.details as { activity?: { kind: string; screenshot?: string; status: string } }).activity;
    expect(act?.kind).toBe('computer');
    expect(act?.status).toBe('done');
    expect(act?.screenshot).toMatch(/^data:image\/png;base64,/);

    const wins = await inspect.execute('c2', { mode: 'windows' });
    expect((wins.content[0] as { text: string }).text).toContain('Safari：首页');
  });

  it('computer_act 按步骤请求审批，敏感输入标记 sensitive，拒绝后不执行', async () => {
    const { driver, ran, shots } = mockDriver();
    const asked: ApprovalRequest[] = [];
    const tools = nativeComputerTools(driver, {
      confirm: async (req) => {
        asked.push(req);
        return !(req.kind === 'computer_action' && req.sensitive);
      },
    });
    const act = tools.find((t) => t.name === 'computer_act')!;

    // 滚动不需要确认
    const scrolled = await act.execute('c1', { action: 'scroll', delta_y: 40 });
    expect(asked).toHaveLength(0);
    expect(ran).toHaveLength(1);
    expect(scrolled.content.some((c) => c.type === 'image')).toBe(true);

    // 点击需要确认（不敏感）
    const clicked = await act.execute('c2', { action: 'click', x: 1, y: 2 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: 'computer_action', action: 'click', path: 'computer:desktop' });
    expect(asked[0]).not.toHaveProperty('sensitive', true);
    expect(clicked.content.some((c) => c.type === 'image')).toBe(true);
    expect(ran).toHaveLength(2);

    // 含按键的批处理是敏感操作：被拒后不执行
    const denied = await act.execute('c3', { steps: [{ action: 'click', x: 1, y: 2 }, { action: 'press', key: 'Enter' }] });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatchObject({ kind: 'computer_action', action: 'batch(2)', sensitive: true });
    expect((asked[1] as { detail: string }).detail).toContain('按下 Enter');
    const deniedAct = denied.details as { approved?: boolean; activity?: { status: string } };
    expect(deniedAct.approved).toBe(false);
    expect(deniedAct.activity?.status).toBe('denied');
    expect(ran).toHaveLength(2);
    expect(shots()).toBe(2);

    // screenshot=false 时不返回图片
    const noShot = await act.execute('c4', { action: 'click', x: 5, y: 5, screenshot: false });
    expect(noShot.content.some((c) => c.type === 'image')).toBe(false);
    expect((noShot.content[0] as { text: string }).text).toContain('没有截取');
    expect(shots()).toBe(2);
  });
});

describe('DSH MCP 电脑控制后端', () => {
  const fixture = join(import.meta.dirname, 'fixtures', 'cua-mcp.mjs');
  const command = `"${process.execPath}" "${fixture}"`;

  it('拆分带引号的命令行', () => {
    expect(splitCommandLine('dsh')).toEqual(['dsh']);
    expect(splitCommandLine('"/Applications/My App/dsh" --verbose')).toEqual(['/Applications/My App/dsh', '--verbose']);
    expect(splitCommandLine("'a b' c")).toEqual(['a b', 'c']);
  });

  it('找不到 dsh 时给出明确错误', async () => {
    const dsh = new DshComputerBackend(() => ({ enabled: true, backend: 'dsh', dshCommand: 'no-such-dsh' }), () => {}, {
      finder: () => null,
      connectTimeoutMs: 2000,
    });
    await dsh.refresh();
    expect(dsh.status().state).toBe('error');
    expect(dsh.status().error).toContain('没有找到');
    const t = await dsh.test();
    expect(t.ok).toBe(false);
    await dsh.close();
  });

  it('原始 MCP 调用返回图片，只读工具识别正确', async () => {
    const dsh = new DshComputerBackend(() => ({ enabled: true, backend: 'dsh', dshCommand: command }), () => {}, { connectTimeoutMs: 10_000 });
    try {
      await dsh.refresh();
      const st = dsh.status();
      expect(st.state).toBe('connected');
      const names = st.tools.map((t) => t.name);
      expect(names).toContain('screenshot');
      expect(names).toContain('click');
      expect(st.tools.find((t) => t.name === 'screenshot')?.readOnly).toBe(true);
      expect(st.tools.find((t) => t.name === 'click')?.readOnly).toBe(false);
      const res = await dsh.callTool('screenshot', {});
      expect(res.content?.[1]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
      expect(isReadOnlyDshTool('get_cursor_position')).toBe(true);
      expect(isReadOnlyDshTool('click')).toBe(false);
    } finally {
      await dsh.close();
    }
  });

  it('包装成 computer_* 工具：审批、敏感判断、图片透传与错误处理', async () => {
    const dsh = new DshComputerBackend(() => ({ enabled: true, backend: 'dsh', dshCommand: command }), () => {}, { connectTimeoutMs: 10_000 });
    try {
      await dsh.refresh();
      const asked: ApprovalRequest[] = [];
      const tools = dshComputerTools(dsh, { confirm: async (req) => { asked.push(req); return true; } });
      const byName = (n: string) => tools.find((t) => t.name === n)!;
      expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['computer_screenshot', 'computer_click', 'computer_type_text']));

      // 只读截图不询问，图片原样返回并作为活动缩略图
      const shot = await byName('computer_screenshot').execute('d1', {});
      expect(asked).toHaveLength(0);
      const img = shot.content.find((c) => c.type === 'image') as { type: string; data: string; mimeType: string } | undefined;
      expect(img).toMatchObject({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
      const act = (shot.details as { activity?: { kind: string; backend: string; screenshot?: string } }).activity;
      expect(act?.kind).toBe('computer');
      expect(act?.backend).toBe('dsh');
      expect(act?.screenshot).toBe('data:image/png;base64,iVBORw0KGgo=');

      // 点击需要审批（不敏感）；type_text 自动判为敏感且内容隐藏
      const clicked = await byName('computer_click').execute('d2', { x: 10, y: 20 });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ kind: 'computer_action', action: 'click', path: 'computer:dsh/click', backend: 'dsh' });
      expect(asked[0]).not.toHaveProperty('sensitive', true);
      expect((clicked.content[0] as { text: string }).text).toContain('clicked 10,20');

      await byName('computer_type_text').execute('d3', { text: '密码abc' });
      expect(asked).toHaveLength(2);
      expect(asked[1]).toMatchObject({ kind: 'computer_action', action: 'type_text', sensitive: true });
      expect((asked[1] as { detail: string }).detail).not.toContain('密码abc');

      // 拒绝时不调用
      const deniedTools = dshComputerTools(dsh, { confirm: async () => false });
      const r = await deniedTools.find((t) => t.name === 'computer_click')!.execute('d4', { x: 1, y: 2 });
      expect((r.details as { approved?: boolean }).approved).toBe(false);

      // 工具报错
      await expect(byName('computer_boom').execute('d5', {})).rejects.toThrow('坏了');
    } finally {
      await dsh.close();
    }
  });

  it('管理器：按后端提供工具与只读清单，测试和状态查询', async () => {
    let cfg = { enabled: false, backend: 'native' as const, dshCommand: null as string | null };
    let changes = 0;
    const driver = {
      platform: 'darwin' as const,
      supported: true,
      status: async () => ({ supported: true, platform: 'darwin' as const, screen: { width: 800, height: 600, scale: 1 }, accessibility: true }),
      test: async () => ({ ok: true, detail: '原生可用' }),
    } as unknown as NativeComputerDriver;
    const dsh = new DshComputerBackend(() => cfg, () => { changes++; }, { finder: () => null });
    const mgr = new ComputerUseManager(() => cfg, { driver, dsh });
    const ctx = { confirm: async () => true };

    expect(mgr.tools(ctx)).toHaveLength(0);
    expect(mgr.readOnlyToolNames().size).toBe(0);

    cfg = { enabled: true, backend: 'native', dshCommand: null };
    expect(mgr.tools(ctx).map((t) => t.name)).toEqual(['computer_inspect', 'computer_act']);
    expect([...mgr.readOnlyToolNames()]).toEqual(['computer_inspect']);
    expect(mgr.describe('computer_act', { action: 'type' })).toBe('在电脑上输入文字');
    expect(mgr.describe('other_tool', {})).toBeUndefined();

    const status = await mgr.status();
    expect(status.ready).toBe(true);
    expect(status.native.supported).toBe(true);
    const tested = await mgr.test();
    expect(tested).toEqual({ ok: true, detail: '原生可用' });
    await mgr.close();
    void changes;
  });
});

describe('历史截图裁剪', () => {
  it('只保留最近两张电脑截图，更早的换成文字说明；其他工具和非图片结果不动', () => {
    const img = { type: 'image' as const, data: 'AAAA', mimeType: 'image/jpeg' };
    const mk = (toolName: string, i: number) => ({
      role: 'toolResult' as const, toolCallId: `c${i}`, toolName,
      content: [{ type: 'text' as const, text: `结果 ${i}` }, ...(toolName === 'read_file' ? [] : [img])],
      isError: false, timestamp: i,
    });
    const msgs = [
      mk('computer_inspect', 1),
      mk('computer_act', 2),
      mk('read_file', 3),
      mk('browser_act', 4),
      mk('computer_act', 5),
      mk('computer_inspect', 6),
    ];
    const out = pruneOldComputerScreenshots(msgs);
    expect(out).toHaveLength(6);
    // 最早两张电脑截图被替换
    expect(out[0].role === 'toolResult' && out[0].content.some((c) => c.type === 'image')).toBe(false);
    expect(out[1].role === 'toolResult' && out[1].content.some((c) => c.type === 'image')).toBe(false);
    // 最近两张保留
    expect(out[4].role === 'toolResult' && out[4].content.some((c) => c.type === 'image')).toBe(true);
    expect(out[5].role === 'toolResult' && out[5].content.some((c) => c.type === 'image')).toBe(true);
    // 其他工具不动
    expect(out[3]).toBe(msgs[3]);
    // 不修改原消息
    expect(msgs[0].role === 'toolResult' && msgs[0].content.some((c) => c.type === 'image')).toBe(true);
  });
});

describe('描述文案', () => {
  it('describeComputerTool 生成界面步骤说明', () => {
    expect(describeComputerTool('computer_inspect', {})).toBe('查看电脑屏幕');
    expect(describeComputerTool('computer_inspect', { mode: 'windows' })).toBe('查看桌面窗口');
    expect(describeComputerTool('computer_act', { action: 'click', double: true })).toBe('双击屏幕');
    expect(describeComputerTool('computer_act', { action: 'press', key: 'cmd+c' })).toBe('按键 cmd+c');
    expect(describeComputerTool('computer_act', { action: 'focus', app: 'Safari' })).toBe('切换到窗口 Safari');
    expect(describeComputerTool('computer_act', { steps: [{ action: 'type' }, { action: 'press' }] })).toBe('在电脑上连续执行 2 步操作');
    expect(describeComputerTool('computer_click', {})).toBe('操作电脑（click）');
    expect(describeComputerTool('other', {})).toBeNull();
  });
});
