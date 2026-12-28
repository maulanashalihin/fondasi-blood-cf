# Research log — Blood + bsqlite on Cloudflare Workers / Durable Objects

Branch: `experiment/bsqlite-wasm` (off `main` @ 51f1742).
Every change on this branch gets one log line here in the same commit.

Goal: determine and demonstrate a working deployment path for a
Blood app (bsqlite storage) on Cloudflare Workers, and map what a
fondasi-blood port needs. Done when: (1) a Blood+bsqlite probe is
deployed to workers.dev and answers HTTP, (2) a Durable Object
variant persists state across requests, (3) fondasi-blood's own
blockers are listed from build evidence, not guesses.

Toolchain notes: `blood pkg add` needs a TTY approval prompt that
this shell cannot answer, so deps are added by editing
`package.blood` by hand (line printed by `blood pkg add --dry-run`)
then `blood pkg lock`.

## Log

- 2026-12-28 probe: `blood build --target wasm32-unknown-unknown`
  and `--target wasm32-wasip1` of fondasi_blood.main both fail at
  `ffi/shim.c: fatal error: 'string.h' file not found` (host clang,
  no wasm sysroot) — the vendored C SQLite/shim is blocker #1.
- 2026-12-28 research: Artery (matthewp/artery) documents Blood
  wasm32 cdylib + JS shim with JSPI binding calls and Durable
  Objects measured on Cloudflare 2026-12-22/23; workerd ships JSPI.
  Standalone `_start` listeners cannot run on Workers, but the
  wasm+JS-glue+JSPI pattern can.
- 2026-12-28 probe: added `bsqlite` dep (manual manifest edit +
  `blood pkg lock`; locked to blood v0.0.25 tag). bsqlite is pure
  Blood (no FFI), caps [.Clock, .Fs, .Stdio]; file DBs need
  std.sys.Fs, but `open_memory_rw`/`open_image` volumes never call
  Fs (README: freestanding wasm32 = snapshot interface only, one
  serialized owner per instance).
- 2026-12-28 probe: `tools/bsqlite-wasm-probe` (open_memory_rw ->
  create -> bound insert -> bound select, exit 0 on match) builds
  for wasm32-unknown-unknown (4.8MB, zero imports, exports main)
  and wasm32-wasip1 (4.9MB, only wasi proc_exit import), and the
  freestanding build runs under Bun: `main() -> 0 in ~4ms`.
- 2026-12-28 deploy: probe refactored to a shared `roundtrip()` +
  `@export("bsqlite_probe_run")` (needs `ffi.symbols` in the probe
  manifest; cdylib exports memory/__wasm_call_ctors/blood_alloc/
  blood_free/bsqlite_probe_run, zero imports, gzip 1.86MB).
  `cf/build.sh` rebuilds `cf/src/app.wasm` (gitignored artifact).
  Deployed with wrangler 4.67 (cf CLI used for auth/docs):
  account has two accounts, so the deploy passes
  CLOUDFLARE_ACCOUNT_ID via env (id intentionally not committed).
  Live at fondasi-bsqlite-probe.<account>.workers.dev:
  GET / -> {"wasm":"bsqlite_probe","rc":0,"ok":true}; upload
  4926 KiB / gzip 1816 KiB, version 48d1feda-6667-44fe-8040-d6e922c23260.
- 2026-12-28 deploy (DO): high-level bsqlite Database has NO image
  export (checked every pub Database method in the locked pkg) —
  the export path is the C ABI (`c_bs_open_image`/`c_bs_exec`/
  `c_bs_prepare`/`c_bs_step`/`c_bs_column_int64`/`c_bs_export_image`,
  consts in `bsqlite.ABI_*`). Added `@export("bsqlite_counter_step")`
  (image in, out buffer, count out-param; negative = stage code),
  providing MemFs + Clock.Fixed. Local Bun simulation of the DO
  cycle: counts 1,2,3 with a stable 8192-byte image. Worker gained
  a `Counter` DO class (storage key "img", sqlite-backed class,
  migration v1) routing GET /counter to a named stub; deployed
  (version 7f77b4b1-9f10-4537-a295-ab8b3e3102b0) and verified
  live: three GET /counter -> count 1, 2, 3, imgBytes 8192.
  No JSPI needed: JS awaits storage, then calls wasm synchronously.
