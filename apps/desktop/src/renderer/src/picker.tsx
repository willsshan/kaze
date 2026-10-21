import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { formatCost, type ModelInfo, type Thinking } from './api.ts';

// 输入框左下角的模型和思考强度选择，参考 Codex：一个胶囊按钮，点开向上弹出面板，
// 上面选模型，下面拖动滑杆调思考强度。强度越高，颜色越暖、流光越快。
const HINTS: Record<string, string> = {
  'deepseek-v4-pro': '更聪明，适合复杂任务和写作',
  'deepseek-flash': '更快更省，适合日常闲聊和简单问题',
};
// 所有可能的档位；每个模型只显示它真正支持的那几档（来自 Core，按服务商官方的设置），
// 比如 DeepSeek 官方是 低 / 高 / 最高 三档加上关，没有「中」
type Level = { value: Thinking; short: string; label: string; hint: string };
const ALL_LEVELS: Level[] = [
  { value: 'off', short: '关', label: '不思考', hint: '直接回答，最快最省' },
  { value: 'low', short: '低', label: '思考 · 低', hint: '简单的问题，稍微想一下再答' },
  { value: 'medium', short: '中', label: '思考 · 中', hint: '适合需要推理的问题' },
  { value: 'high', short: '高', label: '思考 · 高', hint: '日常任务，想得比较仔细' },
  { value: 'max', short: '最高', label: '思考 · 最高', hint: '很难的问题，想得最久，也最慢、最贵' },
];
const ORDER = ALL_LEVELS.map((l) => l.value);
const levelsOf = (m: ModelInfo | undefined): Level[] => {
  const ls = ALL_LEVELS.filter((l) => m?.levels?.includes(l.value));
  return ls.length ? ls : [ALL_LEVELS[0]];
};
/** 换模型时，新模型没有现在这一档就换成最接近的（往高找，没有再往低找），和 Core 的做法一致 */
const clampTo = (levels: Level[], t: Thinking): Thinking =>
  levels.find((l) => l.value === t)?.value ?? levels.find((l) => ORDER.indexOf(l.value) > ORDER.indexOf(t))?.value ?? levels.at(-1)!.value;
/** 颜色深浅 0~3：关是 0，开着的几档从 1 排到 3 */
const toneOf = (levels: Level[], i: number) => {
  if (levels[i]?.value === 'off') return 0;
  const on = levels.filter((l) => l.value !== 'off');
  const j = on.indexOf(levels[i]);
  return on.length === 1 ? 2 : 1 + Math.round((j / (on.length - 1)) * 2);
};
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
  const levels = levelsOf(current);
  const level = Math.max(0, levels.findIndex((l) => l.value === clampTo(levels, thinking)));
  const tone = toneOf(levels, level);
  const canThink = levels.length > 1;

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
    <div className="mp" ref={ref} style={{ '--lv': tone } as CSSProperties}>
      <button
        className={`mp-pill lv${tone} ${open && !closing ? 'open' : ''}`}
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        title="选择模型和思考强度"
      >
        <Bars level={tone} />
        <span className="mp-name">{shortName(current, model)}</span>
        {tone > 0 && <span key={`effort-${level}`} className="mp-effort">思考·{levels[level].short}</span>}
        <svg className="mp-caret" width="10" height="10" viewBox="0 0 10 10"><path d="M2 6.5 5 3.5 8 6.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {flash > 0 && <span key={`sweep-${flash}`} className="mp-sweep" />}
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
                onClick={() => change(m.ref, clampTo(levelsOf(m), thinking))}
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
            <span key={level} className={`mp-level lv${tone}`}>{levels[level].label}</span>
          </div>
          <EffortSlider
            levels={levels}
            value={level}
            disabled={!canThink}
            onChange={(i) => change(model, levels[i].value)}
          />
          <div key={`${level}-${canThink}`} className="mp-level-hint">
            {canThink ? levels[level].hint : '这个模型不支持思考'}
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

function EffortSlider({ levels, value, disabled, onChange }: { levels: Level[]; value: number; disabled: boolean; onChange: (i: number) => void }) {
  const LAST = Math.max(1, levels.length - 1);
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
      aria-valuetext={levels[value].label}
      aria-disabled={disabled}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); commit(Math.min(levels.length - 1, value + 1)); }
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
        <div className={`mp-fill lv${toneOf(levels, near)}`} />
        {levels.map((l, i) => (
          <span key={l.value} className={`mp-stop ${i <= near ? 'on' : ''}`} style={{ left: `${(i / LAST) * 100}%` }} />
        ))}
        <div className={`mp-thumb lv${toneOf(levels, near)}`}>
          {burst > 0 && <span key={burst} className="mp-ripple" />}
        </div>
      </div>
      <div className="mp-ticks">
        {levels.map((l, i) => (
          <button key={l.value} tabIndex={-1} disabled={disabled} className={i === near ? 'on' : ''} style={{ left: `${(i / LAST) * 100}%` }} onClick={() => commit(i)}>
            {l.short}
          </button>
        ))}
      </div>
    </div>
  );
}
