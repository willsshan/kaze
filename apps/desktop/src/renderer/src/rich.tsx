// 富交互展示卡片（render_html）、浏览器活动卡片（Browser Use）、浏览器交互审批弹窗与设置面板。
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Activity, type ApprovalEvent, type BrowserConfig, type BrowserStatus, type Config } from './api.ts';
import { CopyButton } from './bits.tsx';

const THEME_KEYS = [
  '--bg', '--surface', '--card', '--border', '--border-strong',
  '--text', '--muted', '--accent', '--accent-soft', '--sage', '--warn', '--danger',
] as const;

function readThemeVars(): { vars: Record<string, string>; dark: boolean } {
  const cs = getComputedStyle(document.documentElement);
  const vars: Record<string, string> = {};
  for (const k of THEME_KEYS) {
    const v = cs.getPropertyValue(k).trim();
    if (v) vars[k] = v;
  }
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  vars['--chart-1'] = vars['--accent'] || (dark ? '#e08c5e' : '#c0673e');
  vars['--chart-2'] = vars['--sage'] || (dark ? '#7eb89b' : '#4e8a72');
  vars['--chart-3'] = dark ? '#7ea2d9' : '#4f70a8';
  vars['--chart-4'] = vars['--warn'] || (dark ? '#e0a24a' : '#c48929');
  vars['--chart-5'] = dark ? '#b98bc4' : '#8a5d96';
  vars['--chart-6'] = dark ? '#6ec4cf' : '#3d8f9c';
  return { vars, dark };
}

