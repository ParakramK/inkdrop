import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';

type AppOptions = {
  clientDir: string;
};

export function createApp({ clientDir }: AppOptions) {
  const app = new Hono();

  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'https:', 'data:'],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        // Astro inlines the page stylesheet into the built HTML.
        styleSrc: ["'self'", "'unsafe-inline'"],
      },
      permissionsPolicy: {
        camera: [],
        geolocation: [],
        microphone: [],
        payment: [],
        usb: [],
      },
    }),
  );

  app.get('/api/health', (c) => c.json({ status: 'ok', name: 'inkdrop' }));
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  if (existsSync(clientDir)) {
    app.use('*', serveStatic({ root: clientDir }));
    const serveIndex = serveStatic({ root: clientDir, path: 'index.html' });
    // Missing files 404; extensionless paths fall back to the page shell.
    app.get('*', (c, next) => (extname(c.req.path) ? next() : serveIndex(c, next)));
  }

  return app;
}