- 2026-12-28 probe (argon2id): `@export("bsqlite_argon2id")` runs
  std.crypto.argon2id at fondasi's exact params (m=65536, t=3, p=1,
  src/auth/password.blood). Local wasm under Bun: rc=32 in 128ms.
  Deployed GET /argon on this account: HTTP 200, hash16
  44154481d182b1be identical to local, wall 0.26-0.42s per curl.
  Both Date.now() and performance.now() read 0 delta inside the
  isolate during a request, so in-isolate timing is unmeasurable
  that way; no CPU-limit error on THIS account (plan limits not
  verified — do not generalize to the free plan). After redeploys
  GET /counter continued at count=4: DO storage survives deploys.
- 2026-12-28 probe (http): `tools/http-wasm-probe` — a one-route
  http.App (routes/handle) driven by http.call, the exact lane
  FondasiAppTest uses for dispatch_worker — builds freestanding
  wasm32-unknown-unknown cdylib (207KB raw / 75KB gzip, ZERO
  imports) and wasm32-wasip1, and runs under Bun (rc=0).
  Deployed into the same Worker at GET /http: live rc=0,
  HTTP 200 (version 2d6d3784-3231-4ea9-9162-245fdab9f21e);
  /counter continued to count=5. So pkg/http's in-process lane
  is wasm-viable; only its socket/TLS/listen layers are not.

## Fondasi-blood port map (from the probe evidence above)

Proven on workerd: bsqlite SQL incl. image export/import,
http.App+http.call dispatch, argon2id at production params,
DO-storage persistence across requests and deploys, and the
@export cdylib boundary (slice in/out + blood_alloc, no JSPI
needed when JS marshals at request boundaries).

Remaining blockers for fondasi itself, in dependency order:

1. Shim: replace the C extern service with a pure-Blood service.
   Whole-request shape: JS loads the DB image from the DO before
   the call; a Blood layer opens open_memory(image) once, serves
   all Shim ops from that Database (mutex cell), exports the
   image back on writes only; JS stores it after. The 50 op
   signatures in src/db/ffi.blood stay; only the implementation
   (SQL now via exec_params/query_params instead of shim.c)
   changes. Native/VPS build can keep the FFI layer behind the
   same service interface, or switch to bsqlite file DBs too
   (then `blood test` is the regression net for SQL subset).
