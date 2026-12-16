import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const STORAGE_KEY = 'kaze.fileDrawerWidth';

/** 按聊天区实际宽度计算。极窄时预览靠右浮在对话上，避免挤掉输入框。 */
export function filePaneSize(available: number, preferred: number | null) {
  const compact = available < 520;
  const max = compact ? Math.max(0, available - 24) : available - Math.min(340, Math.round(available * .46));
  const min = Math.min(220, max);
  const initial = compact ? available - 40 : Math.min(480, Math.round(available * .46));
  return { min, max, compact, width: Math.max(min, Math.min(max, preferred ?? initial)) };
}

function savedWidth() {
  try {
    const value = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

export function FilePane({ children }: { children: ReactNode }) {
  const pane = useRef<HTMLElement>(null);
  const [available, setAvailable] = useState(0);
  const [preferred, setPreferred] = useState(savedWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const { min, max, width, compact } = filePaneSize(available, dragWidth ?? preferred);

  useLayoutEffect(() => {
    const parent = pane.current!.parentElement!;
    const measure = () => setAvailable(parent.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  const save = (value: number | null) => {
    const next = value === null ? null : Math.max(min, Math.min(max, Math.round(value)));
    setPreferred(next);
    try {
      if (next === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, String(next));
    } catch { /* 存储不可用时仍可调整本次预览 */ }
  };
  const cancelDrag = () => {
    drag.current = null;
    setDragWidth(null);
  };

  return (
    <aside ref={pane} className={`file-drawer${compact ? ' compact' : ''}`} style={{ width }} aria-label="文件浏览与预览">
      <div className={`fd-resizer${dragWidth === null ? '' : ' dragging'}`} role="separator" tabIndex={0}
        aria-label="文件预览宽度" aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max}
        aria-valuenow={width} aria-valuetext={`${width} 像素`}
        title="左右拖动调整文件栏宽度，双击恢复默认"
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, x: event.clientX, width };
          setDragWidth(width);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointer === event.pointerId) setDragWidth(Math.round(start.width + start.x - event.clientX));
        }}
        onPointerUp={(event) => {
          const start = drag.current;
          if (start?.pointer !== event.pointerId) return;
          if (event.clientX !== start.x) save(start.width + start.x - event.clientX);
          cancelDrag();
        }}
        onLostPointerCapture={cancelDrag}
        onPointerCancel={cancelDrag}
        onDoubleClick={() => save(null)}
        onKeyDown={(event) => {
          switch (event.key) {
            case 'ArrowLeft': save(width + 16); break;
            case 'ArrowRight': save(width - 16); break;
            case 'Home': save(min); break;
            case 'End': save(max); break;
            case 'Enter': save(null); break;
            default: return;
          }
          event.preventDefault();
        }}
      />
      {children}
    </aside>
  );
}
