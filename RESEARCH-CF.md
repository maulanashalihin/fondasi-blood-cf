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
