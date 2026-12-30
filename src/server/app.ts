import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { MAX_MARKDOWN_BYTES, MAX_TITLE_LENGTH } from '../shared/limits';
import { renderNotFoundPage, renderPublicPage } from './markdown';
import type { PageStore } from './pages';
import { createPublishRateLimit } from './rate-limit';

type AppOptions = {
  clientDir: string;
  pages: PageStore;
  publishRateLimit?: MiddlewareHandler;
};

type PublishInput = {
  title: string;
  markdown: string;
};

type PublishParseResult =
  { ok: true; value: PublishInput } | { ok: false; status: 400 | 413; error: string };

const DEFAULT_TITLE = 'Untitled';
// A JSON string can expand to 6 bytes per input byte (worst-case \uXXXX escaping).
const MAX_JSON_BODY_BYTES = MAX_MARKDOWN_BYTES * 6 + 16 * 1024;

function parsePublishInput(body: unknown): PublishParseResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }

  const { title: rawTitle, markdown } = body as Record<string, unknown>;
  if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== 'string') {
    return { ok: false, status: 400, error: 'title must be a string' };
  }

  const trimmedTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  const title = trimmedTitle || DEFAULT_TITLE;
  if ([...title].length > MAX_TITLE_LENGTH) {
    return {
      ok: false,
      status: 400,
      error: `title must be at most ${MAX_TITLE_LENGTH} characters`,
    };
  }

  if (typeof markdown !== 'string') {
    return { ok: false, status: 400, error: 'markdown is required' };
  }
  if (markdown.trim().length === 0) {
    return { ok: false, status: 400, error: 'markdown cannot be empty' };
  }
  if (Buffer.byteLength(markdown, 'utf8') > MAX_MARKDOWN_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `markdown must be at most ${MAX_MARKDOWN_BYTES} bytes`,
    };
  }

  return { ok: true, value: { title, markdown } };
}

export function createApp({
  clientDir,
  pages,
  publishRateLimit = createPublishRateLimit(),
}: AppOptions) {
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
        // Astro inlines the landing page's module script when it is small.
        scriptSrc: ["'self'", "'unsafe-inline'"],
        scriptSrcAttr: ["'none'"],
        // The landing page loads an external stylesheet; the public page template inlines its styles.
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

  app.post(
    '/api/pages',
    publishRateLimit,
    bodyLimit({
      maxSize: MAX_JSON_BODY_BYTES,
      onError: (c) => c.json({ error: 'Request body is too large' }, 413),
    }),
    async (c) => {
      const mediaType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (mediaType !== 'application/json') {
        return c.json({ error: 'Content-Type must be application/json' }, 415);
      }

      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }

      const parsed = parsePublishInput(body);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, parsed.status);
      }

      const page = await pages.create(parsed.value);
      c.header('Location', `/p/${page.slug}`);
      return c.json({ slug: page.slug, title: page.title, url: `/p/${page.slug}` }, 201);
    },
  );

  app.get('/api/pages/:slug', async (c) => {
    const page = await pages.findBySlug(c.req.param('slug'));
    if (!page) {
      return c.json({ error: 'Page not found' }, 404);
    }
    return c.json(page);
  });

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  app.get('/p/:slug', async (c) => {
    const page = await pages.findBySlug(c.req.param('slug'));
    if (!page) {
      return c.html(renderNotFoundPage(), 404);
    }
    return c.html(renderPublicPage(page));
  });
  app.get('/p', (c) => c.html(renderNotFoundPage(), 404));
  app.get('/p/*', (c) => c.html(renderNotFoundPage(), 404));

  if (existsSync(clientDir)) {
    app.use('*', serveStatic({ root: clientDir }));
    const serveIndex = serveStatic({ root: clientDir, path: 'index.html' });
    // Missing files 404; extensionless paths fall back to the page shell.
    app.get('*', (c, next) => (extname(c.req.path) ? next() : serveIndex(c, next)));
  }

  app.onError((error, c) => {
    console.error(`${c.req.method} ${c.req.path}`, error);
    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'Internal server error' }, 500);
    }
    return c.text('Internal server error', 500);
  });

  return app;
}
