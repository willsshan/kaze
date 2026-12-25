import { useState } from 'react';
import type { ApprovalEvent } from './api.ts';
import { Diff } from './pages.tsx';
import { BrowserApproval } from './rich.tsx';
import { ComputerApproval } from './computer.tsx';
import { ServerApproval } from './servers.tsx';
import { DbApproval } from './databases.tsx';
import { WorkspaceApproval } from './workspace.tsx';

// 对话和会话看板共用请求展示、差异预览、授权范围及红线确认。
export function SessionApproval({ req, who, folder, error, onAnswer }: {
  req: ApprovalEvent; who: string; folder: string | null; error: string | null;
  onAnswer: (approve: boolean, remember: boolean, confirm?: string) => void;
}) {
  switch (req.kind) {
    case 'server_command':
    case 'server_file': return <ServerApproval req={req} who={who} error={error} onAnswer={onAnswer} />;
    case 'db_sql': return <DbApproval req={req} who={who} error={error} onAnswer={onAnswer} />;
    case 'browser_action': return <BrowserApproval req={req} who={who} onAnswer={onAnswer} />;
    case 'computer_action': return <ComputerApproval req={req} who={who} onAnswer={onAnswer} />;
    case 'file_write':
    case 'command': return <WorkspaceApproval req={req} who={who} folder={folder} onAnswer={onAnswer} />;
    default: return <ApprovalDialog req={req} who={who} onAnswer={onAnswer} />;
  }
}

function ApprovalDialog({ req, who = 'Kaze', onAnswer }: { req: Extract<ApprovalEvent, { kind: 'edit_note' | 'mcp_tool' | 'fetch_url' }>; who?: string; onAnswer: (approve: boolean, remember: boolean) => void }) {
  const [remember, setRemember] = useState(false);
  if (req.kind === 'fetch_url') {
    let shown = req.url;
    try {
      shown = decodeURI(req.url);
    } catch {
      // 解不开就显示原样
    }
    return (
      <div className="overlay">
        <div className="dialog" role="dialog" aria-modal="true">
          <div className="dialog-head">
            <div className="dialog-icon tool">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10" r="7" /><path d="M3 10h14M10 3c2 2.2 2.8 4.5 2.8 7s-.8 4.8-2.8 7c-2-2.2-2.8-4.5-2.8-7S8 5.2 10 3Z" /></svg>
            </div>
            <div>
              <div className="dialog-title">{who} 想打开 {req.host} 上的一个网页</div>
              <div className="muted">{req.why}，地址里的内容会发给这个网站</div>
            </div>
          </div>
          <pre className="args">{shown}</pre>
          <p className="muted small">如果地址里有你的笔记、对话或其他私人内容，而你没有让 Kaze 这样做，可能是网页里藏了指令在骗它，请点「不要打开」。</p>
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内不再询问 {req.host}
          </label>
          <div className="dialog-foot">
            <span />
            <div className="dialog-actions">
              <button className="btn-outline" autoFocus onClick={() => onAnswer(false, false)}>不要打开</button>
              <button className="btn-primary" onClick={() => onAnswer(true, remember)}>打开</button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (req.kind === 'mcp_tool') {
    return (
      <div className="overlay">
        <div className="dialog" role="dialog" aria-modal="true">
          <div className="dialog-head">
            <div className="dialog-icon tool">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8 3.5a1.75 1.75 0 0 1 3.5 0V5H14a1 1 0 0 1 1 1v2.5h-1.25a1.75 1.75 0 0 0 0 3.5H15V15a1 1 0 0 1-1 1h-2.5v-1.25a1.75 1.75 0 0 0-3.5 0V16H5a1 1 0 0 1-1-1v-3h1.25a1.75 1.75 0 0 0 0-3.5H4V6a1 1 0 0 1 1-1h3Z" /></svg>
            </div>
            <div>
              <div className="dialog-title">{who} 想使用「{req.server}」的工具</div>
              <div className="muted"><code>{req.tool}</code>{req.description && `　${req.description.split('\n')[0].slice(0, 80)}`}</div>
            </div>
          </div>
          <div className="muted small">要传给它的内容：</div>
          <pre className="args">{req.args === '{}' ? '（没有参数）' : req.args}</pre>
          <label className="check">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            本次对话内不再询问这个工具
          </label>
          <div className="dialog-foot">
            <span className="muted small">可以在「技能与工具」里关掉询问</span>
            <div className="dialog-actions">
              <button className="btn-outline" onClick={() => onAnswer(false, false)}>不要用</button>
              <button className="btn-primary" autoFocus onClick={() => onAnswer(true, remember)}>允许</button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div className="dialog-icon">✎</div>
          <div>
            <div className="dialog-title">{req.isNew ? `${who} 想在你的笔记里新建一篇` : `${who} 想修改你的笔记`}</div>
            <div className="muted">{req.path}</div>
          </div>
        </div>
        <p>
          <strong>{req.summary}</strong>
          {req.reason && <span className="muted">　原因：{req.reason}</span>}
        </p>
        <Diff text={req.diff} />
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          本次对话内不再询问对这篇笔记的修改
        </label>
        <div className="dialog-foot">
          <span className="muted small">允许后也可以在「改动记录」里撤销</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={() => onAnswer(false, false)}>不要改</button>
            <button className="btn-primary" autoFocus onClick={() => onAnswer(true, remember)}>允许修改</button>
          </div>
        </div>
      </div>
    </div>
  );
}
