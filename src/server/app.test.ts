import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_MARKDOWN_BYTES, MAX_TITLE_LENGTH } from '../shared/limits';
import { createApp } from './app';
import { createSqlitePageStore, openDatabase, type PageStore } from './pages';
import { createPublishRateLimit } from './rate-limit';

let clientDir: string;
let db: DatabaseSync;
let pages: PageStore;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  clientDir = await mkdtemp(join(tmpdir(), 'inkdrop-client-'));
  await writeFile(join(clientDir, 'index.html'), '<!doctype html><h1>inkdrop fixture</h1>');
  await writeFile(join(clientDir, 'app.js'), 'console.log("inkdrop");');
  db = openDatabase(':memory:');
  pages = createSqlitePageStore(db);
  app = createApp({ clientDir, pages });
});

afterAll(async () => {
  db.close();
  await rm(clientDir, { recursive: true, force: true });
});

function publish(body: unknown) {
  return app.request('/api/pages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('GET /api/health', () => {
  it('reports the service as healthy', async () => {
    const response = await app.request('/api/health');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', name: 'inkdrop' });
  });

  it('includes baseline security headers', async () => {
    const response = await app.request('/api/health');

    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(response.headers.get('content-security-policy')).toContain("object-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain(
      "script-src 'self' 'unsafe-inline'",
    );
    expect(response.headers.get('content-security-policy')).toContain(
      "style-src 'self' 'unsafe-inline'",
    );
    expect(response.headers.get('permissions-policy')).toContain('camera=()');
  });

  it('keeps security headers on HEAD responses', async () => {
    const response = await app.request('/api/health', { method: 'HEAD' });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });
});