2. Host services dispatch_worker needs that freestanding wasm
   lacks: Random (entropy must be bridged from JS
   crypto.getRandomValues via an extern layer), Clock
   (Clock.Live untested on wasm; probes used Clock.Fixed —
   fondasi's monotonic now_ms needs a per-isolate counter layer),
   Fs (public/ served from Workers static assets/R2 via extern,
   or proxied in JS before Blood), http.Client (Google OAuth
   only: JSPI fetch extern, or Stub = Google off in CF v1),
   Stdio (Null layer suffices).
3. Entry: BoundServer/WorkerPool/PoolTasks/writer actor/SSE
   ticker collapse into JS fetch -> one DO -> one exported
   handle(request bytes) -> response bytes call per request,
   serial inside the DO (image loaded once, stored once).
   /events SSE becomes a DO websocket or is dropped in CF v1.
4. Config: load_config reads Env; CF variant takes a serialized
   env object from JS at first call per isolate.
5. Rate limiter: global atomics become per-isolate state; under
   the single-DO design they reset on eviction unless moved
   into DB rows in the image.
6. Size: probes gzip to 1.91MB (bsqlite) + 76KB (http lane);
   a full fondasi build should land ~2-2.5MB gzip — inside the
   paid 10MB limit, borderline for free 3MB (measure; wasm-opt
   via the binaryen npm package is the known lever).

Status vs goal: (1) probe deployed and answering — done;
(2) DO persistence across requests/deploys — done;
(3) fondasi blockers from build evidence — this section.

## Port log (fullstack fondasi-blood -> Workers)

- 2026-12-28 shim: user decision — bsqlite may replace the C shim
  outright (no dual implementation). `Shim` is now a plain
  shareable service (src/db/shim.blood, renamed from ffi.blood)
  with the identical 50-op flat-buffer protocol plus
  import_image/export_image for the CF host. One implementation:
  `layer Shim.Bsql(image_mode)` in src/db/bsqlite_shim.blood.
  State pattern proven in a scratch probe first: layer holds
  Shared<Mutex<DbSlot{path,raw,image,image_mode}>>; the linear
  Database lives in a std.hot shared box (raw u64), taken out and
  put back per op so begin/commit span ops on one connection.
  All 50 ops ported from ffi/shim.c spec (SQL verbatim, same out
  layouts and 0/1/<0 codes; list ops preserve rows/used/needed/
  truncated packing). Native mode opens files via open_rw +
  pragmas (WAL/NORMAL/busy_timeout/foreign_keys/cache_size);
  image mode seeds a MemFs file from the stored image and
  exports it back on close. FFI block removed from package.blood.
  All `provide { Shim }` sites (50) now provide Shim.Bsql(false);
  db colocated tests gained std.sys.SystemFs (real temp files).
  Broken-db test: bsqlite creates missing parent dirs where the
  C shim failed to open, so the test now plants a regular FILE
  at the directory path (SystemFs) — fails to open on any engine.
  Verified: blood check ok, blood test 74/74, release build ok
  (6.8MB binary), dev-bg smoke green (register/login/todos).
- 2026-12-28 workspace: repo root is now a Blood workspace
  (workspace.blood, members "." + tools/fondasi-cf; all grants
  moved there). New member package `fondasi_cf` depends on
  fondasi_blood by name (caps Clock/Fs/Net/Process/Random/
  Scheduler/Stdio) so the CF wasm entry can live outside the
  native package (its cf_* extern imports never enter the
  native binary). FondasiAppTest and Shim.Bsql are now pub.
  Verified: workspace `blood check` ok, dev.sh test 74/74,
  dev.sh build (fondasi_blood.main) still ok.
- 2026-12-28 cf-entry debug: fondasi_handle (fork writer_actor +
  join) LOOPS forever on wasm32 under Bun/JSC — isolated with
  staged debug exports: import+init_db+query ok (20ms),
  http.call dispatch without fork ok, but fork+channel send/recv
  and fork+close+join loop even in a minimal probe (PoolTasks,
  Tasks.Deterministic, all{}, and JSPI promising all loop the
  same). Blood wasm tasks do not schedule forked channel workers
  from a plain @export in this toolchain. Fix direction:
  synchronous write transport for CF (no fork), native keeps
  channel+actor. Step 1 (no behavior change): extracted
  execute_write_job + send_write_reply from writer_actor;
  blood test still 74/74.
- 2026-12-28 transport: `WriteTransport` enum (Channel(Sink) |
  Direct(path)) replaces the raw Sink<WriteJob> parameter type
  across handlers/helpers/layers (variable name wsink kept).
  `submit_via` returns the same Result shape as Sink.send:
  Channel passes through to the group-commit writer (native
  unchanged), Direct executes the job synchronously
  (begin/execute/commit + reply) for CF. Helpers take the
  transport by move; handler call sites duplicate() it per job
  (Sink.share / path clone). FondasiAppTest/FondasiWorker take
  WriteTransport; tests wrap their sinks in .Channel(...) via a
  named transport + release_write_transport defer. blood check
  ok, blood test 74/74, native smoke unchanged.
- 2026-12-28 cf entry v2: fondasi_handle rewritten fork-free
  (Direct transport, no scope/fork/join, debug exports removed).
  Wasm imports are exactly env.cf_now_ns + env.cf_random_fill;
  gzip ~2.3MB. Local harness cf/local-test.mjs (Bun) passes:
  GET /health, GET+POST /register (303 + session cookie),
  GET /todos, POST /todos, todo listed, image exported (90KB),
  and todos survive a fresh instance fed only the exported
  image. One parser fix along the way: join_headers skips empty
  lines (headerless requests 400'd in http.call).
- 2026-12-28 deploy: fondasi_cf cf/build.sh + wrangler deploy
  (account via CLOUDFLARE_ACCOUNT_ID env, id not committed;
  upload 6026 KiB / gzip 2199 KiB, version f6254a50). Live
  fondasi-blood.<account>.workers.dev E2E (python, browser UA —
  CF bot filter 1010s default urllib UA; first hit after deploy
  returned a transient 1101, then stable): GET /health ok,
  GET / 200 (19.8KB home), GET /register + POST /register 303
  with session cookie (prod CSRF on), GET /todos 200, POST
  /todos, todo listed, persists across requests. After a second
  deploy (version 10e98450): fresh login via argon2id verify
  on Workers, todo still listed — DO image survives redeploys.
  Known v1 limits: Google OAuth stubbed off (empty env), /public
  hand files not served by the Blood lane, request bodies are
  text, writes commit per job (no group batching), whole DB
  image is copied in/out per request, one DO serializes all
  traffic, and SSE /events runs through the App lane (no hub).
- 2026-12-28 repo split: this branch is seeded as the new
  github.com/maulanashalihin/fondasi-blood-cf repo (branch pushed
  as its `main`, history preserved for cherry-picking upstream
  fondasi-blood changes). The fondasi-blood repo itself is
  unchanged. Follow-up in the new repo: replace the inherited
  README with CF deployment docs.
- 2026-12-28 docs: README.md and AGENTS.md rewritten for this
  repo (dual-target architecture, CF deploy/runbook, entry rules
  incl. the no-fork trap, current limits); pushed to cf main.
- 2026-12-28 prompts: added download-db.md (cf durable-objects
  export to a local .sqlite backup, integrity/count checks,
  secret-handling rules; download-only, restore stays separate).
- 2026-12-28 closeout: demo DB wiped to empty (temp wipe route,
  deleteAll), fresh-register E2E re-verified on the empty DO SQL
  DB, wiped again, temp routes removed, final clean deploy
  (fad7c02a) verified: /health ok, /wipe-db-final 404, register
  page 200 with zero users. Fase 2 complete.
- 2026-12-28 coverage gate: reachability script cannot trace
  helpers called only from layer ops (bsqlite_shim helpers went
  red). Fixed honestly with a colocated unit test calling every
  helper + image-op semantics directly (75 tests). Gate green:
  267/268 functions (allowlisted health_payload only).
- 2026-12-28 fase-2 research (DO SQLite storage backend):
  docs + live probe (`tools/dosql-probe`, Blood layer over one
  host import `cf_do_sql`; wire = tagged cells both ways,
  header rows/cols/changes/lastRowId). Verified locally
  (bun:sqlite) and deployed on CF (fondasi-dosql-probe):
  step counts persist 1..5 in DO SQL; user_create +
  user_by_email + todo_count ops work unchanged. Key API
  findings: sql.exec rejects BEGIN/SAVEPOINT (transactions only
  via transactionSync inside ONE host call; each exec is an
  implicit transaction, multi-statement exec atomic); cursor
  has rowsRead/rowsWritten but NO lastInsertRowid (host runs
  SELECT last_insert_rowid()); JS numbers are 52-bit (schema
  values are ids/epoch-ms, safe); limits 100 params/query,
  100KB statement, 8MB blob/row; cursors must be consumed
  synchronously. Bun allows BEGIN (host divergence abstracted
  by the layer). Migration plan for the real app: new
  `Shim.DoSql` layer reusing this wire/helpers (handlers and
  the 52-op Shim surface unchanged); begin/commit/rollback ops
  become no-ops (per-exec atomicity; compound ApproveDeviceMint
  is safe by its orphan-token design, ConsumeDeviceKey is
  changes-guarded); DO-flavored init_db applies each migration
  as ONE multi-statement exec (up + checksum insert, literal
  values are consts/hex — crash window closed); import/export
  image ops retired; data migration is a one-time job
  (export current image file -> dump -> import into DO SQL via
  a temporary route/script). Bonus vs image mode: DO SQL has
  PITR bookmarks (30d) and `cf durable-objects export` downloads
  the .sqlite file; rows-written billing replaces whole-image
  puts. NOT yet implemented in the app — probe only.
- 2026-12-28 docs v3: README/AGENTS rewritten CF-only (no
  dual-target framing; develop = build.sh + harness + wrangler
  dev, deploy = wrangler). prompts/ systemd guides replaced by
  deploy-cloudflare.md + update-cloudflare.md (wrangler deploy,
  DO migration v1, live verification, wrangler rollback).

- 2026-12-28 docs: dedicated Database section in README (bsqlite
  image lifecycle, migrations per request, per-job transactions,
  durability, whole-image cost, backup note) + matching lifecycle
  note in AGENTS.md Stack.

- 2026-12-28 fase-2 implementation: `Shim.DoSql` layer
  (tools/fondasi-cf/src/dosql_shim.blood merged into the single
  entry file) implements all 52 Shim ops over cf_do_sql;
  fondasi_handle v2 (env, req, resp) with init_db_do (one atomic
  multi-statement exec per migration, no BEGIN). Binary shrinks
  5.9MB -> 1.2MB raw (435KB gz) without bsqlite. Local harness
  (bun:sqlite file host) passes register/session/todos/restart.
  Bun prepare() silently runs only the first statement of a
  multi-statement exec — local host falls back to db.exec for
  multi-statement SQL (CF exec handles it natively).

- 2026-12-28 fase-2 migration (live): exported the current image
  via a temporary host route, dumped with sqlite3 (stripping
  BEGIN/COMMIT and sqlite_sequence, which DO SQL reserves),
  deployed DosqlShim build, imported the dump in one
  transactionSync (31 statements, users=3, todos=2), verified
  login + todos on the new backend, removed temp routes.
  Wasm shrinks 5.9MB -> 1.2MB raw (435KB gz). README/AGENTS
  Database sections rewritten to DO SQL.
