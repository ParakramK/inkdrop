-- Keep in sync with the credential columns in CREATE_PAGES_TABLE_SQL in src/server/pages.ts.
ALTER TABLE pages ADD COLUMN edit_code_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE pages ADD COLUMN modify_code_hash TEXT NOT NULL DEFAULT '';
