import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Page = {
  slug: string;
  title: string;
  markdown: string;
  createdAt: string;
};

export type CreatePageInput = {
  title: string;
  markdown: string;
};

export interface PageStore {
  create(input: CreatePageInput): Promise<Page>;
  findBySlug(slug: string): Promise<Page | undefined>;
}

const SLUG_PATTERN = /^[A-Za-z0-9_-]{12}$/;
const MAX_SLUG_ATTEMPTS = 5;

// Keep in sync with migrations/0001_create_pages.sql.
const CREATE_PAGES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS pages (
    slug TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    markdown TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`;
const INSERT_PAGE_SQL = `
  INSERT INTO pages (slug, title, markdown, created_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(slug) DO NOTHING
`;
const SELECT_PAGE_SQL = `
  SELECT slug, title, markdown, created_at AS createdAt
  FROM pages
  WHERE slug = ?
`;

export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

function defaultGenerateSlug(): string {
  return randomBytes(9).toString('base64url');
}

async function createWithUniqueSlug(
  input: CreatePageInput,
  generateSlug: () => string,
  insert: (slug: string, createdAt: string) => boolean | Promise<boolean>,
): Promise<Page> {
  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
    const slug = generateSlug();
    if (!isValidSlug(slug)) {
      throw new Error('Slug generator returned an invalid slug');
    }
    const createdAt = new Date().toISOString();
    if (await insert(slug, createdAt)) {
      return { slug, title: input.title, markdown: input.markdown, createdAt };
    }
  }
  throw new Error('Could not allocate a unique slug');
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
  return db;
}

export function createSqlitePageStore(
  db: DatabaseSync,
  generateSlug: () => string = defaultGenerateSlug,
): PageStore {
  const insert = db.prepare(INSERT_PAGE_SQL);
  const select = db.prepare(SELECT_PAGE_SQL);

  return {
    create(input) {
      return createWithUniqueSlug(input, generateSlug, (slug, createdAt) => {
        const result = insert.run(slug, input.title, input.markdown, createdAt);
        return Number(result.changes) > 0;
      });
    },
    async findBySlug(slug) {
      if (!isValidSlug(slug)) {
        return undefined;
      }
      const row = select.get(slug) as Page | undefined;
      return row ? { ...row } : undefined;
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

  async function query(sql: string, params: string[]): Promise<D1QueryResult> {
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
      return createWithUniqueSlug(input, generateSlug, async (slug, createdAt) => {
        const result = await query(INSERT_PAGE_SQL, [slug, input.title, input.markdown, createdAt]);
        return (result.meta?.changes ?? 0) > 0;
      });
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
      };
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
