import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { createPageStoreFromEnv } from './pages';

const rawPort = process.env.PORT?.trim() || '3000';
const port = Number(rawPort);
const hostname = process.env.HOST?.trim() || '127.0.0.1';

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}

const clientDir = fileURLToPath(new URL('../../dist/client', import.meta.url));
const app = createApp({ clientDir, pages: createPageStoreFromEnv() });

serve({ fetch: app.fetch, port, hostname }, (info) => {
  const address = info.address.includes(':') ? `[${info.address}]` : info.address;
  console.log(`inkdrop server listening on http://${address}:${info.port}`);
});
