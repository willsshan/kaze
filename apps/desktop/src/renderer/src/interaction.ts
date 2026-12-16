import { useEffect, useRef, type RefObject } from 'react';

/** 菜单打开后聚焦当前项；方向键浏览、Esc 返回入口、Tab 离开时关闭。 */
export function usePopover(open: boolean, root: RefObject<HTMLElement | null>, panelSelector: string, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const container = root.current;
    const panel = container?.querySelector<HTMLElement>(panelSelector);
    const trigger = container?.querySelector<HTMLButtonElement>('button');
    if (!container || !panel) return;
    const items = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
      .filter((item) => item.getClientRects().length > 0);
    const frame = requestAnimationFrame(() => {
      const selected = panel.querySelector<HTMLButtonElement>('button.on:not(:disabled)');
      (selected ?? items()[0])?.focus({ preventScroll: true });
    });
    const outside = (event: MouseEvent | FocusEvent) => {
      if (!container.contains(event.target as Node)) close.current();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || !container.contains(event.target as Node)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        trigger?.focus({ preventScroll: true });
        close.current();
        return;
      }
      if (!(event.target instanceof HTMLButtonElement)) return;
      const buttons = items();
      if (!buttons.length) return;
      const index = buttons.indexOf(event.target);
      let next: number;
      switch (event.key) {
        case 'ArrowDown': next = (index + 1) % buttons.length; break;
        case 'ArrowUp': next = (index + buttons.length - 1) % buttons.length; break;
        case 'Home': next = 0; break;
        case 'End': next = buttons.length - 1; break;
        default: return;
      }
      event.preventDefault();
      buttons[next].focus();
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', keydown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', keydown, true);
      if (trigger?.isConnected && (panel.contains(document.activeElement) || document.activeElement === document.body)) trigger.focus({ preventScroll: true });
    };
  }, [open, root, panelSelector]);
}

/** 表单弹窗保留键盘焦点；保存过程中不因 Esc 丢掉正在进行的操作。 */
export function useDialogFocus(root: RefObject<HTMLElement | null>, onClose: () => void, busy = false) {
  const previous = useRef(document.activeElement as HTMLElement | null);
  const state = useRef({ onClose, busy });
  state.current = { onClose, busy };
  useEffect(() => {
    const dialog = root.current;
    if (!dialog) return;
    const items = () => Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], summary, [tabindex="0"]'))
      .filter((item) => item.tabIndex >= 0 && item.getClientRects().length > 0);
    const frame = requestAnimationFrame(() => {
      if (!dialog.contains(document.activeElement)) (dialog.querySelector<HTMLElement>('input:not(:disabled)') ?? items()[0])?.focus({ preventScroll: true });
    });
    const keydown = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (dialogs[dialogs.length - 1] !== dialog || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!state.current.busy) state.current.onClose();
      } else if (event.key === 'Tab') {
        const focusable = items();
        const index = focusable.indexOf(document.activeElement as HTMLElement);
        if (index < 0 || event.shiftKey && index === 0 || !event.shiftKey && index === focusable.length - 1) {
          event.preventDefault();
          focusable[event.shiftKey ? focusable.length - 1 : 0]?.focus();
        }
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', keydown, true);
      if (previous.current?.isConnected && (dialog.contains(document.activeElement) || document.activeElement === document.body)) previous.current.focus({ preventScroll: true });
    };
  }, [root]);
}
