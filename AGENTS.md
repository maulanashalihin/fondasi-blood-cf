# AGENTS.md — fondasi-blood-cf

Guidelines for AI coding agents working in this repository. Read this
before adding code; the README documents features and deployment,
this file keeps new code structurally consistent. The port history
and probe evidence lives in `RESEARCH-CF.md` — read the port log
section before changing anything about the wasm entry, the Shim
image protocol, or write transport.

## Stack

- **Blood v0.0.25+, Blood workspace, two members.** Root package
  `fondasi_blood` (the app; also builds the native single binary)
  and `tools/fondasi-cf` package `fondasi_cf` (the Cloudflare
  Workers wasm entry). Grants live only in `workspace.blood`.
  Deps: `http` (its `html` submodule provides `html.Buffer` /
  `html.Html`) and `bsqlite` (pkg/bsqlite, pure Blood).
- **Two hosts, one dispatch.** Native: `http.Exchange` +
  `WorkerLane` (`FondasiRoutes` reactor-inline static `/health` +
  assets; DB routes on `FondasiWorker`). Cloudflare: JS host →
  one Durable Object → one synchronous `fondasi_handle` export
  (`FondasiAppTest` lane, `http.call`). All three lanes share
  `dispatch_worker` — never fork dispatch logic per host.
- **SQLite** through the shareable `Shim` service
  (`src/db/shim.blood`, implemented by `Shim.Bsql` in
  `src/db/bsqlite_shim.blood` over pkg/bsqlite): one
  mutex-serialized connection; the linear Database lives in a
  `std.hot` shared box inside the layer's Mutex slot. Native mode
  (`Shim.Bsql(false)`) opens files and switches connections by
  path like the old C shim. Image mode (`Shim.Bsql(true)`, CF)
  seeds a MemFs file from the DO-stored image and exports it back
  on close. No ORM, no codegen, no C FFI anywhere.
- **Writes** go through `WriteTransport` (`src/db/writer.blood`):
  `Channel(sink)` = group-commit writer actor (native/tests);
  `Direct(path)` = synchronous per-job execution (CF entry).
  Helpers are named `*_via` and take the transport by `move`;
  handler call sites pass `wsink.duplicate()`.
- **Server-rendered HTML** via `html.Buffer` → `html.Html`.
  User data only through `b.text`/`b.attr` (auto-escaped); raw
  strings are for markup this package wrote itself.
- **Brand parity with fondasi-rust, one deliberate difference:** the
  slab in the brand mark/favicon is Blood red `#FF0000` (Rust orange
  `#F46623`). The favicon artwork is otherwise byte-identical to
  Rust's (472B, served at `/static/favicon.svg`); the inline brand
  mark in `templates/layout.blood` follows the same red.

## Layout (hard rules)

1. **App sources live in `src/`** (root `package.blood`,
   namespace `fondasi_blood`): handlers `src/handler/<domain>.blood`,
   DB access `src/db/<domain>.blood`, auth `src/auth/`,
   cross-cutting `src/middleware/`, rendering `src/templates/`.
   Composition (the single route registry + thin dispatch) is
   `src/handler/router.blood` only: `FondasiRoutes`,
   `FondasiWorker`, `FondasiAppTest` share `dispatch_worker`.
   Route ids are unique per path — an alias path needs its own id
   and dispatch arm. New domain = `src/db/<domain>.blood` (+ a
   Shim op in `src/db/shim.blood`/`bsqlite_shim.blood` when the
   query shape is new) + `src/handler/<domain>.blood` + page
   functions in `src/templates/pages/<page>.blood` + checks in
   `src/validate.blood` + one route id/arm in
   `src/handler/router.blood` (both registrations). Never register
   routes anywhere else — the CF entry must not grow its own routing.
2. **Cloudflare member layout:** wasm entry + bridges only in
   `tools/fondasi-cf/src/main.blood`; JS host only in
   `tools/fondasi-cf/cf/` (`src/index.js` Worker+DO, `wrangler.toml`,
   `build.sh`, `local-test.mjs`). `cf/src/app.wasm` is a gitignored
   build artifact — never commit it. The CF package depends on
   `fondasi_blood` by workspace name; cross-package needs are `pub`
   (`FondasiAppTest`, `Shim.Bsql`, `WriteTransport`,
   `release_write_transport`, `consume_write_reply`, `Config` fields).
