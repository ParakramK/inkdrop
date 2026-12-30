import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  createD1PageStore,
  createPageStoreFromEnv,
  createSqlitePageStore,
  openDatabase,
  type D1Config,
  type Page,
} from './pages';

const SLUG_A = 'aaaaaaaaaaaa';
const SLUG_B = 'bbbbbbbbbbbb';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sequence(...slugs: string[]): () => string {
  return () => {
    const slug = slugs.shift();
    if (!slug) throw new Error('Test ran out of slugs');
    return slug;
  };
}

describe('SQLite page store', () => {
  it('creates and finds pages by slug', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A));

    const created = await store.create({ title: 'Hello', markdown: '# Hi' });

    expect(created).toEqual({
      slug: SLUG_A,
      title: 'Hello',
      markdown: '# Hi',
      createdAt: created.createdAt,
    });
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
    expect(await store.findBySlug(SLUG_A)).toEqual(created);
    expect(await store.findBySlug('missingpage1')).toBeUndefined();
    expect(await store.findBySlug('bad slug')).toBeUndefined();
    db.close();
  });

  it('retries when a generated slug already exists', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A, SLUG_A, SLUG_B));

    const first = await store.create({ title: 'First', markdown: 'One' });
    const second = await store.create({ title: 'Second', markdown: 'Two' });

    expect(first.slug).toBe(SLUG_A);
    expect(second.slug).toBe(SLUG_B);
    expect((await store.findBySlug(SLUG_A))?.title).toBe('First');
    expect((await store.findBySlug(SLUG_B))?.title).toBe('Second');
    db.close();
  });

  it('gives up after repeated slug collisions', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A, SLUG_A, SLUG_A, SLUG_A, SLUG_A));
    const alwaysA = createSqlitePageStore(db, () => SLUG_A);

    await alwaysA.create({ title: 'First', markdown: 'One' });

    await expect(store.create({ title: 'Second', markdown: 'Two' })).rejects.toThrow(
      'Could not allocate a unique slug',
    );
    db.close();
  });

  it('rejects invalid generated slugs', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, () => 'bad slug');

    await expect(store.create({ title: 'Hello', markdown: 'Body' })).rejects.toThrow(
      'Slug generator returned an invalid slug',
    );
    db.close();
  });

  it('persists pages to a database file and creates parent directories', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkdrop-db-'));
    const databasePath = join(dir, 'nested', 'inkdrop.db');

    try {
      const db = openDatabase(databasePath);
      const store = createSqlitePageStore(db, sequence(SLUG_A));
      const created = await store.create({ title: 'Persisted', markdown: 'Still here' });
      db.close();

      const reopened = openDatabase(databasePath);
      const reopenedStore = createSqlitePageStore(reopened);
      expect(await reopenedStore.findBySlug(SLUG_A)).toEqual(created);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the D1 migration in sync with the local schema', async () => {
    const migration = await readFile(
      new URL('../../migrations/0001_create_pages.sql', import.meta.url),
      'utf8',
    );
    const migrated = new DatabaseSync(':memory:');
    migrated.exec(migration);
    const local = openDatabase(':memory:');

    const columns = (db: DatabaseSync) =>
      (
        db.prepare('PRAGMA table_info(pages)').all() as {
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }[]
      ).map(({ name, type, notnull, pk }) => ({ name, type, notnull, pk }));

    try {
      expect(columns(local)).toHaveLength(4);
      expect(columns(migrated)).toEqual(columns(local));
    } finally {
      migrated.close();
      local.close();
    }
  });
});

describe('D1 page store', () => {
  function config(fetchImpl: typeof fetch, generateSlug = sequence(SLUG_A)): D1Config {
    return {
      accountId: 'account-123',
      databaseId: 'database-456',
      apiToken: 'secret-token',
      fetchImpl,
      generateSlug,
    };
  }

  it('creates a page through the D1 query API and retries collisions', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      const changes = calls.length === 1 ? 0 : 1;
      return jsonResponse({
        success: true,
        errors: [],
        result: [{ success: true, results: [], meta: { changes } }],
      });
    });
    const store = createD1PageStore(config(fetchImpl, sequence(SLUG_A, SLUG_B)));

    const page = await store.create({ title: 'Hello', markdown: '# Hi' });

    expect(page.slug).toBe(SLUG_B);
    expect(page.title).toBe('Hello');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/account-123/d1/database/database-456/query',
    );
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-token');
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(calls[0]!.init?.body)) as { sql: string; params: string[] };
    expect(body.sql).toContain('INSERT INTO pages');
    expect(body.params.slice(0, 3)).toEqual([SLUG_A, 'Hello', '# Hi']);
    expect(Number.isNaN(Date.parse(body.params[3]!))).toBe(false);
  });

  it('finds a page through the D1 query API', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        errors: [],
        result: [
          {
            success: true,
            results: [
              {
                slug: SLUG_A,
                title: 'From D1',
                markdown: 'Body',
                createdAt: '2026-01-02T03:04:05.000Z',
              },
            ],
            meta: { changes: 0 },
          },
        ],
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    const page = await store.findBySlug(SLUG_A);

    expect(page).toEqual<Page>({
      slug: SLUG_A,
      title: 'From D1',
      markdown: 'Body',
      createdAt: '2026-01-02T03:04:05.000Z',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { sql: string; params: string[] };
    expect(body.sql).toContain('SELECT slug, title, markdown');
    expect(body.params).toEqual([SLUG_A]);
  });

  it('returns undefined without querying D1 for unknown or invalid slugs', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        errors: [],
        result: [{ success: true, results: [], meta: { changes: 0 } }],
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    expect(await store.findBySlug('missingpage1')).toBeUndefined();
    expect(await store.findBySlug('bad slug')).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('surfaces D1 API error messages', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      jsonResponse({
        success: false,
        errors: [{ code: 7003, message: 'D1 database not found' }],
        result: null,
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    await expect(store.findBySlug(SLUG_A)).rejects.toThrow('D1 database not found');
  });

  it('handles non-JSON D1 error responses', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => new Response('bad gateway', { status: 502 }));
    const store = createD1PageStore(config(fetchImpl));

    await expect(store.findBySlug(SLUG_A)).rejects.toThrow('D1 request failed with status 502');
  });

  it('surfaces per-result D1 failures', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        errors: [],
        result: [{ success: false, results: [], meta: { changes: 0 } }],
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    await expect(store.create({ title: 'Hello', markdown: '# Hi' })).rejects.toThrow(
      'D1 query failed',
    );
  });
});

describe('store selection from the environment', () => {
  it('fails when D1 configuration is only partially set', () => {
    expect(() => createPageStoreFromEnv({ D1_ACCOUNT_ID: 'account-123' })).toThrow(
      'D1_ACCOUNT_ID, D1_DATABASE_ID, and D1_API_TOKEN must be set together',
    );
  });

  it('uses D1 when all D1 variables are set', () => {
    const store = createPageStoreFromEnv({
      D1_ACCOUNT_ID: 'account-123',
      D1_DATABASE_ID: 'database-456',
      D1_API_TOKEN: 'secret-token',
    });

    expect(typeof store.create).toBe('function');
  });

  it('uses local SQLite with DATABASE_PATH when D1 is not configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkdrop-env-db-'));
    try {
      const store = createPageStoreFromEnv({ DATABASE_PATH: join(dir, 'local.db') });
      const created = await store.create({ title: 'Local', markdown: 'Body' });

      expect(await store.findBySlug(created.slug)).toEqual(created);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
