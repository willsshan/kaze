import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBrowserUrl, formatAxTree, isSensitiveBrowserAction, type CdpAxNode } from '../src/browser/ax.ts';
import { BrowserManager } from '../src/browser/browser.ts';
import { detectBrowsers } from '../src/browser/detect.ts';
import { browserTools, describeBrowserTool } from '../src/browser/tools.ts';
import { Approvals, needsApproval, taskGrant, type ApprovalRequest } from '../src/agent/approvals.ts';
import { READ_ONLY_TOOLS } from '../src/agent/runtime.ts';

describe('浏览器安全与无障碍树解析', () => {
  it('网址检查：放行公网和 localhost，拦截危险协议与云元数据，内网和超长参数需确认', () => {
    expect(checkBrowserUrl('example.com')).toEqual({ ok: true, url: 'https://example.com/', host: 'example.com' });
    expect(checkBrowserUrl('http://localhost:3000/app')).toEqual({ ok: true, url: 'http://localhost:3000/app', host: 'localhost:3000' });
    expect(checkBrowserUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkBrowserUrl('chrome://settings').ok).toBe(false);
    expect(checkBrowserUrl('javascript:alert(1)').ok).toBe(false);
    expect(checkBrowserUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false);
    expect(checkBrowserUrl('http://metadata.google.internal/').ok).toBe(false);

    const lan = checkBrowserUrl('http://192.168.1.1/admin');
    expect(lan.ok && lan.confirmReason).toMatch(/内网/);

    const exfil = checkBrowserUrl(`https://evil.example/?d=${'a'.repeat(120)}`);
    expect(exfil.ok && exfil.confirmReason).toBeTruthy();
  });

  it('无障碍树格式化：给可交互节点分配顺序 ref，过滤噪音并支持截断', () => {
    const nodes: CdpAxNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: '测试页' }, childIds: ['2', '3', '4', '5'] },
      { nodeId: '2', role: { value: 'heading' }, name: { value: '欢迎使用' }, properties: [{ name: 'level', value: { value: 1 } }] },
      { nodeId: '3', ignored: true, role: { value: 'generic' }, childIds: ['6'] },
      { nodeId: '6', role: { value: 'textbox' }, name: { value: '搜索关键词' }, value: { value: 'Kaze' }, backendDOMNodeId: 101 },
      { nodeId: '4', role: { value: 'button' }, name: { value: '立即搜索' }, backendDOMNodeId: 102, childIds: ['7'] },
      { nodeId: '7', role: { value: 'StaticText' }, name: { value: '立即搜索' } },
      { nodeId: '5', role: { value: 'checkbox' }, name: { value: '记住选择' }, backendDOMNodeId: 103, properties: [{ name: 'checked', value: { value: 'true' } }] },
    ];
    const r = formatAxTree(nodes);
    expect(r.truncated).toBe(false);
    expect(r.refs.size).toBe(3);
    expect(r.refs.get('e1')?.backendDOMNodeId).toBe(101);
    expect(r.refs.get('e2')?.name).toBe('立即搜索');
    expect(r.text).toContain('h1 "欢迎使用"');
    expect(r.text).toContain('[e1] textbox "搜索关键词" value="Kaze"');
    expect(r.text).toContain('[e2] button "立即搜索"');
    expect(r.text).toContain('[e3] checkbox "记住选择" [checked]');
    // 按钮内重复的 StaticText 不应重复输出
    expect(r.text.split('立即搜索').length - 1).toBe(1);

    const short = formatAxTree(nodes, 30);
    expect(short.truncated).toBe(true);
    expect(short.text).toContain('已截断');
  });

  it('敏感操作识别与审批分级', () => {
    expect(isSensitiveBrowserAction('eval')).toMatch(/脚本/);
    expect(isSensitiveBrowserAction('type', { role: 'textbox', name: '登录密码' })).toMatch(/敏感输入框/);
    expect(isSensitiveBrowserAction('click', { role: 'button', name: '确认支付' })).toMatch(/实际影响/);
    expect(isSensitiveBrowserAction('click', { role: 'button', name: 'Delete Account' })).toMatch(/实际影响/);
    expect(isSensitiveBrowserAction('click', { role: 'link', name: '下一页' })).toBeNull();
    expect(isSensitiveBrowserAction('type', { role: 'searchbox', name: '搜索' })).toBeNull();

    const routine: ApprovalRequest = { kind: 'browser_action', action: 'click', url: 'https://example.com', host: 'example.com', path: 'browser:example.com', target: '下一页' };
    const sensitive: ApprovalRequest = { ...routine, sensitive: true, why: '触发敏感操作' };
    expect(needsApproval('ask', routine)).toBe(true);
    expect(needsApproval('auto', routine)).toBe(false);
    expect(needsApproval('auto', sensitive)).toBe(true);
    expect(needsApproval('full', sensitive)).toBe(false);

    // 常规操作可以记住域名，敏感操作绝不记住也不能进定时任务自动授权
    const approvals = new Approvals();
    const p1 = approvals.request('s1', routine, () => {});
    const id1 = (approvals as unknown as { pending: Map<string, unknown> }).pending.keys().next().value as string;
    approvals.answer(id1, true, true);
    expect(approvals.isRemembered('s1', routine)).toBe(true);
    expect(approvals.isRemembered('s1', sensitive)).toBe(false);
    expect(taskGrant(routine)?.key).toBe('browser_action:browser:example.com');
    expect(taskGrant(sensitive)).toBeNull();
    void p1;
  });
});

