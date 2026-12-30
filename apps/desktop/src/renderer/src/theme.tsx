import { useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import type { Motion, Theme, Ui } from '../../preload/index.ts';
import { KazeMark } from './brand.tsx';
import { Chibi } from './chibi.tsx';
import { PrismMark } from './prism.tsx';

/** 设置页主题目录。 */
export const THEMES: { id: Theme; name: string; hint: string }[] = [
  { id: 'paper', name: '暖纸', hint: '暖白纸色，柿子橙点缀' },
  { id: 'celadon', name: '青瓷', hint: '灰绿底色，青瓷绿点缀' },
  { id: 'indigo', name: '靛蓝', hint: '冷灰底色，靛蓝点缀' },
  { id: 'ink', name: '墨色', hint: '黑白灰，只有墨色，最安静' },
  { id: 'sora', name: '晴风', hint: '晴空与星夜，风里的陪伴' },
  { id: 'prism', name: '棱镜', hint: '日光水晶与黑曜石' },
];
const MODES: { id: Ui['mode']; name: string }[] = [
  { id: 'system', name: '跟随系统' },
  { id: 'light', name: '浅色' },
  { id: 'dark', name: '深色' },
];

const DEFAULT_UI: Ui = { theme: 'paper', mode: 'system', motion: 'high', chatNotifications: true };
const MOTIONS: { id: Motion; name: string; sora: string; prism: string }[] = [
  { id: 'high', name: '满格', sora: '花瓣、云朵和角色动效', prism: '晶体浮动、流光和像素猫动效' },
  { id: 'mid', name: '适中', sora: '少量花瓣，保留交互反馈', prism: '保留交互反馈和像素猫的工作动效' },
  { id: 'low', name: '安静', sora: '关闭装饰动画和粒子', prism: '关闭装饰动画' },
];
let current: Ui = { ...DEFAULT_UI, ...window.kaze.ui.initial };
let motion: Motion = current.motion;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useUi = () => useSyncExternalStore(subscribe, () => current);
export const useMotion = () => useSyncExternalStore(subscribe, () => motion);

function apply(u: Ui) {
  const next = { ...DEFAULT_UI, ...u };
  const nextMotion = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'low' : next.motion;
  const changed = next.theme !== current.theme || next.mode !== current.mode || next.motion !== current.motion ||
    next.chatNotifications !== current.chatNotifications;
  if (changed) current = next;
  document.documentElement.dataset.theme = current.theme;
  document.documentElement.dataset.motion = nextMotion;
  if (changed || motion !== nextMotion) {
    motion = nextMotion;
    listeners.forEach((listener) => listener());
  }
}

export async function setUi(patch: Partial<Ui>) {
  apply(await window.kaze.ui.set(patch));
}

function radioKeys(event: KeyboardEvent<HTMLDivElement>) {
  const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
  const index = radios.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case 'ArrowRight': case 'ArrowDown': next = (index + 1) % radios.length; break;
    case 'ArrowLeft': case 'ArrowUp': next = (index + radios.length - 1) % radios.length; break;
    case 'Home': next = 0; break;
    case 'End': next = radios.length - 1; break;
    default: return;
  }
  event.preventDefault();
  radios[next].focus();
  radios[next].click();
}

/** 页面打开时套上主题，之后在任一窗口改了都会推过来 */
export function initTheme() {
  apply(current);
  window.kaze.ui.onChange(apply);
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => apply(current));
}

/** 设置页「外观」：选主题（每张卡片按那套主题的颜色画一个小样）、选深浅色 */
export function Appearance() {
  const ui = useUi();
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Ui>) => {
    setError(null);
    void setUi(patch).catch((e: Error) => setError(e.message));
  };
  return (
    <section className="box appearance">
      <div className="theme-grid" role="radiogroup" aria-label="主题" onKeyDown={radioKeys}>
        {THEMES.map((t) => (
          <button key={t.id} role="radio" aria-checked={ui.theme === t.id} tabIndex={ui.theme === t.id ? 0 : -1} className={`theme-card ${ui.theme === t.id ? 'on' : ''}`} onClick={() => set({ theme: t.id })}>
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
        <div className="seg-ctl" role="radiogroup" aria-label="深浅色" onKeyDown={radioKeys}>
          {MODES.map((m) => <button key={m.id} role="radio" aria-checked={ui.mode === m.id} tabIndex={ui.mode === m.id ? 0 : -1} className={ui.mode === m.id ? 'on' : ''} onClick={() => set({ mode: m.id })}>{m.name}</button>)}
        </div>
      </div>
      {(ui.theme === 'sora' || ui.theme === 'prism') && <div className="row motion-settings">
        <div>动效强度<div className="muted small">{MOTIONS.find((m) => m.id === ui.motion)?.[ui.theme]}。系统开启减少动态效果时使用安静模式</div></div>
        <div className="seg-ctl" role="radiogroup" aria-label="动效强度" onKeyDown={radioKeys}>
          {MOTIONS.map((m) => <button key={m.id} role="radio" aria-checked={ui.motion === m.id} tabIndex={ui.motion === m.id ? 0 : -1} className={ui.motion === m.id ? 'on' : ''} onClick={() => set({ motion: m.id })}>{m.name}</button>)}
        </div>
      </div>}
      {error && <p className="error appearance-error" role="alert">外观设置未保存。{error}</p>}
    </section>
  );
}

/** 主题的小样：侧边栏、一句用户的话、一段回答、发送按钮，用的都是那套主题自己的颜色 */
function ThemePreview({ theme }: { theme: Theme }) {
  return (
    <span className="theme-preview" data-theme={theme} aria-hidden>
      <span className="tp-side">
        {theme === 'sora' ? <Chibi size={22} /> : theme === 'prism' ? <PrismMark size={18} /> : <KazeMark size={14} />}
        <span className="tp-line" style={{ width: '70%' }} />
        <span className="tp-nav" />
        <span className="tp-line" style={{ width: '55%' }} />
        <span className="tp-line" style={{ width: '62%' }} />
      </span>
      <span className="tp-main">
        <span className="tp-bubble" />
        <span className="tp-line text" style={{ width: '88%' }} />
        <span className="tp-line text" style={{ width: '64%' }} />
        <span className="tp-composer">{theme === 'prism' && <span className="tp-cat" />}<span className="tp-send" /></span>
      </span>
    </span>
  );
}
