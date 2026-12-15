---
label: Development
icon: code
order: 200
description: Local development setup for contributors working on Weavestream.
---

# Development Setup

This guide covers the local workflow for contributors. It is not the production install path.

End users deploying published images should use the [Quickstart](/getting-started/quickstart/) and [Docker Compose deployment](/deployment/docker-compose/) guides instead.

## Prerequisites

- **Node.js 24.24.0+** (or 26.15.0+) managed with nvm, fnm, Volta, or a similar version manager. Older patch releases miss the December 2026 security fixes.
- **pnpm 11.x** via Corepack. Run `corepack enable` once; later `pnpm` commands use the exact 11.x version declared in `package.json`. Keep that pin current with the latest pnpm 11 release rather than using a floating range.
- **Docker Engine 24+** with Docker Compose v2.
- **openssl** on macOS, Linux, or WSL; Windows users can use the PowerShell keygen script.
- **Poppler and libxml2 command-line tools** (optional, test-only). The company PDF export specs read the rendered PDF back with `pdftotext`, `pdfinfo`, and `pdffonts`, and parse the exported XMP with `xmllint`. Without them those specs skip with an install hint; the rest of `pnpm test` is unaffected.

```bash
sudo apt-get install -y poppler-utils libxml2-utils   # Debian/Ubuntu/WSL
brew install poppler                                  # macOS — xmllint ships with the OS
```

## 1. Clone And Install

```bash
git clone https://github.com/Weavestream/Weavestream.git
cd Weavestream
pnpm install
```

## 2. Seed `.env`

```bash
cp .env.example .env
./scripts/keygen.sh >> .env
```

Then edit `.env`:

- Delete the `REPLACEME` rows. The keygen output appended at the bottom supersedes them.
- Replace the placeholder `REPLACEME` inside `DATABASE_URL` and `REDIS_URL` with the generated `POSTGRES_PASSWORD` and `REDIS_PASSWORD` values.
- For local `pnpm dev`, point URLs at the host-mapped ports from `compose.build.yml`:

```env
DATABASE_URL=postgresql://weavestream:<pw>@localhost:5434/weavestream
REDIS_URL=redis://:<pw>@localhost:6381/0
```

The storage defaults `FILE_STORAGE_DIR=./data/files` and `BACKUP_STORAGE_DIR=./data/backup` are anchored to the monorepo root by `resolveDataDir`, even though `pnpm` launches each app from its own package directory. The API and worker therefore share one local storage path without per-developer overrides.

Use absolute paths only if you want development data outside the repository.

## 3. Start Dependencies

```bash
docker compose -f compose.yml -f compose.build.yml up -d postgres redis
pnpm prisma:migrate
```

`compose.build.yml` adds the host port bindings needed for local development and build overrides for the Weavestream services.

## 4. Run The Dev Servers

```bash
pnpm dev
```

This runs `apps/web`, `apps/api`, and `apps/worker` in watch mode.

The worker loads API code from the API's build output (`@weavestream/api/<entry>` → `apps/api/dist/public/`). Under `pnpm dev`, the API's watch build writes that output, and the worker restarts when it changes. The API's watch build overwrites `apps/api/dist` in place instead of deleting it first (`deleteOutDir: false` in `apps/api/nest-cli.json`), so the worker can start from the previous build while the API compiles; only `pnpm --filter @weavestream/api build` starts from an empty `dist`. On a fresh clone, or to run the worker on its own, run that build first.

| Service | Local URL |
|---|---|
| Web UI | `http://localhost:3000` |
| API | `http://localhost:4000` |

### Accessing the dev server from another device

To open the dev UI from another device on your LAN (e.g. testing on a phone), set `WEB_ALLOWED_DEV_ORIGINS` in `.env` to the host or `host:port` you browse to — comma-separate multiple entries:

```env
WEB_ALLOWED_DEV_ORIGINS=192.168.1.88,my-laptop.local
```

Without it, Next.js blocks dev resources (HMR, `/_next/static`) for non-localhost origins and the bundle never finishes hydrating, which silently breaks form submission. This setting is ignored in production builds.

## 5. Bootstrap An Admin

In a second terminal:

```bash
pnpm --filter @weavestream/api cli create-admin
```

## Common Tasks

```bash
pnpm lint               # repo-wide ESLint
pnpm typecheck          # tsc --noEmit everywhere (builds apps/api first;
                        # the worker checks against its declarations)
pnpm test               # Jest plus package-level test scripts (builds
                        # apps/api first; the worker specs load its output)
                        # PDF inspection specs skip without poppler-utils/
                        # libxml2-utils; set WEAVESTREAM_REQUIRE_PDF_TOOLS=1
                        # to make a missing binary a failure (CI does).
pnpm audit              # prod-only, high-severity audit

pnpm prisma:migrate     # prisma migrate dev
pnpm prisma:deploy      # production migrate, same command the api container runs
pnpm prisma:generate    # regenerate @prisma/client
```

## Building Images Locally

```bash
docker compose -f compose.yml -f compose.build.yml build
docker compose -f compose.yml -f compose.build.yml up -d
```

This exercises the same Dockerfiles used by release builds. Tag collisions with published images are avoided because the override uses `image: weavestream-<svc>:dev`.

## Submitting A Change

1. Branch off `main`.
2. Make your changes. Add tests when behaviour has a clear contract.
3. Run `pnpm lint && pnpm typecheck && pnpm test`.
4. Add an entry to the `## [Unreleased]` section of [docs/overview/changelog.md](https://github.com/Weavestream/Weavestream/blob/main/docs/overview/changelog.md).
5. Open a PR. CI runs the same checks plus Docker builds for all three images.

See [CONTRIBUTING.md](https://github.com/Weavestream/Weavestream/blob/main/CONTRIBUTING.md) for licensing notes and review expectations.

## Shared Web Controls

Radio and checkbox option cards use `RadioOption` and `CheckboxOption` from `apps/web/src/components/ui`. Their appearance is defined by the `.ws-choice` classes in `apps/web/src/app/globals.css`: selected cards have an accent border and soft accent fill, and the native indicator stays visible. Use `Checkbox` for bare inline checkboxes. Consumer classes may adjust layout, but must not override border, fill, or focus styling. See the repository's `AGENTS.md` for the full UI rules.

## Markdown Editor Dependencies

CodeMirror relies on shared object identity for extensions and syntax trees. `pnpm-workspace.yaml` pins `@codemirror/state`, `@codemirror/language`, `@lezer/common`, and `@lezer/lr` to keep a single version of each. Review these pins together when updating CodeMirror; duplicate copies can break editor startup or syntax highlighting.
