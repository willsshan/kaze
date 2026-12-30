// Electron 主进程：拉起 Kaze Core、托盘常驻、保存 API Key（系统钥匙串加密）、全局快捷键唤起小窗口。
// 关掉窗口只是隐藏，Core 继续在后台运行；从托盘菜单「退出」才会真正结束。
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, type IpcMainInvokeEvent, Menu, nativeTheme, Notification, safeStorage, screen, shell, Tray, utilityProcess, type UtilityProcess } from 'electron';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Updater } from './updater.ts';
import { chatNotification, type ChatNotice } from './chat-notifications.ts';
import type { Ui } from '../preload/index.ts';

type Connection = { port: number; token: string };

app.setName('Kaze');
// 开发和真机自检时可以用 KAZE_HOME 指到别的目录，测试不碰真实数据
const kazeDir = ((!app.isPackaged || process.env.KAZE_SMOKE_TEST) && process.env.KAZE_HOME) || join(app.getPath('appData'), 'Kaze');
mkdirSync(kazeDir, { recursive: true });
app.setPath('userData', join(kazeDir, 'electron'));
const secretsFile = join(kazeDir, 'secrets.json');
const configKeyFile = join(kazeDir, 'config.key');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
// Windows 上通知要有应用身份，否则不弹或者显示成 electron.app
if (isWin) app.setAppUserModelId('app.kaze.desktop');

let win: BrowserWindow | null = null;
let quick: BrowserWindow | null = null;
/**
 * 快速唤起的快捷键，按顺序试，第一个没被占用的生效。
 * macOS 用 ⌥ 空格；Windows 上 Alt+空格也是常见的启动器键（PowerToys Run 默认也用它），被占了就退到 Ctrl+Alt+空格。
 */
const QUICK_KEYS = isMac ? ['Alt+Space', 'Alt+Shift+Space'] : ['Alt+Space', 'Control+Alt+Space', 'Alt+Shift+Space'];
let quickKey: string | null = null;
/** Windows 开机自启时带上这个参数，只进托盘不弹窗口 */
const HIDDEN_ARG = '--hidden';
const QUICK_WIDTH = 680;
let tray: Tray | null = null;
let core: UtilityProcess | null = null;
let connection: Promise<Connection> | null = null;
let quitting = false;
let updater: Updater | null = null;

// ---------- 外观：主题和深浅色 ----------

/** 主题的底色和文字色（和 styles.css 一致），窗口刚打开还没画页面时、Windows 标题栏按钮都用它 */
const THEMES = {
  paper: { light: ['#f7f2ea', '#3a3530'], dark: ['#1f1c19', '#ebe3d7'] },
  celadon: { light: ['#eef2ee', '#2c3833'], dark: ['#161c1a', '#e0e8e3'] },
  indigo: { light: ['#eff1f6', '#282d3c'], dark: ['#15182a', '#e1e4f0'] },
  ink: { light: ['#f4f4f2', '#242424'], dark: ['#141414', '#e8e8e5'] },
  sora: { light: ['#f0f6fc', '#1c2c42'], dark: ['#0c1322', '#eaf2ff'] },
  prism: { light: ['#f4f7fb', '#1d2536'], dark: ['#0e0e11', '#edeef5'] },
} as const;
const uiFile = join(kazeDir, 'ui.json');
function readUi(): Ui {
  try {
    const raw = JSON.parse(readFileSync(uiFile, 'utf-8')) as Partial<Ui>;
    return {
      theme: raw.theme && Object.hasOwn(THEMES, raw.theme) ? raw.theme : 'paper',
      mode: raw.mode === 'light' || raw.mode === 'dark' ? raw.mode : 'system',
      motion: raw.motion === 'mid' || raw.motion === 'low' ? raw.motion : 'high',
      chatNotifications: raw.chatNotifications !== false,
    };
  } catch {
    return { theme: 'paper', mode: 'system', motion: 'high', chatNotifications: true };
  }
}
let ui = readUi();
nativeTheme.themeSource = ui.mode;
const themeColors = () => THEMES[ui.theme][nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

// ---------- API Key ----------

function readSecrets(): Record<string, string> {
  if (!existsSync(secretsFile)) return {};
  const raw = JSON.parse(readFileSync(secretsFile, 'utf-8')) as Record<string, string>;
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, safeStorage.decryptString(Buffer.from(v, 'base64'))]));
}

