# fondasi-blood-cf

Fullstack app (auth + todos/notes + JSON API) written in
[Blood](https://blood-lang.org), compiled to WebAssembly and
deployed on **Cloudflare Workers + Durable Objects**.

**Live demo:** [fondasi-blood.bisnis-maulanashalihin.workers.dev](https://fondasi-blood.bisnis-maulanashalihin.workers.dev) —
open it, register any email/password, and try the todos app.
(Public demo instance; its data persists in the Durable Object.)

## How it runs on Cloudflare

```
Browser
  -> Worker (tools/fondasi-cf/cf/src/index.js)
     -> Durable Object "app" (class FondasiDb)
        1. loads the DB image from DO storage ("img" key)
        2. marshals env + request (method/path/headers/body) + image
           into wasm buffers, calls fondasi_handle(...) once
        3. stores the exported image back — before answering
        4. parses status/headers/body out of the response buffer
     <- Response
```

- The wasm module runs the whole app per request: routing,
  handlers, templates, validation, SQL. The JS host only marshals
  bytes at the boundary and persists the DB image.
- The database is bsqlite (pure Blood) held in an in-memory image;
  the Durable Object owns that image in its storage between
  requests, so data survives isolate eviction and redeploys.
- Writes execute synchronously in their own transaction
  (`WriteTransport.Direct`): Blood wasm tasks do not schedule a
  forked writer from a plain export in toolchain v0.0.25
  (see `RESEARCH-CF.md`).
- The wasm has exactly two host imports, bridged from JS:
  `cf_now_ns` (clock) and `cf_random_fill` (entropy). No JSPI needed.
- `/health` is answered by the JS host directly (`ok\n`, no DB work).

## Database

The database is a single SQLite file powered by **bsqlite**
(pkg/bsqlite, a pure-Blood SQLite engine — no C dependencies,
same on-disk format as SQLite). Application code never touches
SQL directly: every query goes through the `Shim` service
(`src/db/shim.blood`), implemented by `Shim.Bsql`
(`src/db/bsqlite_shim.blood`) with one prepared statement per
operation and owner-scoping (`AND user_id = ?`) in the SQL itself.

On Cloudflare the file does not exist as a file — it travels as a
byte **image** owned by the Durable Object:

1. JS loads the image from DO storage (key `"img"`; empty on first run).
2. Blood imports it into an in-memory filesystem and opens it with
   bsqlite (`Shim.Bsql(true)` image mode, MemFs file `/cfdb.sqlite`).
3. `init_db` runs: pending migrations are applied forward-only
   (embedded consts in `src/db/migrations.blood`, checksum-tracked
   in `schema_migrations`). This check runs per request — cheap,
   and it is what makes a fresh image and a migrated image behave
   identically.
4. The request dispatches: reads run directly; writes execute via
   `WriteTransport.Direct`, one transaction per job
   (begin → job → commit), replying only after commit.
5. Blood closes the DB (WAL checkpoint) and exports the whole
   image back; JS stores it with `storage.put` **before**
   responding. A failed stage or a wasm trap leaves the stored
   image untouched — the next request retries from the last good one.

Consequences, all deliberate at this scale:

- **Durable**: data survives isolate eviction and redeploys
  (verified live: login + todos intact after a second deploy).
- **Consistent**: one DO serializes all requests, so there is
  exactly one writer at a time — matching the single-writer design.
- **Cost**: the whole image is copied in/out per request
  (~90 KB for a fresh migrated DB), and buffers are capped in the
  JS host (1 MB response, image + 4 MB). If data grows large, the
  next step is a DO-SQL/D1-backed `Shim` instead of image copies.
- **Backup**: DO storage *is* the database of record. There is no
  file-backup flow in this repo (no `.backup` equivalent); snapshot
  the DO storage externally if you need point-in-time copies.
- **Local/tests**: the Bun harness (`cf/local-test.mjs`) simulates
  restart persistence by feeding a fresh wasm instance the
  exported image; the Blood test suite uses file mode
  (`Shim.Bsql(false)`) against MemFs/real temp files.

## Features

- Auth: register / login / logout, argon2id passwords, remember-me
  sessions (only SHA-256 of the token stored), CSRF double-submit
  (enforced in prod), auth rate limiting, security headers,
  dummy-hash timing equalization for unknown emails.
- Todos: per-user, server-rendered pages that work without JS,
  HTMX/Alpine enhancements, paginated, owner-scoped in SQL.
- Profile + password change, admin user overview, named API-key
  management (raw key shown once).
- Machine API: Bearer JSON API (`/api/v1/todos|notes`), RFC 8628
  device flow (`/device` + `/api/v1/device/start|token`).
- Embedded fingerprinted CSS/JS/favicon; `/health` (static) and
  `/healthz` (DB ping) endpoints.

## Prerequisites

- Blood v0.0.25+ toolchain (`~/.blood`), Clang 16+ / Xcode CLT,
  `wasm-ld` for the wasm link.
- Bun (local test harness) and wrangler logged in
  (`wrangler login`, or the `cf` CLI) for deploy.

## Develop

```sh
# Build the wasm entry -> tools/fondasi-cf/cf/src/app.wasm (gitignored)
./tools/fondasi-cf/cf/build.sh

# Local end-to-end harness: register -> session -> create todo ->
# isolate restart via exported image. Must print LOCALTEST PASS.
bun tools/fondasi-cf/cf/local-test.mjs

# Run the real Worker locally in workerd:
cd tools/fondasi-cf/cf && wrangler dev

# Blood check + test suite (74 tests):
./scripts/dev.sh check
./scripts/dev.sh test
```

Edit → rebuild (`cf/build.sh`) → re-run the harness. After changes
to Blood code, the wasm must be rebuilt before testing or deploying —
`app.wasm` is a build artifact.

## Deploy

```sh
./tools/fondasi-cf/cf/build.sh
cd tools/fondasi-cf/cf
CLOUDFLARE_ACCOUNT_ID=<your-account-id> wrangler deploy
```

With multiple Cloudflare accounts, select one via the env var —
never commit an account id or any secret. Live URL:
`https://fondasi-blood.<your-subdomain>.workers.dev`. The Durable
Object class is SQLite-backed (migration v1 in `cf/wrangler.toml`);
redeploys keep DO storage.

Verify after deploying: `GET /health` returns `ok`, then register
through the browser (or curl with the CSRF cookie + hidden
`csrf_token` field), create a todo, reload — it must persist.

Config comes from wrangler `[vars]` / secrets, passed per request:

| Var | Meaning |
|---|---|
| `BASE_URL` | public origin; defaults to the request origin |
| `APP_ENV` | `prod` in `wrangler.toml` (CSRF + Secure cookies on) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | leave empty in v1 (see limits) |

## Repository layout

Blood workspace (`workspace.blood`) with two members:

- **`.` — `fondasi_blood`**: the app. `src/handler/` routes and
  dispatch, `src/db/` data layer (Shim service + bsqlite
  implementation, migrations, write transport), `src/auth/`,
  `src/middleware/`, `src/templates/`, `src/assets.blood`.
- **`tools/fondasi-cf` — `fondasi_cf`**: the wasm entry
  (`src/main.blood`: JS bridges + `fondasi_handle` export) and the
  JS host (`cf/src/index.js`, `cf/wrangler.toml`, `cf/build.sh`,
  `cf/local-test.mjs`).

`RESEARCH-CF.md` is the dated engineering log for the port
(decisions and probe evidence).

## Known limits (v1)

- **Google OAuth is off**: the entry provides the stub HTTP client;
  leave `GOOGLE_*` empty. Wiring an OAuth fetch bridge is the follow-up.
- **`/public/*` hand files are not served** by the Blood lane;
  serve them as Workers static assets in front of the Worker if needed.
- **Bodies are text** (urlencoded forms / JSON — all current routes).
- **One DO serializes all traffic** — deliberate (single-writer
  design, image consistency); whole DB image is copied in/out per
  request, fine at starter scale.
- **Writes commit per job** (no group batching on CF).
- **SSE `/events`** has no live hub/ticker on CF yet.

## License

MIT — see [LICENSE](LICENSE).
