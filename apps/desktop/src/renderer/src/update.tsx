import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { UpdateState } from '../../preload/index.ts';
import { isMac } from './platform.ts';
import { RELEASES, WhatsNew, compareVersions } from './whatsnew.tsx';

// 检查更新：侧边栏底部的提示卡片、更新弹窗、设置里的「关于与更新」。状态都在主进程，这里只负责显示。

export function useUpdate(): UpdateState | null {
  const [s, setS] = useState<UpdateState | null>(null);
  useEffect(() => {
    void window.kaze.update.get().then(setS);
    return window.kaze.update.onChange(setS);
  }, []);
  return s;
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MB`;
const pct = (p?: number) => `${Math.round((p ?? 0) * 100)}%`;

/** 侧边栏底部：有新版本时出现，点开看更新内容 */
export function UpdateCard({ s, onOpen, onDismiss }: { s: UpdateState; onOpen: () => void; onDismiss: () => void }) {
  const v = s.info?.version;
  const text = s.status === 'downloading' ? `正在下载 ${v} · ${pct(s.progress)}` : s.status === 'ready' ? `${v} 已经下载好` : `新版本 ${v}`;
  return (
    <div className="update-card">
      <button className="update-card-main" onClick={onOpen}>
        <span className={`update-dot ${s.status}`} />
        <span className="update-card-text">
          <strong>{text}</strong>
          <span className="muted small">{s.status === 'ready' ? (isMac ? '点这里安装' : '点这里重启并更新') : '点这里看看更新了什么'}</span>
        </span>
      </button>
      {s.status !== 'downloading' && (
        <button className="update-card-x" title="这次先不更新" onClick={onDismiss}>
          <svg width="10" height="10" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
      )}
      {s.status === 'downloading' && <div className="update-bar"><i style={{ width: pct(s.progress) }} /></div>}
    </div>
  );
}

/** 更新弹窗：更新说明、下载进度、安装 */
export function UpdateDialog({ s, onClose }: { s: UpdateState; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const info = s.info;
  if (!info) return null;
  const install = async () => {
    setError(null);
    const err = await window.kaze.update.install();
    if (err) setError(err);
  };
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && s.status !== 'downloading') onClose(); }}>
      <div className="dialog update-dialog" role="dialog" aria-modal="true" aria-label="更新 Kaze">
        <div className="dialog-head">
          <div className="dialog-icon update">
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3v10M5.5 8.5 10 13l4.5-4.5M4 16.5h12" /></svg>
          </div>
          <div>
            <div className="dialog-title">Kaze {info.version} 可以更新了</div>
            <div className="muted small">你现在用的是 {s.current}{info.publishedAt && ` · ${new Date(info.publishedAt).toLocaleDateString('zh-CN')} 发布`}</div>
          </div>
        </div>

        <div className="update-notes answer">
          {info.highlights ? <Markdown remarkPlugins={[remarkGfm]}>{info.highlights}</Markdown> : <p className="muted">这个版本没有写更新说明。</p>}
        </div>
        <button className="link update-page" onClick={() => void window.kaze.update.openPage()}>在 GitHub 上看完整说明</button>

        {s.status === 'downloading' && (
          <div className="update-progress">
            <div className="update-bar big"><i style={{ width: pct(s.progress) }} /></div>
            <span className="muted small">正在下载 {pct(s.progress)}{info.asset && ` · 共 ${mb(info.asset.size)}`}</span>
          </div>
        )}
        {s.status === 'ready' && isMac && (
          <div className="update-hint">点「打开安装包」后 Kaze 会先退出；在弹出的窗口里把 Kaze 拖进「应用程序」，选「替换」，再重新打开就是新版本了。你的对话和设置都不会丢。</div>
        )}
        {s.status === 'ready' && !isMac && (
          <div className="update-hint">点「重启并更新」后 Kaze 会退出，安装完自动重新打开，大约半分钟。你的对话和设置都不会丢。</div>
        )}
        {(error || (s.status === 'error' && s.error)) && <div className="error">{error ?? s.error}</div>}

        <div className="dialog-foot">
          <span className="muted small">{info.asset ? `安装包 ${info.asset.name}` : '没有找到适合这台电脑的安装包'}</span>
          <div className="dialog-actions">
            {s.status === 'downloading' ? (
              <button className="btn-outline" onClick={() => void window.kaze.update.cancel()}>取消下载</button>
            ) : (
              <button className="btn-outline" onClick={onClose}>以后再说</button>
            )}
            {!info.asset ? (
              <button className="btn-primary" onClick={() => void window.kaze.update.openPage()}>去下载页面</button>
            ) : s.status === 'ready' ? (
              <button className="btn-primary" autoFocus onClick={() => void install()}>{isMac ? '打开安装包' : '重启并更新'}</button>
            ) : s.status !== 'downloading' ? (
              <button className="btn-primary" autoFocus onClick={() => void window.kaze.update.download()}>{s.status === 'error' ? '重新下载' : `下载（${mb(info.asset.size)}）`}</button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 设置页：当前版本、手动检查、自动检查开关 */
export function AboutUpdate({ onOpen }: { onOpen: () => void }) {
  const s = useUpdate();
  const [asked, setAsked] = useState(false);
  const [log, setLog] = useState(false);
  if (!s) return null;
  const checking = s.status === 'checking';
  const line =
    checking ? '正在检查…' :
    s.status === 'latest' ? '已经是最新版本' :
    s.status === 'available' || s.status === 'downloading' || s.status === 'ready' ? `有新版本 ${s.info?.version}` :
    s.status === 'error' && asked ? `检查失败：${s.error}` : '';
  return (
    <section className="box">
      <div className="row">
        <div>
          Kaze {s.current}
          <div className="muted small">{line || (s.checkedAt ? `上次检查：${new Date(s.checkedAt).toLocaleString('zh-CN', { hour12: false })}` : '新版本发布在 GitHub Releases')}</div>
        </div>
        <div className="choices">
          {(s.status === 'available' || s.status === 'downloading' || s.status === 'ready') && <button className="btn-primary" onClick={onOpen}>查看更新</button>}
          <button className="btn-outline" onClick={() => setLog(true)}>更新记录</button>
          <button className="btn-outline" disabled={checking} onClick={() => { setAsked(true); void window.kaze.update.check(); }}>{checking ? '检查中…' : '检查更新'}</button>
        </div>
      </div>
      <label className="row radio-row">
        <div>
          自动检查更新
          <div className="muted small">打开 Kaze 后和每隔几个小时看一次有没有新版本{isMac ? '' : '，有就在后台下载好'}；只提示，不会自己装</div>
        </div>
        <input type="checkbox" checked={s.auto} onChange={(e) => void window.kaze.update.setAuto(e.target.checked)} />
      </label>
      {log && <WhatsNew all releases={RELEASES.filter((r) => compareVersions(r.version, s.current) <= 0)} current={s.current} onClose={() => setLog(false)} />}
    </section>
  );
}
