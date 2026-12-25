import { useId } from 'react';

// Kaze 的头像：暖色圆里几道风痕（風）。纯 SVG，跟着主题变色。
// 渐变各用各的 id：设置页的主题小样里同时有好几个，颜色要取各自所在主题的
export function KazeMark({ size = 28, className = '' }: { size?: number; className?: string }) {
  const id = `kz-bg${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return (
    <svg className={`kaze-mark ${className}`} width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--mark-a)" />
          <stop offset="1" stopColor="var(--mark-b)" />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="31" fill={`url(#${id})`} />
      <g fill="none" style={{ stroke: 'var(--on-accent)' }} strokeLinecap="round" strokeWidth="3.6">
        <path d="M13 24h22a7 7 0 1 0-7-7" />
        <path d="M11 33h34a8 8 0 1 1-8 8" opacity=".92" />
        <path d="M17 42h11" opacity=".7" />
      </g>
    </svg>
  );
}

/** 按时间打招呼，凌晨 4 点前也算昨晚 */
export function greeting(d = new Date()) {
  const h = d.getHours();
  if (h < 4) return '夜深了';
  if (h < 9) return '早上好';
  if (h < 12) return '上午好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

export const SUGGESTIONS = [
  '这周我都忙了些什么？',
  '帮我在笔记里找找上次的会议记录',
  '记住：我喝咖啡不加糖',
  '看看下载文件夹里最近都存了些什么',
];

/** 不带记忆的对话：去掉要靠记忆的那几句 */
export const NO_MEMORY_SUGGESTIONS = [
  '帮我在笔记里找找上次的会议记录',
  '看看下载文件夹里最近都存了些什么',
  '帮我把一段话改得更通顺',
  '比较一下几种方案的优缺点',
];

/** 侧栏导航的线条小图标 */
export function NavIcon({ name }: { name: 'chat' | 'board' | 'memory' | 'todos' | 'reminders' | 'servers' | 'extensions' | 'journal' | 'usage' | 'settings' }) {
  const p = {
    board: <><rect x="2.5" y="3" width="15" height="14" rx="2.5" /><path d="M7.5 3v14m5-14v14" /></>,
    chat: <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5Z" />,
    memory: <><path d="M5 3.5h8.5A1.5 1.5 0 0 1 15 5v11.5H6.5A1.5 1.5 0 0 1 5 15Z" /><path d="M5 15a1.5 1.5 0 0 1 1.5-1.5H15M8 7h4" /></>,
    todos: <><rect x="3.5" y="3.5" width="13" height="13" rx="3.2" /><path d="m7 10.2 2.1 2.1 4-4.4" /></>,
    reminders: <path d="M10 3.5a4.5 4.5 0 0 0-4.5 4.5v2.7L4 13.5h12l-1.5-2.8V8A4.5 4.5 0 0 0 10 3.5ZM8.3 16a1.8 1.8 0 0 0 3.4 0" />,
    extensions: <path d="M8 3.5a1.75 1.75 0 0 1 3.5 0V5H14a1 1 0 0 1 1 1v2.5h-1.25a1.75 1.75 0 0 0 0 3.5H15V15a1 1 0 0 1-1 1h-2.5v-1.25a1.75 1.75 0 0 0-3.5 0V16H5a1 1 0 0 1-1-1v-3h1.25a1.75 1.75 0 0 0 0-3.5H4V6a1 1 0 0 1 1-1h3Z" />,
    journal: <><circle cx="10" cy="10" r="6.5" /><path d="M10 6.5V10l2.5 1.5" /></>,
    usage: <path d="M4 16V9m4 7V5m4 11v-5m4 5V7" />,
    servers: <><rect x="3.5" y="3.5" width="13" height="5.5" rx="1.5" /><rect x="3.5" y="11" width="13" height="5.5" rx="1.5" /><path d="M6.5 6.25h.01M6.5 13.75h.01M9.5 6.25h4M9.5 13.75h4" /></>,
    settings: <><circle cx="10" cy="10" r="2.3" /><path d="M10 3v1.8m0 10.4V17m7-7h-1.8M4.8 10H3m11.95-4.95-1.27 1.27M6.32 13.68l-1.27 1.27m9.9 0-1.27-1.27M6.32 6.32 5.05 5.05" /></>,
  }[name];
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {p}
    </svg>
  );
}
