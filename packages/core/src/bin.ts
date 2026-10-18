// 单独运行 Core（开发用）：读项目根目录的 .env，启动后把端口和令牌打印出来。
import { config as loadEnv } from 'dotenv';
import { startCore } from './main.ts';

loadEnv({ path: new URL('../../../.env', import.meta.url).pathname, quiet: true });

const info = await startCore();
// Electron 用 utilityProcess 拉起时，通过 parentPort 把端口和令牌交给主进程
const parentPort = (process as unknown as { parentPort?: { postMessage(m: unknown): void } }).parentPort;
if (parentPort) parentPort.postMessage({ type: 'ready', ...info });
else console.log(`Kaze Core 已启动：http://127.0.0.1:${info.port}  数据目录：${info.dataDir}`);
