import { useRef, type RefObject } from 'react';

/** 文件管理器复制的文件有真实路径，有时还带文件名文本。表格复制的预览图没有路径，优先粘贴原文。 */
export function composerFiles(files: File[], pathOf: (file: File) => string, clipboardText?: string) {
  if (!files.length) return null;
  const images: File[] = [];
  const paths: string[] = [];
  let missing = false;
  const hasText = !!clipboardText?.trim();
  for (const file of files) {
    const image = file.type.startsWith('image/');
    const path = pathOf(file);
    if (hasText && !path) continue;
    if (image) images.push(file);
    else if (path && !/[\r\n]/.test(path)) paths.push(path);
    else missing = true;
  }
  return images.length || paths.length || missing ? { images, paths, missing } : null;
}

/** 输入区底部固定，向上拖动增加高度。清除手动高度后恢复 CSS 随内容伸缩。 */
export function ComposerResize({ inputRef }: { inputRef: RefObject<HTMLTextAreaElement | null> }) {
  const drag = useRef<{ id: number; y: number; height: number } | null>(null);
  const setHeight = (height: number) => inputRef.current?.style.setProperty('--input-height', `${Math.max(0, height)}px`);
  const reset = () => inputRef.current?.style.removeProperty('--input-height');
  return (
    <button
      type="button"
      className="composer-resize"
      aria-label="调整输入框高度"
      title="上下拖动或按 ↑ ↓ 调整高度，双击或按回车恢复自动高度"
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || !inputRef.current) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, y: e.clientY, height: inputRef.current.offsetHeight };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (!start || start.id !== e.pointerId) return;
        setHeight(start.height + start.y - e.clientY);
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onDoubleClick={reset}
      onClick={(e) => { if (e.detail === 0) reset(); }}
      onKeyDown={(e) => {
        const input = inputRef.current;
        if (!input || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        setHeight(input.offsetHeight + (e.key === 'ArrowUp' ? 25 : -25));
      }}
    />
  );
}
