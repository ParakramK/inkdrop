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

The Astro UI is styled with Tailwind CSS v4 through `@tailwindcss/vite`. Theme tokens for the
landing page live in `src/styles/global.css`; use Tailwind utility classes in Astro markup. The
standalone public page template keeps its own inline styles.

## Publishing

Open the web UI, write Markdown, and select **Publish** to get a public link at `/p/:slug`.

Pages can also be published through the API:

```sh
curl -X POST http://127.0.0.1:3000/api/pages \
  -H 'Content-Type: application/json' \
  -d '{"title":"Hello","markdown":"# Hello\n\nPublished **anonymously**."}'
```

- `POST /api/pages` accepts `{ "title"?: string, "markdown": string }`, returns `201` with
  `{ "slug", "title", "url" }`, and sets `Location`. A missing or blank title becomes `Untitled`.
- `GET /api/pages/:slug` returns `{ "slug", "title", "markdown", "createdAt" }`.
- `GET /p/:slug` returns the rendered public page, or a `404` page for unknown slugs.

Limits: title 120 Unicode characters; Markdown 100 KiB; request body 616 KiB. Raw HTML in Markdown is
escaped, so published content cannot inject markup or scripts.

Anonymous publishing is rate limited in-process to 30 requests per minute per client socket,
returning `429` with `Retry-After`. Buckets reset on restart and proxies share the socket address, so
multi-instance or proxied deployments should also apply edge rate limiting.

## Storage and Cloudflare D1

Storage sits behind a `PageStore` interface with two adapters:

- **Local SQLite** (`node:sqlite`) by default.
- **Cloudflare D1** through the D1 REST query API when all three variables are set:
  `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, and `D1_API_TOKEN`. If only some are set, startup fails. D1
  requests time out after 10 seconds.

Apply the schema to D1 before using it:

```sh
# From migrations/0001_create_pages.sql
wrangler d1 execute <database-name> --remote --file=migrations/0001_create_pages.sql
```

The migration file and local schema must stay in sync.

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
│   ├── pages/            Astro pages
│   ├── shared/           Shared limits
│   ├── styles/           Global styles
│   └── server/           Hono app, storage adapters, Markdown rendering, static serving
├── tsconfig.json         Astro strict TypeScript config
└── vitest.config.ts      Test runner
```
