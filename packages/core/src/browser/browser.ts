// 浏览器管理器：负责启动/连接 Chromium 系浏览器（独立专用资料目录或附着已有 CDP 端口），
// 管理标签页、无障碍树快照、截图与交互操作。全程只用 Node 22 内置能力，零重型依赖。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserConfig } from '../config.ts';
import { formatAxTree, type AxRef, type CdpAxNode } from './ax.ts';
import { CdpClient, cdpActivateTarget, cdpCloseTarget, cdpListTargets, cdpNewTarget, cdpVersion, findFreePort, type CdpTarget } from './cdp.ts';
import { detectBrowsers, resolveBrowserBinary, type DetectedBrowser } from './detect.ts';

export type BrowserTab = { id: string; title: string; url: string; active: boolean };

export type BrowserStatus = {
  enabled: boolean;
  running: boolean;
  mode: 'dedicated' | 'cdp';
  headless: boolean;
  browserName: string | null;
  version: string | null;
  detected: DetectedBrowser[];
  tabs: BrowserTab[];
};

export type BrowserSnapshot = {
  url: string;
  title: string;
  text: string;
  refsCount: number;
  truncated: boolean;
  scroll: { y: number; height: number; viewport: number };
  tabs: BrowserTab[];
};

export type BrowserStep = {
  action: 'click' | 'type' | 'select' | 'hover' | 'press' | 'scroll' | 'wait' | 'back' | 'forward' | 'reload' | 'eval';
  ref?: string;
  selector?: string;
  text?: string;
  value?: string;
  key?: string;
  clear?: boolean;
  submit?: boolean;
  double?: boolean;
  direction?: 'up' | 'down' | 'top' | 'bottom';
  deltaY?: number;
  ms?: number;
  script?: string;
};

