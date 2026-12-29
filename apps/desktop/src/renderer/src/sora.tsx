import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Chibi, turnFace, type ChibiAgent } from './chibi.tsx';
import { useMotion, useUi } from './theme.tsx';
import { useLive } from './live.ts';

const POKE_LINES = ['风很轻，慢慢聊', '我在听呢', '随时待命！', '今天也要顺顺利利'];

/** 装饰层只在晴风开启：浅色飘散微风花瓣与日光尘埃，深色星夜闪烁与偶发流星。隐藏窗口和安静模式自动停绘。 */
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

    const petalColors = ['#ffffff', '#ffe8f1', '#f7b9d0', '#e3f3ff'];
    const petals = Array.from({ length: high ? 18 : 8 }, (_, i) => ({
      x: Math.random() * width,
      y: Math.random() * height,
      size: 3 + Math.random() * 3.6,
      angle: Math.random() * Math.PI * 2,
      phase: Math.random() * Math.PI * 2,
      speed: 10 + Math.random() * 18,
      drift: .4 + Math.random() * .8,
      color: petalColors[i % petalColors.length],
      alpha: .28 + Math.random() * .26,
    }));

    const motes = Array.from({ length: high ? 16 : 6 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 1 + Math.random() * 1.6,
      phase: Math.random() * Math.PI * 2,
      speed: 4 + Math.random() * 6,
    }));

    const starColors = ['#ffffff', '#d8eeff', '#ffe8bc'];
    const stars = Array.from({ length: high ? 78 : 42 }, (_, i) => ({
      x: Math.random(),
      y: Math.random() * .78,
      size: .55 + Math.random() * 1.15,
      phase: Math.random() * Math.PI * 2,
      twinkle: 1400 + Math.random() * 2200,
      color: starColors[i % starColors.length],
      glint: i < 7,
    }));

    let meteor: { x: number; y: number; vx: number; vy: number; life: number; max: number } | null = null;
    let nextMeteor = 4.5 + Math.random() * 6;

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
      gust = Math.max(0, gust - delta * .85);

      if (dark.matches) {
        for (const star of stars) {
          const sx = star.x * width;
          const sy = star.y * height;
          const pulse = (1 + Math.sin(now / star.twinkle + star.phase)) / 2;
          ctx.globalAlpha = .2 + .62 * pulse;
          ctx.fillStyle = star.color;
          ctx.beginPath();
          ctx.arc(sx, sy, star.size, 0, Math.PI * 2);
          ctx.fill();
          if (star.glint && high && pulse > .65) {
            const len = star.size * 3.8 * pulse;
            ctx.strokeStyle = star.color;
            ctx.lineWidth = .7;
            ctx.globalAlpha = .25 * pulse;
            ctx.beginPath();
            ctx.moveTo(sx - len, sy);
            ctx.lineTo(sx + len, sy);
            ctx.moveTo(sx, sy - len);
            ctx.lineTo(sx, sy + len);
            ctx.stroke();
          }
        }
        if (high) {
          nextMeteor -= delta;
          if (!meteor && nextMeteor <= 0) {
            meteor = {
              x: width * (.45 + Math.random() * .45),
              y: height * (.04 + Math.random() * .2),
              vx: -280 - Math.random() * 140,
              vy: 120 + Math.random() * 70,
              life: 0,
              max: .75 + Math.random() * .35,
            };
            nextMeteor = 9 + Math.random() * 10;
          }
          if (meteor) {
            meteor.life += delta;
            meteor.x += meteor.vx * delta;
            meteor.y += meteor.vy * delta;
            const progress = meteor.life / meteor.max;
            if (progress >= 1) {
              meteor = null;
            } else {
              const alpha = Math.sin(progress * Math.PI) * .65;
              const tailX = meteor.x - meteor.vx * .16;
              const tailY = meteor.y - meteor.vy * .16;
              const grad = ctx.createLinearGradient(meteor.x, meteor.y, tailX, tailY);
              grad.addColorStop(0, `rgba(220, 240, 255, ${alpha})`);
              grad.addColorStop(1, 'rgba(130, 185, 255, 0)');
              ctx.globalAlpha = 1;
              ctx.strokeStyle = grad;
              ctx.lineWidth = 1.4;
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(meteor.x, meteor.y);
              ctx.lineTo(tailX, tailY);
              ctx.stroke();
            }
          }
        }
      } else {
        // 日间日光微尘
        for (const mote of motes) {
          const mx = (mote.x * width + Math.sin(now / 3600 + mote.phase) * 18 + width) % width;
          const my = (mote.y * height - (now / 1000 * mote.speed) % height + height) % height;
          ctx.globalAlpha = .16 + .18 * (1 + Math.sin(now / 2100 + mote.phase)) / 2;
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(mx, my, mote.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 轻盈微风花瓣（深色模式下更含蓄透明）
      const petalList = dark.matches ? petals.slice(0, high ? 8 : 4) : petals;
      for (const petal of petalList) {
        const sway = Math.sin(now / 1900 + petal.phase) * 10 * petal.drift;
        petal.x += delta * (petal.speed + gust * 90 + sway);
        petal.y += delta * (petal.speed * .68);
        petal.angle += delta * .55;
        if (petal.y > height + 14 || petal.x > width + 14) {
          petal.x = Math.random() * width - 100;
          petal.y = -14;
        }
        ctx.save();
        ctx.translate(petal.x, petal.y);
        ctx.rotate(petal.angle);
        ctx.scale(petal.size, petal.size * (.38 + .58 * Math.abs(Math.sin(now / 1500 + petal.phase))));
        ctx.globalAlpha = dark.matches ? petal.alpha * .45 : petal.alpha;
        ctx.fillStyle = dark.matches ? '#c9dcff' : petal.color;
        ctx.beginPath();
        ctx.moveTo(0, -.5);
        ctx.bezierCurveTo(-1, -1.4, -1, .45, 0, .95);
        ctx.bezierCurveTo(1, .45, 1, -1.4, 0, -.5);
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
      document.documentElement.style.setProperty('--sora-gaze-x', `${(e.clientX / width - .5) * 3.6}px`);
      document.documentElement.style.setProperty('--sora-gaze-y', `${(e.clientY / height - .5) * 3.6}px`);
    };
    const breeze = (e: MouseEvent) => {
      if (high && (e.target as Element).closest('.new-chat, .send:not(:disabled), .next-step-chip')) gust = 1.8;
    };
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
  return (
    <div className="sora-sky" aria-hidden="true">
      <div className="sora-sun" />
      <div className="sora-cloud c1" />
      <div className="sora-cloud c2" />
      <div className="sora-cloud c3" />
      <canvas ref={canvas} />
    </div>
  );
}

export function SoraCompanion({ sessionId, agent, members, connected, notes }: {
  sessionId: string | null; agent?: ChibiAgent | null; members?: (ChibiAgent & { id: string })[]; connected: boolean; notes?: number;
}) {
  const ui = useUi();
  const live = useLive(sessionId ?? '');
  const [happy, setHappy] = useState(false);
  const [pokeIndex, setPokeIndex] = useState<number | null>(null);
  const wasBusy = useRef(false);
  const latest = live.turns.findLast((turn) => turn.streaming) ?? live.turns.findLast((turn) => turn.role === 'assistant');
  const stopped = latest?.parts?.some((part) => part.kind === 'tool' && part.status === 'stopped');
  const failed = turnFace(latest) === 'oops';
  useEffect(() => {
    setHappy(false);
    if (wasBusy.current && !live.busy && !live.error && !failed && !stopped && latest?.text.trim()) {
      setHappy(true);
      const timer = setTimeout(() => setHappy(false), 1800);
      wasBusy.current = live.busy;
      return () => clearTimeout(timer);
    }
    wasBusy.current = live.busy;
  }, [live.busy, live.error, failed, stopped, sessionId]);
  useEffect(() => {
    if (pokeIndex === null) return;
    const timer = setTimeout(() => setPokeIndex(null), 2000);
    return () => clearTimeout(timer);
  }, [pokeIndex]);
  if (ui.theme !== 'sora') return null;
  const activeAgent = members?.find((member) => member.id === latest?.speaker) ?? agent;
  const waiting = !!(live.approval || live.question);
  const poked = pokeIndex !== null;
  const face = live.error || failed ? 'oops' : waiting ? 'idle' : live.busy ? turnFace(latest) : happy || poked ? 'happy' : 'idle';
  const status = !connected
    ? '后台未连接'
    : live.error || failed
      ? '这一步需要检查'
      : waiting
        ? '等你确认'
        : live.busy
          ? ({ work: '正在执行工具', talk: '正在回答', think: '思考中…', oops: '工具执行失败', idle: '正在处理', happy: '正在处理' })[face]
          : stopped
            ? '已停止'
            : happy
              ? '已完成'
              : poked
                ? POKE_LINES[pokeIndex % POKE_LINES.length]
                : '准备好了';
  return (
    <div className="sora-companion" data-state={face} data-poked={poked || undefined}>
      <div className="sora-companion-status">
        <span className={`dot ${connected ? '' : 'bad'} ${waiting ? 'wait' : ''}`} />
        <span className="sora-companion-copy">
          <strong>{status}</strong>
          {notes != null && <small>已索引 {notes.toLocaleString()} 篇笔记</small>}
        </span>
      </div>
      <button
        type="button"
        className="sora-standee"
        title={`${activeAgent?.name ?? 'Kaze'} · ${status}`}
        aria-label={`和${activeAgent?.name ?? 'Kaze'}打个招呼`}
        onClick={() => setPokeIndex((n) => (n === null ? Math.floor(Math.random() * POKE_LINES.length) : n + 1))}
      >
        <Chibi agent={activeAgent} state={face} size={82} />
      </button>
    </div>
  );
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
  return createPortal(
    <div className="sora-approval-layer">
      <div ref={frame} className="approval-presentation" data-danger={danger}>
        <div className="sora-approval-portrait" aria-hidden="true">
          <Chibi agent={agent} size={96} state={danger ? 'oops' : 'idle'} />
          <span>{agent?.name ?? 'Kaze'}<small>{danger ? '请仔细核对' : '等你确认'}</small></span>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
