import { startServer } from './server.js';

const port = (process as NodeJS.Process & {
  parentPort?: {
    on(event: 'message', listener: (message: { data: unknown }) => void): void;
    postMessage(data: unknown): void;
  };
}).parentPort;
const key = process.env.APP_DESKTOP_KEY;
if (!port || !key || process.env.APP_DESKTOP_MODE !== '1') {
  throw new Error('Desktop backend must run in an Electron utility process');
}

let stopping = false;
const running = startServer({ desktopKey: key });
port.on('message', async ({ data }) => {
  if (data !== 'shutdown' || stopping) return;
  stopping = true;
  try {
    await (await running).close();
    process.exit(0);
  } catch {
    process.exit(1);
  }
});
running.then(({ port: httpPort }) => {
  if (!stopping) port.postMessage({ port: httpPort });
}).catch((error: unknown) => {
  console.error(error);
  port.postMessage({ error: '后端启动失败，请检查本地数据目录和数据库配置。' });
  process.exitCode = 1;
});
