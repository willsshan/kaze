import { useEffect, useState } from 'react';
import type { Theme, Ui } from '../../preload/index.ts';
import { KazeMark } from './brand.tsx';

/** 四套主题，颜色都在 styles.css 的 [data-theme] 里 */
export const THEMES: { id: Theme; name: string; hint: string }[] = [
  { id: 'paper', name: '暖纸', hint: '暖白纸色，柿子橙点缀' },
  { id: 'celadon', name: '青瓷', hint: '灰绿底色，青瓷绿点缀' },
  { id: 'indigo', name: '靛蓝', hint: '冷灰底色，靛蓝点缀' },
  { id: 'ink', name: '墨色', hint: '黑白灰，只有墨色，最安静' },
];
const MODES: { id: Ui['mode']; name: string }[] = [
  { id: 'system', name: '跟随系统' },
  { id: 'light', name: '浅色' },
  { id: 'dark', name: '深色' },
];

const DEFAULT_UI: Ui = { theme: 'paper', mode: 'system' };

/** 页面打开时套上主题，之后在任一窗口改了都会推过来 */
export function initTheme() {
  const apply = (u: Ui) => { document.documentElement.dataset.theme = u.theme; };
  apply(window.kaze.ui.initial ?? DEFAULT_UI);
  window.kaze.ui.onChange(apply);
}

/** 设置页「外观」：选主题（每张卡片按那套主题的颜色画一个小样）、选深浅色 */
export function Appearance() {
  const [ui, setUi] = useState<Ui>(window.kaze.ui.initial ?? DEFAULT_UI);
  useEffect(() => window.kaze.ui.onChange(setUi), []);
  const set = (patch: Partial<Ui>) => {
    setUi((u) => ({ ...u, ...patch }));
    void window.kaze.ui.set(patch).then(setUi);
  };
  return (
    <section className="box appearance">
      <div className="theme-grid" role="radiogroup" aria-label="主题">
        {THEMES.map((t) => (
          <button key={t.id} role="radio" aria-checked={ui.theme === t.id} className={`theme-card ${ui.theme === t.id ? 'on' : ''}`} onClick={() => set({ theme: t.id })}>
            <ThemePreview theme={t.id} />
            <span className="theme-name">{t.name}</span>
            <span className="muted small">{t.hint}</span>
          </button>
        ))}
      </div>
      <div className="row">
        <div>
          深浅色
          <div className="muted small">跟随系统时，电脑切到深色模式 Kaze 也跟着变</div>
        </div>
        <div className="seg-ctl">
          {MODES.map((m) => <button key={m.id} className={ui.mode === m.id ? 'on' : ''} onClick={() => set({ mode: m.id })}>{m.name}</button>)}
        </div>
      </div>
    </section>
  );
}

/** 主题的小样：侧边栏、一句用户的话、一段回答、发送按钮，用的都是那套主题自己的颜色 */
function ThemePreview({ theme }: { theme: Theme }) {
  return (
    <span className="theme-preview" data-theme={theme} aria-hidden>
      <span className="tp-side">
        <KazeMark size={14} />
        <span className="tp-line" style={{ width: '70%' }} />
        <span className="tp-nav" />
        <span className="tp-line" style={{ width: '55%' }} />
        <span className="tp-line" style={{ width: '62%' }} />
      </span>
      <span className="tp-main">
        <span className="tp-bubble" />
        <span className="tp-line text" style={{ width: '88%' }} />
        <span className="tp-line text" style={{ width: '64%' }} />
        <span className="tp-composer"><span className="tp-send" /></span>
      </span>
    </span>
  );
}
