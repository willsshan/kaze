import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { formatCost, type ModelInfo, type Thinking } from './api.ts';

// 输入框左下角的模型和思考强度选择，参考 Codex：一个胶囊按钮，点开向上弹出面板，
// 上面选模型，下面拖动滑杆调思考强度。强度越高，颜色越暖、流光越快。
const HINTS: Record<string, string> = {
  'deepseek-v4-pro': '更聪明，适合复杂任务和写作',
  'deepseek-flash': '更快更省，适合日常闲聊和简单问题',
};
const LEVELS: { value: Thinking; short: string; label: string; hint: string }[] = [
  { value: 'off', short: '关', label: '不思考', hint: '直接回答，最快最省' },
  { value: 'low', short: '低', label: '思考 · 低', hint: '稍微想一下再答' },
  { value: 'medium', short: '中', label: '思考 · 中', hint: '适合需要推理的问题' },
  { value: 'high', short: '高', label: '思考 · 高', hint: '最仔细，也最慢、最贵' },
];
const LAST = LEVELS.length - 1;
const shortName = (m: ModelInfo | undefined, ref: string) => m?.name.replace(/^DeepSeek\s*/, '') ?? ref.split('/').at(-1) ?? '模型';

export function ModelPicker({ models, model, thinking, disabled, onChange }: {
  models: ModelInfo[]; model: string; thinking: Thinking; disabled?: boolean;
  onChange: (model: string, thinking: Thinking) => void;
}) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [flash, setFlash] = useState(0); // 每次改动让胶囊扫过一道光
  const ref = useRef<HTMLDivElement>(null);
  const current = models.find((m) => m.ref === model);
  const level = Math.max(0, LEVELS.findIndex((l) => l.value === thinking));

  const close = () => {
    setClosing(true);
    setTimeout(() => { setOpen(false); setClosing(false); }, 140);
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  useEffect(() => { if (disabled && open) close(); }, [disabled, open]);

  const change = (m: string, t: Thinking) => {
    if (m === model && t === thinking) return;
    setFlash((f) => f + 1);
    onChange(m, t);
  };

  return (
    <div className="mp" ref={ref} style={{ '--lv': level } as CSSProperties}>
      <button
        className={`mp-pill lv${level} ${open && !closing ? 'open' : ''}`}
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        title="选择模型和思考强度"
      >
        <Bars level={level} />
        <span className="mp-name">{shortName(current, model)}</span>
        {level > 0 && <span key={level} className="mp-effort">思考·{LEVELS[level].short}</span>}
        <svg className="mp-caret" width="10" height="10" viewBox="0 0 10 10"><path d="M2 6.5 5 3.5 8 6.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {flash > 0 && <span key={flash} className="mp-sweep" />}
      </button>

      {open && (
        <div className={`mp-pop ${closing ? 'closing' : ''}`} role="dialog" aria-label="模型和思考强度">
          <div className="mp-section">模型</div>
          {models.map((m) => {
            const on = m.ref === model;
            return (
              <button
                key={m.ref}
                className={`mp-model ${on ? 'on' : ''}`}
                disabled={!m.available}
                onClick={() => change(m.ref, m.reasoning ? thinking : 'off')}
              >
                <span className={`mp-icon ${/pro/i.test(m.id) ? 'pro' : 'fast'}`}>
                  {/pro/i.test(m.id) ? (
                    <svg viewBox="0 0 16 16" width="14" height="14"><path d="M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4Z" fill="currentColor" /></svg>
                  ) : (
                    <svg viewBox="0 0 16 16" width="14" height="14"><path d="M9.2 1.2 3.2 9h4l-1 5.8L12.8 7H8.6Z" fill="currentColor" /></svg>
                  )}
                </span>
                <span className="mp-model-text">
                  <span className="mp-model-name">{m.name}</span>
                  <span className="mp-model-hint">{m.available ? [m.providerName, HINTS[m.id]].filter(Boolean).join(' · ') : `还没有填 ${m.providerName} 的 Key`}</span>
                  {m.available && (
                    <span className="mp-price">{m.cost.input || m.cost.output ? <>输入 {formatCost(m.cost.input)} · 输出 {formatCost(m.cost.output)}<span className="muted"> / 百万 token</span></> : <span className="muted">价格未知（自定义接口）</span>}</span>
                  )}
                </span>
                {on && (
                  <svg className="mp-check" viewBox="0 0 16 16" width="16" height="16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                )}
              </button>
            );
          })}

          <div className="mp-divider" />
          <div className="mp-section mp-row">
            <span>思考强度</span>
            <span key={level} className={`mp-level lv${level}`}>{LEVELS[level].label}</span>
          </div>
          <EffortSlider
            value={level}
            disabled={!current?.reasoning}
            onChange={(i) => change(model, LEVELS[i].value)}
          />
          <div key={`${level}-${!!current?.reasoning}`} className="mp-level-hint">
            {current?.reasoning ? LEVELS[level].hint : '这个模型不支持思考'}
          </div>
        </div>
      )}
    </div>
  );
}

/** 胶囊上的三格强度条，亮几格就是几档 */
function Bars({ level }: { level: number }) {
  return (
    <span className="mp-bars" aria-hidden>
      {[1, 2, 3].map((i) => (
        <span key={`${i}-${level}`} className={i <= level ? 'lit' : ''} style={{ animationDelay: `${(i - 1) * 50}ms` }} />
      ))}
    </span>
  );
}

function EffortSlider({ value, disabled, onChange }: { value: number; disabled: boolean; onChange: (i: number) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null); // 拖动中的位置 0..1
  const [burst, setBurst] = useState(0);
  const pos = drag ?? value / LAST;
  const near = Math.round(pos * LAST);

  const at = (x: number) => {
    const r = track.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (x - r.left) / r.width));
  };
  const commit = (i: number) => {
    if (disabled || i === value) return;
    setBurst((b) => b + 1);
    onChange(i);
  };

  return (
    <div
      className={`mp-slider ${disabled ? 'disabled' : ''} ${drag !== null ? 'dragging' : ''}`}
      style={{ '--p': pos, '--near': near } as CSSProperties}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-valuemin={0}
      aria-valuemax={LAST}
      aria-valuenow={value}
      aria-valuetext={LEVELS[value].label}
      aria-disabled={disabled}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); commit(Math.min(LAST, value + 1)); }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); commit(Math.max(0, value - 1)); }
      }}
    >
      <div
        className="mp-track"
        ref={track}
        onPointerDown={(e) => {
          if (disabled) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDrag(at(e.clientX));
        }}
        onPointerMove={(e) => { if (drag !== null) setDrag(at(e.clientX)); }}
        onPointerUp={(e) => {
          if (drag === null) return;
          commit(Math.round(at(e.clientX) * LAST));
          setDrag(null);
        }}
        onPointerCancel={() => setDrag(null)}
      >
        <div className="mp-rail" />
        <div className={`mp-fill lv${near}`} />
        {LEVELS.map((l, i) => (
          <span key={l.value} className={`mp-stop ${i <= near ? 'on' : ''}`} style={{ left: `${(i / LAST) * 100}%` }} />
        ))}
        <div className={`mp-thumb lv${near}`}>
          {burst > 0 && <span key={burst} className="mp-ripple" />}
        </div>
      </div>
      <div className="mp-ticks">
        {LEVELS.map((l, i) => (
          <button key={l.value} tabIndex={-1} disabled={disabled} className={i === near ? 'on' : ''} style={{ left: `${(i / LAST) * 100}%` }} onClick={() => commit(i)}>
            {l.short}
          </button>
        ))}
      </div>
    </div>
  );
}
