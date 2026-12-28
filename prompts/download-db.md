# Download a database backup — fondasi-blood-cf (Durable Object SQLite)

Reference this file from your AI agent (`@prompts/download-db.md`)
when you want a downloadable copy of the live database. The export
runs server-side and does **not** wake the Durable Object. Stop and
report at the first red check.

Placeholders (defaults match this repo's deploy):

- `WORKER` — e.g. `fondasi-blood`
- `CLASS` — `FondasiDb`
- `NAME` — object name, e.g. `app`
- `OUT` — local output path, e.g. `~/backups/fondasi-blood-YYYYMMDD-HHMM.sqlite`
  (date-stamped, **outside the repo** — the file contains password
  hashes and session token hashes; treat it like a credential)

Prerequisites: Cloudflare CLI (`cf`) logged in to the account that
owns the Worker, with at least **Editor** access to that Worker.
Never print or commit account ids, tokens, or the exported file.

## Steps

1. **Verify auth** (never commit the ids this prints):

   ```sh
   cf whoami
   ```

2. **Export the database**:

   ```sh
   mkdir -p ~/backups
   cf durable-objects export --worker <WORKER> --class <CLASS> --name <NAME> --output <OUT>
   ```

   Default exports the latest state held in cold storage, which can
   lag recent writes slightly. For an earlier state, pass
   `--timestamp <time>` or `--bookmark <bookmark>` instead; the
   command prints which bookmark it exported — record it.

3. **Verify the file**:

   ```sh
   ls -lh <OUT>
   sqlite3 <OUT> "PRAGMA integrity_check;"        # must print: ok
   sqlite3 <OUT> ".tables"
   sqlite3 <OUT> "SELECT 'users', COUNT(*) FROM users UNION ALL SELECT 'todos', COUNT(*) FROM todos;"
   sqlite3 <OUT> "SELECT version, name FROM schema_migrations ORDER BY version;"
   ```

   `integrity_check` not `ok`, or missing tables, means stop and
   report — do not overwrite older backups with a bad export.

4. **Protect it**: `chmod 600 <OUT>`, confirm the repo's
   `.gitignore` would not pick it up (`git status` in the repo
   must not list it), and keep backups outside the repository.

## Notes

- **Restore is a separate procedure** (re-importing a `.sqlite`
  dump into DO SQL needs a temporary import route in the Worker —
  ask the agent to prepare it deliberately, verify counts, then
  remove the route and redeploy). This prompt is download-only.
- Point-in-time recovery inside Cloudflare (bookmarks, 30 days) is
  the in-place alternative to file exports; exporting a file is
  the portable/off-platform copy.
- Exporting does not wake the object and does not interrupt
  traffic; a lagging cold-storage snapshot is normal right after
  a burst of writes — re-export if the newest rows matter.
