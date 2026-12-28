# AGENTS.md — fondasi-blood-cf

Guidelines for AI coding agents working in this repository. Read this
before adding code; the README documents features and deployment,
this file keeps new code structurally consistent. The engineering
log lives in `RESEARCH-CF.md` — read the port log section before
changing anything about the wasm entry, the Shim image protocol,
or the write transport.

## Stack

- **Blood v0.0.25+, Blood workspace, two members** (root package
  `fondasi_blood` = the app; `tools/fondasi-cf` package
  `fondasi_cf` = Cloudflare wasm entry). Grants live only in
  `workspace.blood`. Deps: `http` (`html.Buffer`/`html.Html`) and
  `bsqlite` (pkg/bsqlite, pure Blood). No C FFI anywhere.
- **One dispatch, two hosts.** The shared lane is `FondasiAppTest`
  (`http.App` + `http.call` → `dispatch_worker`): the CF entry
  calls it per request, the test suite calls it in-process. Never
  fork dispatch or routing logic per host.
- **Serving:** JS Worker → single Durable Object (`FondasiDb`,
  `tools/fondasi-cf/cf/src/index.js`) → one synchronous
  `fondasi_handle` wasm call per request. `/health` is answered by
  the JS host (`ok\n`); everything else goes through Blood.
- **SQLite** via the shareable `Shim` service (`src/db/shim.blood`).
  On CF the implementation is `DosqlShim` (in the CF entry file):
  every op is one `cf_do_sql` host call over `ctx.storage.sql`
  (synchronous; tagged cells both ways — see the entry file
  header). Tests use `Shim.Bsql(false)` from
  `src/db/bsqlite_shim.blood` (file mode: MemFs or real FS by
  path; `":memory:"` opens an in-memory volume; the linear
  Database lives in a `std.hot` shared box in the Mutex slot).
  No ORM, no codegen.
- **Writes** go through `WriteTransport` (`src/db/writer.blood`):
  `Direct(path)` = synchronous per-job execution (CF entry);
  `Channel(sink)` = group-commit writer actor (tests). Helpers are
  named `*_via`, take the transport by `move`, and handler call
  sites pass `wsink.duplicate()`.
- **Server-rendered HTML** via `html.Buffer` → `html.Html`. User
  data only through `b.text`/`b.attr` (auto-escaped); raw strings
  are for markup this package wrote itself.

## Layout (hard rules)

1. **App sources live in `src/`** (namespace `fondasi_blood`):
   handlers `src/handler/<domain>.blood`, DB access
   `src/db/<domain>.blood`, auth `src/auth/`, cross-cutting
   `src/middleware/`, rendering `src/templates/`. The single route
   registry + thin dispatch is `src/handler/router.blood` only
   (`FondasiRoutes`, `FondasiWorker`, `FondasiAppTest` share
   `dispatch_worker`). Route ids are unique per path — an alias
   needs its own id and dispatch arm. New domain =
   `src/db/<domain>.blood` (+ Shim op in `src/db/shim.blood` /
   `bsqlite_shim.blood` when the query shape is new) +
   `src/handler/<domain>.blood` + pages in
   `src/templates/pages/<page>.blood` + checks in
   `src/validate.blood` + one route id/arm in
   `src/handler/router.blood` (both registrations). Never register
   routes anywhere else — the CF entry must not grow routing.
2. **Cloudflare member layout:** wasm entry + bridges only in
   `tools/fondasi-cf/src/main.blood`; JS host only in
   `tools/fondasi-cf/cf/` (`src/index.js`, `wrangler.toml`,
   `build.sh`, `local-test.mjs`). `cf/src/app.wasm` is a gitignored
   build artifact — never commit it. Cross-package needs are `pub`
   (`FondasiAppTest`, `Shim.Bsql`, `WriteTransport`,
   `release_write_transport`, `consume_write_reply`, `Config` fields).
3. **All DB access lives in `src/db/`** as one typed function per
   query (see `src/db/todos.blood`). Reads are direct `Shim` calls
   with SQL prepared per op in `Shim.Bsql`; writes are `WriteJob`s
   submitted via `submit_via`. Owner-scoping (`AND user_id = ?`)
   belongs in SQL, not handler checks. Handlers never build SQL by
   hand; the only SQL outside `Shim.Bsql` is the migration consts
   and bookkeeping queries in `src/db/migrations.blood`. List reads
   are paginated (`LIMIT ? OFFSET ?` + `COUNT` — `PER_PAGE` in the
   handler); never fetch-all to render a page or compute stats.
4. **Migrations are consts in `src/db/migrations.blood`**, registered
   in order in `all_migrations()`. Never edit an applied migration —
   add the next `MIGRATION_N`.
