import process from 'node:process';
import { loadConfig, loadDotEnv } from './config.js';
import { createServer } from './server.js';

loadDotEnv();

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`[startup] ${error.message}`);
  process.exit(1);
}

const server = createServer(config);

server.listen(config.port, () => {
  console.log(`[startup] listening on http://localhost:${config.port}${config.path}`);
  console.log(`[startup] customer details: ${config.showCustomer ? 'shown' : 'hidden'}`);
  if (config.shopDomain) console.log(`[startup] locked to shop: ${config.shopDomain}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`[shutdown] ${signal} received, closing server`);
    server.close(() => process.exit(0));
  });
}