describe('HTTP server', () => {
  it('keeps security headers on live HEAD responses', async () => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', resolve);
    });

    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { method: 'HEAD' });

      expect(response.status).toBe(200);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('anonymous page publishing', () => {
  it('publishes a page and returns its URL', async () => {
    const response = await publish({ title: '  Hello  ', markdown: '# Hi\n\nBody **text**' });

    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.slug).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(result.title).toBe('Hello');
    expect(result.url).toBe(`/p/${result.slug}`);
    expect(response.headers.get('location')).toBe(`/p/${result.slug}`);

    const fetched = await app.request(`/api/pages/${result.slug}`);
    expect(fetched.status).toBe(200);
    const page = await fetched.json();
    expect(page).toMatchObject({
      slug: result.slug,
      title: 'Hello',
      markdown: '# Hi\n\nBody **text**',
    });
    expect(Number.isNaN(Date.parse(page.createdAt))).toBe(false);
  });

  it('defaults a missing or blank title to Untitled', async () => {
    const missing = await (await publish({ markdown: 'No title here' })).json();
    const blank = await (await publish({ title: '   ', markdown: 'Still no title' })).json();

    expect(missing.title).toBe('Untitled');
    expect(blank.title).toBe('Untitled');
  });

  it.each([
    ['missing markdown', { title: 'Only title' }, 400, 'markdown is required'],
    ['non-string markdown', { markdown: 42 }, 400, 'markdown is required'],
    ['empty markdown', { markdown: '   \n  ' }, 400, 'markdown cannot be empty'],
    ['non-string title', { title: 7, markdown: 'Body' }, 400, 'title must be a string'],
    [
      'long title',
      { title: 'a'.repeat(MAX_TITLE_LENGTH + 1), markdown: 'Body' },
      400,
      `title must be at most ${MAX_TITLE_LENGTH} characters`,
    ],
    [
      'long markdown',
      { markdown: 'a'.repeat(MAX_MARKDOWN_BYTES + 1) },
      413,
      `markdown must be at most ${MAX_MARKDOWN_BYTES} bytes`,
    ],
  ])('rejects %s', async (_label, body, status, error) => {
    const response = await publish(body);

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it('rejects non-object JSON bodies', async () => {
    const response = await publish(['not', 'an', 'object']);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request body must be a JSON object' });
  });

  it('rejects malformed JSON', async () => {
    const response = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid JSON body' });
  });

  it('accepts a JSON content type with parameters', async () => {
    const response = await app.request('/api/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ markdown: 'Body' }),
    });

    expect(response.status).toBe(201);
  });

  it.each(['text/plain', 'application/jsonp', 'application/json-seq'])(
    'requires application/json (got %s)',
    async (contentType) => {
      const response = await app.request('/api/pages', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: JSON.stringify({ markdown: 'Body' }),
      });

      expect(response.status).toBe(415);
      expect(await response.json()).toEqual({ error: 'Content-Type must be application/json' });
    },
  );

  it('requires a JSON content type', async () => {
    const response = await app.request('/api/pages', {
      method: 'POST',
      body: 'markdown=hello',
    });

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: 'Content-Type must be application/json' });
  });

  it('counts title length in Unicode characters', async () => {
    const accepted = await publish({
      title: '😀'.repeat(MAX_TITLE_LENGTH),
      markdown: 'Body',
    });
    const rejected = await publish({
      title: '😀'.repeat(MAX_TITLE_LENGTH + 1),
      markdown: 'Body',
    });

    expect(accepted.status).toBe(201);
    expect(rejected.status).toBe(400);
  });

  it('accepts 100 KiB of Markdown after JSON escaping', async () => {
    const markdown = `x${'\n'.repeat(MAX_MARKDOWN_BYTES - 1)}`;
    const response = await publish({ markdown });

    expect(response.status).toBe(201);
    expect((await response.json()).title).toBe('Untitled');
  });

  it('enforces the overall request body limit', async () => {
    const response = await publish({ markdown: 'a'.repeat(MAX_MARKDOWN_BYTES * 7) });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Request body is too large' });
  });

  it('returns JSON 404 for unknown or invalid slugs', async () => {
    for (const slug of ['missingpage1', 'short', 'bad.slug.value']) {
      const response = await app.request(`/api/pages/${slug}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Page not found' });
    }
  });

  it('returns generic errors without leaking details', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failingApp = createApp({
      clientDir,
      pages: {
        create: async () => {
          throw new Error('secret database token');
        },
        findBySlug: async () => {
          throw new Error('secret database token');
        },
      },
    });

    try {
      const response = await failingApp.request('/api/pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: 'Body' }),
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });

      const publicResponse = await failingApp.request('/p/aaaaaaaaaaaa');
      expect(publicResponse.status).toBe(500);
      expect(publicResponse.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(await publicResponse.text()).toBe('Internal server error');
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('publish rate limiting', () => {
  it('limits requests per client and resets after the window', async () => {
    let now = 1_000;
    const limitedApp = createApp({
      clientDir,
      pages,
      publishRateLimit: createPublishRateLimit({
        limit: 2,
        windowMs: 60_000,
        now: () => now,
        clientKey: () => 'test-client',
      }),
    });
    const post = () =>
      limitedApp.request('/api/pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: 'Body' }),
      });

    expect((await post()).status).toBe(201);
    expect((await post()).status).toBe(201);

    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(await limited.json()).toEqual({ error: 'Too many pages published. Try again shortly.' });

    now += 60_000;
    expect((await post()).status).toBe(201);
  });

  it('keys the default limiter by socket address instead of spoofable headers', async () => {
    const limitedApp = createApp({
      clientDir,
      pages,
      publishRateLimit: createPublishRateLimit({
        limit: 1,
        clientKey: undefined,
      }),
    });
    const post = (forwardedFor: string) =>
      limitedApp.request('/api/pages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': forwardedFor,
          'CF-Connecting-IP': forwardedFor,
        },
        body: JSON.stringify({ markdown: 'Body' }),
      });

    expect((await post('203.0.113.1')).status).toBe(201);
    expect((await post('203.0.113.2')).status).toBe(429);
  });
});

describe('public pages', () => {
  it('renders published Markdown as HTML with an escaped title', async () => {
    const created = await (
      await publish({
        title: 'My <Page>',
        markdown: '# Heading\n\nHello **world** and [a link](https://example.com).',
      })
    ).json();

    const response = await app.request(`/p/${created.slug}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    const html = await response.text();
    expect(html).toContain('<title>My &lt;Page&gt; — inkdrop</title>');
    expect(html).toContain('<h1>Heading</h1>');
    expect(html).toContain('<strong>world</strong>');
    expect(html).toContain('<a href="https://example.com">a link</a>');
  });

  it('escapes raw HTML and unsafe links in Markdown', async () => {
    const created = await (
      await publish({
        markdown: [
          '<script>alert(1)</script>',
          '[js](JAVASCRIPT:alert)',
          '[vb](vbscript:msgbox)',
          '[file](file:///etc/passwd)',
          '[data](data:text/html,hi)',
          '[quote](https://example.com/" onmouseover="alert(1))',
          '![alt "quoted" <tag>](https://example.com/a.png "a \\"title\\"")',
        ].join('\n\n'),
      })
    ).json();

    const html = await (await app.request(`/p/${created.slug}`)).text();

    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toMatch(/href="(?:javascript|vbscript|file|data:text\/html)/i);
    expect(html).not.toContain('<a href="https://example.com/" onmouseover');
    expect(html).toContain('alt="alt &quot;quoted&quot; &lt;tag&gt;"');
  });

  it('renders a 404 page for unknown or malformed public paths', async () => {
    for (const path of ['/p/missingpage1', '/p', '/p/', '/p/aaaaaaaaaaaa/extra']) {
      const response = await app.request(path);

      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(await response.text()).toContain('Page not found');
    }
  });
});

describe('API routing', () => {
  it('returns JSON for unknown API routes', async () => {
    const response = await app.request('/api/unknown');

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ error: 'Not found' });
  });

  it('does not serve the page shell for missing API routes', async () => {
    const response = await app.request('/api');

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
  });
});

describe('static client serving', () => {
  it('serves the page shell at the root', async () => {
    const response = await app.request('/');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('inkdrop fixture');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves static assets with their content type', async () => {
    const response = await app.request('/app.js');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('javascript');
    expect(await response.text()).toBe('console.log("inkdrop");');
  });

  it('returns the page shell for extensionless page paths', async () => {
    const response = await app.request('/some/future/page');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('inkdrop fixture');
  });

  it('returns 404 for missing files instead of the page shell', async () => {
    const response = await app.request('/missing.js');

    expect(response.status).toBe(404);
  });
});