function writeSecret(provider: string, key: string) {
  const raw = existsSync(secretsFile) ? (JSON.parse(readFileSync(secretsFile, 'utf-8')) as Record<string, string>) : {};
  raw[provider] = safeStorage.encryptString(key).toString('base64');
  writeFileSync(secretsFile, JSON.stringify(raw), { mode: 0o600 });
}

/**
 * Core 加密 config.json 里 MCP Token 用的密钥：第一次随机生成，用系统钥匙串加密后存在数据目录。
 * 钥匙串不可用或解不开时返回 null，Core 就按原样存。
 */
function configKey(): string | null {
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    if (existsSync(configKeyFile)) return safeStorage.decryptString(readFileSync(configKeyFile));
    const key = randomBytes(32).toString('hex');
    writeFileSync(configKeyFile, safeStorage.encryptString(key), { mode: 0o600 });
    return key;
  } catch (e) {
    console.error('[kaze] 取不到配置加密密钥：', (e as Error).message);
    return null;
  }
}

/** 开发时没有保存过 Key，就读仓库根目录的 .env。 */
function devEnv(): Record<string, string> {
  if (app.isPackaged) return {};
  const file = join(app.getAppPath(), '..', '..', '.env');
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, 'utf-8')
      .split('\n')
      .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/))
      .filter((m): m is RegExpMatchArray => !!m && !!m[2])
      .map((m) => [m[1], m[2]]),
  );
}

