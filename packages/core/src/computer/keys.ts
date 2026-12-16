// 按键解析和 macOS / Windows 虚拟键码表：让模型用同一种写法（Enter、cmd+c、ctrl+shift+t、F5…）表达按键。
export type KeyModifier = 'cmd' | 'ctrl' | 'alt' | 'shift' | 'win';
export type ParsedKey = { key: string; mods: KeyModifier[] };

const MOD_ALIASES: Record<string, KeyModifier> = {
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', '⌘': 'cmd',
  ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl',
  alt: 'alt', option: 'alt', opt: 'alt', '⌥': 'alt',
  shift: 'shift', '⇧': 'shift',
  win: 'win', windows: 'win', '⊞': 'win',
};

const KEY_ALIASES: Record<string, string> = {
  return: 'enter', esc: 'escape', del: 'delete', back: 'backspace', spacebar: 'space',
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
  pgup: 'pageup', pgdn: 'pagedown', plus: '+', minus: '-',
};

export function parseKeyCombo(input: string): ParsedKey {
  const raw = input.trim();
  if (!raw) throw new Error('按键不能为空');
  const tokens = raw === '+' ? ['+'] : raw.split('+').map((t) => t.trim()).filter(Boolean);
  const mods: KeyModifier[] = [];
  let key = '';
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const mod = MOD_ALIASES[lower];
    if (mod && token !== key) { if (!mods.includes(mod)) mods.push(mod); continue; }
    key = lower;
  }
  if (!key) throw new Error(`按键写法不对：${input}（例如 Enter、Tab、cmd+c）`);
  key = KEY_ALIASES[key] ?? key;
  return { key, mods };
}

// ---------- macOS ----------

/** macOS 虚拟键码（US 布局）。shift 表示要同时按 Shift 才能打出这个字符 */
const MAC_KEYS: Record<string, { code: number; shift?: boolean }> = {
  a: { code: 0 }, s: { code: 1 }, d: { code: 2 }, f: { code: 3 }, h: { code: 4 }, g: { code: 5 }, z: { code: 6 },
  x: { code: 7 }, c: { code: 8 }, v: { code: 9 }, b: { code: 11 }, q: { code: 12 }, w: { code: 13 }, e: { code: 14 },
  r: { code: 15 }, y: { code: 16 }, t: { code: 17 }, o: { code: 31 }, u: { code: 32 }, i: { code: 34 }, p: { code: 35 },
  l: { code: 37 }, j: { code: 38 }, k: { code: 40 }, n: { code: 45 }, m: { code: 46 },
  '1': { code: 18 }, '2': { code: 19 }, '3': { code: 20 }, '4': { code: 21 }, '6': { code: 22 }, '5': { code: 23 },
  '9': { code: 25 }, '7': { code: 26 }, '8': { code: 28 }, '0': { code: 29 },
  '-': { code: 27 }, '=': { code: 24 }, '[': { code: 33 }, ']': { code: 30 }, '\\': { code: 42 }, ';': { code: 41 },
  "'": { code: 39 }, ',': { code: 43 }, '/': { code: 44 }, '.': { code: 47 }, '`': { code: 50 },
  '!': { code: 18, shift: true }, '@': { code: 19, shift: true }, '#': { code: 20, shift: true }, '$': { code: 21, shift: true },
  '%': { code: 23, shift: true }, '^': { code: 22, shift: true }, '&': { code: 26, shift: true }, '*': { code: 28, shift: true },
  '(': { code: 25, shift: true }, ')': { code: 29, shift: true }, '_': { code: 27, shift: true }, '+': { code: 24, shift: true },
  '{': { code: 33, shift: true }, '}': { code: 30, shift: true }, '|': { code: 42, shift: true }, ':': { code: 41, shift: true },
  '"': { code: 39, shift: true }, '<': { code: 43, shift: true }, '>': { code: 47, shift: true }, '?': { code: 44, shift: true },
  '~': { code: 50, shift: true },
  enter: { code: 36 }, tab: { code: 48 }, space: { code: 49 }, backspace: { code: 51 }, escape: { code: 53 },
  delete: { code: 117 }, up: { code: 126 }, down: { code: 125 }, left: { code: 123 }, right: { code: 124 },
  home: { code: 115 }, end: { code: 119 }, pageup: { code: 116 }, pagedown: { code: 121 },
  f1: { code: 122 }, f2: { code: 120 }, f3: { code: 99 }, f4: { code: 118 }, f5: { code: 96 }, f6: { code: 97 },
  f7: { code: 98 }, f8: { code: 100 }, f9: { code: 101 }, f10: { code: 109 }, f11: { code: 103 }, f12: { code: 111 },
};

