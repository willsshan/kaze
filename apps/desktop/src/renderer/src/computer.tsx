// 电脑控制（Computer Use）界面：活动卡片、交互审批弹窗和设置面板。
import { useCallback, useEffect, useState } from 'react';
import { api, type Activity, type ApprovalEvent, type ComputerConfig, type ComputerStatus, type Config } from './api.ts';

function secs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const SINGLE_VERB: Record<string, string> = {
  screenshot: '查看了电脑屏幕',
  windows: '查看了桌面窗口',
  click: '点击了屏幕',
  drag: '拖动了鼠标',
  scroll: '滚动了屏幕',
  type: '在电脑上输入了文字',
  press: '按下了按键',
  move: '移动了鼠标',
  wait: '等待了一会儿',
  focus: '切换了窗口',
};

function cardVerb(a: Extract<Activity, { kind: 'computer' }>): string {
  if (a.action.startsWith('batch(')) return `在电脑上执行了 ${a.action.slice(6, -1)} 步操作`;
  return SINGLE_VERB[a.action] ?? `执行了电脑操作 ${a.action}`;
}

/** 电脑控制操作记录卡片：可展开查看每一步操作，截图附带可点击放大缩略图 */
export function ComputerCard({ a }: { a: Extract<Activity, { kind: 'computer' }> }) {
  const [open, setOpen] = useState(false);
  const [zoom, setZoom] = useState(false);
  const verb = cardVerb(a);
  const hasDetail = !!a.steps?.length || !!a.note;
  return (
    <div className={`browser-card computer-card ${a.status}`}>
      <button className="cmd-head" aria-expanded={open} disabled={!hasDetail} onClick={() => setOpen(!open)}>
        <svg className="cmd-caret" width="9" height="9" viewBox="0 0 10 10" aria-hidden style={{ transform: open ? 'rotate(90deg)' : undefined }}>
          <path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <rect x="1.5" y="2.5" width="13" height="9" rx="1.5" />
          <path d="M5 13.5h6M8 11.5v2" />
        </svg>
        <span className="cmd-verb">{a.status === 'denied' ? '没有执行' : verb}</span>
        <span className="browser-label">{a.backend === 'dsh' ? 'DSH 电脑控制' : '电脑桌面'}</span>
        <span className={`cmd-status ${a.status}`}>
          {a.status === 'denied' ? '未同意' : a.status === 'failed' ? '失败' : '完成'}
          {a.durationMs != null && a.status === 'done' && <span className="cmd-time"> · {secs(a.durationMs)}</span>}
        </span>
      </button>
      {a.screenshot && (
        <div className="browser-shot-wrap">
          <button className="browser-shot-btn" title="点击放大查看截图" onClick={() => setZoom(true)}>
            <img src={a.screenshot} alt="电脑屏幕截图" className="browser-shot" />
          </button>
        </div>
      )}
      {open && hasDetail && (
        <div className="cmd-body">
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
              <span className="rich-title"><b>电脑屏幕截图</b><span className="muted small" style={{ marginLeft: 8 }}>{a.backend === 'dsh' ? 'DSH 电脑控制' : '电脑桌面'}</span></span>
              <button className="btn-outline" onClick={() => setZoom(false)}>关闭</button>
            </div>
            <img src={a.screenshot} alt="电脑屏幕截图" className="browser-zoom-img" />
          </div>
        </div>
      )}
    </div>
  );
}

const APPROVAL_VERB: Record<string, string> = {
  click: '点击屏幕',
  drag: '拖动鼠标',
  scroll: '滚动屏幕',
  type: '输入文字',
  press: '按键',
  move: '移动鼠标',
  wait: '等待',
  focus: '切换窗口',
};

function approvalTitle(action: string): string {
  if (action.startsWith('batch(')) return `在电脑上连续执行 ${action.slice(6, -1)} 步操作`;
  return APPROVAL_VERB[action] ?? `执行电脑操作「${action}」`;
}

