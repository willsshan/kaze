import { contextBridge, ipcRenderer } from 'electron';

export type CoreConnection = { port: number; token: string };

const api = {
  core: (): Promise<CoreConnection> => ipcRenderer.invoke('core:connection'),
  hasApiKey: (provider: string): Promise<boolean> => ipcRenderer.invoke('secrets:has', provider),
  setApiKey: (provider: string, key: string): Promise<CoreConnection> => ipcRenderer.invoke('secrets:set', provider, key),
  pickFolder: (title: string): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder', title),
  openNote: (path: string): Promise<string> => ipcRenderer.invoke('shell:openNote', path),
  openFolder: (path: string): Promise<string> => ipcRenderer.invoke('shell:openFolder', path),
  loginItem: (on?: boolean): Promise<boolean> => ipcRenderer.invoke('app:loginItem', on),
  testNotify: (): Promise<void> => ipcRenderer.invoke('app:testNotify'),
  /** 系统平台（快捷键显示 ⌘ 还是 Ctrl）、实际生效的快速唤起快捷键 */
  platform: process.platform,
  appInfo: (): Promise<{ platform: string; quickKey: string | null }> => ipcRenderer.invoke('app:info'),
  onOpenView: (cb: (view: string) => void) => {
    const h = (_e: unknown, view: string) => cb(view);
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
