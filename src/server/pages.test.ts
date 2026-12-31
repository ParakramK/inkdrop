import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  createD1PageStore,
  createPageStoreFromEnv,
  createSqlitePageStore,
  openDatabase,
  type CredentialHashes,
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
  it('creates pages with credentials and finds public pages by slug', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A));

    const created = await store.create({ title: 'Hello', markdown: '# Hi' });

    expect(created).toMatchObject({
      slug: SLUG_A,
      title: 'Hello',
      markdown: '# Hi',
      version: 1,
    });
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
    expect(created.updatedAt).toBe(created.createdAt);
    expect(created.credentials.editCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(created.credentials.modifyCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(created.credentials.editCode).not.toBe(created.credentials.modifyCode);

    const page: Page = {
      slug: created.slug,
      title: created.title,
      markdown: created.markdown,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
      version: created.version,
    };
    expect(await store.findBySlug(SLUG_A)).toEqual(page);
    expect(await store.findBySlug('missingpage1')).toBeUndefined();
    expect(await store.findBySlug('bad slug')).toBeUndefined();

    const row = db
      .prepare(
        'SELECT edit_code_hash AS editCodeHash, modify_code_hash AS modifyCodeHash FROM pages WHERE slug = ?',
      )
      .get(SLUG_A) as CredentialHashes;
    expect(row).toEqual(await store.getCredentialHashes(SLUG_A));
    expect(row.editCodeHash).toMatch(/^scrypt\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(row.modifyCodeHash).toMatch(/^scrypt\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(row.editCodeHash).not.toContain(created.credentials.editCode);
    expect(row.modifyCodeHash).not.toContain(created.credentials.modifyCode);
    expect(await store.getCredentialHashes('missingpage1')).toBeUndefined();
    expect(await store.getCredentialHashes('bad slug')).toBeUndefined();
    db.close();
  });

  it('conditionally updates targeted credential hashes', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A));

    await store.create({ title: 'Hello', markdown: 'Body' });
    const original = (await store.getCredentialHashes(SLUG_A))!;

    expect(
      await store.updateCredentialHashes(
        SLUG_A,
        { editCodeHash: original.editCodeHash },
        { editCodeHash: 'new-edit-hash' },
      ),
    ).toBe(true);
    expect(await store.getCredentialHashes(SLUG_A)).toEqual({
      editCodeHash: 'new-edit-hash',
      modifyCodeHash: original.modifyCodeHash,
    });
    expect(
      await store.updateCredentialHashes(
        SLUG_A,
        { editCodeHash: original.editCodeHash },
        { editCodeHash: 'stale-edit-hash' },
      ),
    ).toBe(false);
    expect(
      await store.updateCredentialHashes(
        SLUG_A,
        { modifyCodeHash: original.modifyCodeHash },
        { modifyCodeHash: 'new-modify-hash' },
      ),
    ).toBe(true);
    expect(await store.getCredentialHashes(SLUG_A)).toEqual({
      editCodeHash: 'new-edit-hash',
      modifyCodeHash: 'new-modify-hash',
    });
    expect(
      await store.updateCredentialHashes(
        SLUG_A,
        { editCodeHash: 'new-edit-hash', modifyCodeHash: 'new-modify-hash' },
        { editCodeHash: 'both-edit-hash', modifyCodeHash: 'both-modify-hash' },
      ),
    ).toBe(true);
    expect(await store.getCredentialHashes(SLUG_A)).toEqual({
      editCodeHash: 'both-edit-hash',
      modifyCodeHash: 'both-modify-hash',
    });
    expect(
      await store.updateCredentialHashes(
        'missingpage1',
        { editCodeHash: 'both-edit-hash' },
        { editCodeHash: 'unused' },
      ),
    ).toBe(false);
    expect(
      await store.updateCredentialHashes(
        'bad slug',
        { editCodeHash: 'both-edit-hash' },
        { editCodeHash: 'unused' },
      ),
    ).toBe(false);
    db.close();
  });

  it('updates pages with version checks and custom slugs', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A, SLUG_B));

    const first = await store.create({ title: 'First', markdown: 'One' });
    const second = await store.create({ title: 'Second', markdown: 'Two' });
    const hashes = await store.getCredentialHashes(SLUG_A);
    const updatedAt = '2026-02-03T04:05:06.000Z';

    expect(
      await store.update(SLUG_A, {
        slug: SLUG_A,
        title: 'Updated',
        markdown: '# New',
        updatedAt,
        expectedVersion: 1,
        expectedCreatedAt: first.createdAt,
      }),
    ).toBe(true);
    expect(await store.findBySlug(SLUG_A)).toEqual({
      slug: SLUG_A,
      title: 'Updated',
      markdown: '# New',
      createdAt: first.createdAt,
      updatedAt,
      version: 2,
    });
    expect(
      await store.update(SLUG_A, {
        slug: SLUG_A,
        title: 'Stale',
        markdown: 'Stale',
        updatedAt,
        expectedVersion: 1,
        expectedCreatedAt: first.createdAt,
      }),
    ).toBe(false);
    expect(
      await store.update(SLUG_A, {
        slug: SLUG_A,
        title: 'Wrong identity',
        markdown: 'Body',
        updatedAt,
        expectedVersion: 2,
        expectedCreatedAt: '2025-01-01T00:00:00.000Z',
      }),
    ).toBe(false);

    expect(
      await store.update(SLUG_A, {
        slug: 'custom-slug',
        title: 'Updated',
        markdown: '# New',
        updatedAt,
        expectedVersion: 2,
        expectedCreatedAt: first.createdAt,
      }),
    ).toBe(true);
    expect(await store.findBySlug(SLUG_A)).toBeUndefined();
    expect(await store.findBySlug('custom-slug')).toEqual({
      slug: 'custom-slug',
      title: 'Updated',
      markdown: '# New',
      createdAt: first.createdAt,
      updatedAt,
      version: 3,
    });
    expect(await store.getCredentialHashes('custom-slug')).toEqual(hashes);
    expect(
      await store.update(SLUG_B, {
        slug: 'custom-slug',
        title: 'Second',
        markdown: 'Two',
        updatedAt,
        expectedVersion: 1,
        expectedCreatedAt: second.createdAt,
      }),
    ).toBe(false);
    expect(await store.findBySlug(SLUG_B)).toEqual({
      slug: second.slug,
      title: second.title,
      markdown: second.markdown,
      createdAt: second.createdAt,
      updatedAt: second.updatedAt,
      version: second.version,
    });
    expect(
      await store.update('missingpage1', {
        slug: 'missingpage1',
        title: 'Missing',
        markdown: 'None',
        updatedAt,
        expectedVersion: 1,
        expectedCreatedAt: updatedAt,
      }),
    ).toBe(false);
    expect(
      await store.update('custom-slug', {
        slug: 'bad slug',
        title: 'Updated',
        markdown: '# New',
        updatedAt,
        expectedVersion: 3,
        expectedCreatedAt: first.createdAt,
      }),
    ).toBe(false);
    expect((await store.findBySlug('custom-slug'))?.version).toBe(3);
    expect(
      await store.update('bad slug', {
        slug: 'bad slug',
        title: 'Bad',
        markdown: 'Slug',
        updatedAt,
        expectedVersion: 1,
        expectedCreatedAt: updatedAt,
      }),
    ).toBe(false);
    db.close();
  });

  it('deletes pages with version checks', async () => {
    const db = openDatabase(':memory:');
    const store = createSqlitePageStore(db, sequence(SLUG_A));

    const created = await store.create({ title: 'Delete me', markdown: 'Body' });

    expect(await store.delete(SLUG_A, 2, created.createdAt)).toBe(false);
    expect(await store.delete(SLUG_A, 1, '2025-01-01T00:00:00.000Z')).toBe(false);
    expect((await store.findBySlug(SLUG_A))?.version).toBe(1);
    expect(await store.delete(SLUG_A, 1, created.createdAt)).toBe(true);
    expect(await store.findBySlug(SLUG_A)).toBeUndefined();
    expect(await store.delete(SLUG_A, 1, created.createdAt)).toBe(false);
    expect(await store.delete('bad slug', 1, created.createdAt)).toBe(false);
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
      const hashes = await store.getCredentialHashes(SLUG_A);
      db.close();

      const reopened = openDatabase(databasePath);
      const reopenedStore = createSqlitePageStore(reopened);
      expect(await reopenedStore.findBySlug(SLUG_A)).toEqual({
        slug: created.slug,
        title: created.title,
        markdown: created.markdown,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        version: created.version,
      });
      expect(await reopenedStore.getCredentialHashes(SLUG_A)).toEqual(hashes);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('upgrades existing local databases without losing pages', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkdrop-legacy-db-'));
    const databasePath = join(dir, 'legacy.db');

    try {
      const legacy = new DatabaseSync(databasePath);
      legacy.exec(`
        CREATE TABLE pages (
          slug TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          markdown TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);
      legacy
        .prepare('INSERT INTO pages (slug, title, markdown, created_at) VALUES (?, ?, ?, ?)')
        .run(SLUG_A, 'Legacy', 'Old body', '2026-01-01T00:00:00.000Z');
      legacy.close();

      const upgraded = openDatabase(databasePath);
      const store = createSqlitePageStore(upgraded, sequence(SLUG_B));

      expect(await store.findBySlug(SLUG_A)).toEqual({
        slug: SLUG_A,
        title: 'Legacy',
        markdown: 'Old body',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        version: 1,
      });
      expect(await store.getCredentialHashes(SLUG_A)).toEqual({
        editCodeHash: '',
        modifyCodeHash: '',
      });
      const created = await store.create({ title: 'New', markdown: 'New body' });
      expect(created.slug).toBe(SLUG_B);
      expect((await store.findBySlug(SLUG_B))?.title).toBe('New');
      upgraded.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('upgrades M4 databases while preserving credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkdrop-m4-db-'));
    const databasePath = join(dir, 'm4.db');

    try {
      const legacy = new DatabaseSync(databasePath);
      legacy.exec(
        await readFile(new URL('../../migrations/0001_create_pages.sql', import.meta.url), 'utf8'),
      );
      legacy.exec(
        await readFile(
          new URL('../../migrations/0002_add_page_credentials.sql', import.meta.url),
          'utf8',
        ),
      );
      legacy
        .prepare(
          'INSERT INTO pages (slug, title, markdown, created_at, edit_code_hash, modify_code_hash) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(SLUG_A, 'M4 page', 'Body', '2026-01-01T00:00:00.000Z', 'edit-hash', 'modify-hash');
      legacy.close();

      const upgraded = openDatabase(databasePath);
      const store = createSqlitePageStore(upgraded);

      expect(await store.findBySlug(SLUG_A)).toEqual({
        slug: SLUG_A,
        title: 'M4 page',
        markdown: 'Body',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        version: 1,
      });
      expect(await store.getCredentialHashes(SLUG_A)).toEqual({
        editCodeHash: 'edit-hash',
        modifyCodeHash: 'modify-hash',
      });
      expect(
        await store.update(SLUG_A, {
          slug: SLUG_A,
          title: 'M4 page updated',
          markdown: 'Body',
          updatedAt: '2026-02-01T00:00:00.000Z',
          expectedVersion: 1,
          expectedCreatedAt: '2026-01-01T00:00:00.000Z',
        }),
      ).toBe(true);
      expect(await store.getCredentialHashes(SLUG_A)).toEqual({
        editCodeHash: 'edit-hash',
        modifyCodeHash: 'modify-hash',
      });
      upgraded.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the D1 migrations in sync with the local schema', async () => {
    const migrationNames = (await readdir(new URL('../../migrations', import.meta.url)))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    const migrated = new DatabaseSync(':memory:');
    for (const name of migrationNames) {
      if (name === '0003_add_page_versions.sql') {
        migrated
          .prepare(
            'INSERT INTO pages (slug, title, markdown, created_at, edit_code_hash, modify_code_hash) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(SLUG_A, 'M4 row', 'Body', '2026-01-01T00:00:00.000Z', 'edit-hash', 'modify-hash');
      }
      migrated.exec(await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
    }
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
      expect(migrationNames).toEqual([
        '0001_create_pages.sql',
        '0002_add_page_credentials.sql',
        '0003_add_page_versions.sql',
      ]);
      expect(columns(local)).toHaveLength(8);
      expect(columns(migrated)).toEqual(columns(local));
      expect(
        migrated
          .prepare(
            `SELECT slug, title, markdown, created_at AS createdAt, updated_at AS updatedAt,
               version, edit_code_hash AS editCodeHash, modify_code_hash AS modifyCodeHash
             FROM pages WHERE slug = ?`,
          )
          .get(SLUG_A),
      ).toEqual({
        slug: SLUG_A,
        title: 'M4 row',
        markdown: 'Body',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        version: 1,
        editCodeHash: 'edit-hash',
        modifyCodeHash: 'modify-hash',
      });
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
    expect(page.credentials.editCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(page.credentials.modifyCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/account-123/d1/database/database-456/query',
    );
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-token');
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(calls[0]!.init?.body)) as { sql: string; params: unknown[] };
    expect(body.sql).toContain('INSERT INTO pages');
    expect(body.params).toHaveLength(8);
    expect(body.params.slice(0, 3)).toEqual([SLUG_A, 'Hello', '# Hi']);
    expect(Number.isNaN(Date.parse(String(body.params[3])))).toBe(false);
    expect(body.params[4]).toMatch(/^scrypt\$/);
    expect(body.params[5]).toMatch(/^scrypt\$/);
    expect(body.params[6]).toBe(body.params[3]);
    expect(body.params[7]).toBe(1);
    const secondBody = JSON.parse(String(calls[1]!.init?.body)) as { params: unknown[] };
    expect(secondBody.params.slice(4, 6)).toEqual(body.params.slice(4, 6));
    expect(secondBody.params[6]).toBe(secondBody.params[3]);
    expect(secondBody.params[7]).toBe(1);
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
                updatedAt: '2026-01-03T03:04:05.000Z',
                version: 3,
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
      updatedAt: '2026-01-03T03:04:05.000Z',
      version: 3,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { sql: string; params: string[] };
    expect(body.sql).toContain('SELECT slug, title, markdown');
    expect(body.params).toEqual([SLUG_A]);
  });

  it('falls back to createdAt when D1 returns a blank updatedAt', async () => {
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
                updatedAt: '',
                version: 1,
              },
            ],
            meta: { changes: 0 },
          },
        ],
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    expect(await store.findBySlug(SLUG_A)).toMatchObject({
      createdAt: '2026-01-02T03:04:05.000Z',
      updatedAt: '2026-01-02T03:04:05.000Z',
      version: 1,
    });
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

  it('reads credential hashes through the D1 query API', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        errors: [],
        result: [
          {
            success: true,
            results: [{ editCodeHash: 'edit-hash', modifyCodeHash: 'modify-hash' }],
            meta: { changes: 0 },
          },
        ],
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    expect(await store.getCredentialHashes(SLUG_A)).toEqual({
      editCodeHash: 'edit-hash',
      modifyCodeHash: 'modify-hash',
    });
    expect(await store.getCredentialHashes('bad slug')).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { sql: string; params: string[] };
    expect(body.sql).toContain('SELECT edit_code_hash');
    expect(body.params).toEqual([SLUG_A]);
  });

  it('conditionally updates credential hashes through the D1 query API', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () =>
      jsonResponse({
        success: true,
        errors: [],
        result: [{ success: true, results: [], meta: { changes: 1 } }],
      }),
    );
    const store = createD1PageStore(config(fetchImpl));

    expect(
      await store.updateCredentialHashes(
        SLUG_A,
        { editCodeHash: 'old-edit-hash' },
        { editCodeHash: 'new-edit-hash' },
      ),
    ).toBe(true);
    expect(
      await store.updateCredentialHashes(
        'bad slug',
        { editCodeHash: 'old-edit-hash' },
        { editCodeHash: 'new-edit-hash' },
      ),
    ).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    const body = JSON.parse(String(init?.body)) as { sql: string; params: string[] };
    expect(body.sql).toBe(
      'UPDATE pages SET edit_code_hash = ? WHERE slug = ? AND edit_code_hash = ?',
    );
    expect(body.params).toEqual(['new-edit-hash', SLUG_A, 'old-edit-hash']);
  });

  it('updates and deletes pages through the D1 query API', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (_input, init) => {
      calls.push(JSON.parse(String(init?.body)) as { sql: string; params: unknown[] });
      return jsonResponse({
        success: true,
        errors: [],
        result: [{ success: true, results: [], meta: { changes: 1 } }],
      });
    });
    const store = createD1PageStore(config(fetchImpl));
    const updatedAt = '2026-02-03T04:05:06.000Z';
    const createdAt = '2026-02-01T04:05:06.000Z';

    expect(
      await store.update(SLUG_A, {
        slug: 'custom-slug',
        title: 'Updated',
        markdown: '# New',
        updatedAt,
        expectedVersion: 2,
        expectedCreatedAt: createdAt,
      }),
    ).toBe(true);
    expect(
      await store.update('bad slug', {
        slug: 'bad slug',
        title: 'Updated',
        markdown: '# New',
        updatedAt,
        expectedVersion: 2,
        expectedCreatedAt: createdAt,
      }),
    ).toBe(false);
    expect(await store.delete(SLUG_A, 3, createdAt)).toBe(true);
    expect(await store.delete('bad slug', 3, createdAt)).toBe(false);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.sql).toContain('UPDATE pages');
    expect(calls[0]!.sql).toContain('WHERE slug = ? AND version = ? AND created_at = ?');
    expect(calls[0]!.params).toEqual([
      'custom-slug',
      'Updated',
      '# New',
      updatedAt,
      SLUG_A,
      2,
      createdAt,
      'custom-slug',
      'custom-slug',
    ]);
    expect(calls[1]!.sql).toContain('DELETE FROM pages');
    expect(calls[1]!.sql).toContain('WHERE slug = ? AND version = ? AND created_at = ?');
    expect(calls[1]!.params).toEqual([SLUG_A, 3, createdAt]);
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
    expect(typeof store.getCredentialHashes).toBe('function');
    expect(typeof store.updateCredentialHashes).toBe('function');
    expect(typeof store.update).toBe('function');
    expect(typeof store.delete).toBe('function');
  });

  it('uses local SQLite with DATABASE_PATH when D1 is not configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkdrop-env-db-'));
    try {
      const store = createPageStoreFromEnv({ DATABASE_PATH: join(dir, 'local.db') });
      const created = await store.create({ title: 'Local', markdown: 'Body' });

      expect(await store.findBySlug(created.slug)).toEqual({
        slug: created.slug,
        title: created.title,
        markdown: created.markdown,
        createdAt: created.createdAt,
        updatedAt: created.createdAt,
        version: 1,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