const KEY_CODES: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已停止'));
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new Error('已停止')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export class BrowserManager {
  private proc: ChildProcess | null = null;
  private httpBase: string | null = null;
  private activeTargetId: string | null = null;
  private client: CdpClient | null = null;
  private refs = new Map<string, AxRef>();
  private currentUrl = '';
  private currentTitle = '';
  private browserName: string | null = null;
  private version: string | null = null;
  private starting: Promise<string> | null = null;
  private lastSignature = '';

  constructor(private readonly dataDir: string, private readonly getConfig: () => BrowserConfig) {}

  private configSignature(cfg: BrowserConfig): string {
    return `${cfg.mode}|${cfg.headless}|${cfg.executablePath ?? ''}|${cfg.cdpUrl}`;
  }

  /** 查看当前浏览器状态（不自动拉起浏览器） */
  async status(): Promise<BrowserStatus> {
    const cfg = this.getConfig();
    const detected = detectBrowsers();
    let running = false;
    let tabs: BrowserTab[] = [];
    const base = this.httpBase ?? (cfg.mode === 'cdp' ? cfg.cdpUrl.trim() : null);
    if (base) {
      try {
        const v = await cdpVersion(base, 1_500);
        this.version = v.Browser ?? this.version;
        running = true;
        const list = await cdpListTargets(base, 1_500);
        tabs = list.map((t) => ({ id: t.id, title: t.title || t.url || '空白页', url: t.url, active: t.id === this.activeTargetId }));
      } catch {
        running = false;
      }
    }
    return {
      enabled: cfg.enabled,
      running,
      mode: cfg.mode,
      headless: cfg.headless,
      browserName: this.browserName ?? (cfg.mode === 'cdp' ? '外部 CDP 浏览器' : detected[0]?.name ?? null),
      version: running ? this.version : null,
      detected,
      tabs,
    };
  }

  /** 测试浏览器是否能正常启动或连接 */
  async test(): Promise<{ ok: boolean; version?: string; browser?: string; error?: string }> {
    try {
      const base = await this.ensureEndpoint();
      const v = await cdpVersion(base, 5_000);
      this.version = v.Browser ?? null;
      return { ok: true, version: v.Browser, browser: this.browserName ?? v.Browser };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 配置改了或用户点关闭时，断开连接并停掉 Kaze 自己拉起的浏览器进程 */
  async close(): Promise<void> {
    const cli = this.client;
    this.client = null;
    this.activeTargetId = null;
    this.refs.clear();
    this.currentUrl = '';
    this.currentTitle = '';
    this.version = null;
    const p = this.proc;
    this.proc = null;
    this.httpBase = null;
    this.starting = null;
    // 先尝试通过 CDP 让浏览器优雅退出（Windows 上能一并回收所有子进程并立刻释放文件句柄）
    if (p && cli?.isOpen) {
      await cli.send('Browser.close', {}, undefined, 1_500).catch(() => {});
    }
    cli?.close();
    if (p && !p.killed && p.exitCode === null) {
      try { p.kill('SIGTERM'); } catch { /* 忽略 */ }
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          if (process.platform === 'win32' && p.pid) {
            try { spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', timeout: 3_000 }); } catch { /* 忽略 */ }
          } else {
            try { p.kill('SIGKILL'); } catch { /* 忽略 */ }
          }
          r();
        }, 2_000);
        p.once('exit', () => { clearTimeout(t); r(); });
      });
    }
  }

  /** 按当前配置确保有可用的 CDP HTTP 端点 */
  private async ensureEndpoint(): Promise<string> {
    const cfg = this.getConfig();
    if (!cfg.enabled) throw new Error('浏览器工具已在设置中关闭，请先到「设置 → 浏览器」里开启。');
    const sig = this.configSignature(cfg);
    if (this.lastSignature && this.lastSignature !== sig) await this.close();
    this.lastSignature = sig;

    if (this.httpBase) {
      try {
        await cdpVersion(this.httpBase, 1_500);
        return this.httpBase;
      } catch {
        await this.close();
      }
    }
    if (this.starting) return this.starting;
    this.starting = cfg.mode === 'cdp' ? this.attachExternal(cfg) : this.launchDedicated(cfg);
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async attachExternal(cfg: BrowserConfig): Promise<string> {
    const raw = (cfg.cdpUrl || 'http://127.0.0.1:9222').trim();
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`调试端口地址格式不对：${raw}`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('调试端口只支持 http/https 地址');
    const base = raw.replace(/\/+$/, '');
    try {
      const v = await cdpVersion(base, 4_000);
      this.httpBase = base;
      this.browserName = '外部 CDP 浏览器';
      this.version = v.Browser ?? null;
      return base;
    } catch {
      throw new Error(`连不上 ${base}。请先用 --remote-debugging-port 启动 Chrome/Edge，或在「设置 → 浏览器」里改成「专用浏览器」模式。`);
    }
  }

  private async launchDedicated(cfg: BrowserConfig): Promise<string> {
    const bin = resolveBrowserBinary(cfg.executablePath);
    if (!bin) {
      throw new Error('电脑上没有检测到 Chrome、Edge、Brave 或 Chromium。请安装任意一款，或在「设置 → 浏览器」里指定浏览器路径。');
    }
    const port = await findFreePort();
    const profileDir = join(this.dataDir, 'browser-profile');
    mkdirSync(profileDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--no-service-autorun',
      '--password-store=basic',
      '--window-size=1280,840',
      ...(cfg.headless ? ['--headless=new', '--disable-gpu'] : []),
      'about:blank',
    ];
    let stderr = '';
    let listenedBase: string | null = null;
    let notifyListening: (() => void) | null = null;
    const child = spawn(bin.path, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf-8')).slice(-2_000);
      const m = /DevTools listening on ws:\/\/([^/\s]+)\//i.exec(stderr);
      if (m && !listenedBase) {
        listenedBase = `http://${m[1]}`;
        notifyListening?.();
        notifyListening = null;
      }
    });
    let exited: string | null = null;
    child.once('exit', (code, sig) => {
      exited = `浏览器提前退出（code=${code ?? 'null'}, signal=${sig ?? 'null'}）${stderr.trim() ? `：${stderr.trim().slice(-200)}` : ''}`;
      notifyListening?.();
      notifyListening = null;
      if (this.proc === child) {
        this.proc = null;
        this.httpBase = null;
        this.client?.close();
        this.client = null;
      }
    });
    this.proc = child;
    this.browserName = bin.name;
    const activePortFile = join(profileDir, 'DevToolsActivePort');
    const detectBase = (): string | null => {
      if (listenedBase) return listenedBase;
      if (existsSync(activePortFile)) {
        try {
          const p = readFileSync(activePortFile, 'utf-8').split(/\r?\n/)[0]?.trim();
          if (p && /^\d+$/.test(p)) return `http://127.0.0.1:${p}`;
        } catch { /* 忽略 */ }
      }
      return null;
    };
    const fallbackBase = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 25_000;
    let lastErr = '';
    while (Date.now() < deadline) {
      if (exited) throw new Error(exited);
      const readyBase = detectBase();
      if (!readyBase && Date.now() < deadline - 8_000) {
        // 先等 Chrome 在 stderr 打印 DevTools listening（避免 Windows 上反复连未监听端口触发每次 1~2 秒的 SYN 超时）
        await new Promise<void>((r) => {
          const t = setTimeout(() => { notifyListening = null; r(); }, 400);
          notifyListening = () => { clearTimeout(t); r(); };
        });
        continue;
      }
      const probeBase = readyBase ?? fallbackBase;
      try {
        const v = await cdpVersion(probeBase, 3_000);
        this.httpBase = probeBase;
        this.version = v.Browser ?? null;
        return probeBase;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        await sleep(250);
      }
    }
    await this.close();
    throw new Error(`启动 ${bin.name} 超时${lastErr ? `（${lastErr}）` : ''}${stderr.trim() ? `：${stderr.trim().slice(-200)}` : ''}`);
  }

  /** 绑定并返回一个活跃页面（Tab）的 CDP 连接 */
  private async ensurePage(signal?: AbortSignal): Promise<{ client: CdpClient; base: string; targetId: string }> {
    const base = await this.ensureEndpoint();
    let targets = await cdpListTargets(base);
    if (this.client?.isOpen && this.activeTargetId && targets.some((t) => t.id === this.activeTargetId)) {
      return { client: this.client, base, targetId: this.activeTargetId };
    }
    this.client?.close();
    this.client = null;
    let target: CdpTarget | undefined = targets.find((t) => t.id === this.activeTargetId) ?? targets.find((t) => !!t.webSocketDebuggerUrl);
    if (!target) {
      target = await cdpNewTarget(base, 'about:blank');
      targets = await cdpListTargets(base);
    }
    if (!target.webSocketDebuggerUrl) throw new Error('浏览器标签页没有可用的调试地址');
    const client = await CdpClient.connect(target.webSocketDebuggerUrl);
    await Promise.all([
      client.send('Page.enable', {}, signal),
      client.send('DOM.enable', {}, signal),
      client.send('Runtime.enable', {}, signal),
      client.send('Accessibility.enable', {}, signal),
    ]);
    this.client = client;
    this.activeTargetId = target.id;
    this.currentUrl = target.url;
    this.currentTitle = target.title;
    return { client, base, targetId: target.id };
  }

  /** 查缓存中的引用信息，给审批弹窗展示可读目标名 */
  describeTarget(ref?: string, selector?: string): { role?: string; name?: string; selector?: string } {
    if (ref) {
      const hit = this.refs.get(ref.replace(/^@/, '').trim());
      if (hit) return { role: hit.role, name: hit.name, selector };
    }
    return selector ? { selector } : {};
  }

  /** 当前已记录的页面地址和标题 */
  currentPage(): { url: string; title: string } {
    return { url: this.currentUrl, title: this.currentTitle };
  }

  /** 列出全部页面标签 */
  async listTabs(signal?: AbortSignal): Promise<BrowserTab[]> {
    const { base } = await this.ensurePage(signal);
    const list = await cdpListTargets(base);
    return list.map((t) => ({ id: t.id, title: t.title || t.url || '空白页', url: t.url, active: t.id === this.activeTargetId }));
  }

  /** 打开或切换标签页 */
  async open(url: string, opts: { newTab?: boolean; signal?: AbortSignal } = {}): Promise<BrowserSnapshot> {
    const base = await this.ensureEndpoint();
    if (opts.newTab) {
      const created = await cdpNewTarget(base, 'about:blank');
      this.activeTargetId = created.id;
      this.client?.close();
      this.client = null;
    }
    const { client, targetId } = await this.ensurePage(opts.signal);
    await cdpActivateTarget(base, targetId);
    const loaded = client.once('Page.loadEventFired', 15_000, opts.signal).catch(() => ({}));
    const nav = await client.send<{ errorText?: string }>('Page.navigate', { url }, opts.signal, 20_000);
    if (nav.errorText) throw new Error(`打开网页失败：${nav.errorText}`);
    await loaded;
    // 给现代前端页面一点时间完成首屏渲染
    await sleep(350, opts.signal);
    this.refs.clear();
    return this.snapshot(opts.signal);
  }

  /** 切换到指定标签（支持传 tabId 或 1-based 序号） */
  async switchTab(tabRef: string, signal?: AbortSignal): Promise<BrowserSnapshot> {
    const base = await this.ensureEndpoint();
    const targets = await cdpListTargets(base);
    const idx = /^\d+$/.test(tabRef.trim()) ? Number(tabRef.trim()) - 1 : -1;
    const hit = idx >= 0 ? targets[idx] : targets.find((t) => t.id === tabRef || t.id.startsWith(tabRef));
    if (!hit) throw new Error(`找不到这个标签页：${tabRef}`);
    this.activeTargetId = hit.id;
    this.client?.close();
    this.client = null;
    await cdpActivateTarget(base, hit.id);
    this.refs.clear();
    return this.snapshot(signal);
  }

  /** 关闭指定（或当前）标签页 */
  async closeTab(tabRef?: string, signal?: AbortSignal): Promise<BrowserTab[]> {
    const base = await this.ensureEndpoint();
    const targets = await cdpListTargets(base);
    const idx = tabRef && /^\d+$/.test(tabRef.trim()) ? Number(tabRef.trim()) - 1 : -1;
    const hit = !tabRef
      ? targets.find((t) => t.id === this.activeTargetId) ?? targets[0]
      : idx >= 0
        ? targets[idx]
        : targets.find((t) => t.id === tabRef || t.id.startsWith(tabRef));
    if (!hit) throw new Error('没有可关闭的标签页');
    if (hit.id === this.activeTargetId) {
      this.client?.close();
      this.client = null;
      this.activeTargetId = null;
      this.refs.clear();
    }
    await cdpCloseTarget(base, hit.id);
    const remaining = await cdpListTargets(base);
    if (!this.activeTargetId && remaining[0]) this.activeTargetId = remaining[0].id;
    void signal;
    return remaining.map((t) => ({ id: t.id, title: t.title || t.url || '空白页', url: t.url, active: t.id === this.activeTargetId }));
  }

  /** 获取当前页面的精简无障碍树快照（带 [e1] 可交互引用） */
  async snapshot(signal?: AbortSignal, maxChars = 12_000): Promise<BrowserSnapshot> {
    const { client, base } = await this.ensurePage(signal);
    const [axRes, metaRes, rawTabs] = await Promise.all([
      client.send<{ nodes?: CdpAxNode[] }>('Accessibility.getFullAXTree', {}, signal, 15_000),
      this.evalValue<{ url: string; title: string; y: number; height: number; viewport: number }>(
        client,
        `({ url: location.href, title: document.title || '', y: Math.round(window.scrollY || 0), height: Math.round(document.documentElement.scrollHeight || 0), viewport: Math.round(window.innerHeight || 0) })`,
        signal,
      ),
      cdpListTargets(base),
    ]);
    const formatted = formatAxTree(axRes.nodes ?? [], maxChars);
    this.refs = formatted.refs;
    this.currentUrl = metaRes.url;
    this.currentTitle = metaRes.title;
    const tabs: BrowserTab[] = rawTabs.map((t) => ({ id: t.id, title: t.title || t.url || '空白页', url: t.url, active: t.id === this.activeTargetId }));
    return {
      url: metaRes.url,
      title: metaRes.title,
      text: formatted.text,
      refsCount: formatted.refs.size,
      truncated: formatted.truncated,
      scroll: { y: metaRes.y, height: metaRes.height, viewport: metaRes.viewport },
      tabs,
    };
  }

  /** 提取页面正文文字（支持指定 CSS 选择器） */
  async readText(selector?: string, signal?: AbortSignal): Promise<{ url: string; title: string; text: string }> {
    const { client } = await this.ensurePage(signal);
    const expr = selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return { url: location.href, title: document.title || '', text: el ? (el.innerText || el.textContent || '') : '' }; })()`
      : `(() => { const el = document.querySelector('article, main') || document.body; return { url: location.href, title: document.title || '', text: el ? (el.innerText || el.textContent || '') : '' }; })()`;
    const res = await this.evalValue<{ url: string; title: string; text: string }>(client, expr, signal);
    this.currentUrl = res.url;
    this.currentTitle = res.title;
    const clean = res.text.replace(/\n{3,}/g, '\n\n').trim();
    const limit = 15_000;
    return { url: res.url, title: res.title, text: clean.length > limit ? `${clean.slice(0, limit)}\n…（正文过长，已截断）` : clean || '（没有提取到文本内容）' };
  }

  /** 截取当前页面（JPEG 75%，兼顾清晰度与体积） */
  async screenshot(fullPage = false, signal?: AbortSignal): Promise<{ data: string; mimeType: 'image/jpeg'; url: string; title: string }> {
    const { client } = await this.ensurePage(signal);
    const meta = await this.evalValue<{ url: string; title: string }>(client, `({ url: location.href, title: document.title || '' })`, signal);
    this.currentUrl = meta.url;
    this.currentTitle = meta.title;
    const shot = await client.send<{ data: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 75,
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    }, signal, 20_000);
    return { data: shot.data, mimeType: 'image/jpeg', url: meta.url, title: meta.title };
  }

  /** 执行单步交互操作 */
  async act(step: BrowserStep, signal?: AbortSignal): Promise<string> {
    const { client } = await this.ensurePage(signal);
    switch (step.action) {
      case 'click': {
        const node = await this.resolveElement(client, step.ref, step.selector, signal);
        await this.clickNode(client, node, !!step.double, signal);
        await sleep(300, signal);
        return `已点击 ${this.targetText(step)}`;
      }
      case 'hover': {
        const node = await this.resolveElement(client, step.ref, step.selector, signal);
        const pt = await this.nodeCenter(client, node, signal);
        if (pt) await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, signal);
        await sleep(150, signal);
        return `已悬停 ${this.targetText(step)}`;
      }
      case 'type': {
        const input = step.text ?? '';
        const node = await this.resolveElement(client, step.ref, step.selector, signal);
        await this.clickNode(client, node, false, signal);
        if (step.clear !== false) {
          await this.callOnNode(client, node, `function() {
            if ('value' in this) { this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); }
            else if (this.isContentEditable) { this.textContent = ''; }
          }`, signal);
        }
        if (input) await client.send('Input.insertText', { text: input }, signal);
        if (step.submit) await this.pressKey(client, 'Enter', signal);
        await sleep(250, signal);
        return `已在 ${this.targetText(step)} 输入内容${step.submit ? '并回车提交' : ''}`;
      }
      case 'select': {
        const val = step.value ?? step.text ?? '';
        const node = await this.resolveElement(client, step.ref, step.selector, signal);
        const picked = await this.callOnNode<string>(client, node, `function(want) {
          if (this.tagName !== 'SELECT') throw new Error('目标不是下拉选择框');
          const opt = Array.from(this.options).find((o) => o.value === want || o.text.trim() === want);
          if (!opt) throw new Error('下拉框里没有选项：' + want);
          this.value = opt.value;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return opt.text.trim() || opt.value;
        }`, signal, [val]);
        await sleep(200, signal);
        return `已选择「${picked}」`;
      }
      case 'press': {
        const key = step.key || 'Enter';
        await this.pressKey(client, key, signal);
        await sleep(250, signal);
        return `已按下 ${key}`;
      }
      case 'scroll': {
        if (step.ref || step.selector) {
          const node = await this.resolveElement(client, step.ref, step.selector, signal);
          const dy = step.deltaY ?? (step.direction === 'up' ? -500 : 500);
          await this.callOnNode(client, node, `function(dy) { this.scrollBy(0, dy); }`, signal, [dy]);
        } else {
          const expr = step.direction === 'top'
            ? 'window.scrollTo(0, 0)'
            : step.direction === 'bottom'
              ? 'window.scrollTo(0, document.documentElement.scrollHeight)'
              : `window.scrollBy(0, ${step.deltaY ?? (step.direction === 'up' ? -600 : 600)})`;
          await this.evalValue(client, expr, signal);
        }
        await sleep(200, signal);
        return `已滚动页面（${step.direction ?? (step.deltaY ? `${step.deltaY}px` : 'down')}）`;
      }
      case 'wait': {
        if (step.text || step.selector) {
          const deadline = Date.now() + Math.min(Math.max(step.ms ?? 8_000, 500), 10_000);
          while (Date.now() < deadline) {
            const matched = await this.evalValue<boolean>(
              client,
              step.selector
                ? `!!document.querySelector(${JSON.stringify(step.selector)})`
                : `(document.body?.innerText || '').includes(${JSON.stringify(step.text)})`,
              signal,
            );
            if (matched) return `等待目标已出现`;
            await sleep(250, signal);
          }
          throw new Error(`等待超时：未出现 ${step.selector ?? step.text}`);
        }
        const ms = Math.min(Math.max(step.ms ?? 1_000, 100), 10_000);
        await sleep(ms, signal);
        return `已等待 ${ms}ms`;
      }
      case 'back':
      case 'forward': {
        const hist = await client.send<{ currentIndex: number; entries: { id: number }[] }>('Page.getNavigationHistory', {}, signal);
        const target = hist.entries[hist.currentIndex + (step.action === 'back' ? -1 : 1)];
        if (!target) return step.action === 'back' ? '已经是最早一页，无法后退' : '已经是最后一页，无法前进';
        const loaded = client.once('Page.loadEventFired', 10_000, signal).catch(() => ({}));
        await client.send('Page.navigateToHistoryEntry', { entryId: target.id }, signal);
        await loaded;
        await sleep(300, signal);
        this.refs.clear();
        return step.action === 'back' ? '已后退一页' : '已前进一页';
      }
      case 'reload': {
        const loaded = client.once('Page.loadEventFired', 15_000, signal).catch(() => ({}));
        await client.send('Page.reload', {}, signal);
        await loaded;
        await sleep(300, signal);
        this.refs.clear();
        return '已刷新页面';
      }
      case 'eval': {
        if (!step.script?.trim()) throw new Error('eval 需要提供 script');
        const val = await this.evalValue<unknown>(client, step.script, signal);
        const text = typeof val === 'string' ? val : JSON.stringify(val, null, 2) ?? 'undefined';
        return text.length > 12_000 ? `${text.slice(0, 12_000)}\n…（返回值已截断）` : text;
      }
    }
  }

  private targetText(step: BrowserStep): string {
    if (step.ref) {
      const hit = this.refs.get(step.ref.replace(/^@/, '').trim());
      if (hit?.name) return `[${hit.ref}] ${hit.role}「${hit.name.slice(0, 30)}」`;
      return `[${step.ref}]`;
    }
    return step.selector ?? '目标元素';
  }

  private async resolveElement(client: CdpClient, ref?: string, selector?: string, signal?: AbortSignal): Promise<{ objectId: string; backendNodeId?: number }> {
    if (ref) {
      const clean = ref.replace(/^@/, '').trim();
      const hit = this.refs.get(clean);
      if (!hit) throw new Error(`找不到引用 ${ref}（页面可能已经刷新，请先用 browser_inspect 重新取快照）`);
      const resolved = await client.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: hit.backendDOMNodeId }, signal);
      if (!resolved.object?.objectId) throw new Error(`元素 [${clean}] 已不在页面上，请重新取快照`);
      return { objectId: resolved.object.objectId, backendNodeId: hit.backendDOMNodeId };
    }
    if (selector) {
      const res = await client.send<{ result?: { objectId?: string; subtype?: string }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        returnByValue: false,
      }, signal);
      if (res.exceptionDetails) throw new Error(`选择器无效：${selector}`);
      if (!res.result?.objectId || res.result.subtype === 'null') throw new Error(`页面上找不到元素：${selector}`);
      return { objectId: res.result.objectId };
    }
    throw new Error('需要提供元素引用 ref（如 e1）或 CSS 选择器 selector');
  }

  private async nodeCenter(client: CdpClient, node: { objectId: string; backendNodeId?: number }, signal?: AbortSignal): Promise<{ x: number; y: number } | null> {
    try {
      await this.callOnNode(client, node, `function() { this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }`, signal);
      const box = await this.callOnNode<{ x: number; y: number; w: number; h: number }>(client, node, `function() {
        const r = this.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      }`, signal);
      return box.w > 0 && box.h > 0 ? { x: Math.round(box.x), y: Math.round(box.y) } : null;
    } catch {
      return null;
    }
  }

  private async clickNode(client: CdpClient, node: { objectId: string; backendNodeId?: number }, doubleClick: boolean, signal?: AbortSignal) {
    const pt = await this.nodeCenter(client, node, signal);
    if (!pt) {
      await this.callOnNode(client, node, `function() { this.focus?.(); this.click?.(); }`, signal);
      return;
    }
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, signal);
    const clicks = doubleClick ? 2 : 1;
    for (let i = 1; i <= clicks; i++) {
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: i }, signal);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: i }, signal);
    }
  }

  private async pressKey(client: CdpClient, keyName: string, signal?: AbortSignal) {
    const spec = KEY_CODES[keyName] ?? { key: keyName, code: keyName.length === 1 ? `Key${keyName.toUpperCase()}` : keyName, keyCode: keyName.length === 1 ? keyName.charCodeAt(0) : 0, text: keyName.length === 1 ? keyName : undefined };
    await client.send('Input.dispatchKeyEvent', { type: spec.text ? 'keyDown' : 'rawKeyDown', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, ...(spec.text ? { text: spec.text } : {}) }, signal);
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode }, signal);
  }

  private async callOnNode<T = unknown>(client: CdpClient, node: { objectId: string }, fn: string, signal?: AbortSignal, args: unknown[] = []): Promise<T> {
    const res = await client.send<{ result?: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>('Runtime.callFunctionOn', {
      objectId: node.objectId,
      functionDeclaration: fn,
      arguments: args.map((v) => ({ value: v })),
      returnByValue: true,
      awaitPromise: true,
    }, signal);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description?.split('\n')[0] || res.exceptionDetails.text || '页面元素操作失败');
    }
    return res.result?.value as T;
  }

  private async evalValue<T = unknown>(client: CdpClient, expression: string, signal?: AbortSignal): Promise<T> {
    const res = await client.send<{ result?: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, signal);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description?.split('\n')[0] || res.exceptionDetails.text || '页面脚本执行失败');
    }
    return res.result?.value as T;
  }
}
