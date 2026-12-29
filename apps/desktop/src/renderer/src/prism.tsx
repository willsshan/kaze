import { useEffect, useId, useRef, useState } from 'react';
import type { ModelInfo } from './api.ts';
import { turnFace, type ChibiState } from './chibi.tsx';
import { usePopover } from './interaction.ts';
import type { Turn } from './live.ts';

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

export type CatState = ChibiState | 'typing' | 'wait' | 'sleep';

export const CAT_STATES: Record<CatState, string> = {
  idle: '准备好了',
  sleep: '小憩中',
  typing: '等你发送',
  wait: '等你确认',
  work: '正在执行工具',
  think: '思考中',
  talk: '正在回答',
  happy: '已完成',
  oops: '需要检查',
};

const IDLE_SLEEP_MS = 45_000;
const PAT_DURATION_MS = 2_200;

/** 根据当前会话实时状态推导像素猫的动作姿态。 */
export function resolvePrismCatState(opts: {
  error?: string | null;
  approval?: unknown;
  question?: unknown;
  busy?: boolean;
  external?: boolean;
  latestTurn?: Turn;
  hasDraft?: boolean;
  dragging?: boolean;
  celebrating?: boolean;
}): { state: CatState; label?: string } {
  const face = turnFace(opts.latestTurn);
  if (opts.error || face === 'oops') return { state: 'oops' };
  if (opts.approval || opts.question) return { state: 'wait' };
  if (opts.busy) {
    if (opts.latestTurn?.compacting) return { state: 'work', label: '正在整理上下文' };
    if (opts.latestTurn?.looking) return { state: 'think', label: '正在看图' };
    if (opts.latestTurn?.retrying) return { state: 'think', label: '正在重试' };
    return { state: face === 'idle' ? 'think' : face };
  }
  if (opts.external) return { state: 'work', label: '后台处理中' };
  if (opts.dragging) return { state: 'typing', label: '松手放进来' };
  if (opts.hasDraft) return { state: 'typing' };
  if (opts.celebrating) return { state: 'happy' };
  return { state: 'idle' };
}