describe('浏览器工具层', () => {
  function mockBrowser() {
    const acts: string[] = [];
    const snap = {
      url: 'https://example.com/list',
      title: '商品列表',
      text: '[e1] textbox "搜索"\n[e2] button "确认支付"',
      refsCount: 2,
      truncated: false,
      scroll: { y: 0, height: 800, viewport: 800 },
      tabs: [{ id: 't1', title: '商品列表', url: 'https://example.com/list', active: true }],
    };
    const fake = {
      currentPage: () => ({ url: snap.url, title: snap.title }),
      describeTarget: (ref?: string) => (ref === 'e2' ? { role: 'button', name: '确认支付' } : { role: 'textbox', name: '搜索' }),
      open: async () => snap,
      snapshot: async () => snap,
      readText: async () => ({ url: snap.url, title: snap.title, text: '正文内容 123' }),
      screenshot: async () => ({ data: 'AAAA', mimeType: 'image/jpeg' as const, url: snap.url, title: snap.title }),
      act: async (step: { action: string }) => { acts.push(step.action); return `done:${step.action}`; },
      listTabs: async () => snap.tabs,
      switchTab: async () => snap,
      closeTab: async () => [],
      close: async () => {},
    } as unknown as BrowserManager;
    return { fake, acts };
  }

  it('打开、截屏（返回 ImageContent）和批处理交互正常，敏感动作被拒后立即停下', async () => {
    const { fake, acts } = mockBrowser();
    const asked: ApprovalRequest[] = [];
    const tools = browserTools({
      browser: fake,
      confirm: async (req) => {
        asked.push(req);
        return !(req.kind === 'browser_action' && req.sensitive);
      },
    });
    const byName = (n: string) => tools.find((t) => t.name === n)!;

    const opened = await byName('browser_open').execute('c1', { url: 'https://example.com/list' });
    expect((opened.content[0] as { text: string }).text).toContain('商品列表');
    expect((opened.details as { activity?: { kind: string } }).activity?.kind).toBe('browser');

    const shot = await byName('browser_inspect').execute('c2', { mode: 'screenshot' });
    expect(shot.content.some((c) => c.type === 'image')).toBe(true);
    expect((shot.details as { activity?: { screenshot?: string } }).activity?.screenshot).toMatch(/^data:image\/jpeg;base64,/);

    // 批处理：第一步普通输入通过，第二步点击「确认支付」被拒并停止
    const res = await byName('browser_act').execute('c3', {
      steps: [
        { action: 'type', ref: 'e1', text: '咖啡' },
        { action: 'click', ref: 'e2' },
      ],
    });
    expect(acts).toEqual(['type']);
    expect(asked).toHaveLength(2);
    expect((res.content[0] as { text: string }).text).toContain('没有同意');
    expect((res.details as { approved?: boolean; activity?: { status: string } }).approved).toBe(false);
    expect((res.details as { activity?: { status: string } }).activity?.status).toBe('denied');
  });

  it('只读工具集合只暴露打开和查看，不暴露交互写入；工具描述友好', () => {
    expect(READ_ONLY_TOOLS.has('browser_open')).toBe(true);
    expect(READ_ONLY_TOOLS.has('browser_inspect')).toBe(true);
    expect(READ_ONLY_TOOLS.has('browser_act')).toBe(false);
    expect(describeBrowserTool('browser_open', { url: 'https://example.com' })).toContain('example.com');
    expect(describeBrowserTool('browser_inspect', { mode: 'screenshot' })).toBe('截取网页画面');
    expect(describeBrowserTool('browser_act', { steps: [{ action: 'type' }, { action: 'press' }] })).toBe('在网页上连续执行 2 步操作');
  });
});

const hasChrome = detectBrowsers().length > 0;

describe.skipIf(!hasChrome)('真实 Chromium 无头端到端烟测', () => {
  it('能拉起独立 Chrome 打开本地测试页、取快照、输入点击并截图', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kaze-browser-'));
    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Kaze 浏览器测试</title></head><body>
        <h1>数据面板</h1>
        <input id="q" aria-label="关键词" placeholder="输入关键词" />
        <button id="go" onclick="document.getElementById('out').textContent='结果:' + document.getElementById('q').value">查询</button>
        <p id="out">等待查询</p>
      </body></html>`);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    const mgr = new BrowserManager(dir, () => ({
      enabled: true, mode: 'dedicated', headless: true, executablePath: null, cdpUrl: 'http://127.0.0.1:9222',
    }));
    try {
      const snap = await mgr.open(`http://127.0.0.1:${port}/`);
      expect(snap.title).toBe('Kaze 浏览器测试');
      expect(snap.text).toContain('数据面板');
      expect(snap.refsCount).toBeGreaterThanOrEqual(2);

      // 用快照里的 ref 完成输入 + 点击
      const inputRef = [...snap.text.matchAll(/\[(e\d+)\]\s+textbox/g)][0]?.[1];
      const btnRef = [...snap.text.matchAll(/\[(e\d+)\]\s+button\s+"查询"/g)][0]?.[1];
      expect(inputRef).toBeTruthy();
      expect(btnRef).toBeTruthy();

      await mgr.act({ action: 'type', ref: inputRef, text: '销售额' });
      await mgr.act({ action: 'click', ref: btnRef });

      const textRes = await mgr.readText('#out');
      expect(textRes.text).toBe('结果:销售额');

      const shot = await mgr.screenshot();
      const buf = Buffer.from(shot.data, 'base64');
      // JPEG 文件头 FF D8
      expect(buf[0]).toBe(0xff);
      expect(buf[1]).toBe(0xd8);
    } finally {
      await mgr.close();
      await new Promise<void>((r) => srv.close(() => r()));
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Windows 上 Chrome 子进程释放临时目录句柄可能略有延迟
      }
    }
  }, 30_000);
});
