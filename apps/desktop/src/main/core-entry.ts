// 在 Electron 的 utilityProcess 里运行 Kaze Core，启动后把端口和令牌交给主进程。
import { startCore } from '@kaze/core';

// 提醒和定时任务的通知由主进程来弹
const info = await startCore({ notify: (n) => process.parentPort.postMessage({ type: 'notify', ...n }) });
process.parentPort.postMessage({ type: 'ready', port: info.port, token: info.token });
