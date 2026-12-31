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
import { createCredentialRateLimit, createPublishRateLimit } from './rate-limit';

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
  app = createApp({
    clientDir,
    pages,
    publishRateLimit: createPublishRateLimit({ limit: 1000 }),
    credentialRateLimit: createCredentialRateLimit({ limit: 1000 }),
  });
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

function postJson(target: ReturnType<typeof createApp>, path: string, body: unknown) {
  return target.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function publishPage(body: unknown = { markdown: 'Body' }) {
  const response = await publish(body);
  expect(response.status).toBe(201);
  return (await response.json()) as {
    slug: string;
    credentials: { editCode: string; modifyCode: string };
  };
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
  it('publishes a page and returns its URL and one-time credentials', async () => {
    const response = await publish({ title: '  Hello  ', markdown: '# Hi\n\nBody **text**' });

    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.json();
    expect(result.slug).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(result.title).toBe('Hello');
    expect(result.url).toBe(`/p/${result.slug}`);
    expect(result.credentials).toEqual({
      editCode: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/),
      modifyCode: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/),
    });
    expect(result.credentials.editCode).not.toBe(result.credentials.modifyCode);
    expect(response.headers.get('location')).toBe(`/p/${result.slug}`);

    const fetched = await app.request(`/api/pages/${result.slug}`);
    expect(fetched.status).toBe(200);
    const page = await fetched.json();
    expect(page).toEqual({
      slug: result.slug,
      title: 'Hello',
      markdown: '# Hi\n\nBody **text**',
      createdAt: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(page.createdAt))).toBe(false);
    expect(JSON.stringify(page)).not.toContain(result.credentials.editCode);
    expect(JSON.stringify(page)).not.toContain(result.credentials.modifyCode);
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
        getCredentialHashes: async () => ({
          editCodeHash: '',
          modifyCodeHash: '',
        }),
        updateCredentialHashes: async () => true,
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

describe('page credentials', () => {
  it('verifies edit and modify codes with their roles', async () => {
    const page = await publishPage();

    const editResponse = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.editCode,
    });
    const modifyResponse = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.modifyCode,
    });
    const wrongResponse = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: 'wrong-code',
    });

    expect(editResponse.status).toBe(200);
    expect(editResponse.headers.get('cache-control')).toBe('no-store');
    expect(await editResponse.json()).toEqual({ role: 'edit' });
    expect(modifyResponse.status).toBe(200);
    expect(modifyResponse.headers.get('cache-control')).toBe('no-store');
    expect(await modifyResponse.json()).toEqual({ role: 'modify' });
    expect(wrongResponse.status).toBe(401);
    expect(await wrongResponse.json()).toEqual({ error: 'Invalid credentials' });
  });

  it('rotates both credentials with the edit code and invalidates the old codes', async () => {
    const page = await publishPage();
    const response = await postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
      editCode: page.credentials.editCode,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { credentials } = await response.json();
    expect(credentials.editCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(credentials.modifyCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(credentials.editCode).not.toBe(page.credentials.editCode);
    expect(credentials.modifyCode).not.toBe(page.credentials.modifyCode);

    for (const oldCode of [page.credentials.editCode, page.credentials.modifyCode]) {
      const verify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
        code: oldCode,
      });
      expect(verify.status).toBe(401);
    }
    const newEdit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: credentials.editCode,
    });
    const newModify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: credentials.modifyCode,
    });
    expect(await newEdit.json()).toEqual({ role: 'edit' });
    expect(await newModify.json()).toEqual({ role: 'modify' });
  });

  it('rotates one credential while preserving the other', async () => {
    const page = await publishPage();

    const modifyResponse = await postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
      editCode: page.credentials.editCode,
      role: 'modify',
    });
    expect(modifyResponse.status).toBe(200);
    const { credentials: rotatedModify } = await modifyResponse.json();
    expect(rotatedModify.editCode).toBeUndefined();
    expect(rotatedModify.modifyCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(rotatedModify.modifyCode).not.toBe(page.credentials.modifyCode);

    const oldModify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.modifyCode,
    });
    expect(oldModify.status).toBe(401);
    const newModify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: rotatedModify.modifyCode,
    });
    expect(await newModify.json()).toEqual({ role: 'modify' });
    const unchangedEdit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.editCode,
    });
    expect(await unchangedEdit.json()).toEqual({ role: 'edit' });

    const editResponse = await postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
      editCode: page.credentials.editCode,
      role: 'edit',
    });
    expect(editResponse.status).toBe(200);
    const { credentials: rotatedEdit } = await editResponse.json();
    expect(rotatedEdit.modifyCode).toBeUndefined();
    expect(rotatedEdit.editCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(rotatedEdit.editCode).not.toBe(page.credentials.editCode);

    const oldEdit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.editCode,
    });
    expect(oldEdit.status).toBe(401);
    const newEdit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: rotatedEdit.editCode,
    });
    expect(await newEdit.json()).toEqual({ role: 'edit' });
    const stillModify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: rotatedModify.modifyCode,
    });
    expect(await stillModify.json()).toEqual({ role: 'modify' });
  });

  it('preserves concurrent rotations of separate roles', async () => {
    const page = await publishPage();
    const [editResponse, modifyResponse] = await Promise.all([
      postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
        editCode: page.credentials.editCode,
        role: 'edit',
      }),
      postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
        editCode: page.credentials.editCode,
        role: 'modify',
      }),
    ]);

    expect(editResponse.status).toBe(200);
    expect(modifyResponse.status).toBe(200);
    const { credentials: rotatedEdit } = await editResponse.json();
    const { credentials: rotatedModify } = await modifyResponse.json();
    expect(rotatedEdit.editCode).not.toBe(page.credentials.editCode);
    expect(rotatedModify.modifyCode).not.toBe(page.credentials.modifyCode);

    const edit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: rotatedEdit.editCode,
    });
    const modify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: rotatedModify.modifyCode,
    });
    expect(await edit.json()).toEqual({ role: 'edit' });
    expect(await modify.json()).toEqual({ role: 'modify' });
    for (const oldCode of [page.credentials.editCode, page.credentials.modifyCode]) {
      const verify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
        code: oldCode,
      });
      expect(verify.status).toBe(401);
    }
  });

  it('does not resurrect a revoked role during a concurrent rotation', async () => {
    const page = await publishPage();
    const [rotateResponse, revokeResponse] = await Promise.all([
      postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
        editCode: page.credentials.editCode,
        role: 'edit',
      }),
      postJson(app, `/api/pages/${page.slug}/credentials/revoke`, {
        editCode: page.credentials.editCode,
        role: 'modify',
      }),
    ]);

    expect(rotateResponse.status).toBe(200);
    expect(revokeResponse.status).toBe(200);
    const { credentials: rotatedEdit } = await rotateResponse.json();
    const newEdit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: rotatedEdit.editCode,
    });
    expect(await newEdit.json()).toEqual({ role: 'edit' });
    const revokedModify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.modifyCode,
    });
    expect(revokedModify.status).toBe(401);
    const oldEdit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.editCode,
    });
    expect(oldEdit.status).toBe(401);
  });

  it('returns 409 when concurrent updates conflict', async () => {
    const page = await publishPage();
    const rotate = () =>
      postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
        editCode: page.credentials.editCode,
      });
    const responses = await Promise.all([rotate(), rotate()]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);

    const winner = responses.find((response) => response.status === 200)!;
    const loser = responses.find((response) => response.status === 409)!;
    expect(await loser.json()).toEqual({ error: 'Credentials changed concurrently. Try again.' });
    const { credentials } = await winner.json();
    const edit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: credentials.editCode,
    });
    const modify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: credentials.modifyCode,
    });
    expect(await edit.json()).toEqual({ role: 'edit' });
    expect(await modify.json()).toEqual({ role: 'modify' });
  });

  it('claims pages without credentials once', async () => {
    const slug = 'legacyclaim1';
    db.prepare('INSERT INTO pages (slug, title, markdown, created_at) VALUES (?, ?, ?, ?)').run(
      slug,
      'Legacy',
      'Old body',
      '2026-01-01T00:00:00.000Z',
    );
    const claim = () => app.request(`/api/pages/${slug}/credentials/claim`, { method: 'POST' });

    const before = await postJson(app, `/api/pages/${slug}/credentials/verify`, {
      code: 'any-code',
    });
    expect(before.status).toBe(401);

    const responses = await Promise.all([claim(), claim()]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    const winner = responses.find((response) => response.status === 200)!;
    const loser = responses.find((response) => response.status === 409)!;
    expect(winner.headers.get('cache-control')).toBe('no-store');
    expect(await loser.json()).toEqual({ error: 'Credentials already exist' });
    const { credentials } = await winner.json();
    expect(credentials).toEqual({
      editCode: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/),
      modifyCode: expect.stringMatching(/^[A-Za-z0-9_-]{24}$/),
    });

    const edit = await postJson(app, `/api/pages/${slug}/credentials/verify`, {
      code: credentials.editCode,
    });
    const modify = await postJson(app, `/api/pages/${slug}/credentials/verify`, {
      code: credentials.modifyCode,
    });
    expect(await edit.json()).toEqual({ role: 'edit' });
    expect(await modify.json()).toEqual({ role: 'modify' });
    expect((await claim()).status).toBe(409);

    const unknown = await app.request('/api/pages/missingpage1/credentials/claim', {
      method: 'POST',
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Page not found' });
  });

  it('requires the edit code to manage credentials', async () => {
    const page = await publishPage();

    const rotate = await postJson(app, `/api/pages/${page.slug}/credentials/rotate`, {
      editCode: page.credentials.modifyCode,
    });
    const revoke = await postJson(app, `/api/pages/${page.slug}/credentials/revoke`, {
      editCode: page.credentials.modifyCode,
    });

    expect(rotate.status).toBe(401);
    expect(revoke.status).toBe(401);
    const edit = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.editCode,
    });
    const modify = await postJson(app, `/api/pages/${page.slug}/credentials/verify`, {
      code: page.credentials.modifyCode,
    });
    expect(await edit.json()).toEqual({ role: 'edit' });
    expect(await modify.json()).toEqual({ role: 'modify' });
  });

  it('revokes modify, edit, or both credentials', async () => {
    const modifyPage = await publishPage();
    const modifyResponse = await postJson(app, `/api/pages/${modifyPage.slug}/credentials/revoke`, {
      editCode: modifyPage.credentials.editCode,
      role: 'modify',
    });
    expect(modifyResponse.status).toBe(200);
    expect(await modifyResponse.json()).toEqual({ revoked: 'modify' });
    expect(
      (
        await postJson(app, `/api/pages/${modifyPage.slug}/credentials/verify`, {
          code: modifyPage.credentials.modifyCode,
        })
      ).status,
    ).toBe(401);
    expect(
      await (
        await postJson(app, `/api/pages/${modifyPage.slug}/credentials/verify`, {
          code: modifyPage.credentials.editCode,
        })
      ).json(),
    ).toEqual({ role: 'edit' });

    const editPage = await publishPage();
    await postJson(app, `/api/pages/${editPage.slug}/credentials/revoke`, {
      editCode: editPage.credentials.editCode,
      role: 'edit',
    });
    expect(
      (
        await postJson(app, `/api/pages/${editPage.slug}/credentials/verify`, {
          code: editPage.credentials.editCode,
        })
      ).status,
    ).toBe(401);
    expect(
      await (
        await postJson(app, `/api/pages/${editPage.slug}/credentials/verify`, {
          code: editPage.credentials.modifyCode,
        })
      ).json(),
    ).toEqual({ role: 'modify' });

    const editClaim = await app.request(`/api/pages/${editPage.slug}/credentials/claim`, {
      method: 'POST',
    });
    expect(editClaim.status).toBe(200);
    const { credentials: claimedEditPage } = await editClaim.json();
    const restoredEdit = await postJson(app, `/api/pages/${editPage.slug}/credentials/verify`, {
      code: claimedEditPage.editCode,
    });
    const replacedModify = await postJson(app, `/api/pages/${editPage.slug}/credentials/verify`, {
      code: claimedEditPage.modifyCode,
    });
    expect(await restoredEdit.json()).toEqual({ role: 'edit' });
    expect(await replacedModify.json()).toEqual({ role: 'modify' });
    const oldModifyAfterClaim = await postJson(
      app,
      `/api/pages/${editPage.slug}/credentials/verify`,
      {
        code: editPage.credentials.modifyCode,
      },
    );
    expect(oldModifyAfterClaim.status).toBe(401);

    const allPage = await publishPage();
    const allResponse = await postJson(app, `/api/pages/${allPage.slug}/credentials/revoke`, {
      editCode: allPage.credentials.editCode,
    });
    expect(await allResponse.json()).toEqual({ revoked: 'both' });
    expect(allResponse.headers.get('cache-control')).toBe('no-store');
    for (const code of [allPage.credentials.editCode, allPage.credentials.modifyCode]) {
      expect(
        (
          await postJson(app, `/api/pages/${allPage.slug}/credentials/verify`, {
            code,
          })
        ).status,
      ).toBe(401);
    }
    expect(
      (
        await postJson(app, `/api/pages/${allPage.slug}/credentials/rotate`, {
          editCode: allPage.credentials.editCode,
        })
      ).status,
    ).toBe(401);

    const claim = await app.request(`/api/pages/${allPage.slug}/credentials/claim`, {
      method: 'POST',
    });
    expect(claim.status).toBe(200);
    const { credentials: claimed } = await claim.json();
    const claimedEdit = await postJson(app, `/api/pages/${allPage.slug}/credentials/verify`, {
      code: claimed.editCode,
    });
    expect(await claimedEdit.json()).toEqual({ role: 'edit' });
  });

  it('validates credential request bodies and content types', async () => {
    const page = await publishPage();
    const verifyPath = `/api/pages/${page.slug}/credentials/verify`;
    const rotatePath = `/api/pages/${page.slug}/credentials/rotate`;
    const revokePath = `/api/pages/${page.slug}/credentials/revoke`;

    const noType = await app.request(verifyPath, { method: 'POST', body: '{}' });
    expect(noType.status).toBe(415);
    expect(await noType.json()).toEqual({ error: 'Content-Type must be application/json' });

    const malformed = await app.request(verifyPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: 'Invalid JSON body' });

    const notObject = await postJson(app, verifyPath, ['code']);
    expect(notObject.status).toBe(400);
    expect(await notObject.json()).toEqual({ error: 'Request body must be a JSON object' });

    const missingCode = await postJson(app, verifyPath, {});
    expect(missingCode.status).toBe(400);
    expect(await missingCode.json()).toEqual({ error: 'code is required' });

    const longCode = await postJson(app, verifyPath, { code: 'a'.repeat(257) });
    expect(longCode.status).toBe(400);
    expect(await longCode.json()).toEqual({ error: 'code is too long' });

    const oversized = await postJson(app, verifyPath, { code: 'a'.repeat(5000) });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: 'Request body is too large' });

    const unknown = await postJson(app, '/api/pages/missingpage1/credentials/verify', {
      code: 'wrong-code',
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Page not found' });

    const missingEdit = await postJson(app, rotatePath, {});
    expect(missingEdit.status).toBe(400);
    expect(await missingEdit.json()).toEqual({ error: 'editCode is required' });

    const badRole = await postJson(app, revokePath, {
      editCode: page.credentials.editCode,
      role: 'owner',
    });
    expect(badRole.status).toBe(400);
    expect(await badRole.json()).toEqual({ error: 'role must be edit, modify, or both' });

    const unknownRotate = await postJson(app, '/api/pages/missingpage1/credentials/rotate', {
      editCode: page.credentials.editCode,
    });
    expect(unknownRotate.status).toBe(404);
    expect(await unknownRotate.json()).toEqual({ error: 'Page not found' });

    const wrongEdit = await postJson(app, rotatePath, { editCode: 'wrong-code' });
    expect(wrongEdit.status).toBe(401);
    expect(await wrongEdit.json()).toEqual({ error: 'Invalid credentials' });
  });
});

describe('credential rate limiting', () => {
  it('limits credential guesses and resets after the window', async () => {
    let now = 1_000;
    const limitedApp = createApp({
      clientDir,
      pages,
      publishRateLimit: createPublishRateLimit({ limit: 1000 }),
      credentialRateLimit: createCredentialRateLimit({
        limit: 2,
        windowMs: 60_000,
        now: () => now,
        clientKey: () => 'credential-client',
      }),
    });
    const publishResponse = await postJson(limitedApp, '/api/pages', { markdown: 'Body' });
    const page = await publishResponse.json();
    const verify = (code: string) =>
      postJson(limitedApp, `/api/pages/${page.slug}/credentials/verify`, { code });

    expect((await verify('wrong-1')).status).toBe(401);
    expect((await verify('wrong-2')).status).toBe(401);

    const limited = await verify('wrong-3');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(await limited.json()).toEqual({
      error: 'Too many credential attempts. Try again shortly.',
    });

    now += 60_000;
    expect((await verify(page.credentials.modifyCode)).status).toBe(200);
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