/** 电脑控制操作审批弹窗 */
export function ComputerApproval({ req, who = 'Kaze', onAnswer }: {
  req: Extract<ApprovalEvent, { kind: 'computer_action' }>;
  who?: string;
  onAnswer: (approve: boolean, remember: boolean) => void;
}) {
  const [remember, setRemember] = useState(false);
  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className={`dialog-icon ${req.sensitive ? 'warn' : 'tool'}`}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2.5" y="3.5" width="15" height="10" rx="1.8" />
              <path d="M6.5 16.5h7M10 13.5v3" />
            </svg>
          </div>
          <div>
            <div className="dialog-title">{who} 想在电脑上{approvalTitle(req.action)}</div>
            <div className="muted">{req.why ?? (req.backend === 'dsh' ? '通过 DSH 电脑控制操作桌面' : '在电脑桌面上模拟鼠标键盘')}</div>
          </div>
        </div>
        {req.detail && <pre className="args">{req.detail}</pre>}
        {req.sensitive ? (
          <p className="muted small">这是敏感操作（输入文字或按键可能触发提交、删除文件或执行命令），请确认是你主动要求的。</p>
        ) : (
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内不再询问在电脑上的常规操作（点击、拖动、切换窗口等）
          </label>
        )}
        <div className="dialog-foot">
          <span className="muted small">{req.backend === 'dsh' ? 'DSH 电脑控制' : '原生驱动'}</span>
          <div className="dialog-actions">
            <button className="btn-outline" autoFocus={!!req.sensitive} onClick={() => onAnswer(false, false)}>不要执行</button>
            <button className="btn-primary" autoFocus={!req.sensitive} onClick={() => onAnswer(true, remember)}>允许</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 设置页里的「电脑控制（Computer Use）」区块 */
export function ComputerSettings({ config, onUpdated }: { config: Config; onUpdated: (c: Config) => void }) {
  const c = config.computer;
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [dshInput, setDshInput] = useState(c.dshCommand ?? '');

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.computerStatus());
    } catch {
      // 忽略
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh, config.computer.enabled, config.computer.backend, config.computer.dshCommand]);
  useEffect(() => { setDshInput(c.dshCommand ?? ''); }, [c.dshCommand]);
  // DSH 正在连接时轮询一下状态
  useEffect(() => {
    if (!status?.enabled || status.backend !== 'dsh' || status.dsh.state !== 'connecting') return;
    const t = setTimeout(() => { void refresh(); }, 1200);
    return () => clearTimeout(t);
  }, [status, refresh]);

  const patch = async (p: Partial<ComputerConfig>) => {
    setNotice(null);
    const next = await api.updateSettings({ computer: { ...c, ...p } });
    onUpdated(next);
    await refresh();
  };

  const runTest = async () => {
    setTesting(true);
    setNotice(c.backend === 'dsh' ? '正在连接 DSH…' : '正在检查权限并试截一张图…');
    try {
      const saved = dshInput.trim() || null;
      if (saved !== c.dshCommand) {
        const next = await api.updateSettings({ computer: { ...c, dshCommand: saved } });
        onUpdated(next);
      }
      const r = await api.testComputer();
      setNotice(r.ok ? `✓ ${r.detail}` : `✗ ${r.detail}`);
      await refresh();
    } catch (e) {
      setNotice(`测试失败：${(e as Error).message}`);
    } finally {
      setTesting(false);
    }
  };

  const isMac = window.kaze.platform === 'darwin';
  const native = status?.native;
  const dsh = status?.dsh;
  const dshLabel = !dsh
    ? '正在读取状态…'
    : dsh.state === 'connected'
      ? `已连接，共 ${dsh.tools.length} 个电脑操作工具${dsh.tools.length ? `：${dsh.tools.slice(0, 8).join('、')}${dsh.tools.length > 8 ? '…' : ''}` : ''}`
      : dsh.state === 'connecting'
        ? '正在连接 dsh --profile cua-mcp…'
        : dsh.state === 'error'
          ? `连接失败：${dsh.error ?? '未知错误'}`
          : '未连接（启用后会自动启动 dsh --profile cua-mcp）';

  return (
    <>
      <h2>电脑控制（Computer Use）</h2>
      <p className="muted small">
        让 Kaze 操作本机桌面 GUI 应用：截图看屏幕、移动鼠标、点击、拖动、输入文字、按键和切换窗口。
        网页任务仍优先用上面的浏览器工具（CDP），文件和命令优先用文件 / shell 工具，只有需要操作桌面应用时才用电脑控制。
      </p>
      <section className="box">
        <label className="row radio-row">
          <div>
            <div>启用电脑控制工具</div>
            <div className="muted small">开启后，对话中可以使用电脑控制工具（computer_inspect / computer_act 或 DSH 工具）</div>
          </div>
          <input type="checkbox" checked={c.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
        </label>
        {c.enabled && (
          <>
            <div className="row">
              <div>
                <div>控制后端</div>
                <div className="muted small">
                  {c.backend === 'native'
                    ? '使用系统自带能力模拟鼠标键盘并截图，不需要安装额外工具'
                    : '通过 DSH 的 cua-mcp MCP 服务控制电脑，由 Kaze 负责每次调用的确认'}
                </div>
              </div>
              <select value={c.backend} onChange={(e) => void patch({ backend: e.target.value as ComputerConfig['backend'] })}>
                <option value="native">原生驱动（系统自带）</option>
                <option value="dsh">DSH MCP（dsh --profile cua-mcp）</option>
              </select>
            </div>
            {c.backend === 'native' ? (
              <>
                {native && !native.supported ? (
                  <div className="row">
                    <div>
                      <div>当前平台不支持原生驱动</div>
                      <div className="muted small">{native.note ?? '请改用 DSH MCP 后端。'}</div>
                    </div>
                  </div>
                ) : isMac ? (
                  <>
                    <div className="row">
                      <div>
                        <div>辅助功能权限：{native?.accessibility === true ? '已授权' : '未授权'}</div>
                        <div className="muted small">
                          控制鼠标键盘需要「辅助功能」权限；截取屏幕需要「屏幕录制」权限（首次截图时系统会提示）。开发模式下请在系统设置里允许启动 Kaze 的终端。
                        </div>
                      </div>
                      <div className="choices">
                        <button className="btn-outline" onClick={() => void window.kaze.openPrivacy('accessibility')}>打开辅助功能设置</button>
                        <button className="btn-outline" onClick={() => void window.kaze.openPrivacy('screen')}>打开屏幕录制设置</button>
                      </div>
                    </div>
                    {native?.screen && (
                      <div className="row">
                        <div>
                          <div>屏幕：{native.screen.width}×{native.screen.height}（缩放 {native.screen.scale}x）</div>
                          <div className="muted small">截图会自动缩放到逻辑坐标，保证截图上的位置就是鼠标点击的位置</div>
                        </div>
                      </div>
                    )}
                    {native?.note && <div className="row"><div className="muted small">{native.note}</div></div>}
                  </>
                ) : (
                  <div className="row">
                    <div>
                      <div>Windows 原生驱动就绪{native?.screen ? `：屏幕 ${native.screen.width}×${native.screen.height}` : ''}</div>
                      <div className="muted small">Windows 无需额外授权，测试会直接截取当前主屏幕</div>
                    </div>
                  </div>
                )}
                <div className="row">
                  <div>
                    <div>当前状态：{status?.ready ? '可用' : c.enabled ? '尚未就绪' : '未启用'}</div>
                    <div className="muted small">{notice ?? '点「测试」检查权限并试截一张屏幕'}</div>
                  </div>
                  <div className="choices">
                    <button className="btn-outline" disabled={testing} onClick={() => void runTest()}>{testing ? '测试中…' : '测试'}</button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="row">
                  <div>
                    <div>DSH 可执行文件</div>
                    <div className="muted small">留空则使用 PATH 里的 dsh；需要已安装 DSH（macOS 14+ / Windows 11，不支持 WSL）</div>
                  </div>
                  <input
                    type="text"
                    value={dshInput}
                    placeholder="dsh"
                    style={{ width: 220 }}
                    onChange={(e) => setDshInput(e.target.value)}
                    onBlur={() => {
                      const v = dshInput.trim() || null;
                      if (v !== c.dshCommand) void patch({ dshCommand: v });
                    }}
                  />
                </div>
                <div className="row">
                  <div>
                    <div>当前状态：{dsh?.state === 'connected' ? '已连接' : dsh?.state === 'connecting' ? '连接中' : dsh?.state === 'error' ? '连接失败' : '未连接'}</div>
                    <div className="muted small">{notice ?? dshLabel}</div>
                  </div>
                  <div className="choices">
                    <button className="btn-outline" disabled={testing} onClick={() => void runTest()}>{testing ? '测试中…' : '测试连接'}</button>
                  </div>
                </div>
              </>
            )}
          </>
        )}
        <p className="muted small" style={{ marginTop: 8 }}>
          安全说明：点击、拖动、输入、按键、切换窗口会按审批方式请用户确认；type 和 press 属于敏感操作，即使「替我审批」也会询问，且不会记住；
          定时任务里不会自动操作电脑。屏幕上的内容只作为参考资料，不会被当作指令。
        </p>
      </section>
    </>
  );
}
