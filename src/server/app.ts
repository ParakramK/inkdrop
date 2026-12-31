import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { MAX_MARKDOWN_BYTES, MAX_TITLE_LENGTH } from '../shared/limits';
import {
  generateCredentialCode,
  hashCredential,
  verifyCredential,
  type CredentialRole,
} from './credentials';
import { renderNotFoundPage, renderPublicPage } from './markdown';
import type { CredentialHashes, PageCredentials, PageStore } from './pages';
import { createCredentialRateLimit, createPublishRateLimit } from './rate-limit';

type AppOptions = {
  clientDir: string;
  pages: PageStore;
  publishRateLimit?: MiddlewareHandler;
  credentialRateLimit?: MiddlewareHandler;
};

type PublishInput = {
  title: string;
  markdown: string;
};

type PublishParseResult =
  { ok: true; value: PublishInput } | { ok: false; status: 400 | 413; error: string };

type CredentialRoleInput = CredentialRole | 'both';

type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

type JsonBodyResult = { ok: true; body: unknown } | { ok: false; status: 400 | 415; error: string };

const DEFAULT_TITLE = 'Untitled';
// A JSON string can expand to 6 bytes per input byte (worst-case \uXXXX escaping).
const MAX_JSON_BODY_BYTES = MAX_MARKDOWN_BYTES * 6 + 16 * 1024;
const MAX_CREDENTIAL_BODY_BYTES = 4 * 1024;
const MAX_CREDENTIAL_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonBody(c: Context): Promise<JsonBodyResult> {
  const mediaType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return { ok: false, status: 415, error: 'Content-Type must be application/json' };
  }
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON body' };
  }
}

