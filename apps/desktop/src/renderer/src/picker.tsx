import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { formatCost, type ModelInfo, type Thinking } from './api.ts';

// 输入框左下角的模型和思考强度选择，参考 Codex：一个胶囊按钮，点开向上弹出面板，
// 上面选模型，下面拖动滑杆调思考强度。强度越高，颜色越暖、流光越快。
const HINTS: Record<string, string> = {
  'deepseek-v4-pro': '更聪明，适合复杂任务和写作',
  'deepseek-flash': '更快更省，适合日常闲聊和简单问题',
};
// 所有可能的档位；每个模型只显示它真正支持的那几档（来自 Core，按服务商官方的设置），
// 比如 DeepSeek 是 关 / 低 / 高 / 最高，Claude 5.5 / GPT-6 是 低 / 中 / 高 / 极高 / 最高，Gemini 4 Argon 是 低 / 中 / 高，通义千问 3.7 / Kimi K2.6 是 关 / 开
export type ThinkingOption = { value: Thinking; short: string; label: string; hint: string };
export const ALL_LEVELS: ThinkingOption[] = [
  { value: 'off', short: '关', label: '不思考', hint: '直接回答，最快最省' },
  { value: 'minimal', short: '极低', label: '思考 · 极低', hint: '轻微思考，响应很快' },
  { value: 'low', short: '低', label: '思考 · 低', hint: '简单的问题，稍微想一下再答' },
  { value: 'medium', short: '中', label: '思考 · 中', hint: '适合需要推理的问题' },
  { value: 'high', short: '高', label: '思考 · 高', hint: '日常任务，想得比较仔细' },
  { value: 'xhigh', short: '极高', label: '思考 · 极高', hint: '复杂难题，深度推理' },
  { value: 'max', short: '最高', label: '思考 · 最高', hint: '很难的问题，想得最久，也最慢、最贵' },
];
const ORDER = ALL_LEVELS.map((l) => l.value);
export const levelsOf = (m: Pick<ModelInfo, 'levels'> | undefined): ThinkingOption[] => {
  const ls = ALL_LEVELS.filter((l) => m?.levels?.includes(l.value));
  if (!ls.length) return [ALL_LEVELS[0]];
  // 只有「关 + 单档开」（如通义千问 3.7、Kimi K2.6）时展示为直观的「关 / 开」
  if (ls.length === 2 && ls[0].value === 'off') {
    return [ls[0], { ...ls[1], short: '开', label: '开启思考', hint: '开启深度思考后再作答' }];
  }
  return ls;
};
/** 换模型时，新模型没有现在这一档就换成最接近的（往高找，没有再往低找），和 Core 的做法一致 */
export const clampTo = (levels: ThinkingOption[], t: Thinking): Thinking =>
  levels.find((l) => l.value === t)?.value ?? levels.find((l) => ORDER.indexOf(l.value) > ORDER.indexOf(t))?.value ?? levels.at(-1)!.value;
/** 一句话概括模型支持的思考档位，显示在模型列表和设置里 */
export const levelsSummary = (levels: ThinkingOption[]): string => {
  if (levels.length === 1 && levels[0].value === 'off') return '不支持思考';
  if (levels.length === 1) return `固定${levels[0].label}`;
  if (levels.length === 2 && levels[0].value === 'off' && levels[1].short === '开') return '思考：关 / 开';
  return `思考：${levels.map((l) => l.short).join(' / ')}`;
};
/** 颜色深浅 0~3：关是 0，开着的几档从 1 排到 3 */
const toneOf = (levels: ThinkingOption[], i: number) => {
  if (levels[i]?.value === 'off') return 0;
  const on = levels.filter((l) => l.value !== 'off');
  const j = on.indexOf(levels[i]);
  return on.length === 1 ? 2 : 1 + Math.round((j / (on.length - 1)) * 2);
};
const shortName = (m: ModelInfo | undefined, ref: string) => m?.name.replace(/^DeepSeek\s*/, '') ?? ref.split('/').at(-1) ?? '模型';

