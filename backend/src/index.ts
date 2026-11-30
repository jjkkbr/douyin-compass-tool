import { startServer } from './server.js';

startServer().then(({ port }) => {
  console.log(`抖音电商罗盘选品系统后端已启动: http://127.0.0.1:${port}`);
}).catch((err) => {
  console.error('系统启动失败:', err);
  process.exit(1);
});