/** 对话内嵌 HTML / 图表沙箱卡片：通过 Core 独立 CSP 路由 + opaque sandbox iframe 安全运行 */
export function HtmlCard({ a }: { a: Extract<Activity, { kind: 'html' }> }) {
  const [preview, setPreview] = useState<{ id: string; url: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState<number>(Math.min(1200, Math.max(120, a.height ?? 360)));
  const [showCode, setShowCode] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const modalFrameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    let cancelled = false;
    const { vars, dark } = readThemeVars();
    setError(null);
    void api.registerPreview(a.html, vars, dark)
      .then((res) => { if (!cancelled) setPreview(res); })
      .catch((e: Error) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [a.html]);

  // 监听 iframe 内 ResizeObserver 回报的实际内容高度
  useEffect(() => {
    if (!preview) return;
    const onMsg = (ev: MessageEvent) => {
      if (ev.source !== frameRef.current?.contentWindow) return;
      const d = ev.data as { type?: string; id?: string; height?: number } | null;
      if (d?.type === 'kaze-preview-height' && d.id === preview.id && typeof d.height === 'number' && Number.isFinite(d.height)) {
        setHeight(Math.min(1200, Math.max(100, Math.ceil(d.height) + 8)));
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [preview]);

  // 用户切换主题或深浅色时，实时把最新配色推给 iframe，不用重载
  useEffect(() => {
    const sync = () => {
      const { vars, dark } = readThemeVars();
      const msg = { type: 'kaze-preview-theme', vars, dark };
      frameRef.current?.contentWindow?.postMessage(msg, '*');
      modalFrameRef.current?.contentWindow?.postMessage(msg, '*');
    };
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    mq.addEventListener('change', sync);
    return () => { mo.disconnect(); mq.removeEventListener('change', sync); };
  }, []);

  const downloadHtml = () => {
    const blob = new Blob([a.html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${a.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) || 'kaze-view'}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="rich-card">
      <div className="rich-head">
        <span className="rich-title">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="2" y="2.5" width="12" height="11" rx="2" />
            <path d="M5 10.5V8M8 10.5V5.5M11 10.5V7" />
          </svg>
          <b>{a.title}</b>
        </span>
        <div className="rich-actions">
          <button className={`link ${!showCode ? 'on' : ''}`} onClick={() => setShowCode(false)}>预览</button>
          <button className={`link ${showCode ? 'on' : ''}`} onClick={() => setShowCode(true)}>源码</button>
          <CopyButton text={a.html} label="复制" />
          <button className="link" onClick={downloadHtml}>导出</button>
          <button className="link" onClick={() => setExpanded(true)}>放大</button>
        </div>
      </div>
      {error ? (
        <div className="rich-err">{error}</div>
      ) : showCode ? (
        <pre className="rich-code">{a.html}</pre>
      ) : preview ? (
        <iframe
          ref={frameRef}
          className="rich-frame"
          title={a.title}
          src={preview.url}
          sandbox="allow-scripts"
          style={{ height }}
        />
      ) : (
        <div className="rich-loading muted small">正在准备预览…</div>
      )}
      {expanded && preview && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setExpanded(false); }}>
          <div className="dialog rich-modal" role="dialog" aria-modal="true" aria-label={a.title}>
            <div className="rich-head">
              <span className="rich-title"><b>{a.title}</b></span>
              <div className="rich-actions">
                <CopyButton text={a.html} label="复制源码" />
                <button className="link" onClick={downloadHtml}>导出 HTML</button>
                <button className="btn-outline" onClick={() => setExpanded(false)}>关闭</button>
              </div>
            </div>
            <iframe ref={modalFrameRef} className="rich-frame full" title={a.title} src={preview.url} sandbox="allow-scripts" />
          </div>
        </div>
      )}
    </div>
  );
}

const BROWSER_VERB: Record<string, string> = {
  open: '打开了网页', switch_tab: '切换了标签页', snapshot: '查看了网页结构', text: '提取了网页正文',
  screenshot: '截取了网页画面', click: '点击了网页元素', type: '在网页输入了内容', select: '选择了下拉项',
  hover: '悬停了网页元素', press: '按下了按键', scroll: '滚动了网页', wait: '等待了页面加载',
  back: '网页后退', forward: '网页前进', reload: '刷新了网页', eval: '执行了网页脚本',
};

const seconds = (ms?: number) => (ms == null ? '' : ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`);

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** 浏览器工具操作记录卡片：可展开查看网址与每一步操作，截图附带可点击放大缩略图 */
export function BrowserCard({ a }: { a: Extract<Activity, { kind: 'browser' }> }) {
  const [open, setOpen] = useState(false);
  const [zoom, setZoom] = useState(false);
  const verb = a.action.startsWith('batch(')
    ? `在网页上执行了 ${a.action.slice(6, -1)} 步操作`
    : BROWSER_VERB[a.action] ?? '操作了网页';
  const label = a.title?.trim() || hostOf(a.url) || a.url;
  const hasDetail = !!a.url || !!a.steps?.length || !!a.note;

  return (
    <div className={`browser-card ${a.status}`}>
      <button className="cmd-head" aria-expanded={open} disabled={!hasDetail} onClick={() => setOpen(!open)}>
        <svg className="cmd-caret" width="9" height="9" viewBox="0 0 10 10" aria-hidden style={{ transform: open ? 'rotate(90deg)' : undefined }}>
          <path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="8" cy="8" r="6" />
          <path d="M2 8h12M8 2c1.7 1.8 2.4 3.8 2.4 6s-.7 4.2-2.4 6c-1.7-1.8-2.4-3.8-2.4-6S6.3 3.8 8 2Z" />
        </svg>
        <span className="cmd-verb">{a.status === 'denied' ? '没有执行' : verb}</span>
        <span className="browser-label" title={a.url}>{label}</span>
        <span className={`cmd-status ${a.status}`}>
          {a.status === 'denied' ? '未同意' : a.status === 'failed' ? '失败' : '完成'}
          {a.durationMs != null && a.status === 'done' && <span className="cmd-time"> · {seconds(a.durationMs)}</span>}
        </span>
      </button>
      {a.screenshot && (
        <div className="browser-shot-wrap">
          <button className="browser-shot-btn" title="点击放大查看截图" onClick={() => setZoom(true)}>
            <img src={a.screenshot} alt={a.title || '网页截图'} className="browser-shot" />
          </button>
        </div>
      )}
      {open && hasDetail && (
        <div className="cmd-body">
          {a.url && (
            <div className="cmd-section">
              <div className="cmd-label">
                <span>网址</span>
                <CopyButton text={a.url} label="复制网址" />
              </div>
              <pre className="cmd-input">{a.url}</pre>
            </div>
          )}
          {!!a.steps?.length && (
            <div className="cmd-section">
              <div className="cmd-label"><span>步骤</span></div>
              <ul className="browser-steps">{a.steps.map((s, i) => <li key={i}>{s}</li>)}</ul>
            </div>
          )}
          {a.note && <div className="cmd-note">{a.note}</div>}
        </div>
      )}
      {zoom && a.screenshot && (
        <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setZoom(false); }}>
          <div className="dialog browser-zoom" role="dialog" aria-modal="true">
            <div className="rich-head">
              <span className="rich-title"><b>{a.title || '网页截图'}</b><span className="muted small" style={{ marginLeft: 8 }}>{hostOf(a.url)}</span></span>
              <button className="btn-outline" onClick={() => setZoom(false)}>关闭</button>
            </div>
            <img src={a.screenshot} alt={a.title || '网页截图'} className="browser-zoom-img" />
          </div>
        </div>
      )}
    </div>
  );
}

/** 浏览器交互操作审批弹窗 */
export function BrowserApproval({ req, who = 'Kaze', onAnswer }: {
  req: Extract<ApprovalEvent, { kind: 'browser_action' }>;
  who?: string;
  onAnswer: (approve: boolean, remember: boolean) => void;
}) {
  const [remember, setRemember] = useState(false);
  const actionName: Record<string, string> = {
    click: '点击网页元素', type: '输入内容', select: '选择下拉项', press: '按键', eval: '执行自定义脚本',
  };
  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className={`dialog-icon ${req.sensitive ? 'warn' : 'tool'}`}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="10" cy="10" r="7" />
              <path d="M3 10h14M10 3c2 2.2 2.8 4.5 2.8 7s-.8 4.8-2.8 7c-2-2.2-2.8-4.5-2.8-7S8 5.2 10 3Z" />
            </svg>
          </div>
          <div>
            <div className="dialog-title">{who} 想在 {req.host} 上{actionName[req.action] ?? req.action}</div>
            <div className="muted">{req.why ?? req.url}</div>
          </div>
        </div>
        {req.target && <p><strong>目标：</strong>{req.target}</p>}
        {req.detail && <pre className="args">{req.detail}</pre>}
        {req.sensitive && (
          <p className="muted small">这是一个敏感网页操作（可能涉及账号、提交、删除、支付或执行脚本），请确认是你主动要求的。</p>
        )}
        {!req.sensitive && (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内不再询问在 {req.host} 上的常规操作
          </label>
        )}
        <div className="dialog-foot">
          <span className="muted small">{req.url.slice(0, 64)}{req.url.length > 64 ? '…' : ''}</span>
          <div className="dialog-actions">
            <button className="btn-outline" autoFocus={!!req.sensitive} onClick={() => onAnswer(false, false)}>不要执行</button>
            <button className="btn-primary" autoFocus={!req.sensitive} onClick={() => onAnswer(true, remember)}>允许</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 设置页里的「浏览器（Browser Use）」区块 */
export function BrowserSettings({ config, onUpdated }: { config: Config; onUpdated: (c: Config) => void }) {
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [cdpInput, setCdpInput] = useState(config.browser.cdpUrl);
  const [exeInput, setExeInput] = useState(config.browser.executablePath ?? '');

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.browserStatus());
    } catch {
      // 忽略
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    setCdpInput(config.browser.cdpUrl);
    setExeInput(config.browser.executablePath ?? '');
  }, [config.browser.cdpUrl, config.browser.executablePath]);

  const patch = async (p: Partial<BrowserConfig>) => {
    setNotice(null);
    const next = await api.updateSettings({ browser: { ...config.browser, ...p } });
    onUpdated(next);
    await refresh();
  };

  const runTest = async () => {
    setTesting(true);
    setNotice('正在启动或连接浏览器…');
    try {
      const r = await api.testBrowser();
      setNotice(r.ok ? `连接成功：${r.browser ?? ''}（${r.version ?? ''}）` : `连接失败：${r.error ?? '未知错误'}`);
      await refresh();
    } catch (e) {
      setNotice(`测试失败：${(e as Error).message}`);
    } finally {
      setTesting(false);
    }
  };

  const closeNow = async () => {
    await api.closeBrowser();
    setNotice('已关闭浏览器。');
    await refresh();
  };

  const b = config.browser;
  return (
    <>
      <h2>浏览器（Browser Use）</h2>
      <p className="muted small">
        让 Kaze 直接用本机已安装的 Chrome / Edge / Brave 打开动态网页、读表格、截图和交互操作。使用独立资料目录，绝不碰你个人主浏览器的密码和 Cookie。
      </p>
      <section className="box">
        <label className="row radio-row">
          <div>
            <div>启用浏览器工具</div>
            <div className="muted small">开启后，对话中可以使用 browser_open / browser_inspect / browser_act</div>
          </div>
          <input type="checkbox" checked={b.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
        </label>
        {b.enabled && (
          <>
            <div className="row">
              <div>
                <div>连接方式</div>
                <div className="muted small">
                  {b.mode === 'dedicated'
                    ? '由 Kaze 独立拉起系统浏览器（推荐，完全隔离个人资料）'
                    : '连接你手动开启 --remote-debugging-port 的浏览器'}
                </div>
              </div>
              <select value={b.mode} onChange={(e) => void patch({ mode: e.target.value as BrowserConfig['mode'] })}>
                <option value="dedicated">专用浏览器（自动隔离）</option>
                <option value="cdp">连接已有调试端口（CDP）</option>
              </select>
            </div>
            {b.mode === 'dedicated' ? (
              <>
                <div className="row">
                  <div>
                    <div>窗口模式</div>
                    <div className="muted small">需要登录网站时切到「显示窗口」，手动登录一次即可保存在专用资料里</div>
                  </div>
                  <select value={b.headless ? 'headless' : 'visible'} onChange={(e) => void patch({ headless: e.target.value === 'headless' })}>
                    <option value="headless">后台无头运行（不弹窗）</option>
                    <option value="visible">显示浏览器窗口（便于登录）</option>
                  </select>
                </div>
                <div className="row">
                  <div>
                    <div>浏览器程序</div>
                    <div className="muted small">
                      {status?.detected.length
                        ? `已检测到：${status.detected.map((d) => d.name).join('、')}`
                        : '未自动检测到 Chrome/Edge，可手动填写路径'}
                    </div>
                  </div>
                  <div className="choices">
                    <input
                      type="text"
                      value={exeInput}
                      placeholder="留空则自动选择"
                      style={{ width: 220 }}
                      onChange={(e) => setExeInput(e.target.value)}
                      onBlur={() => {
                        const v = exeInput.trim() || null;
                        if (v !== b.executablePath) void patch({ executablePath: v });
                      }}
                    />
                  </div>
                </div>
              </>
            ) : (
              <div className="row">
                <div>
                  <div>CDP 调试地址</div>
                  <div className="muted small">例如启动 Chrome 时加上 --remote-debugging-port=9222</div>
                </div>
                <input
                  type="text"
                  value={cdpInput}
                  placeholder="http://127.0.0.1:9222"
                  style={{ width: 220 }}
                  onChange={(e) => setCdpInput(e.target.value)}
                  onBlur={() => {
                    const v = cdpInput.trim() || 'http://127.0.0.1:9222';
                    if (v !== b.cdpUrl) void patch({ cdpUrl: v });
                  }}
                />
              </div>
            )}
            <div className="row">
              <div>
                <div>当前状态：{status?.running ? `运行中（${status.tabs.length} 个标签页）` : '未启动'}</div>
                <div className="muted small">{notice ?? (status?.version || '首次使用浏览器工具时会自动启动')}</div>
              </div>
              <div className="choices">
                {status?.running && <button className="btn-outline" onClick={() => void closeNow()}>关闭浏览器</button>}
                <button className="btn-outline" disabled={testing} onClick={() => void runTest()}>{testing ? '测试中…' : '测试连接'}</button>
              </div>
            </div>
          </>
        )}
      </section>
    </>
  );
}