export const MAC_FLAGS = { shift: 131072, ctrl: 262144, alt: 524288, cmd: 1048576 } as const;

export function macKey(key: string): { code: number; shift?: boolean } | null {
  return MAC_KEYS[key] ?? null;
}

export function macFlags(mods: KeyModifier[]): number {
  let f = 0;
  for (const m of mods) {
    if (m === 'shift') f |= MAC_FLAGS.shift;
    else if (m === 'ctrl') f |= MAC_FLAGS.ctrl;
    else if (m === 'alt') f |= MAC_FLAGS.alt;
    else if (m === 'cmd' || m === 'win') f |= MAC_FLAGS.cmd;
  }
  return f;
}

/** 输入文字时单个字符对应的键；换行/Tab 走特殊键；打不出的字符（中文等）返回 null，由剪贴板粘贴兜底 */
export function macTypeChar(ch: string): { code: number; shift: boolean } | null {
  if (ch === '\n' || ch === '\r') return { code: 36, shift: false };
  if (ch === '\t') return { code: 48, shift: false };
  const k = MAC_KEYS[ch.toLowerCase()];
  if (!k) return null;
  // 字母用原大小写决定是否按 Shift；符号表本身已经标了 Shift
  if (/^[a-z]$/i.test(ch)) return { code: k.code, shift: ch !== ch.toLowerCase() };
  return { code: k.code, shift: !!k.shift };
}

// ---------- Windows ----------

const WIN_KEYS: Record<string, { vk: number; shift?: boolean }> = {
  enter: { vk: 0x0d }, tab: { vk: 0x09 }, escape: { vk: 0x1b }, space: { vk: 0x20 }, backspace: { vk: 0x08 },
  delete: { vk: 0x2e }, up: { vk: 0x26 }, down: { vk: 0x28 }, left: { vk: 0x25 }, right: { vk: 0x27 },
  home: { vk: 0x24 }, end: { vk: 0x23 }, pageup: { vk: 0x21 }, pagedown: { vk: 0x22 },
  f1: { vk: 0x70 }, f2: { vk: 0x71 }, f3: { vk: 0x72 }, f4: { vk: 0x73 }, f5: { vk: 0x74 }, f6: { vk: 0x75 },
  f7: { vk: 0x76 }, f8: { vk: 0x77 }, f9: { vk: 0x78 }, f10: { vk: 0x79 }, f11: { vk: 0x7a }, f12: { vk: 0x7b },
  ';': { vk: 0xba }, ':': { vk: 0xba, shift: true }, '=': { vk: 0xbb }, '+': { vk: 0xbb, shift: true },
  ',': { vk: 0xbc }, '<': { vk: 0xbc, shift: true }, '-': { vk: 0xbd }, '_': { vk: 0xbd, shift: true },
  '.': { vk: 0xbe }, '>': { vk: 0xbe, shift: true }, '/': { vk: 0xbf }, '?': { vk: 0xbf, shift: true },
  '`': { vk: 0xc0 }, '~': { vk: 0xc0, shift: true }, '[': { vk: 0xdb }, '{': { vk: 0xdb, shift: true },
  '\\': { vk: 0xdc }, '|': { vk: 0xdc, shift: true }, ']': { vk: 0xdd }, '}': { vk: 0xdd, shift: true },
  "'": { vk: 0xde }, '"': { vk: 0xde, shift: true },
  '!': { vk: 0x31, shift: true }, '@': { vk: 0x32, shift: true }, '#': { vk: 0x33, shift: true }, '$': { vk: 0x34, shift: true },
  '%': { vk: 0x35, shift: true }, '^': { vk: 0x36, shift: true }, '&': { vk: 0x37, shift: true }, '*': { vk: 0x38, shift: true },
  '(': { vk: 0x39, shift: true }, ')': { vk: 0x30, shift: true },
};

export function winKey(key: string): { vk: number; shift?: boolean } | null {
  const named = WIN_KEYS[key];
  if (named) return named;
  if (/^[a-z]$/.test(key)) return { vk: key.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(key)) return { vk: key.charCodeAt(0) };
  return null;
}

/** Windows 修饰键的虚拟键码；在 Windows 上把 cmd 当 Ctrl（模型常用 cmd+c 表示复制） */
export function winMods(mods: KeyModifier[]): number[] {
  const out: number[] = [];
  for (const m of mods) {
    if (m === 'shift') out.push(0x10);
    else if (m === 'ctrl' || m === 'cmd') out.push(0x11);
    else if (m === 'alt') out.push(0x12);
    else if (m === 'win') out.push(0x5b);
  }
  return [...new Set(out)];
}