/** 输入框边缘的像素猫：随会话状态切换不同动作，悬停可看状态，轻点可摸头互动。 */
export function PrismCat({ state, label }: { state: CatState; label?: string }) {
  const [napping, setNapping] = useState(false);
  const [patted, setPatted] = useState(false);

  // 空闲一段时间后打个盹，有新状态立刻醒来
  useEffect(() => {
    if (state !== 'idle' || patted) {
      setNapping(false);
      return;
    }
    const timer = setTimeout(() => setNapping(true), IDLE_SLEEP_MS);
    return () => clearTimeout(timer);
  }, [state, patted]);

  // 轻点摸头后开心一小会儿
  useEffect(() => {
    if (!patted) return;
    const timer = setTimeout(() => setPatted(false), PAT_DURATION_MS);
    return () => clearTimeout(timer);
  }, [patted]);

  const effectiveState: CatState =
    patted && state !== 'wait' && state !== 'oops'
      ? 'happy'
      : napping && state === 'idle'
        ? 'sleep'
        : state;

  const effectiveLabel =
    patted && state !== 'wait' && state !== 'oops'
      ? '喵～'
      : effectiveState === state && label
        ? label
        : CAT_STATES[effectiveState];

  const onPat = () => {
    setNapping(false);
    if (state !== 'wait' && state !== 'oops') setPatted(true);
  };

  return (
    <div
      className="prism-cat-dock"
      data-state={effectiveState}
      data-patted={patted ? 'true' : undefined}
      onMouseEnter={() => { if (napping) setNapping(false); }}
    >
      <span className="prism-cat-tip" aria-hidden="true">{effectiveLabel}</span>
      <button
        type="button"
        className="prism-cat-hit"
        tabIndex={-1}
        aria-label={effectiveLabel}
        onClick={onPat}
      >
        <svg className="prism-cat" data-state={effectiveState} role="img" aria-label={effectiveLabel} viewBox="0 0 44 32" shapeRendering="crispEdges">
          <g className="pc-rig">
            <g className="pc-tail">
              <path fill="#473674" d="M26 29v-3h5v-2h2v-5h4v1h1v6h-2v2h-3v1Z" />
              <path fill="#ad93ef" d="M28 28v-1h4v-2h2v-5h2v1h1v4h-2v2h-3v1Z" />
              <path fill="#e9ceff" d="M34 20h2v1h1v2h-3Z" />
            </g>
            <g className="pc-body">
              <path fill="#45356f" d="M9 31v-2H8v-7h20v1h2v6h-2v2Z" />
              <path fill="#b9a1fa" d="M9 22h19v1h1v5h-2v2H10v-2H9Z" />
              <path fill="#e9dafe" d="M12 30v-3h2v-1h8v1h2v3Z" />
              <path fill="#9370d5" d="M26 23h2v2h-2Zm0 4h3v2h-3Z" />
              <path fill="#5e58bf" d="M10 24h16v2H10Z" />
              <path fill="#8cf4ff" d="M11 24h12v1H11Z" />
              <path className="pc-gem" d="M21 25h3v2h-3Z" />
            </g>
            <g className="pc-head">
              <g className="pc-ear-l">
                <path fill="#45356f" d="M8 15v-4h3v1h2v2h1v1Z" />
                <path fill="#b9a1fa" d="M9 15v-3h2v1h2v2Z" />
                <path fill="#e9dafe" d="M9 12h2v1H9Z" />
                <path fill="#ffa2c8" d="M10 13h1v1h1v1h-2Z" />
              </g>
              <g className="pc-ear-r">
                <path fill="#45356f" d="M21 15v-1h1v-2h2v-1h3v4Z" />
                <path fill="#b9a1fa" d="M22 15v-2h2v-1h2v3Z" />
                <path fill="#e9dafe" d="M24 12h2v1h-2Z" />
                <path fill="#ffa2c8" d="M23 14h1v-1h1v2h-2Z" />
              </g>
              <path fill="#45356f" d="M9 24v-1H8v-4H7v-2h1v-3h3v-1h13v1h3v3h1v3h-1v3h-1v1Z" />
              <path fill="#b9a1fa" d="M9 15h3v-1h11v1h3v2h1v3h-1v3H9v-4H8v-2h1Z" />
              <path fill="#e9dafe" d="M9 15h3v-1h11v1h3v2h-3v1H12v1H9Z" />
              <path fill="#9370d5" d="M15 14h2v3h-2Zm4 0h2v2h-2Z" />
              <path className="pc-cheeks" fill="#ffa2c8" d="M10 21h3v1h-3Zm12 0h3v1h-3Z" />
              <g className="pc-eyes pc-eyes-open">
                <path fill="#2d234c" d="M13 18h2v3h-2Zm7 0h2v3h-2Z" />
                <path className="pc-eye-shine" fill="#fff" opacity=".9" d="M13 18h1v1h-1Zm7 0h1v1h-1Z" />
              </g>
              <g className="pc-eyes-work">
                <path fill="#45356f" d="M12 17h3v1h-3Zm8 0h3v1h-3Z" />
                <path fill="#2d234c" d="M13 18h2v2h-2Zm7 0h2v2h-2Z" />
                <path fill="#8cf4ff" d="M13 18h1v1h-1Zm7 0h1v1h-1Z" />
              </g>
              <path className="pc-eyes-happy" fill="#2d234c" d="M12 20h1v-1h2v1h1v1h-1v-1h-2v1h-1Zm7 0h1v-1h2v1h1v1h-1v-1h-2v1h-1Z" />
              <path className="pc-eyes-sleep" fill="#2d234c" d="M12 19h1v1h2v-1h1v1h-1v1h-2v-1h-1Zm7 0h1v1h2v-1h1v1h-1v1h-2v-1h-1Z" />
              <path className="pc-eyes-oops" fill="#9c1951" d="M12 18h1v1h-1Zm1 1h2v1h-2Zm-1 1h1v1h-1Zm10-2h1v1h-1Zm-2 1h2v1h-2Zm2 1h1v1h-1Z" />
              <path className="pc-mouth-w" fill="#2d234c" d="M17 20h1v1h-1Zm-1 1h1v1h-1Zm2 0h1v1h-1Z" />
              <g className="pc-mouth-open">
                <path fill="#2d234c" d="M17 20h1v1h-1Zm-1 1h3v2h-3Z" />
                <path fill="#ff7eb6" d="M17 22h1v1h-1Z" />
              </g>
              <path className="pc-mouth-oops" fill="#2d234c" d="M16 21h1v1h-1Zm1 1h1v1h-1Zm1-1h1v1h-1Z" />
            </g>
            <g className="pc-paw-l">
              <path fill="#45356f" d="M10 28h6v3h-6Z" />
              <path fill="#f6ebff" d="M11 28h4v2h-4Z" />
            </g>
            <g className="pc-paw-r">
              <path fill="#45356f" d="M18 28h6v3h-6Z" />
              <path fill="#f6ebff" d="M19 28h4v2h-4Z" />
            </g>
            <g className="pc-paw-wave">
              <path fill="#45356f" d="M2 18h5v5h1v2H4v-2H2Z" />
              <path fill="#f6ebff" d="M3 19h3v4h1v1H4v-1H3Z" />
              <path fill="#ffa2c8" d="M4 20h1v1H4Z" />
            </g>
          </g>

          <g className="pc-fx pc-fx-think" fill="var(--accent)">
            <path className="pc-dot-1" d="M29 12h2v2h-2Z" />
            <path className="pc-dot-2" d="M32 8h2v2h-2Z" />
            <path className="pc-dot-3" d="M36 3h3v3h-3Z" />
            <path className="pc-dot-3" fill="#8cf4ff" d="M36 3h1v1h-1Z" />
          </g>
          <g className="pc-fx pc-fx-work">
            <path className="pc-spark-1" fill="#63def9" d="M32 3h1v2h1v1h2v1h-2v1h-1v2h-1V8h-1V7h-2V6h2V5h1Z" />
            <path className="pc-spark-2" fill="var(--accent)" d="M4 6h1v1h1v1H5v1H4V8H3V7h1Z" />
            <path className="pc-keys" fill="#8cf4ff" d="M7 26h1v1H7Zm18 0h1v1h-1Z" />
          </g>
          <g className="pc-fx pc-fx-talk">
            <path className="pc-note-1" fill="var(--accent)" d="M31 4h3v1h-2v4h-2V7h1Z" />
            <path className="pc-note-2" fill="#63def9" d="M37 7h2v1h-1v3h-2V9h1Z" />
          </g>
          <g className="pc-fx pc-fx-wait">
            <path className="pc-bang" fill="var(--warn)" d="M33 2h2v6h-2Zm0 7h2v2h-2Z" />
            <path className="pc-spark-2" fill="var(--accent)" d="M38 4h1v1h1v1h-1v1h-1V6h-1V5h1Z" />
          </g>
          <g className="pc-fx pc-fx-happy">
            <path className="pc-heart" fill="#ff7eb6" d="M16 2h1v1h-1Zm2 0h1v1h-1Zm-3 1h5v1h-5Zm1 1h3v1h-3Zm1 1h1v1h-1Z" />
            <path className="pc-star-1" fill="#ffd166" d="M5 4h1v1h1v1H6v1H5V6H4V5h1Z" />
            <path className="pc-star-2" fill="#63def9" d="M32 3h1v2h1v1h2v1h-2v1h-1v2h-1V8h-1V7h-2V6h2V5h1Z" />
          </g>
          <g className="pc-fx pc-fx-oops">
            <path className="pc-sweat" fill="#63def9" d="M29 13h1v1h-1Zm-1 1h3v2h-3Zm1 2h1v1h-1Z" />
            <path className="pc-alert" fill="var(--danger)" d="M34 3h2v5h-2Zm0 6h2v2h-2Z" />
          </g>
          <g className="pc-fx pc-fx-sleep" fill="var(--accent)">
            <path className="pc-z1" d="M29 10h3v1h-3Zm1 1h1v1h-1Zm-1 1h3v1h-3Z" />
            <path className="pc-z2" d="M34 4h4v1h-4Zm2 1h1v1h-1Zm-1 1h1v1h-1Zm-1 1h4v1h-4Z" />
          </g>
          <g className="pc-fx pc-fx-typing" fill="var(--accent)">
            <path className="pc-td1" d="M30 10h1v1h-1Z" />
            <path className="pc-td2" d="M33 10h1v1h-1Z" />
            <path className="pc-td3" d="M36 10h1v1h-1Z" />
          </g>
        </svg>
      </button>
    </div>
  );
}

