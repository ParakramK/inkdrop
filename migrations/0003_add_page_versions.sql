-- Keep in sync with the page columns in CREATE_PAGES_TABLE_SQL in src/server/pages.ts.
ALTER TABLE pages ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
ALTER TABLE pages ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
UPDATE pages SET updated_at = created_at WHERE updated_at = '';
