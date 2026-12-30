-- Keep in sync with CREATE_PAGES_TABLE_SQL in src/server/pages.ts.
CREATE TABLE IF NOT EXISTS pages (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL
);