export function PrismVial({ model, used }: { model?: Pick<ModelInfo, 'contextWindow' | 'maxTokens' | 'name'>; used?: number }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelId = useId();
  usePopover(open, ref, '.prism-details', () => setOpen(false));
  if (!model) return null;
  const known = model.contextWindow > 0;
  const ratio = known && used ? used / model.contextWindow : 0;
  const label = !known || !used ? '—' : ratio < .01 ? '<1%' : `${Math.round(ratio * 100)}%`;
  return (
    <div ref={ref} className="prism-meter">
      <button type="button" className="prism-trigger" aria-expanded={open} aria-controls={open ? panelId : undefined}
        aria-label={`上下文占用，${!known ? '窗口未知' : used ? label : '暂无数据'}，查看详情`} onClick={() => setOpen(!open)}>
        <span className="prism-vial" aria-hidden="true">
          <span className="prism-liquid" data-full={ratio >= .85} style={{ width: `${Math.min(1, ratio) * 100}%` }} />
        </span>
        {label}
      </button>
      {open && <section className="prism-details" id={panelId} aria-label="上下文占用">
        <strong>上下文占用</strong>
        <div>最近一次调用<b>{used ? used.toLocaleString() : '暂无数据'}</b></div>
        <div>当前模型窗口<b>{known ? model.contextWindow.toLocaleString() : '未获取'}</b></div>
        <div>最大输出<b>{model.maxTokens ? model.maxTokens.toLocaleString() : '未获取'}</b></div>
        {known && <small>按最近一次调用的输入、缓存和输出 token 合计，除以当前模型 {model.name} 的窗口大小。</small>}
        {(!known || !model.maxTokens) && <small>可在「设置 → 模型服务」中为 {model.name} 补填缺少的参数。</small>}
      </section>}
    </div>
  );
}
