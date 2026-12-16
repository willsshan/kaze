import { useId, useRef, useState } from 'react';
import type { ModelInfo } from './api.ts';
import type { ChibiState } from './chibi.tsx';
import { usePopover } from './interaction.ts';

/** 切面里的风纹。每个窗口与主题小样都可以同时渲染多个实例。 */
export function PrismMark({ size, className = '' }: { size: number; className?: string }) {
  const id = useId();
  return (
    <svg className={`prism-mark ${className}`} width={size} height={size} viewBox="0 0 80 80" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2=".85" y2="1">
          <stop stopColor="#d6ffff" /><stop offset=".3" stopColor="#57d9ff" />
          <stop offset=".57" stopColor="#5352e7" /><stop offset=".82" stopColor="#b36afb" /><stop offset="1" stopColor="#ffc3da" />
        </linearGradient>
      </defs>
      <path fill={`url(#${id})`} d="M40 2 72 21 72 58 40 78 8 59 8 22Z" />
      <path fill="#fff" opacity=".56" d="M8 22 40 2 28 30 16 48Z" />
      <path fill="#effaff" opacity=".8" d="M40 2 72 21 51 16 28 30Z" />
      <path fill="#91a5ff" d="M51 16 72 21 62 34Z" />
      <path fill="#132689" opacity=".55" d="M28 30 51 16 62 34 44 61 16 48Z" />
      <path fill="#69ffff" opacity=".68" d="M8 22 16 48 8 59Z" />
      <path fill="#3233b3" d="M8 59 16 48 40 78Z" />
      <path fill="#abd9ff" d="M16 48 44 61 40 78Z" />
      <path fill="#ffe5fe" opacity=".72" d="M40 78 44 61 72 58Z" />
      <path fill="#fc9af0" d="M62 34 72 21 72 58Z" />
      <path fill="none" stroke="#fff" strokeOpacity=".62" strokeWidth=".9" d="M8 22 40 2 72 21 72 58 40 78 8 59ZM8 22 28 30 51 16 62 34 44 61 16 48 28 30 40 2M40 78 44 61 72 58 62 34 72 21" />
      <path fill="none" stroke="white" strokeWidth="3.5" strokeLinecap="round" d="M28 36h12a4 4 0 1 0-4-4M24 42h24a4 4 0 1 0-4 4M30 48h6" />
    </svg>
  );
}

type CatState = ChibiState | 'typing' | 'wait';
const states: Record<CatState, string> = {
  idle: '准备好了', typing: '等你发送', wait: '等你确认', work: '正在执行工具',
  think: '思考中', talk: '正在回答', happy: '已完成', oops: '需要检查',
};

/** 输入框边缘的像素猫，不拦截鼠标或键盘操作。 */
export function PrismCat({ state }: { state: CatState }) {
  return (
    <svg className="prism-cat" data-state={state} role="img" aria-label={states[state]} viewBox="0 0 36 22" shapeRendering="crispEdges">
      <g className="pc-tail">
        <path fill="#473674" d="M22 20v-3h5v-2h2v-5h4v1h1v6h-2v2h-3v1Z" />
        <path fill="#ad93ef" d="M24 19v-1h4v-2h2v-5h2v1h1v4h-2v2h-3v1Z" />
        <path fill="#e9ceff" d="M30 11h2v1h1v2h-3Z" />
      </g>
      <path fill="#45356f" d="M5 21v-2H4v-7H3v-2h1V4h3v1h2v2h2V6h7V5h2V3h3v7h2v3h1v6h-2v2Z" />
      <path fill="#b9a1fa" d="M5 5h2v2h2v1h3V7h7V6h2V5h1v6h2v2h1v5h-2v2H6v-2H5v-6H4v-2h1Z" />
      <path fill="#e9dafe" d="M5 5h2v2h2v1h3V7h7V6h2V5h1v3h-2v1H8v1H5ZM8 20v-3h2v-1h8v1h2v3Z" />
      <path fill="#9370d5" d="M12 7h2v3h-2Zm4 0h2v2h-2Zm6 5h2v2h-2Zm0 4h3v2h-3Z" />
      <path fill="#ffa2c8" d="M6 7h1v1h1v1H6Zm14 1V7h1V6h1v3h-2ZM6 15h3v1H6Zm12 0h3v1h-3Z" />
      <g fill="#2d234c">
        <path className="pc-eyes" d="M9 12h2v3H9Zm7 0h2v3h-2Z" />
        <path d="M13 14h1v1h-1Zm-1 1h1v1h-1Zm2 0h1v1h-1Z" />
      </g>
      <path fill="#5e58bf" d="M6 17h16v2H6Z" />
      <path fill="#8cf4ff" d="M7 17h12v1H7Zm10 1h3v2h-3Z" />
      <path className="pc-paws" fill="#f6ebff" d="M7 19h4v2H7Zm7 0h4v2h-4Z" />
      <g className="pc-signal" fill="var(--accent)">
        {state === 'wait' || state === 'oops'
          ? <path fill="var(--warn)" d="M28 1h2v5h-2Zm0 6h2v2h-2Z" />
          : state === 'think' ? <path d="M25 6h2v2h-2Zm4-2h2v2h-2Zm4-2h2v2h-2Z" />
          : <path d="M29 1h1v2h1v1h2v1h-2v1h-1v2h-1V6h-1V5h-2V4h2V3h1Z" />}
      </g>
    </svg>
  );
}

export function PrismVial({ model, used }: { model?: Pick<ModelInfo, 'contextWindow' | 'name'>; used?: number }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelId = useId();
  usePopover(open, ref, '.prism-details', () => setOpen(false));
  if (!model || !(model.contextWindow > 0)) return null;
  const ratio = used ? used / model.contextWindow : 0;
  const label = !used ? '—' : ratio < .01 ? '<1%' : `${Math.round(ratio * 100)}%`;
  return (
    <div ref={ref} className="prism-meter">
      <button type="button" className="prism-trigger" aria-expanded={open} aria-controls={open ? panelId : undefined}
        aria-label={`上下文占用，${used ? label : '暂无数据'}，查看详情`} onClick={() => setOpen(!open)}>
        <span className="prism-vial" aria-hidden="true">
          <span className="prism-liquid" data-full={ratio >= .85} style={{ width: `${Math.min(1, ratio) * 100}%` }} />
        </span>
        {label}
      </button>
      {open && <section className="prism-details" id={panelId} aria-label="上下文占用">
        <strong>上下文占用</strong>
        <div>最近一次调用<b>{used ? used.toLocaleString() : '暂无数据'}</b></div>
        <div>当前模型窗口<b>{model.contextWindow.toLocaleString()}</b></div>
        <small>按最近一次调用的输入、缓存和输出 token 合计，除以当前模型 {model.name} 的窗口大小。</small>
      </section>}
    </div>
  );
}