/** 和 Core 里的 apiKeyFor 一致：moonshotai-cn → MOONSHOTAI_CN_API_KEY */
const keyEnv = (provider: string) => `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;

function coreEnv(): Record<string, string> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ...devEnv(), KAZE_HOME: kazeDir };
  for (const [provider, key] of Object.entries(readSecrets())) env[keyEnv(provider)] = key;
  const ck = configKey();
  if (ck) env.KAZE_CONFIG_KEY = ck;
  return env;
}

// ---------- Kaze Core ----------

function startCore(): Promise<Connection> {
  const child = utilityProcess.fork(join(import.meta.dirname, 'core.js'), [], { env: coreEnv(), serviceName: 'Kaze Core', stdio: 'inherit' });
  core = child;
  connection = new Promise((resolve, reject) => {
    // 不能只听第一条消息：Core 启动时如果有错过的提醒，会先发通知再发 ready
    child.on('message', (m: { type: string } & Connection) => {
      if (m.type === 'ready') resolve({ port: m.port, token: m.token });
    });
    child.once('exit', (code) => reject(new Error(`Kaze Core 启动失败（退出码 ${code}）`)));
  });
  child.on('message', (m: { type: string; title?: string; body?: string; sessionId?: string; view?: string }) => {
    if (m.type === 'notify') notify(m.title ?? 'Kaze', m.body ?? '', m.sessionId, m.view);
  });
  child.on('exit', () => {
    if (core !== child || quitting) return;
    // 意外退出时自动重启
    setTimeout(() => void startCore(), 1000);
  });
  return connection;
}

// ---------- 系统通知 ----------

/** 点击通知回到对应的对话、看板详情、待办或提醒页。 */
function notify(title: string, body: string, sessionId?: string, view = 'reminders') {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => {
    showWindow();
    const send = () => {
      if (sessionId && view !== 'board') win?.webContents.send('open-session', sessionId);
      else win?.webContents.send('open-view', view, sessionId);
    };
    if (win?.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
  });
  n.show();
}

async function restartCore(): Promise<Connection> {
  const old = core;
  core = null;
  old?.kill();
  return startCore();
}

// ---------- 窗口与托盘 ----------

function createWindow(visible = true) {
  win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 860,
    minHeight: 560,
    title: 'Kaze',
    // macOS 留出红绿灯；Windows 11 隐藏系统标题栏，右上角用系统自带的最小化/最大化/关闭按钮，颜色跟着主题
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? {} : { titleBarOverlay: overlayColors() }),
    backgroundColor: themeColors()[0],
    show: false,
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), sandbox: true, contextIsolation: true },
  });
  if (visible) win.once('ready-to-show', () => win?.show());
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win?.hide();
    }
  });
  lockDown(win);
  loadRenderer(win);
}

/** Windows 标题栏按钮的底色，和页面背景一致 */
function overlayColors() {
  const [color, symbolColor] = themeColors();
  return { color, symbolColor, height: TITLE_BAR_HEIGHT };
}
/** 换了主题或深浅色：窗口底色、标题栏按钮跟着变，两个窗口的页面都换主题 */
function applyUi() {
  if (win && !win.isDestroyed()) {
    win.setBackgroundColor(themeColors()[0]);
    if (!isMac) win.setTitleBarOverlay(overlayColors());
  }
  for (const w of [win, quick]) if (w && !w.isDestroyed()) w.webContents.send('ui:changed', ui);
}
const TITLE_BAR_HEIGHT = 38;

const RENDERER_FILE = resolve(import.meta.dirname, '../renderer/index.html');

function loadRenderer(w: BrowserWindow, hash = '') {
  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(`${process.env.ELECTRON_RENDERER_URL}${hash ? `#${hash}` : ''}`);
  else void w.loadFile(RENDERER_FILE, hash ? { hash } : {});
}

// ---------- 安全：窗口里只显示 Kaze 自己的页面 ----------
// 页面能拿到 Core 的令牌，所以窗口绝不能跳到别的页面（外部网站、拖进来的 HTML 文件）；
// 链接交给系统打开时只放行网页和邮件，file:// 和其他协议可能直接运行电脑上的程序。

/** 是不是 Kaze 自己的页面：开发时是 Vite 的地址，打包后是 renderer/index.html（# 后面不算） */
function isAppUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (process.env.ELECTRON_RENDERER_URL) return u.origin === new URL(process.env.ELECTRON_RENDERER_URL).origin;
    if (u.protocol !== 'file:') return false;
    const file = fileURLToPath(u);
    return isWin ? file.toLowerCase() === RENDERER_FILE.toLowerCase() : file === RENDERER_FILE;
  } catch {
    return false;
  }
}

/** 用系统默认程序打开链接，只放行 http、https 和 mailto */
function openExternal(url: string) {
  try {
    if (['http:', 'https:', 'mailto:'].includes(new URL(url).protocol)) void shell.openExternal(url);
  } catch {
    // 不是合法地址，忽略
  }
}

/** 窗口不跳走、不开新窗口、不嵌网页；链接交给系统浏览器 */
function lockDown(w: BrowserWindow) {
  const stay = (e: Electron.Event, url: string) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    openExternal(url);
  };
  w.webContents.on('will-navigate', stay);
  w.webContents.on('will-redirect', stay);
  w.webContents.on('will-attach-webview', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
}

/** 只接受 Kaze 自己页面发来的请求 */
/** 用户在「+」里选过的文件：只有这些能当图片读出来 */
const picked = new Set<string>();

function handle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: any[]) => unknown) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!isAppUrl(e.senderFrame?.url ?? '')) throw new Error('拒绝来自外部页面的请求');
    return fn(e, ...args);
  });
}

// ---------- 快速唤起 ----------

function createQuick() {
  quick = new BrowserWindow({
    width: QUICK_WIDTH,
    height: 120,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    // macOS 上做成浮动面板：能盖在全屏应用上，也不会把主窗口一起带到前面
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), sandbox: true, contextIsolation: true },
  });
  // skipTransformProcessType：不然 macOS 上 Electron 会把整个 Kaze 变成「后台小工具」类型，
  // Dock 里的图标就没了（主窗口最小化后找不回来）。快速唤起本身是浮动面板，不靠这个也能盖在全屏应用上
  quick.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  quick.on('blur', () => quick?.hide());
  lockDown(quick);
  loadRenderer(quick, 'quick');
}

function toggleQuick() {
  if (!quick || quick.isDestroyed()) createQuick();
  const q = quick!;
  if (q.isVisible()) return void q.hide();
  // 出现在鼠标所在屏幕的上方三分之一处
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  q.setPosition(Math.round(workArea.x + (workArea.width - QUICK_WIDTH) / 2), Math.round(workArea.y + workArea.height * 0.2));
  const show = () => {
    q.show();
    q.focus();
    q.webContents.send('quick:shown');
  };
  if (q.webContents.isLoading()) q.webContents.once('did-finish-load', show);
  else show();
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function createTray() {
  // macOS 用单色模板图标（跟着菜单栏变色）；Windows 托盘用彩色图标
  tray = new Tray(join(import.meta.dirname, '../../resources', isMac ? 'trayTemplate.png' : 'tray.ico'));
  if (!isMac) tray.on('click', showWindow);
  tray.setToolTip('Kaze');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 Kaze', click: showWindow },
      { label: '快速唤起', ...(quickKey ? { accelerator: quickKey } : {}), click: toggleQuick },
      { label: '检查更新…', click: () => void checkFromTray() },
      { type: 'separator' },
      { label: '退出 Kaze', click: () => { quitting = true; app.quit(); } },
    ]),
  );
}

// ---------- 检查更新 ----------

/** 托盘里点「检查更新」：有新版本就打开主窗口的更新弹窗，没有就弹个通知 */
async function checkFromTray() {
  if (!updater) return;
  const s = await updater.check(true);
  if (s.status === 'available' || s.status === 'downloading' || s.status === 'ready') {
    showWindow();
    const send = () => win?.webContents.send('open-update');
    if (win?.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
  } else if (Notification.isSupported()) {
    new Notification({ title: 'Kaze', body: s.status === 'latest' ? `已经是最新版本（${s.current}）` : `检查更新失败：${s.error ?? '未知原因'}` }).show();
  }
}

// ---------- 真机自检 ----------

/**
 * CI 装好安装包后用 KAZE_SMOKE_TEST=<结果文件> 打开一次：Core 能起来、能查库，界面能渲染出来，
 * 就把结果写进文件并退出（成功退出码 0）。顺带记下渲染进程和子进程的异常，方便看是哪里坏了。
 */
async function smokeTest(out: string) {
  const problems: string[] = [];
  app.on('child-process-gone', (_e, d) => problems.push(`子进程 ${d.type}${d.name ? `（${d.name}）` : ''} 退出：${d.reason}，退出码 ${d.exitCode}`));
  app.on('render-process-gone', (_e, _w, d) => problems.push(`渲染进程退出：${d.reason}，退出码 ${d.exitCode}`));
  const result: Record<string, unknown> = { version: app.getVersion(), exe: process.execPath, problems };
  const step = async <T>(name: string, ms: number, run: () => Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([run(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${ms / 1000} 秒内没有完成`)), ms); })]);
    } catch (e) {
      throw new Error(`${name}：${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const conn = await step('Kaze Core 启动', 60_000, () => connection!);
    result.sessions = await step('Kaze Core 接口', 10_000, async () => {
      const r = await fetch(`http://127.0.0.1:${conn.port}/sessions`, { headers: { authorization: `Bearer ${conn.token}` } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return ((await r.json()) as unknown[]).length;
    });
    result.text = await step('界面渲染', 30_000, async () => {
      for (;;) {
        const text = win && !win.isDestroyed() && !win.webContents.isLoading()
          ? ((await win.webContents.executeJavaScript('document.getElementById("root")?.innerText ?? ""')) as string).trim()
          : '';
        if (text) return text.slice(0, 200);
        await new Promise((r) => setTimeout(r, 500));
      }
    });
    result.ok = problems.length === 0;
  } catch (e) {
    result.ok = false;
    result.error = (e as Error).message;
  }
  writeFileSync(out, JSON.stringify(result, null, 2));
  quitting = true;
  core?.kill();
  app.exit(result.ok ? 0 : 1);
}

