# inkdrop

A small anonymous Markdown publishing app.

## Requirements

- Node.js 24+
- pnpm 12+

## Setup

```sh
pnpm install
```

## Development

```sh
pnpm dev
```

- Web UI (Astro): http://localhost:4321
- API (Hono): http://127.0.0.1:3000

The Astro dev server proxies `/api` and `/p` requests to the API server. Setting `PORT` applies to
both the API listener and the dev proxy.

Local development stores pages in SQLite at `data/inkdrop.db` (override with `DATABASE_PATH`).

The Astro UI is styled with Tailwind CSS v4 through `@tailwindcss/vite`. Theme tokens live in
`src/styles/global.css`; use Tailwind utility classes in Astro markup. The standalone public page
template keeps its own inline styles. The Markdown editor uses CodeMirror 6 with Markdown syntax
highlighting and follows the same light/dark tokens.

## Publishing

Open the web UI, write Markdown in the editor, and select **Publish** to get a public link at
`/p/:slug`.

Pages can also be published through the API:

```sh
curl -X POST http://127.0.0.1:3000/api/pages \
  -H 'Content-Type: application/json' \
  -d '{"title":"Hello","markdown":"# Hello\n\nPublished **anonymously**."}'
```

- `POST /api/pages` accepts `{ "title"?: string, "markdown": string }`, returns `201` with
  `{ "slug", "title", "url", "credentials": { "editCode", "modifyCode" } }`, and sets `Location`.
  A missing or blank title becomes `Untitled`. Credentials are returned only at creation, on
  rotation, and on claim; those responses are marked `Cache-Control: no-store`.
- `GET /api/pages/:slug` returns `{ "slug", "title", "markdown", "createdAt", "updatedAt", "version" }`
  with no credentials or hashes.
- `GET /p/:slug` returns the rendered public page, or a `404` page for unknown slugs.

Limits: title 120 Unicode characters; Markdown 100 KiB; request body 616 KiB. Raw HTML in Markdown is
escaped, so published content cannot inject markup or scripts.

Anonymous publishing is rate limited in-process to 30 requests per minute per client socket,
returning `429` with `Retry-After`. Credential operations (verification, claiming, rotation,
revocation) and page edits/deletions share a separate in-process limit of 20 requests per minute per
client socket. Buckets reset on restart and proxies share the socket address, so multi-instance or
proxied deployments should also apply edge rate limiting.

## Editing, deleting, and custom slugs

Open `/edit` (also linked from the home page) to load a published page by slug, then edit its
title, Markdown, or slug and save with either the edit or modify code. After a concurrent-edit
conflict, **Reload latest** fetches the current version before you retry; if the page was renamed or
deleted, load it by its current slug or check its link. Deletion requires the edit code.

`PATCH /api/pages/:slug` updates any of `title`, `markdown`, and `slug`. `DELETE /api/pages/:slug`
deletes the page and frees its slug. Both require a JSON body containing `code` and the page's
current `expectedVersion`:

```sh
# Edit content with either the modify or edit code
curl -X PATCH http://127.0.0.1:3000/api/pages/<slug> \
  -H 'Content-Type: application/json' \
  -d '{"code":"<code>","expectedVersion":1,"title":"Updated","markdown":"# Updated"}'

# Change the slug with the edit code (3-64 lowercase letters, numbers, or single hyphens)
curl -X PATCH http://127.0.0.1:3000/api/pages/<slug> \
  -H 'Content-Type: application/json' \
  -d '{"code":"<edit-code>","expectedVersion":2,"slug":"my-custom-slug"}'

# Delete the page with the edit code
curl -X DELETE http://127.0.0.1:3000/api/pages/<slug> \
  -H 'Content-Type: application/json' \
  -d '{"code":"<edit-code>","expectedVersion":3}'
```

Successful updates return `200` with the updated page (including the incremented `version` and new
`updatedAt`), and deleting returns `204`. Both codes can edit title and Markdown; changing the slug or
deleting requires the edit code (`403` otherwise). Wrong codes return `401`; unknown pages return
`404`. A stale `expectedVersion` or an already-taken custom slug returns `409`. Updates and deletes
are conditional single-statement writes, so concurrent edits, slug changes, and deletions cannot
overwrite each other. Renaming keeps credentials attached at the new slug; the old slug stops
resolving.

A blank updated title becomes `Untitled`; `markdown` must be a non-empty string within the same
limits as publishing. At least one of `title`, `markdown`, or `slug` is required for an update.

## Edit and modify credentials

