import type { MouseEvent } from 'react';

export type NextStepsProps = {
  items: string[];
  onSend: (text: string) => void;
  onFill: (text: string) => void;
  onDismiss: () => void;
};

/** 对话框上方的「下一步建议」条：点击直接发送，Shift+点击或点编辑按钮填入输入框。 */
export function NextSteps({ items, onSend, onFill, onDismiss }: NextStepsProps) {
  if (!items.length) return null;
  const handleClick = (item: string, e: MouseEvent<HTMLButtonElement>) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) onFill(item);
    else onSend(item);
  };
  return (
    <div className="next-steps" role="region" aria-label="下一步建议">
      <span className="next-steps-label" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6Z" />
        </svg>
        <span>下一步</span>
      </span>
      <div className="next-steps-list">
        {items.map((item, i) => (
          <span key={item} className="next-step-item" style={{ animationDelay: `${i * 45}ms` }}>
            <button
              type="button"
              className="next-step-chip"
              title="点击直接发送 · Shift+点击填入输入框"
              onClick={(e) => handleClick(item, e)}
            >
              <span className="next-step-text">{item}</span>
              <svg className="next-step-arrow" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4.5 11.5 11.5 4.5M6 4.5h5.5V10" />
              </svg>
            </button>
            <button
              type="button"
              className="next-step-fill"
              title="填入输入框再编辑"
              aria-label={`将「${item}」填入输入框`}
              onClick={() => onFill(item)}
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M10.5 2.75 13.25 5.5 5.5 13.25H2.75V10.5Z" />
              </svg>
            </button>
          </span>
        ))}
      </div>
      <button type="button" className="next-steps-dismiss" title="隐藏建议" aria-label="隐藏下一步建议" onClick={onDismiss}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
