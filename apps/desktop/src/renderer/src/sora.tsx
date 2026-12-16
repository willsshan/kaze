import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Chibi, turnFace, type ChibiAgent } from './chibi.tsx';
import { useMotion, useUi } from './theme.tsx';
import { useLive } from './live.ts';

/** 装饰层只在晴风开启。隐藏窗口和安静模式停止绘制，并清理全部监听器。 */
export function SoraBackdrop() {
  const ui = useUi();
  const motion = useMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ui.theme !== 'sora') return;
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx || motion === 'low') return;
    const high = motion === 'high';
    const dark = matchMedia('(prefers-color-scheme: dark)');
    let width = innerWidth;
    let height = innerHeight;
    let frame = 0;
    let previous = 0;
    let gust = 0;
    const petals = Array.from({ length: high ? 42 : 16 }, () => ({
      x: Math.random() * width, y: Math.random() * height, size: 4 + Math.random() * 5,
      angle: Math.random() * Math.PI * 2, phase: Math.random() * 6,
      speed: 14 + Math.random() * 28,
    }));
    const stars = Array.from({ length: 65 }, () => ({ x: Math.random(), y: Math.random(), size: .5 + Math.random(), phase: Math.random() * 6 }));
    const resize = () => {
      width = innerWidth;
      height = innerHeight;
      const ratio = Math.min(devicePixelRatio || 1, 2);
      el.width = width * ratio;
      el.height = height * ratio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    const draw = (now: number) => {
      const delta = previous ? Math.min((now - previous) / 1000, .05) : 0;
      previous = now;
      ctx.clearRect(0, 0, width, height);
      if (dark.matches) {
        ctx.fillStyle = '#fff7ff';
        for (const star of stars) {
          ctx.globalAlpha = .25 + .4 * (1 + Math.sin(now / 2000 + star.phase)) / 2;
          ctx.beginPath();
          ctx.arc(star.x * width, star.y * height, star.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      gust = Math.max(0, gust - delta * .8);
      for (const petal of petals) {
        petal.x += delta * (petal.speed + gust * 100);
        petal.y += delta * petal.speed * .8;
        petal.angle += delta * .65;
        if (petal.y > height + 15 || petal.x > width + 15) { petal.x = Math.random() * width - 120; petal.y = -15; }
        ctx.save();
        ctx.translate(petal.x, petal.y);
        ctx.rotate(petal.angle);
        ctx.scale(petal.size, petal.size * (.4 + .6 * Math.abs(Math.sin(now / 1400 + petal.phase))));
        ctx.globalAlpha = dark.matches ? .35 : .65;
        ctx.fillStyle = '#ffafd3';
        ctx.beginPath();
        ctx.moveTo(0, -.5);
        ctx.bezierCurveTo(-1, -1.5, -1, .5, 0, 1);
        ctx.bezierCurveTo(1, .5, 1, -1.5, 0, -.5);
        ctx.fill();
        ctx.restore();
      }
      frame = requestAnimationFrame(draw);
    };
    const visibility = () => {
      cancelAnimationFrame(frame);
      previous = 0;
      if (!document.hidden) frame = requestAnimationFrame(draw);
    };
    const pointer = (e: PointerEvent) => {
      if (!high) return;
      document.documentElement.style.setProperty('--sora-gaze-x', `${(e.clientX / width - .5) * 4}px`);
      document.documentElement.style.setProperty('--sora-gaze-y', `${(e.clientY / height - .5) * 4}px`);
    };
    const breeze = (e: MouseEvent) => { if (high && (e.target as Element).closest('.new-chat, .send:not(:disabled)')) gust = 2; };
    resize();
    visibility();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', pointer, { passive: true });
    window.addEventListener('click', breeze);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', pointer);
      window.removeEventListener('click', breeze);
      document.removeEventListener('visibilitychange', visibility);
      document.documentElement.style.removeProperty('--sora-gaze-x');
      document.documentElement.style.removeProperty('--sora-gaze-y');
    };
  }, [ui.theme, motion]);
  if (ui.theme !== 'sora') return null;
  return <div className="sora-sky" aria-hidden="true"><div className="sora-sun" /><div className="sora-cloud c1" /><div className="sora-cloud c2" /><div className="sora-cloud c3" /><canvas ref={canvas} /></div>;
}