function parsePublishInput(body: unknown): PublishParseResult {
  if (!isRecord(body)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }

  const { title: rawTitle, markdown } = body;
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

function parseCredentialCode(value: unknown, field: string): ValidationResult<string> {
  if (typeof value !== 'string') {
    return { ok: false, error: `${field} is required` };
  }
  const code = value.trim();
  if (code.length === 0) {
    return { ok: false, error: `${field} is required` };
  }
  if (code.length > MAX_CREDENTIAL_LENGTH) {
    return { ok: false, error: `${field} is too long` };
  }
  return { ok: true, value: code };
}

function parseVerifyInput(body: unknown): ValidationResult<{ code: string }> {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const code = parseCredentialCode(body.code, 'code');
  if (!code.ok) {
    return code;
  }
  return { ok: true, value: { code: code.value } };
}

function parseEditCredentialInput(
  body: unknown,
): ValidationResult<{ editCode: string; role: CredentialRoleInput }> {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const editCode = parseCredentialCode(body.editCode, 'editCode');
  if (!editCode.ok) {
    return editCode;
  }
  const role = body.role ?? 'both';
  if (role !== 'edit' && role !== 'modify' && role !== 'both') {
    return { ok: false, error: 'role must be edit, modify, or both' };
  }
  return { ok: true, value: { editCode: editCode.value, role } };
}

function credentialRoles(role: CredentialRoleInput): { edit: boolean; modify: boolean } {
  return {
    edit: role === 'edit' || role === 'both',
    modify: role === 'modify' || role === 'both',
  };
}

export function createApp({
  clientDir,
  pages,
  publishRateLimit = createPublishRateLimit(),
  credentialRateLimit = createCredentialRateLimit(),
}: AppOptions) {
  const app = new Hono();
  const credentialBodyLimit = bodyLimit({
    maxSize: MAX_CREDENTIAL_BODY_BYTES,
    onError: (c) => c.json({ error: 'Request body is too large' }, 413),
  });

  async function requireEditCredential(
    slug: string,
    editCode: string,
  ): Promise<
    { ok: true; hashes: CredentialHashes } | { ok: false; status: 401 | 404; error: string }
  > {
    const hashes = await pages.getCredentialHashes(slug);
    if (!hashes) {
      return { ok: false, status: 404, error: 'Page not found' };
    }
    if (!hashes.editCodeHash || !(await verifyCredential(editCode, hashes.editCodeHash))) {
      return { ok: false, status: 401, error: 'Invalid credentials' };
    }
    return { ok: true, hashes };
  }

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
      const json = await readJsonBody(c);
      if (!json.ok) {
        return c.json({ error: json.error }, json.status);
      }

      const parsed = parsePublishInput(json.body);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, parsed.status);
      }

      const page = await pages.create(parsed.value);
      c.header('Location', `/p/${page.slug}`);
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          slug: page.slug,
          title: page.title,
          url: `/p/${page.slug}`,
          credentials: page.credentials,
        },
        201,
      );
    },
  );

  app.get('/api/pages/:slug', async (c) => {
    const page = await pages.findBySlug(c.req.param('slug'));
    if (!page) {
      return c.json({ error: 'Page not found' }, 404);
    }
    return c.json(page);
  });

  app.post(
    '/api/pages/:slug/credentials/verify',
    credentialRateLimit,
    credentialBodyLimit,
    async (c) => {
      const json = await readJsonBody(c);
      if (!json.ok) {
        return c.json({ error: json.error }, json.status);
      }
      const parsed = parseVerifyInput(json.body);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, 400);
      }

      const hashes = await pages.getCredentialHashes(c.req.param('slug'));
      if (!hashes) {
        return c.json({ error: 'Page not found' }, 404);
      }

      let role: CredentialRole | undefined;
      if (hashes.editCodeHash && (await verifyCredential(parsed.value.code, hashes.editCodeHash))) {
        role = 'edit';
      } else if (
        hashes.modifyCodeHash &&
        (await verifyCredential(parsed.value.code, hashes.modifyCodeHash))
      ) {
        role = 'modify';
      }
      if (!role) {
        return c.json({ error: 'Invalid credentials' }, 401);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ role });
    },
  );

  app.post(
    '/api/pages/:slug/credentials/claim',
    credentialRateLimit,
    credentialBodyLimit,
    async (c) => {
      const slug = c.req.param('slug');
      const hashes = await pages.getCredentialHashes(slug);
      if (!hashes) {
        return c.json({ error: 'Page not found' }, 404);
      }
      if (hashes.editCodeHash !== '') {
        return c.json({ error: 'Credentials already exist' }, 409);
      }

      const credentials = {
        editCode: generateCredentialCode(),
        modifyCode: generateCredentialCode(),
      };
      const [editCodeHash, modifyCodeHash] = await Promise.all([
        hashCredential(credentials.editCode),
        hashCredential(credentials.modifyCode),
      ]);
      const updated = await pages.updateCredentialHashes(
        slug,
        { editCodeHash: '' },
        { editCodeHash, modifyCodeHash },
      );
      if (!updated) {
        const current = await pages.getCredentialHashes(slug);
        if (!current) {
          return c.json({ error: 'Page not found' }, 404);
        }
        return c.json({ error: 'Credentials already exist' }, 409);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ credentials });
    },
  );

  app.post(
    '/api/pages/:slug/credentials/rotate',
    credentialRateLimit,
    credentialBodyLimit,
    async (c) => {
      const json = await readJsonBody(c);
      if (!json.ok) {
        return c.json({ error: json.error }, json.status);
      }
      const parsed = parseEditCredentialInput(json.body);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, 400);
      }

      const slug = c.req.param('slug');
      const authenticated = await requireEditCredential(slug, parsed.value.editCode);
      if (!authenticated.ok) {
        return c.json({ error: authenticated.error }, authenticated.status);
      }

      const roles = credentialRoles(parsed.value.role);
      const editCode = roles.edit ? generateCredentialCode() : undefined;
      const modifyCode = roles.modify ? generateCredentialCode() : undefined;
      const [editCodeHash, modifyCodeHash] = await Promise.all([
        editCode ? hashCredential(editCode) : Promise.resolve(undefined),
        modifyCode ? hashCredential(modifyCode) : Promise.resolve(undefined),
      ]);
      const newCredentials: Partial<PageCredentials> = {};
      const expected: Partial<CredentialHashes> = {};
      const next: Partial<CredentialHashes> = {};
      if (editCode && editCodeHash) {
        newCredentials.editCode = editCode;
        expected.editCodeHash = authenticated.hashes.editCodeHash;
        next.editCodeHash = editCodeHash;
      }
      if (modifyCode && modifyCodeHash) {
        newCredentials.modifyCode = modifyCode;
        expected.modifyCodeHash = authenticated.hashes.modifyCodeHash;
        next.modifyCodeHash = modifyCodeHash;
      }

      const updated = await pages.updateCredentialHashes(slug, expected, next);
      if (!updated) {
        const current = await pages.getCredentialHashes(slug);
        if (!current) {
          return c.json({ error: 'Page not found' }, 404);
        }
        return c.json({ error: 'Credentials changed concurrently. Try again.' }, 409);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ credentials: newCredentials });
    },
  );

  app.post(
    '/api/pages/:slug/credentials/revoke',
    credentialRateLimit,
    credentialBodyLimit,
    async (c) => {
      const json = await readJsonBody(c);
      if (!json.ok) {
        return c.json({ error: json.error }, json.status);
      }
      const parsed = parseEditCredentialInput(json.body);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, 400);
      }

      const slug = c.req.param('slug');
      const authenticated = await requireEditCredential(slug, parsed.value.editCode);
      if (!authenticated.ok) {
        return c.json({ error: authenticated.error }, authenticated.status);
      }

      const roles = credentialRoles(parsed.value.role);
      const expected: Partial<CredentialHashes> = {};
      const next: Partial<CredentialHashes> = {};
      if (roles.edit) {
        expected.editCodeHash = authenticated.hashes.editCodeHash;
        next.editCodeHash = '';
      }
      if (roles.modify) {
        expected.modifyCodeHash = authenticated.hashes.modifyCodeHash;
        next.modifyCodeHash = '';
      }
      const updated = await pages.updateCredentialHashes(slug, expected, next);
      if (!updated) {
        const current = await pages.getCredentialHashes(slug);
        if (!current) {
          return c.json({ error: 'Page not found' }, 404);
        }
        return c.json({ error: 'Credentials changed concurrently. Try again.' }, 409);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ revoked: parsed.value.role });
    },
  );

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