5. **Config:** the CF entry builds `Config` in `cf_config`
   (`tools/fondasi-cf/src/main.blood`) from the JS-supplied env
   block — that is the single config source on CF. Handlers receive
   `Config`; never read `std.sys.Env` in handlers. New config key =
   field in `Config` + env parsing in `cf_config` + README row.
6. **Every POST form carries the hidden `csrf_token`** field.
   CSRF is enforced in prod (`APP_ENV=prod`, as on CF); tests run
   dev — do not weaken the prod check to make a test pass.
7. **Validation lives in `src/validate.blood`**: shape first, then
   DB. Errors re-render the form (422) with banner + preserved
   input; enhanced posts return the fragment with the banner (200).
8. **Pages render through `layout(...)`** so nav stays auth-aware
   and flash/CSRF meta survive. GET = full page; `wants_partial`
   = fragment, same handler. Forms keep `method`+`action`. The CF
   wire marshal is text — keep new routes text-bodied unless you
   also extend the marshal in step with the JS host.
9. **App shell:** `app_layout(...)` is the one authed shell;
   feature pages render a body into it, never a second chrome.
   Alpine + HTMX from unpkg (SRI pinned): state in `fondasiShell`
   (`APP_JS` in `src/assets.blood`) — drawer + toast stack
   (`success|error|info|loading`). Account items go in
   `account_menu()` as menu items. Flash arrives as toasts
   (kind|msg cookie); no inline banners. Trap: `html.Buffer.open`
   drops `@`-prefixed and mid-colon attribute names — emit those
   via `raw_trusted`, escaping user data with `attr_escape` first.
   CSP mirrors fondasi-rust (unpkg + `'unsafe-eval'`, no inline
   scripts). Assets are content-fingerprinted (`asset_path`,
   immutable cache). Styling is Tailwind v4 over beUI tokens
   (`web/assets/input.css`); `./scripts/dev.sh css` (bun)
   regenerates `src/generated_css.blood`; `./scripts/dev.sh favicon`
   embeds `public/favicon.svg`. Never hand-edit generated files.
10. **Machine group** (route ids 27–43, public files 44, Google
    OAuth 45–46): Bearer JSON API, device flow, SSE `/events`,
    bench harness (`ENABLE_BENCH`, off). Machine routes skip CSRF
    and sit on the auth rate limiter. On CF: Google OAuth client
    is stubbed, `/public/*` is not served by Blood, SSE has no
    hub/ticker provides.

## Cloudflare entry rules (do not break)

- **No `fork`/`scope`/task joins in `tools/fondasi-cf`.** Proven
  on v0.0.25: forked channel workers never schedule from a plain
  wasm export (all layers, `all{}`, JSPI — see `RESEARCH-CF.md`).
  CF writes stay on `WriteTransport.Direct`. If you think tasks
  are needed, reproduce the minimal probe first.
- **DO SQL protocol:** Blood never references storage directly;
  all SQL crosses `cf_do_sql` and the JS host must fully consume
  each cursor synchronously (`.raw().toArray()`), take
  `rowsWritten` for changes, and get last rowid via
  `SELECT last_insert_rowid()` (the cursor has no such property).
  `BEGIN` is rejected by DO SQL — never emit it; rely on per-exec
  implicit transactions and single multi-statement execs (see
  `init_db_do`). Shim `begin/commit/rollback` are no-ops on this
  backend; `import_image`/`export_image` are retired no-ops.
- **Bridges are the only wasm imports:** `env.cf_now_ns` (u64 ns),
  `env.cf_random_fill(ptr,len)`, and `env.cf_do_sql` (SQL over DO
  storage, see DO SQL protocol above). New host needs go through
  `CfHost` + JS implementations + `ffi.symbols` in
  `tools/fondasi-cf/package.blood`, and must not leak into the
  app package (that is why the entry is a separate member).
- **Secrets/account ids are never committed.** Deploy selects the
  account with `CLOUDFLARE_ACCOUNT_ID` from the environment.
  `wrangler.toml` carries only non-secret vars (`APP_ENV`).
- Response wire format (`status\ncontent_type\nheaders\n
  ---BODY---\nbody`, lengths packed in the i64 return) is a
  contract between `tools/fondasi-cf/src/main.blood` and
  `cf/src/index.js` — change both together, keep the local
  harness (`cf/local-test.mjs`) green.

## Auth invariants (do not break)

- Passwords: argon2id PHC string; `verify_password` reads cost
  params from the stored string. `hash_password` /
  `verify_password` (`src/auth/password.blood`) are the only
  password crypto call sites (`std.crypto` is unaudited upstream).
- Sessions: cookie carries the raw 256-bit token; DB stores only
  `sha256(token)`. Logout deletes the row. Expiry checked in SQL.
