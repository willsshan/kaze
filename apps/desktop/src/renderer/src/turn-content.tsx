import { Fragment, type ComponentProps, type ReactNode } from 'react';
import type { TurnPart } from '@kaze/core';
import { documentOutputs, type Turn } from './live.ts';
import { ActivityList } from './workspace.tsx';
import { DocumentScope } from './markdown.tsx';
import type { DocumentIndex } from './document-previews.ts';

type ToolPart = Extract<TurnPart, { kind: 'tool' }>;

const TOOL_STATUS: Record<ToolPart['status'], string> = {
  running: '进行中', done: '完成', failed: '失败', skipped: '已跳过', stopped: '已停止',
};

function ToolRow({ part, onOpenFile }: { part: ToolPart; onOpenFile?: (path: string) => void }) {
  const label = part.label.replace(/^读了 /, '读取 ');
  const path = part.status === 'done' ? part.path : undefined;
  return (
    <div className={`turn-tool ${part.status}`}>
      <span className="turn-tool-mark" aria-hidden="true" />
      {path && onOpenFile
        ? <button className="turn-tool-label turn-file-link" title={label} onClick={() => onOpenFile(path)}>{label}</button>
        : <span className="turn-tool-label" title={label}>{label}</span>}
      {part.detail && <span className="turn-tool-detail" title={part.detail}>{part.detail}</span>}
      <span className="turn-tool-status">{TOOL_STATUS[part.status]}</span>
    </div>
  );
}

export function AssistantContent({ turn, documents, pendingQuestion, renderText, ...activityProps }: Omit<ComponentProps<typeof ActivityList>, 'items'> & {
  turn: Turn;
  documents?: DocumentIndex;
  pendingQuestion?: boolean;
  renderText: (text: string) => ReactNode;
}) {
  const activities = turn.activity ?? [];
  const parts: TurnPart[] = turn.parts ?? [
    ...(turn.thinking ? [{ kind: 'thinking' as const, text: turn.thinking }] : []),
    ...(turn.tools ?? []).map((label, i): ToolPart => ({ kind: 'tool', id: `legacy-${i}`, name: '', label, status: 'done' })),
    ...(turn.text ? [{ kind: 'text' as const, text: turn.text }] : []),
  ];
  const previews = !turn.streaming && activityProps.onPreviewFile ? documentOutputs(activities, activityProps.changes) : [];
  const byId = new Map(activities.map((activity) => [activity.id, activity]));
  const inlineIds = new Set(parts.flatMap((part) => part.kind === 'tool' ? [part.id] : []));
  const unmatched = activities.filter((activity) => !inlineIds.has(activity.id));
  const lastTool = parts.findLastIndex((part) => part.kind === 'tool');
  const lastPart = parts.at(-1);
  const showWaiting = turn.streaming && lastPart?.kind !== 'text' && lastPart?.kind !== 'thinking'
    && !parts.some((part) => part.kind === 'tool' && part.status === 'running') && !turn.retrying
    && !turn.compacting && !turn.looking && !['checking', 'repairing'].includes(turn.verification?.state ?? '');

  return (
    <div className="turn-content">
      {parts.map((part, i) => {
        if (part.kind === 'tool') {
          const activity = byId.get(part.id);
          if (activity) return <ActivityList key={part.id} items={[activity]} {...activityProps} />;
          if (pendingQuestion && part.name === 'ask_user' && part.status === 'running') return null;
          if (part.name === 'todo_write' && part.status === 'done') return null;
          return <ToolRow key={part.id} part={part} onOpenFile={activityProps.onPreviewFile} />;
        }
        if (part.kind === 'thinking') {
          const live = !!turn.streaming && i === parts.length - 1 && !turn.verification;
          return (
            <details className="turn-thinking" key={i}>
              <summary>{live ? '思考中…' : '思考详情'}</summary>
              <div className="thinking-text">{part.text}</div>
            </details>
          );
        }
        return (
          <Fragment key={i}>
            {i === parts.length - 1 && !!unmatched.length && <ActivityList items={unmatched} {...activityProps} />}
            <div className={`answer find-scope${i < lastTool ? ' turn-progress' : ''}`}>
              <DocumentScope.Provider value={{ documents, onPreviewFile: activityProps.onPreviewFile, onPreviewOffice: activityProps.onPreviewOffice }}>
                {renderText(part.text)}
              </DocumentScope.Provider>
            </div>
          </Fragment>
        );
      })}
      {!!unmatched.length && lastPart?.kind !== 'text' && <ActivityList items={unmatched} {...activityProps} />}
      {previews.map(path => <button key={path} type="button" className="document-output" title={'预览 ' + path}
        onClick={() => activityProps.onPreviewFile?.(path)}>
        <strong>{path.split(/[\\/]/).at(-1)}</strong><span>预览全文 →</span>
      </button>)}
      {turn.verification && <div className={`turn-check ${turn.verification.state}`} role="status">{turn.verification.text}</div>}
      {showWaiting && <div className="turn-wait" role="status"><span className="cmd-spin" />处理中…</div>}
    </div>
  );
}