// ---------- 启动 ----------

// 同一时间只允许一个 Kaze：再次打开时唤出已有窗口，自己立即退出
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', showWindow);

  handle('core:connection', () => connection);
  handle('secrets:has', (_e, provider: string) => {
    return provider in readSecrets() || !!devEnv()[keyEnv(provider)];
  });
  handle('dialog:pickFolder', async (_e, title: string) => {
    const opts = { title, properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : r.filePaths[0];
  });
  // 输入框的「+」：选几个文件让 Kaze 看；从对话绑定的文件夹（或主目录）开始
  handle('dialog:pickFiles', async (_e, defaultPath?: string) => {
    const opts = {
      title: '选择要让 Kaze 看的文件',
      ...(defaultPath && existsSync(defaultPath) ? { defaultPath } : {}),
      properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[],
    };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    for (const p of r.filePaths) picked.add(p);
    return r.canceled ? [] : r.filePaths;
  });
  // 服务器用密钥登录：选一个私钥文件，从 ~/.ssh 开始。只把位置交给 Core，内容不读
  handle('dialog:pickKeyFile', async () => {
    const ssh = join(app.getPath('home'), '.ssh');
    const opts = {
      title: '选择 SSH 私钥文件',
      ...(existsSync(ssh) ? { defaultPath: ssh } : {}),
      properties: ['openFile', 'showHiddenFiles'] as ('openFile' | 'showHiddenFiles')[],
    };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  // 「+」选的是图片：读出来当图片发（只读用户刚在对话框里选过的文件）
  const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };
  handle('file:readImage', (_e, path: string) => {
    const type = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? ''];
    if (!type || !picked.has(path) || !existsSync(path) || statSync(path).size > 40_000_000) return null;
    return { data: readFileSync(path).toString('base64'), mimeType: type };
  });
  // 角色卡：导出时弹「存储为」写文件，导入时选一个 .kaze 文件读出内容
  const CARD_FILTERS = [{ name: 'Kaze 角色卡', extensions: ['kaze'] }];
  handle('card:save', async (_e, fileName: string, text: string) => {
    const opts = { title: '导出角色卡', defaultPath: join(app.getPath('desktop'), fileName.replace(/[\\/]/g, '')), filters: CARD_FILTERS };
    const r = win && !win.isDestroyed() ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    writeFileSync(r.filePath, String(text));
    return r.filePath;
  });
  handle('card:open', async () => {
    const opts = { title: '导入角色卡', filters: CARD_FILTERS, properties: ['openFile'] as 'openFile'[] };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths[0]) return null;
    if (statSync(r.filePaths[0]).size > 3_000_000) throw new Error('这个文件太大了，不像是角色卡');
    return readFileSync(r.filePaths[0], 'utf-8');
  });
  // 在访达里选中一个文件（导出的角色卡、从服务器下载的文件）：只是显示，不打开
  handle('shell:showFile', (_e, path: string) => (typeof path === 'string' && isAbsolute(path) && existsSync(path) ? shell.showItemInFolder(path) : undefined));
  // 只打开笔记文件（.md / .txt），交给系统默认应用（比如 Obsidian、Typora）
  handle('shell:openNote', (_e, path: string) => (/\.(md|markdown|txt)$/i.test(path) ? shell.openPath(path) : '只能打开笔记文件'));
  handle('shell:openFolder', (_e, path: string) => (existsSync(path) && statSync(path).isDirectory() ? shell.openPath(path) : '只能打开文件夹'));
  // 打开 macOS 系统设置的隐私权限页（电脑控制的辅助功能 / 屏幕录制）
  handle('shell:openPrivacy', (_e, pane: unknown) => {
    if (!isMac) return;
    const urls: Record<string, string> = {
      accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    };
    const url = typeof pane === 'string' ? urls[pane] : undefined;
    if (url) void shell.openExternal(url);
  });
  // 开机自动启动：提醒要 Kaze 在后台开着才能按时弹出
  handle('app:loginItem', (_e, on?: boolean) => {
    // Windows 靠启动参数区分「开机自启」和「用户自己打开」
    const args = isWin ? [HIDDEN_ARG] : undefined;
    if (typeof on === 'boolean') app.setLoginItemSettings({ openAtLogin: on, ...(args ? { args } : {}) });
    return app.getLoginItemSettings(args ? { args } : undefined).openAtLogin;
  });
  // 页面一打开就要知道主题（同步取，免得先闪一下默认配色）
  ipcMain.on('ui:get', (e) => { e.returnValue = isAppUrl(e.senderFrame?.url ?? '') ? ui : null; });
  handle('ui:set', (_e, patch: Partial<Ui>) => {
    const next: Ui = {
      theme: patch.theme && Object.hasOwn(THEMES, patch.theme) ? patch.theme : ui.theme,
      mode: patch.mode === 'system' || patch.mode === 'light' || patch.mode === 'dark' ? patch.mode : ui.mode,
      motion: patch.motion === 'high' || patch.motion === 'mid' || patch.motion === 'low' ? patch.motion : ui.motion,
      chatNotifications: typeof patch.chatNotifications === 'boolean' ? patch.chatNotifications : ui.chatNotifications,
    };
    writeFileSync(uiFile, JSON.stringify(next, null, 2));
    ui = next;
    nativeTheme.themeSource = ui.mode;
    applyUi();
    return ui;
  });
  handle('app:info', () => ({ platform: process.platform, quickKey, version: app.getVersion() }));
  handle('update:get', () => updater?.get() ?? null);
  handle('update:check', () => updater?.check(true) ?? null);
  handle('update:download', () => updater?.download());
  handle('update:cancel', () => updater?.cancel());
  handle('update:install', () => updater?.install() ?? '更新还没准备好');
  handle('update:auto', (_e, on: boolean) => updater?.setAuto(on));
  handle('update:page', () => updater?.openPage());
  handle('app:testNotify', () => notify('Kaze 提醒你', '这是一条测试通知。到点的提醒就会这样弹出来。'));
  handle('app:notifyChat', (e, id: string, kind: ChatNotice, viewing: boolean) => {
    if (quitting || !ui.chatNotifications) return;
    const source = BrowserWindow.fromWebContents(e.sender);
    if (!source || (source !== win && source !== quick)) return;
    const n = chatNotification(source, source === quick, viewing, id, kind);
    if (n) notify(n.title, n.body, n.sessionId, n.view);
  });
  handle('quick:hide', () => quick?.hide());
  handle('quick:resize', (_e, height: number) => {
    if (!quick || quick.isDestroyed()) return;
    const [x, y] = quick.getPosition();
    quick.setBounds({ x, y, width: QUICK_WIDTH, height: Math.round(Math.min(Math.max(height, 80), 620)) });
  });
  // 从小窗口跳到主窗口继续这个对话
  handle('quick:open', (_e, sessionId: string, text?: string) => {
    quick?.hide();
    showWindow();
    const send = () => win?.webContents.send('open-session', sessionId, text);
    if (win?.webContents.isLoading()) win.webContents.once('did-finish-load', send);
    else send();
  });
  handle('secrets:set', (_e, provider: string, key: string) => {
    writeSecret(provider, key.trim());
    return restartCore();
  });

  void app.whenReady().then(() => {
    // 打包后图标来自 .icns；开发时手动给程序坞换上
    if (!app.isPackaged && isMac) app.dock?.setIcon(join(app.getAppPath(), 'build', 'icon.png'));
    // Windows 不需要默认的菜单栏（标题栏已经隐藏），复制粘贴等快捷键由输入框自己处理
    if (isWin) Menu.setApplicationMenu(null);
    void startCore();
    quickKey = QUICK_KEYS.find((k) => globalShortcut.register(k, toggleQuick)) ?? null;
    if (!quickKey) console.error(`[kaze] 快速唤起的快捷键都被其他应用占用了：${QUICK_KEYS.join('、')}`);
    createTray();
    // 开机自动启动时只待在托盘里，不弹主窗口
    const atLogin = isMac ? app.getLoginItemSettings().wasOpenedAtLogin : process.argv.includes(HIDDEN_ARG);
    createWindow(!atLogin);
    createQuick();
    // 检查更新：状态变化推给主窗口；装更新时退出 Kaze（自检时不查）
    updater = new Updater(kazeDir, (s) => { if (win && !win.isDestroyed()) win.webContents.send('update:changed', s); }, () => { quitting = true; app.quit(); });
    if (!process.env.KAZE_SMOKE_TEST) updater.start();
    // 系统切换深浅色时，窗口底色和 Windows 标题栏按钮跟着变
    nativeTheme.on('updated', applyUi);
    app.on('activate', showWindow);
    if (process.env.KAZE_SMOKE_TEST) void smokeTest(process.env.KAZE_SMOKE_TEST);
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('before-quit', () => {
    quitting = true;
    core?.kill();
  });
  app.on('window-all-closed', () => {
    // 不退出：Kaze 常驻后台
  });
}