- Unknown-email login still runs a full argon2id verify against
  `DUMMY_HASH` — keep timing uniform. (Verified affordable on
  Workers at full cost.)
- Rate limit: 30 auth attempts/minute fixed window, global per
  isolate (atomics in the App/Test layers; resets with the
  isolate — documented swap point, not per-IP).

## Commands

- **Native dev manager (`./scripts/dev.sh`)** — manage the
  native server only through it; never run `.fondasi-blood/app`
  by hand or signal the pidfile PID directly. State lives in
  gitignored `.fondasi-blood/` (`app` binary, `dev.pid`,
  `dev.log`); `.env` is parse-loaded (real environment wins) and
  the URL is `http://127.0.0.1:${PORT:-8082}` (`dev.sh url`).
  - `dev` — foreground: check + build + serve, watches `src/`,
    `web/assets/input.css`, `public/favicon.svg`; rebuilds on
    change (CSS/favicon regen when those inputs change),
    restarts the server on success and keeps the old one on
    build failure. Ctrl+C stops it.
  - `dev-bg` — build and detach; writes `dev.pid`, waits for
    `/health`. Fails if a managed server already runs (use
    `restart`) or the port already serves HTTP.
  - `status` / `logs [--follow]` / `url` — inspect pid, URL,
    and health (plus last log lines: 3 for `status`, 50 or a
    follow tail for `logs`; `status` cleans a stale pidfile).
  - `restart` / `stop` — `stop` SIGTERMs the verified managed
    pid, waits ~3s, then SIGKILLs and removes the pidfile;
    `restart` is stop + `dev-bg`.
  - `reset` — stop, delete the DB at `$DB_PATH` (default
    `./data/app.db`, plus `-shm`/`-wal`; skipped for
    `:memory:`), then `dev-bg` so migrations re-run.
  - `guard` / `smoke` — agents run `guard` before starting
    (fails if a managed server runs or the port serves foreign
    HTTP: reuse it or stop it, never double-start); after
    `dev-bg`, `smoke` exercises anon -> register -> signed-in
    home -> login bounce -> todos against the running server.
- This native lifecycle is separate from Cloudflare local dev:
  CF uses `cf/build.sh` (the wasm must exist before
  `wrangler dev`) + `wrangler dev`, with local state in
  `cf/.wrangler/`.
- Verify before finishing: `./scripts/dev.sh check` (workspace
  `blood check`) and `./scripts/dev.sh test` green (75 tests).
  New features add tests: unit tests at the bottom of the module
  they exercise; e2e in `src/handler/<area>_tests.blood`
  (register → act → assert via `http.call` on `FondasiAppTest`).
- CF build + local test (required when touching the entry, the
  Shim image protocol, or write transport):
  `./tools/fondasi-cf/cf/build.sh` then
  `bun tools/fondasi-cf/cf/local-test.mjs` — must print
  `LOCALTEST PASS` (register/session/todos + restart persistence).
- CF deploy: from `tools/fondasi-cf/cf/`,
  `CLOUDFLARE_ACCOUNT_ID=<id> wrangler deploy`. After deploying,
  verify the live URL end-to-end (health, register with CSRF
  cookie+token, create todo, re-GET). CF-side failures surface as
  502 with the stage/exception — check `wrangler tail` first.
- CI is Linux-only (`.github/workflows/ci.yml`): CSS drift ->
  check -> test -> coverage upload (reachability coverage via
  `scripts/coverage_lcov.py`; a function with no test reachability
  outside its allowlist fails the gate). Run `./scripts/dev.sh coverage`.
- Clock: `now_ms()` semantics differ per host (tests: monotonic
  via `Clock.Live`; CF bridge: wall ns, so persisted expiries
  survive isolates — intentional). Never feed either to calendar
  formatting without the existing guards.
- Toolchain: Blood **v0.0.25+** (pinned via `scripts/dev.sh` and
  `package.lock`). For Blood syntax beyond repo patterns consult
  the pinned toolchain docs (`share/skill/`) — never guess APIs.

## Style

- Boring over clever; keep changes minimal; delete dead code
  instead of leaving shims.
- Match surrounding Blood idioms (`let` locals mutable until
  borrowed; `mut`/`move`/`view` call-site conventions — let
  `blood check` guide you, especially linear `Sink` values and
  closure capture ceilings).
- No emojis in UI copy. Behavior lives in `APP_JS`, styles in
  `APP_CSS`/input.css; token-only colors via `var(--…)`.
- Log every non-trivial change in `RESEARCH-CF.md` (dated
  one-liners with evidence) in the same commit, commit per
  verified step, and push to the `cf` remote's `main`
  (`git push cf experiment/bsqlite-wasm:main` from this checkout,
  or work in a clone of fondasi-blood-cf).