3. **All DB access lives in `src/db/`** as one typed function per
   query (see `src/db/todos.blood`). Reads are direct `Shim` calls
   with SQL prepared per op in `Shim.Bsql`; writes are `WriteJob`s
   submitted via `submit_via` (`*_via` helpers). Owner-scoping
   (`AND user_id = ?`) belongs in SQL, not handler checks. Handlers
   never build SQL strings by hand; the only SQL outside
   `Shim.Bsql` is the migration consts and bookkeeping queries in
   `src/db/migrations.blood`. List reads are paginated
   (`LIMIT ? OFFSET ?` newest-first + a `COUNT` — `PER_PAGE` lives
   in the handler); never fetch-all to render a page or compute
   stats. Enhanced mutation responses return the first page.
4. **Migrations are consts in `src/db/migrations.blood`**, registered
   in order in `all_migrations()`. Never edit an applied migration —
   add the next `MIGRATION_N`.
5. **Env is read once, in `src/config.blood`** (`load_config`,
   fail-fast) for native. The CF entry builds `Config` from the
   JS-supplied env block in `cf_config` (`tools/fondasi-cf`) —
   that is the CF twin of `load_config`; keep the two in sync for
   shared fields. Never read `std.sys.Env` in handlers.
6. **Every POST form carries the hidden `csrf_token`** field
   (`hidden_csrf` helper). CSRF is enforced only in prod
   (`APP_ENV=prod`); tests run dev — do not weaken the prod check
   to make a test pass. (The CF entry runs prod.)
7. **Validation lives in `src/validate.blood`**: shape first, then
   DB. Errors re-render the form (422) with the banner and preserved
   input; enhanced posts return the fragment with the banner inside
   it (200) — never a bare 4xx the UI cannot show.
8. **Pages always render through `layout(...)`** so nav stays
   auth-aware and flash/CSRF meta survive. GET = full page;
   `wants_partial(req)` = fragment only, same handler. Forms keep
   `method`+`action` so everything works with JS disabled. (The CF
   wire marshal is text: request/response bodies cross as strings —
   keep new routes text-bodied unless you also extend the marshal.)
9. **App shell conventions (authed pages)** — `app_layout(...)` is
   the one authed shell (sidebar / mobile drawer / sticky topbar);
   feature pages render a body into it, never a second chrome.
   Alpine + HTMX from unpkg (SRI pinned in `head_block`): state in
   the `fondasiShell` component in `APP_JS` (`src/assets.blood`) —
   `drawer` plus toast stack (`success|error|info|loading`, 4.2s
   auto-dismiss, max 5). Account items go in `account_menu()`
   (`templates/layout.blood`) as menu items, never new footer
   buttons. Flash arrives as toasts (kind|msg cookie, base64url);
   no inline banners. Trap: `html.Buffer.open` drops `@`-prefixed
   and mid-colon attribute names (`hx-on:click`) — emit those via
   `raw_trusted` markup, escaping user data with `attr_escape`
   first. CSP mirrors fondasi-rust (unpkg + `'unsafe-eval'` for
   Alpine, no inline scripts; theme boot is `/static/theme.js`).
   Assets are content-fingerprinted (`asset_path` in
   `src/assets.blood`, immutable cache). Styling is Tailwind v4
   over the beUI token layer (`web/assets/input.css`):
   `./scripts/dev.sh css` (needs bun) recompiles to
   `src/generated_css.blood` (committed, CI drift-checked);
   `./scripts/dev.sh favicon` embeds `public/favicon.svg` the same
   way. Never hand-edit generated files.
10. **Machine group** (route ids 27–43, public files 44, Google
    OAuth 45–46): Bearer JSON API, device flow, SSE `/events`,
    bench harness (native-only in practice: bench is gated by
    `ENABLE_BENCH`, SSE hub/ticker are native provides — the CF
    entry provides neither). Machine routes skip CSRF and sit on
    the auth rate limiter. Deliberate deviations: duplicate
    register gets anti-enumeration copy; no email verification /
    password reset; on CF the Google OAuth client is stubbed
    (`http.Client.Stub`) and `/public/*` is not served by Blood.