export function ModelPicker({ models, model, thinking, disabled, onOpen, onChange }: {
  models: ModelInfo[]; model: string; thinking: Thinking; disabled?: boolean;
  onOpen?: () => void;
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
  const canAdjust = levels.length > 1;
  const noThinking = levels.length === 1 && levels[0].value === 'off';

  // 记住用户上次主动选择的思考强度：切过不支持思考或档位更少的模型后再切回多档模型，自动按原意向对齐而不是锁死在「关」
  const preferredRef = useRef<Thinking | null>(null);
  const prevRef = useRef<{ model: string; thinking: Thinking }>({ model, thinking });
  useEffect(() => {
    const prev = prevRef.current;
    if (current && canAdjust) {
      if (preferredRef.current === null || (prev.model === model && prev.thinking !== thinking)) {
        preferredRef.current = clampTo(levels, thinking);
      }
    }
    prevRef.current = { model, thinking };
  }, [current, canAdjust, levels, model, thinking]);

  // 按服务商分组展示，连接多家服务商或自定义接口时一目了然
  const grouped = [...models.reduce((map, m) => {
    const list = map.get(m.provider) ?? { name: m.providerName, items: [] as ModelInfo[] };
    list.items.push(m);
    map.set(m.provider, list);
    return map;
  }, new Map<string, { name: string; items: ModelInfo[] }>()).values()];
  const multiProvider = grouped.length > 1;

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
  const selectModel = (m: ModelInfo) => {
    const targetLevels = levelsOf(m);
    const desired = preferredRef.current ?? thinking;
    change(m.ref, clampTo(targetLevels, desired));
  };
  const selectLevel = (i: number) => {
    const next = levels[i].value;
    preferredRef.current = next;
    change(model, next);
  };

  return (
    <div className="mp" ref={ref} style={{ '--lv': tone } as CSSProperties}>
      <button
        className={`mp-pill lv${tone} ${open && !closing ? 'open' : ''}`}
        disabled={disabled}
        onClick={() => {
          if (open) close();
          else {
            onOpen?.();
            setOpen(true);
          }
        }}
        title="选择模型和思考强度"
      >
        <Bars level={tone} />
        <span className="mp-name">{shortName(current, model)}</span>
        {tone > 0 && (
          <span key={`effort-${levels[level].value}`} className="mp-effort">
            {levels[level].short === '开' ? '思考' : `思考·${levels[level].short}`}
          </span>
        )}
        <svg className="mp-caret" width="10" height="10" viewBox="0 0 10 10"><path d="M2 6.5 5 3.5 8 6.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {flash > 0 && <span key={`sweep-${flash}`} className="mp-sweep" />}
      </button>

      {open && (
        <div className={`mp-pop ${closing ? 'closing' : ''}`} role="dialog" aria-label="模型和思考强度">
          <div className="mp-section">模型</div>
          <div className="mp-models-scroll">
            {grouped.map((g) => (
              <div key={g.name} className="mp-group">
                {multiProvider && <div className="mp-group-label">{g.name}</div>}
                {g.items.map((m) => {
                  const on = m.ref === model;
                  const mLevels = levelsOf(m);
                  return (
                    <button
                      key={m.ref}
                      className={`mp-model ${on ? 'on' : ''}`}
                      disabled={!m.available}
                      onClick={() => selectModel(m)}
                    >
                      <span className={`mp-icon ${/pro|opus|max|sonnet|argon|sol/i.test(m.id) ? 'pro' : 'fast'}`}>
                        {/pro|opus|max|sonnet|argon|sol/i.test(m.id) ? (
                          <svg viewBox="0 0 16 16" width="14" height="14"><path d="M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4Z" fill="currentColor" /></svg>
                        ) : (
                          <svg viewBox="0 0 16 16" width="14" height="14"><path d="M9.2 1.2 3.2 9h4l-1 5.8L12.8 7H8.6Z" fill="currentColor" /></svg>
                        )}
                      </span>
                      <span className="mp-model-text">
                        <span className="mp-model-name">{m.name}</span>
                        <span className="mp-model-hint">
                          {m.available
                            ? [multiProvider ? '' : m.providerName, HINTS[m.id], levelsSummary(mLevels)].filter(Boolean).join(' · ')
                            : `还没有填 ${m.providerName} 的 Key`}
                        </span>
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
              </div>
            ))}
          </div>

          <div className="mp-divider" />
          <div className="mp-section mp-row">
            <span>思考强度</span>
            <span key={`${model}-${levels[level].value}`} className={`mp-level lv${tone}`}>{levels[level].label}</span>
          </div>
          <EffortSlider
            levels={levels}
            value={level}
            disabled={!canAdjust}
            onChange={selectLevel}
          />
          <div key={`${model}-${level}-${canAdjust}`} className="mp-level-hint">
            {canAdjust ? levels[level].hint : noThinking ? '这个模型不支持思考' : `这个模型固定使用「${levels[level].label}」，不支持关闭或调整`}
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

function EffortSlider({ levels, value, disabled, onChange }: { levels: ThinkingOption[]; value: number; disabled: boolean; onChange: (i: number) => void }) {
  const LAST = Math.max(1, levels.length - 1);
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null); // 拖动中的位置 0..1
  const [burst, setBurst] = useState(0);
  const fixedOn = levels.length === 1 && levels[0].value !== 'off';
  const pos = drag ?? (fixedOn ? 1 : value / LAST);
  const near = levels.length === 1 ? 0 : Math.min(levels.length - 1, Math.max(0, Math.round(pos * LAST)));
  const stopPct = (i: number) => (levels.length === 1 ? (fixedOn ? 100 : 0) : (i / LAST) * 100);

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
      aria-valuetext={levels[value]?.label ?? ''}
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
          <span key={l.value} className={`mp-stop ${i <= near ? 'on' : ''}`} style={{ left: `${stopPct(i)}%` }} />
        ))}
        <div className={`mp-thumb lv${toneOf(levels, near)}`}>
          {burst > 0 && <span key={burst} className="mp-ripple" />}
        </div>
      </div>
      <div className="mp-ticks">
        {levels.map((l, i) => (
          <button key={l.value} tabIndex={-1} disabled={disabled} className={i === near ? 'on' : ''} style={{ left: `${stopPct(i)}%` }} onClick={() => commit(i)}>
            {l.short}
          </button>
        ))}
      </div>
    </div>
  );
}
