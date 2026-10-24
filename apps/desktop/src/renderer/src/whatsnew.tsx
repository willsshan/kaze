import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import changelog from '../../../../../CHANGELOG.md?raw';

// 更新说明：更新后第一次打开 Kaze，弹出「这次更新了什么」（跳过了几个版本就把中间的也列出来）；
// 设置里也能随时看全部更新记录。内容来自仓库根目录的 CHANGELOG.md，打包时带进来，不用联网。

export type Release = { version: string; notes: string };

const parts = (v: string) => v.split('.').map((n) => Number(n) || 0);
/** 版本号比大小：a 比 b 新返回正数 */
export function compareVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** 解析 CHANGELOG.md：每个「## 版本号」一节，新的在前 */
export function parseChangelog(text: string): Release[] {
  const out: Release[] = [];
  const re = /^## (\d+\.\d+\.\d+)\s*$/gm;
  const heads = [...text.matchAll(re)];
  heads.forEach((m, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const notes = text.slice(m.index + m[0].length, end).trim();
    if (notes) out.push({ version: m[1], notes });
  });
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

export const RELEASES = parseChangelog(changelog);

/** 上次看过更新说明的版本 */
const SEEN = 'kaze.seenVersion';
const readSeen = () => {
  try {
    return localStorage.getItem(SEEN);
  } catch {
    return null;
  }
};
export const markSeen = (version: string) => {
  try {
    localStorage.setItem(SEEN, version);
  } catch { /* 记不住就下次再弹 */ }
};

/**
 * 这次打开要给用户看的更新：比上次看过的新、不比现在的版本新的几个版本。
 * 刚装好（走首次引导）不弹；以前没记过（从还没有这个功能的老版本升上来）就只给看当前这一版。
 */
export function releasesToShow(current: string, firstRun: boolean): Release[] {
  const seen = readSeen();
  if (firstRun) {
    markSeen(current);
    return [];
  }
  if (seen && compareVersions(current, seen) <= 0) return [];
  return RELEASES.filter((r) => compareVersions(r.version, current) <= 0 && (seen ? compareVersions(r.version, seen) > 0 : r.version === current)).slice(0, 8);
}

/** 更新说明弹窗；all：设置里打开的全部更新记录 */
export function WhatsNew({ releases, current, all, onClose }: { releases: Release[]; current: string; all?: boolean; onClose: () => void }) {
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog whats-new" role="dialog" aria-modal="true" aria-labelledby="whats-new-title">
        <div className="dialog-head">
          <div className="dialog-icon update">
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M10 2.75 11.9 7.6l5.1.4-3.9 3.3 1.2 5-4.3-2.7-4.3 2.7 1.2-5L3 8l5.1-.4Z" /></svg>
          </div>
          <div>
            <div className="dialog-title" id="whats-new-title">{all ? '更新记录' : `Kaze 更新到了 ${current}`}</div>
            <div className="muted small">{all ? `你现在用的是 ${current}` : releases.length > 1 ? `从上次打开到现在，一共更新了 ${releases.length} 个版本` : '这次更新了这些'}</div>
          </div>
        </div>
        <div className="whats-new-body">
          {releases.map((r) => (
            <section key={r.version} className="whats-new-release">
              {(all || releases.length > 1) && <h3>{r.version}{r.version === current ? <span className="ap-tag">现在的版本</span> : null}</h3>}
              <div className="answer"><Markdown remarkPlugins={[remarkGfm]}>{r.notes}</Markdown></div>
            </section>
          ))}
          {!releases.length && <p className="muted">还没有更新记录。</p>}
        </div>
        <div className="dialog-foot">
          <span className="muted small">{all ? '' : '以后在「设置 → 关于与更新」里也能看'}</span>
          <div className="dialog-actions"><button className="btn-primary" autoFocus onClick={onClose}>知道了</button></div>
        </div>
      </div>
    </div>
  );
}