Each page has two independent 24-character base64url codes (144 bits of randomness). Only salted
`scrypt` hashes are stored:

- **Edit code** grants full control: edit content, change the slug, delete the page, verify, rotate,
  and revoke credentials.
- **Modify code** can edit title and content, but cannot change the slug, delete, or manage
  credentials.

The UI shows both codes once after publishing. Credential endpoints accept JSON and return generic
`Invalid credentials` errors on wrong codes:

```sh
# Verify a code and learn its role: 200 { "role": "edit" | "modify" }
curl -X POST http://127.0.0.1:3000/api/pages/<slug>/credentials/verify \
  -H 'Content-Type: application/json' -d '{"code":"<code>"}'

# Replace both credentials (role defaults to "both"; "edit" or "modify" replaces one)
curl -X POST http://127.0.0.1:3000/api/pages/<slug>/credentials/rotate \
  -H 'Content-Type: application/json' \
  -d '{"editCode":"<edit-code>","role":"both"}'

# Revoke credentials (role defaults to "both"; "edit" or "modify" revokes one)
curl -X POST http://127.0.0.1:3000/api/pages/<slug>/credentials/revoke \
  -H 'Content-Type: application/json' \
  -d '{"editCode":"<edit-code>","role":"modify"}'

# Generate new credentials when the page has no edit code (no body)
curl -X POST http://127.0.0.1:3000/api/pages/<slug>/credentials/claim
```

Successful credential responses are marked `Cache-Control: no-store`.

Rotation requires the edit code and returns `200` with `{ "credentials": { ... } }` containing only
the replaced codes (`editCode` for `edit`, `modifyCode` for `modify`, both for `both`) and marks the
response `Cache-Control: no-store`. Unchanged codes remain valid. Rotation and revocation are
conditional on the hashes they read, so concurrent changes return `409` with
`{ "error": "Credentials changed concurrently. Try again." }` instead of overwriting another update.

Revocation clears the selected credential hash and returns `200` with `{ "revoked": role }`.
Revoked codes no longer verify. Claiming succeeds only when the edit credential is absent (pages
created before `0002`, after revoking `edit`, or after revoking `both`), replaces both codes so any
remaining modify code is invalidated, and returns both codes; a page with an active edit credential
returns `409`.

## Storage and Cloudflare D1

Storage sits behind a `PageStore` interface with two adapters:

- **Local SQLite** (`node:sqlite`) by default.
- **Cloudflare D1** through the D1 REST query API when all three variables are set:
  `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, and `D1_API_TOKEN`. If only some are set, startup fails. D1
  requests time out after 10 seconds.

Apply the migrations to D1 in order before using it; `0002` adds credential hash columns and `0003`
adds page versions and `updated_at`, preserving and backfilling existing rows:

```sh
wrangler d1 execute <database-name> --remote --file=migrations/0001_create_pages.sql
wrangler d1 execute <database-name> --remote --file=migrations/0002_add_page_credentials.sql
wrangler d1 execute <database-name> --remote --file=migrations/0003_add_page_versions.sql
```

The migration files and local schema must stay in sync. Existing local SQLite files are upgraded
automatically with missing columns; existing rows receive `updated_at = created_at` and `version = 1`.
Pre-credential pages have empty hashes and no working code until claimed with
`POST /api/pages/:slug/credentials/claim`.

## Quality checks

```sh
pnpm check
```

Runs formatting, linting (TypeScript and Astro), type checking, and tests. Individual commands are
also available: `pnpm format`, `pnpm lint`, `pnpm typecheck`, and `pnpm test`.

## Build and run

```sh
pnpm build
pnpm start
```

The production server serves the built Astro UI, public pages, and API from `dist/`, and can be
started from any working directory. Static assets resolve relative to the server bundle; the default
SQLite path (`data/inkdrop.db`) is relative to the process working directory, so set `DATABASE_PATH`
to an absolute path when starting elsewhere. `PORT` (default `3000`) and `HOST` (default
`127.0.0.1`) change where it listens.

## Project layout

```text
inkdrop/
├── astro.config.ts       Astro config, /api and /p dev proxy
├── migrations/           Cloudflare D1 SQL migrations
├── src/
│   ├── client/           CodeMirror editor and client form helpers
│   ├── pages/            Astro pages
│   ├── shared/           Shared limits
│   ├── styles/           Global styles
│   └── server/           Hono app, storage adapters, Markdown rendering, static serving
├── tsconfig.json         Astro strict TypeScript config
└── vitest.config.ts      Test runner
```
