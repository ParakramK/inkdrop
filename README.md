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

The Astro dev server proxies `/api` requests to the API server. Setting `PORT` applies to both the
API listener and the dev proxy.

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

The production server serves the built Astro UI and API from `dist/`, and can be started from any
working directory. `PORT` (default `3000`) and `HOST` (default `127.0.0.1`) change where it listens.

## Project layout

```text
inkdrop/
├── astro.config.ts       Astro config, /api dev proxy
├── src/
│   ├── pages/            Astro pages
│   ├── styles/           Global styles
│   └── server/           Hono API and production static serving
├── tsconfig.json         Astro strict TypeScript config
└── vitest.config.ts      API test runner
```
