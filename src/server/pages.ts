import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateCredentialCode, hashCredential } from './credentials';

export type Page = {
  slug: string;
  title: string;
  markdown: string;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type PageCredentials = {
  editCode: string;
  modifyCode: string;
};

export type CreatedPage = Page & {
  credentials: PageCredentials;
};

export type CredentialHashes = {
  editCodeHash: string;
  modifyCodeHash: string;
};

export type CreatePageInput = {
  title: string;
  markdown: string;
};

export type UpdatePageInput = {
  slug: string;
  title: string;
  markdown: string;
  updatedAt: string;
  expectedVersion: number;
  expectedCreatedAt: string;
};

export interface PageStore {
  create(input: CreatePageInput): Promise<CreatedPage>;
  findBySlug(slug: string): Promise<Page | undefined>;
  getCredentialHashes(slug: string): Promise<CredentialHashes | undefined>;
  updateCredentialHashes(
    slug: string,
    expected: Partial<CredentialHashes>,
    next: Partial<CredentialHashes>,
  ): Promise<boolean>;
  update(slug: string, input: UpdatePageInput): Promise<boolean>;
  delete(slug: string, expectedVersion: number, expectedCreatedAt: string): Promise<boolean>;
}

const SLUG_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const CUSTOM_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MIN_SLUG_LENGTH = 3;
const MAX_SLUG_LENGTH = 64;
const MAX_SLUG_ATTEMPTS = 5;

// Keep in sync with migrations/0001_create_pages.sql, 0002, and 0003.
const CREATE_PAGES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS pages (
    slug TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    created_at TEXT NOT NULL,
    edit_code_hash TEXT NOT NULL DEFAULT '',
    modify_code_hash TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1
  )
`;
const INSERT_PAGE_SQL = `
  INSERT INTO pages (
    slug, title, markdown, created_at, edit_code_hash, modify_code_hash, updated_at, version
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(slug) DO NOTHING
`;
const SELECT_PAGE_SQL = `
  SELECT slug, title, markdown, created_at AS createdAt,
    COALESCE(NULLIF(updated_at, ''), created_at) AS updatedAt, version
  FROM pages
  WHERE slug = ?
`;
const UPDATE_PAGE_SQL = `
  UPDATE pages
  SET slug = ?, title = ?, markdown = ?, updated_at = ?, version = version + 1
  WHERE slug = ? AND version = ? AND created_at = ?
    AND (slug = ? OR NOT EXISTS (SELECT 1 FROM pages WHERE slug = ?))
`;
const DELETE_PAGE_SQL = `
  DELETE FROM pages
  WHERE slug = ? AND version = ? AND created_at = ?
`;
const SELECT_CREDENTIAL_HASHES_SQL = `
  SELECT edit_code_hash AS editCodeHash, modify_code_hash AS modifyCodeHash
  FROM pages
  WHERE slug = ?
`;
const CREDENTIAL_COLUMNS: Record<keyof CredentialHashes, string> = {
  editCodeHash: 'edit_code_hash',
  modifyCodeHash: 'modify_code_hash',
};
const CREDENTIAL_KEYS = Object.keys(CREDENTIAL_COLUMNS) as (keyof CredentialHashes)[];

export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

export function isValidCustomSlug(value: string): boolean {
  return (
    value.length >= MIN_SLUG_LENGTH &&
    value.length <= MAX_SLUG_LENGTH &&
    CUSTOM_SLUG_PATTERN.test(value)
  );
}

function buildCredentialUpdate(
  slug: string,
  expected: Partial<CredentialHashes>,
  next: Partial<CredentialHashes>,
): { sql: string; params: string[] } {
  const setKeys = CREDENTIAL_KEYS.filter((key) => next[key] !== undefined);
  const whereKeys = CREDENTIAL_KEYS.filter((key) => expected[key] !== undefined);
  if (setKeys.length === 0 || whereKeys.length === 0) {
    throw new Error('Credential update requires expected and replacement hashes');
  }
  const assignments = setKeys.map((key) => `${CREDENTIAL_COLUMNS[key]} = ?`).join(', ');
  const conditions = whereKeys.map((key) => ` AND ${CREDENTIAL_COLUMNS[key]} = ?`).join('');
  return {
    sql: `UPDATE pages SET ${assignments} WHERE slug = ?${conditions}`,
    params: [...setKeys.map((key) => next[key]!), slug, ...whereKeys.map((key) => expected[key]!)],
  };
}

function defaultGenerateSlug(): string {
  return randomBytes(9).toString('base64url');
}

async function createPageWithUniqueSlug(
  input: CreatePageInput,
  generateSlug: () => string,
  insert: (
    slug: string,
    createdAt: string,
    editCodeHash: string,
    modifyCodeHash: string,
  ) => boolean | Promise<boolean>,
): Promise<CreatedPage> {
  const credentials = {
    editCode: generateCredentialCode(),
    modifyCode: generateCredentialCode(),
  };
  const [editCodeHash, modifyCodeHash] = await Promise.all([
    hashCredential(credentials.editCode),
    hashCredential(credentials.modifyCode),
  ]);

  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
    const slug = generateSlug();
    if (!isValidSlug(slug)) {
      throw new Error('Slug generator returned an invalid slug');
    }
    const createdAt = new Date().toISOString();
    if (await insert(slug, createdAt, editCodeHash, modifyCodeHash)) {
      return {
        slug,
        title: input.title,
        markdown: input.markdown,
        createdAt,
        updatedAt: createdAt,
        version: 1,
        credentials,
      };
    }
  }
  throw new Error('Could not allocate a unique slug');
}

function ensurePageColumns(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(pages)').all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    if (!columns.has('edit_code_hash')) {
      db.exec("ALTER TABLE pages ADD COLUMN edit_code_hash TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.has('modify_code_hash')) {
      db.exec("ALTER TABLE pages ADD COLUMN modify_code_hash TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.has('updated_at')) {
      db.exec("ALTER TABLE pages ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.has('version')) {
      db.exec('ALTER TABLE pages ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
    }
    db.exec("UPDATE pages SET updated_at = created_at WHERE updated_at = ''");
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(CREATE_PAGES_TABLE_SQL);
  ensurePageColumns(db);
  return db;
}

export function createSqlitePageStore(
  db: DatabaseSync,
  generateSlug: () => string = defaultGenerateSlug,
): PageStore {
  const insert = db.prepare(INSERT_PAGE_SQL);
  const select = db.prepare(SELECT_PAGE_SQL);
  const selectHashes = db.prepare(SELECT_CREDENTIAL_HASHES_SQL);
  const updatePage = db.prepare(UPDATE_PAGE_SQL);
  const deletePage = db.prepare(DELETE_PAGE_SQL);

  return {
    create(input) {
      return createPageWithUniqueSlug(
        input,
        generateSlug,
        (slug, createdAt, editCodeHash, modifyCodeHash) => {
          const result = insert.run(
            slug,
            input.title,
            input.markdown,
            createdAt,
            editCodeHash,
            modifyCodeHash,
            createdAt,
            1,
          );
          return Number(result.changes) > 0;
        },
      );
    },
    async findBySlug(slug) {
      if (!isValidSlug(slug)) {
        return undefined;
      }
      const row = select.get(slug) as Page | undefined;
      return row
        ? {
            slug: String(row.slug),
            title: String(row.title),
            markdown: String(row.markdown),
            createdAt: String(row.createdAt),
            updatedAt: String(row.updatedAt || row.createdAt),
            version: Number(row.version),
          }
        : undefined;
    },
    async getCredentialHashes(slug) {
      if (!isValidSlug(slug)) {
        return undefined;
      }
      const row = selectHashes.get(slug) as CredentialHashes | undefined;
      return row
        ? {
            editCodeHash: String(row.editCodeHash ?? ''),
            modifyCodeHash: String(row.modifyCodeHash ?? ''),
          }
        : undefined;
    },
    async updateCredentialHashes(slug, expected, next) {
      if (!isValidSlug(slug)) {
        return false;
      }
      const update = buildCredentialUpdate(slug, expected, next);
      const result = db.prepare(update.sql).run(...update.params);
      return Number(result.changes) > 0;
    },
    async update(slug, input) {
      if (!isValidSlug(slug) || !isValidSlug(input.slug)) {
        return false;
      }
      const result = updatePage.run(
        input.slug,
        input.title,
        input.markdown,
        input.updatedAt,
        slug,
        input.expectedVersion,
        input.expectedCreatedAt,
        input.slug,
        input.slug,
      );
      return Number(result.changes) > 0;
    },
    async delete(slug, expectedVersion, expectedCreatedAt) {
      if (!isValidSlug(slug)) {
        return false;
      }
      const result = deletePage.run(slug, expectedVersion, expectedCreatedAt);
      return Number(result.changes) > 0;
    },
  };
}

export type D1Config = {
  accountId: string;
  databaseId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
  generateSlug?: () => string;
  timeoutMs?: number;
};

type D1QueryResult = {
  success?: boolean;
  results?: Record<string, unknown>[];
  meta?: { changes?: number };
};

type D1QueryResponse = {
  success?: boolean;
  result?: D1QueryResult[];
  errors?: { message?: string }[];
};

export function createD1PageStore({
  accountId,
  databaseId,
  apiToken,
  fetchImpl = fetch,
  generateSlug = defaultGenerateSlug,
  timeoutMs = 10_000,
}: D1Config): PageStore {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

  async function query(sql: string, params: (string | number)[]): Promise<D1QueryResult> {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = (await response.json().catch(() => undefined)) as D1QueryResponse | undefined;
    const result = payload?.result?.[0];
    if (!response.ok || !payload?.success || !result || result.success === false) {
      const message =
        payload?.errors?.[0]?.message ??
        (result?.success === false
          ? 'D1 query failed'
          : `D1 request failed with status ${response.status}`);
      throw new Error(message);
    }
    return result;
  }

  return {
    create(input) {
      return createPageWithUniqueSlug(
        input,
        generateSlug,
        async (slug, createdAt, editCodeHash, modifyCodeHash) => {
          const result = await query(INSERT_PAGE_SQL, [
            slug,
            input.title,
            input.markdown,
            createdAt,
            editCodeHash,
            modifyCodeHash,
            createdAt,
            1,
          ]);
          return (result.meta?.changes ?? 0) > 0;
        },
      );
    },
    async findBySlug(slug) {
      if (!isValidSlug(slug)) {
        return undefined;
      }
      const result = await query(SELECT_PAGE_SQL, [slug]);
      const row = result.results?.[0];
      if (!row) {
        return undefined;
      }
      return {
        slug: String(row.slug),
        title: String(row.title),
        markdown: String(row.markdown),
        createdAt: String(row.createdAt),
        updatedAt: String(row.updatedAt || row.createdAt),
        version: Number(row.version),
      };
    },
    async getCredentialHashes(slug) {
      if (!isValidSlug(slug)) {
        return undefined;
      }
      const result = await query(SELECT_CREDENTIAL_HASHES_SQL, [slug]);
      const row = result.results?.[0];
      if (!row) {
        return undefined;
      }
      return {
        editCodeHash: String(row.editCodeHash ?? ''),
        modifyCodeHash: String(row.modifyCodeHash ?? ''),
      };
    },
    async updateCredentialHashes(slug, expected, next) {
      if (!isValidSlug(slug)) {
        return false;
      }
      const update = buildCredentialUpdate(slug, expected, next);
      const result = await query(update.sql, update.params);
      return (result.meta?.changes ?? 0) > 0;
    },
    async update(slug, input) {
      if (!isValidSlug(slug) || !isValidSlug(input.slug)) {
        return false;
      }
      const result = await query(UPDATE_PAGE_SQL, [
        input.slug,
        input.title,
        input.markdown,
        input.updatedAt,
        slug,
        input.expectedVersion,
        input.expectedCreatedAt,
        input.slug,
        input.slug,
      ]);
      return (result.meta?.changes ?? 0) > 0;
    },
    async delete(slug, expectedVersion, expectedCreatedAt) {
      if (!isValidSlug(slug)) {
        return false;
      }
      const result = await query(DELETE_PAGE_SQL, [slug, expectedVersion, expectedCreatedAt]);
      return (result.meta?.changes ?? 0) > 0;
    },
  };
}

export function createPageStoreFromEnv(
  env: Record<string, string | undefined> = process.env,
): PageStore {
  const accountId = env.D1_ACCOUNT_ID?.trim();
  const databaseId = env.D1_DATABASE_ID?.trim();
  const apiToken = env.D1_API_TOKEN?.trim();
  const d1Values = [accountId, databaseId, apiToken];

  if (d1Values.some(Boolean) && !d1Values.every(Boolean)) {
    throw new Error('D1_ACCOUNT_ID, D1_DATABASE_ID, and D1_API_TOKEN must be set together');
  }

  if (accountId && databaseId && apiToken) {
    return createD1PageStore({ accountId, databaseId, apiToken });
  }

  const databasePath = env.DATABASE_PATH?.trim() || 'data/inkdrop.db';
  return createSqlitePageStore(openDatabase(databasePath));
}
