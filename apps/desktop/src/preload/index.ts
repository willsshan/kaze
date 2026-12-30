import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { UpdateState } from '../main/updater.ts';
import type { ChatNotice } from '../main/chat-notifications.ts';

export type CoreConnection = { port: number; token: string };
export type Theme = 'paper' | 'celadon' | 'indigo' | 'ink' | 'sora' | 'prism';
export type Motion = 'high' | 'mid' | 'low';
export type Ui = { theme: Theme; mode: 'system' | 'light' | 'dark'; motion: Motion; chatNotifications: boolean };

const api = {
  core: (): Promise<CoreConnection> => ipcRenderer.invoke('core:connection'),
  hasApiKey: (provider: string): Promise<boolean> => ipcRenderer.invoke('secrets:has', provider),
  setApiKey: (provider: string, key: string): Promise<CoreConnection> => ipcRenderer.invoke('secrets:set', provider, key),
  pickFolder: (title: string): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder', title),
  pickFiles: (defaultPath?: string): Promise<string[]> => ipcRenderer.invoke('dialog:pickFiles', defaultPath),
  /** 拖进输入框的文件在电脑上的位置（不是电脑上的文件时是空字符串） */
  pathOf: (file: File): string => webUtils.getPathForFile(file),
  /** 选服务器登录用的 SSH 私钥文件：只返回位置，不读内容 */
  pickKeyFile: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickKeyFile'),
  /** 「+」选的图片文件：读出内容（base64） */
  readImage: (path: string): Promise<{ data: string; mimeType: string } | null> => ipcRenderer.invoke('file:readImage', path),
  /** 角色卡：保存成文件（返回保存的位置，取消时为 null）、选一个文件读出内容 */
  saveCard: (fileName: string, text: string): Promise<string | null> => ipcRenderer.invoke('card:save', fileName, text),
  openCard: (): Promise<string | null> => ipcRenderer.invoke('card:open'),
  showFile: (path: string): Promise<void> => ipcRenderer.invoke('shell:showFile', path),
  openNote: (path: string): Promise<string> => ipcRenderer.invoke('shell:openNote', path),
  /** 打开 macOS 系统设置的隐私权限页：accessibility（辅助功能）/ screen（屏幕录制） */
  openPrivacy: (pane: 'accessibility' | 'screen'): Promise<void> => ipcRenderer.invoke('shell:openPrivacy', pane),
  openFolder: (path: string): Promise<string> => ipcRenderer.invoke('shell:openFolder', path),
  loginItem: (on?: boolean): Promise<boolean> => ipcRenderer.invoke('app:loginItem', on),
  testNotify: (): Promise<void> => ipcRenderer.invoke('app:testNotify'),
  notifyChat: (id: string, kind: ChatNotice, viewing: boolean): Promise<void> => ipcRenderer.invoke('app:notifyChat', id, kind, viewing),
  /** 系统平台（快捷键显示 ⌘ 还是 Ctrl）、实际生效的快速唤起快捷键 */
  platform: process.platform,
  appInfo: (): Promise<{ platform: string; quickKey: string | null; version: string }> => ipcRenderer.invoke('app:info'),
  /** 外观：主题、深浅色（跟随系统 / 浅色 / 深色）。initial 是页面打开时的设置，改了会推给所有窗口 */
  ui: {
    initial: ipcRenderer.sendSync('ui:get') as Ui | null,
    set: (patch: Partial<Ui>): Promise<Ui> => ipcRenderer.invoke('ui:set', patch),
    onChange: (cb: (u: Ui) => void) => {
      const h = (_e: unknown, u: Ui) => cb(u);
      ipcRenderer.on('ui:changed', h);
      return () => void ipcRenderer.off('ui:changed', h);
    },
  },
  // 检查更新
  update: {
    get: (): Promise<UpdateState | null> => ipcRenderer.invoke('update:get'),
    check: (): Promise<UpdateState | null> => ipcRenderer.invoke('update:check'),
    download: (): Promise<void> => ipcRenderer.invoke('update:download'),
    cancel: (): Promise<void> => ipcRenderer.invoke('update:cancel'),
    install: (): Promise<string | null> => ipcRenderer.invoke('update:install'),
    setAuto: (on: boolean): Promise<void> => ipcRenderer.invoke('update:auto', on),
    openPage: (): Promise<void> => ipcRenderer.invoke('update:page'),
    onChange: (cb: (s: UpdateState) => void) => {
      const h = (_e: unknown, s: UpdateState) => cb(s);
      ipcRenderer.on('update:changed', h);
      return () => void ipcRenderer.off('update:changed', h);
    },
    onOpen: (cb: () => void) => {
      const h = () => cb();
      ipcRenderer.on('open-update', h);
      return () => void ipcRenderer.off('open-update', h);
    },
  },
  onOpenView: (cb: (view: string, sessionId?: string) => void) => {
    const h = (_e: unknown, view: string, sessionId?: string) => cb(view, sessionId);
    ipcRenderer.on('open-view', h);
    return () => void ipcRenderer.off('open-view', h);
  },
  // 快速唤起小窗口
  hideQuick: (): Promise<void> => ipcRenderer.invoke('quick:hide'),
  resizeQuick: (height: number): Promise<void> => ipcRenderer.invoke('quick:resize', height),
  openInMain: (sessionId: string, text?: string): Promise<void> => ipcRenderer.invoke('quick:open', sessionId, text),
  onQuickShown: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on('quick:shown', h);
    return () => void ipcRenderer.off('quick:shown', h);
  },
  onOpenSession: (cb: (id: string, text?: string) => void) => {
    const h = (_e: unknown, id: string, text?: string) => cb(id, text);
    ipcRenderer.on('open-session', h);
    return () => void ipcRenderer.off('open-session', h);
  },
};

contextBridge.exposeInMainWorld('kaze', api);
export type KazeBridge = typeof api;
export type { UpdateState };
