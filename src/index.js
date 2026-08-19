import process from 'node:process';
import { loadConfig, loadDotEnv } from './config.js';
import { createServer } from './server.js';
import { createPool, createStore } from './store.js';

loadDotEnv();

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`[startup] ${error.message}`);
  process.exit(1);
}

const pool = createPool(config);
const store = createStore(pool);

// Refuse to start without a working purchase log — running without it would
// silently drop the durability guarantee the whole design rests on.
try {
  await store.migrate();
  console.log('[startup] purchase log ready');
} catch (error) {
  console.error(`[startup] could not reach the database: ${error.message}`);
  console.error('[startup] check DATABASE_URL (and DATABASE_SSL for managed Postgres)');
  process.exit(1);
}

const server = createServer(config, { store });

server.listen(config.port, () => {
  console.log(`[startup] listening on http://localhost:${config.port}${config.path}`);
  console.log(`[startup] customer details: ${config.showCustomer ? 'shown' : 'hidden'}`);
  console.log(`[startup] batching backlogs deeper than ${config.batchThreshold}`);
  if (config.shopDomain) console.log(`[startup] locked to shop: ${config.shopDomain}`);
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received`);
    server.close();
    // Drain whatever is queued so a deploy does not swallow pending
    // notifications. The rows are already safe in Postgres either way.
    await server.queue.idle();
    await store.close().catch(() => {});
    console.log('[shutdown] done');
    process.exit(0);
  });
}
