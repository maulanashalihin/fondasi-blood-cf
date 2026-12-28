# fondasi-blood-cf

Fullstack starter app (auth + todos/notes CRUD + JSON API) written in
[Blood](https://blood-lang.org), deployed on **Cloudflare Workers +
Durable Objects** with the app compiled to WebAssembly. The same
workspace also builds the original single-binary native server
(fondasi-blood), so one codebase serves both targets.

The app code is identical on both targets — handlers, templates,
validation and the SQL layer are shared. What differs is only the
host layer:

| | Native binary | Cloudflare (this repo's point) |
|---|---|---|
| Entry | `fondasi_blood.main` (TCP server) | `fondasi_handle` export in `tools/fondasi-cf` |
| HTTP serving | `http.Exchange + WorkerLane` (reactor + worker pool) | JS Worker → one Durable Object → synchronous wasm call per request |
| Database | bsqlite file via `Shim.Bsql(false)` | bsqlite in-memory image via `Shim.Bsql(true)`, persisted in DO storage |
| Writes | group-commit writer actor (`WriteTransport.Channel`) | synchronous per-job execution (`WriteTransport.Direct`) |
| Entropy / clock | OS (`std.sys.Random.Live`, monotonic clock) | bridged from JS (`crypto.getRandomValues`, `Date.now`) |

Why the split? Blood's wasm tasks do not schedule a forked channel
worker from a plain export in toolchain v0.0.25 (verified with
minimal probes — see `RESEARCH-CF.md`), so the group-commit writer
actor cannot run inside the wasm entry. The CF entry therefore
executes each write job synchronously in its own transaction via
`submit_write_direct`, with identical reply semantics. Native
keeps the actor.

## Architecture on Cloudflare

```
Browser
  -> Worker (tools/fondasi-cf/cf/src/index.js)
     -> Durable Object "app" (class FondasiDb)
        1. loads DB image from DO storage ("img" key)
        2. marshals env + request (method/path/headers/body) + image
           into wasm buffers, calls fondasi_handle(...) once
        3. stores the exported image back — before answering
        4. parses status/headers/body out of the response buffer
     <- Response
```

- `/health` is answered by the JS host directly (`ok\n`, no DB work),
  matching the native reactor's static liveness route byte-for-byte.
- All other routes serialize through the single DO, which matches
  the app's single-writer design and keeps the image consistent.
- The wasm module has exactly two imports, both bridged by the JS
  host: `cf_now_ns` and `cf_random_fill`. No JSPI is needed because
  JS marshals at request boundaries and the wasm call is synchronous.

## Features

Everything in the native app, minus the CF v1 limits below:

- Auth: register / login / logout with argon2id passwords, Google
  OAuth on native (stubbed off on CF, see limits), remember-me
  sessions (SHA-256 of the token stored), CSRF double-submit
  (enforced in prod), fixed-window auth rate limiting, security
  headers, dummy-hash timing equalization for unknown emails.
- Todos: per-user, server-rendered pages that work without JS,
  HTMX/Alpine enhancements, paginated (`?page=N`), owner-scoped in SQL.
- Profile + password change, admin user overview, named API-key
  management (raw key shown once).
- Machine API: Bearer JSON API (`/api/v1/todos|notes`), RFC 8628
  device flow (`/device` + `/api/v1/device/start|token`).
- Embedded fingerprinted CSS/JS/favicon; health endpoints
  (`/health` static, `/healthz` DB ping).

## Deploy to Cloudflare

Prerequisites: Blood v0.0.25+ toolchain, Clang 16+ / Xcode CLT,
`wasm-ld` (for the wasm build), and an authenticated wrangler
(`wrangler login`) or `cf` CLI session with Workers write access.

```sh
# 1. Build the wasm entry (tools/fondasi-cf/cf/src/app.wasm, gitignored)
./tools/fondasi-cf/cf/build.sh

# 2. Deploy (from the cf/ dir). With multiple Cloudflare accounts,
#    select one explicitly — never commit the account id:
cd tools/fondasi-cf/cf
CLOUDFLARE_ACCOUNT_ID=<your-account-id> wrangler deploy
```

Live URL is `https://fondasi-blood.<your-subdomain>.workers.dev`.
The Durable Object class is SQLite-backed (`new_sqlite_classes`
migration v1 in `cf/wrangler.toml`); redeploys keep DO storage, so
user data survives code updates.

Config on CF mirrors native config (`load_config` fields) but is
supplied by the JS host per request:

| Env (wrangler `[vars]` or secrets) | Meaning |
|---|---|
| `BASE_URL` | public origin; defaults to the request origin |
| `APP_ENV` | `prod` in `wrangler.toml` (CSRF + Secure cookies on) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | leave empty in CF v1 (OAuth client is stubbed; see limits) |

## Develop

Native (unchanged from fondasi-blood):

```sh
./scripts/dev.sh dev        # foreground watch-reload server
./scripts/dev.sh dev-bg     # detached, agent-friendly
./scripts/dev.sh smoke      # end-to-end check vs the running server
./scripts/dev.sh check      # blood check (whole workspace)
./scripts/dev.sh test       # blood test (74 tests)
```

Cloudflare entry:

```sh
./tools/fondasi-cf/cf/build.sh                       # rebuild cf/src/app.wasm
bun tools/fondasi-cf/cf/local-test.mjs               # local E2E harness (Bun):
#   register -> session -> create todo -> isolate restart via exported image
cd tools/fondasi-cf/cf && wrangler dev               # local workerd (optional)
```

After changing Blood code, re-run `cf/build.sh` before testing or
deploying — the `.wasm` is a build artifact, not committed.
Verify with `./scripts/dev.sh check && ./scripts/dev.sh test`
green plus the local harness, then deploy and curl the live URL.

## Repository layout

Blood workspace (`workspace.blood`) with two members:

- **`.` — `fondasi_blood`**: the app itself.
  `src/main.blood` (native entry), `src/handler/` (routes/dispatch),
  `src/db/` (Shim service in `shim.blood`, bsqlite implementation in
  `bsqlite_shim.blood`, migrations, writer/transport in `writer.blood`),
  `src/auth/`, `src/middleware/`, `src/templates/`, `src/assets.blood`.
- **`tools/fondasi-cf` — `fondasi_cf`**: the wasm entry
  (`src/main.blood`: bridges + `fondasi_handle` export) and the JS
  host (`cf/src/index.js`, `cf/wrangler.toml`, `cf/build.sh`,
  `cf/local-test.mjs`).

`RESEARCH-CF.md` is the dated research/decision log for the port
(including the wasm-tasks finding and probe evidence).

## Known limits (CF v1)

- **Google OAuth is off on CF**: the entry provides
  `http.Client.Stub`; leave `GOOGLE_*` empty. Wiring a JSPI fetch
  bridge for the OAuth exchange is the follow-up.
- **`/public/*` hand files are not served** by the Blood lane
  (MemFs is empty there); serve them as Workers static assets in
  front of the Worker if needed.
- **Request bodies are text** (urlencoded forms/JSON — all current
  routes). Binary upload bodies would need a byte-level wire format.
- **Writes commit per job** on CF (no group batching); native keeps
  group commit. Reply-after-commit semantics are identical.
- **Whole-image copy per request**: the DO loads and stores the
  entire DB image around each call — fine at starter scale, the
  first thing to revisit (DO SQL/D1 backend) if data grows.
- **One DO serializes all traffic** — deliberate (single-writer
  design, image consistency), but throughput is one request at a time.
- **SSE `/events`** runs through the in-process App lane without the
  native hub/ticker provides; no live ticking on CF yet.

## Native binary

The original deployment still works from the same tree:
`./scripts/dev.sh build` produces `.fondasi-blood/app`, deployable
to a VPS as in fondasi-blood (binary + `.env` + SQLite file).
See `src/main.blood` and `./scripts/dev.sh` for the lifecycle.

## License

MIT — see [LICENSE](LICENSE).
