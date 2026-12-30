import type { BrowserWindow } from 'electron';

// 通知可能出现在锁屏上。只用固定文案，不传对话正文、命令或错误详情。
const messages = {
  done: '有一条新回复，点击查看对话。',
  error: '本轮对话出错了，点击查看详情。',
  approval: '有一项操作需要你批准。',
  question: '有个问题等你回复。',
  relay: '群聊已暂停，等你决定是否继续接力。',
};
export type ChatNotice = keyof typeof messages;

type Source = Pick<BrowserWindow, 'isVisible' | 'isMinimized' | 'isFocused'>;

export function chatNotification(source: Source, quick: boolean, viewing: boolean, sessionId: string, kind: ChatNotice) {
  if (typeof sessionId !== 'string' || !/^[a-z0-9-]{1,64}$/i.test(sessionId) ||
      typeof kind !== 'string' || !Object.hasOwn(messages, kind)) return null;
  if ((quick || viewing) && source.isVisible() && !source.isMinimized() && source.isFocused()) return null;
  // 快速唤起的请求只在小窗和看板里有操作卡片，主窗口的对话没有订阅小窗的事件流。
  const board = quick && (kind === 'approval' || kind === 'question');
  return { title: 'Kaze', body: messages[kind], sessionId, view: board ? 'board' : 'chat' };
}