## Cloudflare entry rules (do not break)

- **No `fork`/`scope`/task joins in `tools/fondasi-cf`.** Proven
  on v0.0.25: forked channel workers never schedule from a plain
  wasm export (all layers, `all{}`, JSPI — see `RESEARCH-CF.md`).
  CF writes must stay on `WriteTransport.Direct`. If you think
  tasks are needed, reproduce the minimal probe first.
- **Image protocol:** JS loads image from DO storage → passes it
  in → Blood `import_image`, `init_db("/cfdb")`, dispatch,
  `export_image` → JS stores the new image *before* responding.
  Any stage failure (negative return, wasm trap) must leave the
  stored image untouched. Never answer 200 before `storage.put`.
- **Bridges are the only wasm imports:** `env.cf_now_ns` (u64 ns)
  and `env.cf_random_fill(ptr,len)`. New host needs go through
  `CfHost` extern service + JS implementations + `ffi.symbols`
  in `tools/fondasi-cf/package.blood` — and must not leak into
  the native package (that is why the entry is a separate member).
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
  Workers: full-cost hash/verify succeeds there.)
- Rate limit: 30 auth attempts/minute fixed window, global per
  process/isolate (atomics in the Worker/Test layers; on CF it
  resets with the isolate — documented swap point, not per-IP).

## Commands

- Native human: `./scripts/dev.sh dev` (watch-reload foreground).
  Agent: `guard` first, then `dev-bg`, `status`, `logs`, `smoke`,
  `stop`, `restart`, `reset`, `url`. After editing `.blood`, run
  `restart` (rebuilds). Never run two servers.
- Verify before finishing: `./scripts/dev.sh check` (workspace
  `blood check`) and `./scripts/dev.sh test` green (74 tests).
  New features add tests: unit tests at the bottom of the module
  they exercise; e2e in `src/handler/<area>_tests.blood`
  (register → act → assert via `http.call` on `FondasiAppTest`).
  When the change touches the CF entry, the Shim image protocol,
  or write transport, also run the harness below.
- CF build + local test:
  `./tools/fondasi-cf/cf/build.sh` then
  `bun tools/fondasi-cf/cf/local-test.mjs` — must print
  `LOCALTEST PASS` (register/session/todos + restart persistence).
- CF deploy: from `tools/fondasi-cf/cf/`,
  `CLOUDFLARE_ACCOUNT_ID=<id> wrangler deploy` (or `cf` CLI auth).
  After deploying, curl the live URL end-to-end (health, register
  with CSRF cookie+token, create todo, re-GET). A readable
  `cf/`-side failure is a 502 with the stage/exception — check
  `wrangler tail` before guessing.
- CI is Linux-only (`.github/workflows/ci.yml`): CSS drift ->
  check -> test -> coverage upload (reachability coverage via
  `scripts/coverage_lcov.py`; a function with no test reachability
  outside its allowlist fails the gate). Run `./scripts/dev.sh coverage`.
- Clock: native `now_ms()` is monotonic-since-boot; the CF clock
  bridge returns wall ns, so on CF `now_ms()` is epoch-like —
  intentional (persisted expiries must survive isolates). Never
  compare the two across targets or feed either to calendar
  formatting without the existing guards.
- Toolchain: Blood **v0.0.25+** (pinned via `scripts/dev.sh` and
  `package.lock`). For Blood syntax beyond repo patterns consult
  the pinned toolchain docs (`share/skill/`) — never guess APIs.

## Style

- Boring over clever; keep changes minimal; delete dead code
  instead of leaving shims (the C FFI shim was deleted, not kept).
- Match surrounding Blood idioms (`let` locals mutable until
  borrowed; `mut`/`move`/`view` call-site conventions — let
  `blood check` guide you, especially linear `Sink`/`Task` values
  and closure capture ceilings).
- No emojis in UI copy. Behavior lives in `APP_JS`, styles in
  `APP_CSS`/input.css; token-only colors via `var(--…)`.
- Log every non-trivial change in `RESEARCH-CF.md` (dated one-liners
  with evidence) in the same commit, and commit per verified step.
