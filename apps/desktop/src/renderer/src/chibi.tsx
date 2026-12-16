import { useId } from 'react';
import type { Agent } from './api.ts';
import type { Turn } from './live.ts';

export type ChibiState = 'idle' | 'think' | 'work' | 'talk' | 'happy' | 'oops';
export type ChibiAgent = Pick<Agent, 'name' | 'avatar' | 'color'>;

const palettes = [
  ['#9ccbff', '#a796ff', '#4f7bff', '#9ad8ff', '#ff6fa8'],
  ['#ffc0d3', '#ff7fae', '#b45cff', '#ffa3d1', '#ffbf3c'],
  ['#5a5f92', '#2d3060', '#22c79c', '#9bffe9', '#4ea5ff'],
  ['#ffd27a', '#ff9a5a', '#ff6a5a', '#ffc08a', '#22c79c'],
  ['#b8e9d9', '#70bfba', '#6575db', '#b7ccff', '#bc8bfa'],
];

export function turnFace(turn?: Turn): ChibiState {
  const last = turn?.parts?.at(-1);
  if (last?.kind === 'tool' && last.status === 'failed') return 'oops';
  if (!turn?.streaming) return 'idle';
  if (turn.parts?.some((part) => part.kind === 'tool' && part.status === 'running') || ['checking', 'repairing'].includes(turn.verification?.state ?? '')) return 'work';
  return last?.kind === 'text' ? 'talk' : 'think';
}

