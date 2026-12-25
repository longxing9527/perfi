import { loadConfig } from './config.ts';
import { createPerfiApp } from './app.ts';

const config = loadConfig();
const app = createPerfiApp(config);

app
  .listen()
  .then((server) => {
    console.log(`Perfi 已启动：http://${config.host}:${config.port}`);
    console.log(`数据目录：${config.dataDir}`);
    console.log(`前端目录：${config.webDir}`);
    const shutdown = () => {
      server.close(() => {
        void app.close().then(() => process.exit(0));
      });
      setTimeout(() => process.exit(0), 2000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })
  .catch((e) => {
    console.error('Perfi 启动失败：', e instanceof Error ? e.message : e);
    process.exit(1);
  });
