import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from './app';

let clientDir: string;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  clientDir = await mkdtemp(join(tmpdir(), 'inkdrop-client-'));
  await writeFile(join(clientDir, 'index.html'), '<!doctype html><h1>inkdrop fixture</h1>');
  await writeFile(join(clientDir, 'app.js'), 'console.log("inkdrop");');
  app = createApp({ clientDir });
});

afterAll(async () => {
  await rm(clientDir, { recursive: true, force: true });
});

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