/** 复用晴风设计稿的矢量角色。每个实例有独立渐变，角色配色按 Agent 稳定选择。 */
export function Chibi({ agent, state = 'idle', size = 40, className = '' }: {
  agent?: ChibiAgent | null; state?: ChibiState; size?: number; className?: string;
}) {
  const id = `sora-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const hash = Array.from(`${agent?.name ?? ''}${agent?.color ?? ''}`).reduce((total, char) => (total * 31 + char.charCodeAt(0)) >>> 0, 0);
  const [hair, tips, iris, light, ribbon] = palettes[!agent?.avatar ? 0 : hash % palettes.length];
  const eye = (x: number) => <g transform={`translate(${x} 70)`}><g className="c-eye">
    <ellipse rx="7.4" ry="9.4" fill="#2b2552" />
    <ellipse cy="1" rx="6.1" ry="8" fill={`url(#${id}i)`} />
    <g className="c-pupil"><ellipse cy="1.6" rx="3.1" ry="4.1" fill="#1c1838" /><circle cx="-2.4" cy="-3" r="2.4" fill="#fff" /><circle cx="2.3" cy="4.2" r="1.1" fill="#fff" opacity=".85" /></g>
    <path d="M-8.4 -6.6 Q0 -12.6 8.4 -6.6" fill="none" stroke="#2b2552" strokeWidth="2.6" strokeLinecap="round" />
  </g></g>;
  return <svg className={`chibi ${className}`} width={size} height={size} viewBox="0 0 120 120" data-state={state} aria-hidden="true">
    <defs>
      <linearGradient id={`${id}h`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={hair} /><stop offset="1" stopColor={tips} /></linearGradient>
      <linearGradient id={`${id}i`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={iris} /><stop offset="1" stopColor={light} /></linearGradient>
      <radialGradient id={`${id}s`} cx=".5" cy=".42" r=".7"><stop offset="0" stopColor="#fffaf6" /><stop offset="1" stopColor="#ffe7dc" /></radialGradient>
    </defs>
    <g className="c-body">
      <path className="c-ahoge" d="M60 17 C55 4 71 -1 75 8 C69 5 64 9 63.5 18 Z" fill={`url(#${id}h)`} />
      <path d="M18 66 C14 32 34 13 60 13 C86 13 106 32 102 66 L106 104 C98 110 90 106 88 96 L32 96 C30 106 22 110 14 104 Z" fill={`url(#${id}h)`} />
      <ellipse cx="60" cy="68" rx="33" ry="30.5" fill={`url(#${id}s)`} />
      <path d="M23 64 C20 36 38 21 60 21 C82 21 100 36 97 64 C94 56 90 49 85 44 C83 52 79 57 73 59 C73 51 71 45 67 40 C63 50 55 56 45 58 C47 52 47 46 45 42 C38 48 31 55 23 64 Z" fill={`url(#${id}h)`} />
      <path d="M25 58 C21 74 23 90 30 101 C27 88 28 76 32 65 Z M95 58 C99 74 97 90 90 101 C93 88 92 76 88 65 Z" fill={`url(#${id}h)`} />
      <path d="M40 27 C46 23 54 22 58 23" fill="none" stroke="#fff" strokeOpacity=".45" strokeWidth="2.4" strokeLinecap="round" />
      <ellipse className="c-blush" cx="40" cy="80.5" rx="6.2" ry="3.2" fill="#ff8fb3" opacity=".5" />
      <ellipse className="c-blush" cx="80" cy="80.5" rx="6.2" ry="3.2" fill="#ff8fb3" opacity=".5" />
      <g className="c-eyes-open">{eye(45)}{eye(75)}</g>
      <g className="c-eyes-happy" fill="none" stroke="#2b2552" strokeWidth="3" strokeLinecap="round"><path d="M38 73 Q45 63 52 73 M68 73 Q75 63 82 73" /></g>
      <g className="c-eyes-oops" fill="none" stroke="#2b2552" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M39 65 L50 70.5 L39 76 M81 65 L70 70.5 L81 76" /></g>
      <path className="c-m c-m-idle" d="M56 85.5 Q60 89 64 85.5" fill="none" stroke="#c4466f" strokeWidth="2.1" strokeLinecap="round" />
      <ellipse className="c-m c-m-o" cx="60" cy="86.5" rx="2.6" ry="3.2" fill="#c4466f" />
      <path className="c-m c-m-smile" d="M53.5 83.5 Q60 94 66.5 83.5 Z" fill="#d9577f" />
      <ellipse className="c-m c-m-talk" cx="60" cy="86.5" rx="3.6" ry="2.8" fill="#c4466f" />
      <path className="c-m c-m-wavy" d="M53 86.5 q1.75 -2 3.5 0 t3.5 0 t3.5 0 t3.5 0" fill="none" stroke="#c4466f" strokeWidth="1.9" strokeLinecap="round" />
      <g transform="translate(83 29)"><path d="M0 7 C3 -2 15 -2 14 6 C13 12 5 11 6.5 5.5" fill="none" stroke={ribbon} strokeWidth="3.2" strokeLinecap="round" /><circle cx="-1" cy="8.5" r="2.6" fill={ribbon} /></g>
    </g>
    <g className="c-fx c-fx-think" fill={iris}><circle cx="99" cy="31" r="3" /><circle cx="107" cy="21" r="4" /><circle cx="114" cy="9" r="5" /></g>
    <g className="c-fx c-fx-sweat"><path d="M100 42 C95.5 49 95.5 53.5 100 53.5 C104.5 53.5 104.5 49 100 42 Z" fill="#8fd3ff" stroke="#fff" strokeWidth="1.2" /></g>
    <g className="c-fx c-fx-spark" fill="#ffc93c"><path d="M101 22 l2 5 5 2 -5 2 -2 5 -2 -5 -5 -2 5 -2z M15 30 l1.5 3.6 3.6 1.5 -3.6 1.5 -1.5 3.6 -1.5 -3.6 -3.6 -1.5 3.6 -1.5z" /></g>
    <g className="c-fx c-fx-gear" fill="none" stroke={iris} strokeWidth="3" strokeLinecap="round"><circle cx="104" cy="22" r="5" /><path d="M104 12v3M104 29v3M94 22h3M111 22h3M97 15l2 2M109 27l2 2M97 29l2-2M109 17l2-2" /></g>
  </svg>;
}
