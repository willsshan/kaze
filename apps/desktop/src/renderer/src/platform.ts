// 平台差异：macOS 用 ⌘，Windows 用 Ctrl。快捷键判断和界面上的按键提示都从这里取。
export const isMac = window.kaze.platform === 'darwin';

/** 这次按键有没有按住「主修饰键」（macOS 的 ⌘、Windows 的 Ctrl） */
export const modDown = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);

/** 按键提示：mod('K') → macOS「⌘K」、Windows「Ctrl+K」；shift 为 true 时加上 Shift */
export function mod(key: string, shift = false): string {
  return isMac ? `${shift ? '⇧' : ''}⌘${key}` : `Ctrl+${shift ? 'Shift+' : ''}${key}`;
}

/** 回车键的写法 */
export const ENTER = isMac ? '↩' : 'Enter';
