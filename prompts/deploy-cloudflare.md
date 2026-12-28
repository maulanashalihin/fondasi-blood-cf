# First deploy — fondasi-blood-cf on Cloudflare Workers

Reference this file from your AI agent (`@prompts/deploy-cloudflare.md`)
and fill in the placeholders. Everything is built locally (Blood →
wasm32 cdylib) and shipped with wrangler; the Durable Object is
created by the first deploy from the `v1` migration in
`cf/wrangler.toml`. Stop and report at the first red check.

Placeholders:

- `WORKER` — Worker name in `tools/fondasi-cf/cf/wrangler.toml`,
  e.g. `fondasi-blood` (live at
  `https://fondasi-blood.<account-subdomain>.workers.dev`)
- `ACCOUNT_ID` — Cloudflare account id, passed via the
  `CLOUDFLARE_ACCOUNT_ID` env var only. Never write it (or any
  secret) into the repo or `wrangler.toml`.
- `BASE_URL` — optional. Leave unset to default to the request
  origin; set as a wrangler var/secret only for a canonical
  custom domain.

Prerequisites: Blood v0.0.25+ (via the installer /
`fondasi setup --blood`), Clang + `wasm-ld` (macOS: Xcode CLT +
`brew install lld`; Linux: clang + lld), Bun, and wrangler
logged in (`wrangler login`) with Workers + Durable Objects
write access on the target account.

## Steps

1. **Verify locally** — red here means stop, do not ship:

   ```sh
   ./scripts/dev.sh check
   ./scripts/dev.sh test        # 75 tests, must be green
   ./scripts/dev.sh coverage    # reachability gate (see AGENTS.md)
   ./tools/fondasi-cf/cf/build.sh
   ls -lh tools/fondasi-cf/cf/src/app.wasm   # ~1.2MB raw / ~435KB gzip
   bun tools/fondasi-cf/cf/local-test.mjs    # must print LOCALTEST PASS
   ```

2. **Select the account** (never commit the id):

   ```sh
   export CLOUDFLARE_ACCOUNT_ID=<ACCOUNT_ID>   # from `wrangler whoami` / `cf whoami`
   ```

3. **Check worker config** in `tools/fondasi-cf/cf/wrangler.toml`:
   `name = "<WORKER>"`, `APP_ENV = "prod"` under `[vars]`, the
   `DB` Durable Object binding (`FondasiDb`), and migration `v1`
   (`new_sqlite_classes`). Leave `GOOGLE_CLIENT_ID/SECRET` unset
   in v1 (OAuth client is stubbed on CF — see README limits).

4. **Deploy**:

   ```sh
   cd tools/fondasi-cf/cf
   wrangler deploy
   ```

   First deploy creates the DO namespace automatically. Note the
   printed URL and the `Current Version ID`.

5. **Verify live** (a transient `error code: 1101` on the very
   first hit after deploy is a known cold-start artifact — retry
   once before treating it as red):

   ```sh
   curl -fsS https://<WORKER>.<subdomain>.workers.dev/health   # -> ok
   ```

   Then load the site in a browser: register an account (CSRF
   cookie + hidden `csrf_token` flow), confirm the session cookie,
   create a todo, reload — it must still be listed. Scripted checks
   must send a browser `User-Agent` (Cloudflare bot filtering
   returns 1010 for default library UAs).

6. **Custom domain (optional)**: keep the default `workers.dev`
   URL, or attach a custom domain from the Cloudflare dashboard.
   If canonical URLs must not depend on the request origin, set
   the `BASE_URL` var and redeploy.

## Notes

- **Data lives in DO SQLite storage** (`ctx.storage.sql`), not
  in any file you can copy. There is no `.backup` step on CF;
  migrations run automatically on the first request after a
  deploy (`init_db_do` in the entry). Test schema changes
  locally first (the harness runs them on a fresh database).
- **Rollback** is `wrangler rollback` (previous version). Code
  rollback does not touch DO storage; rolling back over a newer
  schema can fail reads, so prefer a forward fix after writes land.
- **Secrets** (if ever needed, e.g. future Google OAuth) go in
  `wrangler secret put`, never in `wrangler.toml` or the repo.