export function SoraCompanion({ sessionId, agent, members, connected, notes }: {
  sessionId: string | null; agent?: ChibiAgent | null; members?: (ChibiAgent & { id: string })[]; connected: boolean; notes?: number;
}) {
  const ui = useUi();
  const live = useLive(sessionId ?? '');
  const [happy, setHappy] = useState(false);
  const [poked, setPoked] = useState(false);
  const wasBusy = useRef(false);
  const latest = live.turns.findLast((turn) => turn.streaming) ?? live.turns.findLast((turn) => turn.role === 'assistant');
  const stopped = latest?.parts?.some((part) => part.kind === 'tool' && part.status === 'stopped');
  const failed = turnFace(latest) === 'oops';
  useEffect(() => {
    setHappy(false);
    if (wasBusy.current && !live.busy && !live.error && !failed && !stopped && latest?.text.trim()) {
      setHappy(true);
      const timer = setTimeout(() => setHappy(false), 1600);
      wasBusy.current = live.busy;
      return () => clearTimeout(timer);
    }
    wasBusy.current = live.busy;
  }, [live.busy, live.error, failed, stopped, sessionId]);
  useEffect(() => { if (poked) { const timer = setTimeout(() => setPoked(false), 1600); return () => clearTimeout(timer); } }, [poked]);
  if (ui.theme !== 'sora') return null;
  const activeAgent = members?.find((member) => member.id === latest?.speaker) ?? agent;
  const waiting = !!(live.approval || live.question);
  const face = live.error || failed ? 'oops' : waiting ? 'idle' : live.busy ? turnFace(latest) : happy || poked ? 'happy' : 'idle';
  const status = !connected ? '后台未连接' : live.error || failed ? '这一步需要检查' : waiting ? '等你确认' : live.busy ? ({ work: '正在执行工具', talk: '正在回答', think: '思考中…', oops: '工具执行失败', idle: '正在处理', happy: '正在处理' })[face] : stopped ? '已停止' : happy ? '已完成' : '准备好了';
  return <div className="sora-companion">
    <div className="sora-companion-status"><span className={`dot ${connected ? '' : 'bad'}`} /><span>{status}{notes != null && <small>已索引 {notes.toLocaleString()} 篇笔记</small>}</span></div>
    <button className="sora-standee" title={`${activeAgent?.name ?? 'Kaze'} · ${status}`} aria-label={`和${activeAgent?.name ?? 'Kaze'}打个招呼`} onClick={() => setPoked(true)}><Chibi agent={activeAgent} state={face} size={98} /></button>
  </div>;
}

/** 立绘随实际弹窗定位。Portal 保证玻璃面板、文件栏和侧栏都无法遮挡审批。 */
export function SoraApprovalFrame({ agent, danger, onDeny, children }: { agent?: ChibiAgent | null; danger: boolean; onDeny: () => void; children: ReactNode }) {
  const ui = useUi();
  const frame = useRef<HTMLDivElement>(null);
  const deny = useRef(onDeny);
  deny.current = onDeny;
  useEffect(() => {
    if (ui.theme !== 'sora') return;
    const previous = document.activeElement as HTMLElement | null;
    const app = document.querySelector<HTMLElement>('.app');
    const previousInert = app?.inert ?? false;
    if (app) app.inert = true;
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); deny.current(); return; }
      const buttons = Array.from(frame.current?.querySelectorAll<HTMLButtonElement>('.dialog-actions button:not(:disabled)') ?? []);
      if (event.key === 'Tab') {
        const focusable = Array.from(frame.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? []).filter((el) => el.getClientRects().length);
        const index = focusable.indexOf(document.activeElement as HTMLElement);
        if (index < 0 || event.shiftKey && index === 0 || !event.shiftKey && index === focusable.length - 1) {
          event.preventDefault();
          focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
        }
        return;
      }
      if ((event.target as Element).closest('input, textarea, select, [contenteditable="true"]')) return;
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        buttons[(index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1) + buttons.length) % buttons.length].focus();
      }
    };
    const focus = requestAnimationFrame(() => {
      const dialog = frame.current?.querySelector<HTMLElement>('.dialog');
      frame.current?.querySelector<HTMLElement>('.dialog-actions button:not(:disabled)')?.focus({ preventScroll: true });
      if (dialog) dialog.scrollTop = 0;
    });
    document.addEventListener('keydown', keydown, true);
    return () => {
      cancelAnimationFrame(focus);
      document.removeEventListener('keydown', keydown, true);
      if (app) app.inert = previousInert;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [ui.theme]);
  if (ui.theme !== 'sora') return children;
  return createPortal(<div className="sora-approval-layer">
    <div ref={frame} className="approval-presentation" data-danger={danger}>
      <div className="sora-approval-portrait" aria-hidden="true"><Chibi agent={agent} size={110} state={danger ? 'oops' : 'idle'} /><span>{agent?.name ?? 'Kaze'}<small>等你确认</small></span></div>
      {children}
    </div>
  </div>, document.body);
}
