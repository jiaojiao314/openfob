import { startDemoServer } from './server.js';

const port = Number(process.env.PORT ?? 4310);
const host = process.env.HOST ?? '127.0.0.1';

const handle = await startDemoServer({ host, port });
console.log(`[openfob/demo-app] Listening at ${handle.url}`);

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
