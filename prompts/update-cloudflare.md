# Routine update — fondasi-blood-cf on Cloudflare

No placeholders: the first deploy left the Worker name in
`tools/fondasi-cf/cf/wrangler.toml` and the account selection in
your shell (`CLOUDFLARE_ACCOUNT_ID` env). Reference this file from
your AI agent (`@prompts/update-cloudflare.md`). Every step is
checkable; stop and report at the first red check.

## Steps

1. **Verify locally** — red here means stop, do not ship:

   ```sh
   ./scripts/dev.sh check
   ./scripts/dev.sh test        # 74 tests, must be green
   ./scripts/dev.sh coverage    # reachability gate (see AGENTS.md)
   ./tools/fondasi-cf/cf/build.sh
   bun tools/fondasi-cf/cf/local-test.mjs    # must print LOCALTEST PASS
   ```

2. **Did the schema change?** `git diff <last-deployed>..HEAD -- src/db/migrations.blood`
   (or look for new `MIGRATION_` constants). If yes: migrations run
   automatically on the first request after deploy (the entry calls
   `init_db` per request) — there is no file backup to take on CF,
   so make sure the local harness above exercised the new migration
   on a fresh image before deploying.

3. **Deploy**:

   ```sh
   cd tools/fondasi-cf/cf
   CLOUDFLARE_ACCOUNT_ID=<your-account-id> wrangler deploy
   ```

   Note the printed `Current Version ID`. DO storage (the DB image)
   is untouched by deploys — user data carries over.

4. **Verify live**:

   ```sh
   curl -fsS https://<worker>.<subdomain>.workers.dev/health   # -> ok
   ```

   Then in a browser: log in with an account created *before* the
   update, confirm existing todos still list, create one new todo,
   reload. (A transient `error code: 1101` on the first hit after
   deploy is a known cold-start artifact — retry once.)

5. **Rollback if anything is red**:

   ```sh
   wrangler rollback        # previous version; DO data untouched
   ```

   Then re-verify step 4's health check. If the update included a
   schema migration and new writes landed after it, prefer a
   forward fix over rollback — old code may not read the newer
   schema. Never commit account ids or secrets while doing any of
   this; account selection stays in the `CLOUDFLARE_ACCOUNT_ID`
   env var.
