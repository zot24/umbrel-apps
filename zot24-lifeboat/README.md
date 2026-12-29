# Lifeboat

Scheduled backup jobs for an Umbrel. Each job reads one **source** and saves it to one
**destination**:

| Source | What it reads |
|---|---|
| `folders` | Folders of any app (`/Apps/...`), the Home folder (`/Home/...`) or a drive (`/External/...`), read-only. `newestOnly` lists folders where only the newest file is saved. The page has an **Immich** preset. |
| `supabase` | One Supabase project: a `pg_dump` of the database and every Storage file, read-only. |

| Destination | How it keeps it |
|---|---|
| `snapshots` | Plain folders on an external drive, one per run, hard-linked to the previous run, so unchanged files take no extra space. Open any snapshot in Files or on any computer. Keeps the newest `keep` (default 14). |
| `restic` | An encrypted, deduplicated restic repository on a drive, on a network share (another Umbrel or a NAS) or in the app, optionally mirrored to Cloudflare R2. Keeps 7 daily, 4 weekly, 12 monthly and every yearly snapshot. |

- **App ID**: `zot24-lifeboat`
- **Port**: 7746 (behind the Umbrel login)
- **Image**: `ghcr.io/zot24/lifeboat` (Postgres 17 client, restic, rclone, rsync, Node)

## Jobs: `jobs.yml`

Jobs live in `<app-data>/data/lifeboat/jobs.yml`. The page's job form and its jobs.yml
editor change this same file, and hand-written comments survive a save from the page.
Lifeboat reads it again within 30 seconds, and refuses to save a file with problems.

```yaml
timezone: America/Los_Angeles      # every job's schedule is in this zone
jobs:
  # Immich's photos to an external drive, as plain folders
  - id: immich
    name: Immich photos
    schedule: "19:30"              # daily; Immich dumps its database at 02:00 UTC
    source:
      type: folders
      base: /Apps/immich/data/upload
      paths: [library, upload, backups, profile]
      newestOnly: [backups]        # only the latest of Immich's 14 database dumps
    destination:
      type: snapshots
      path: /External/backup/backup-umbrel-immich
      keep: 14

  # A Supabase project, encrypted, on the Umbrel and in R2
  - id: supabase
    schedule: "03:00"
    source: { type: supabase }     # its settings are in .env, below
    destination: { type: restic, repo: /Lifeboat/repo, r2: true }

  # The same photos, encrypted, on a share of another Umbrel or a NAS
  - id: immich-offsite
    schedule: "20:30"
    source:
      type: folders
      base: /Apps/immich/data/upload
      paths: [library, upload, backups, profile]
      newestOnly: [backups]
    destination: { type: restic, repo: "/Network/<device>/<share>/immich" }
```

Paths are the ones Umbrel's Files app shows: `/Apps/<app>/...`, `/Home/...`,
`/External/<drive>/...`, `/Network/<device>/<share>/...` for a share added in Files, and
`/Lifeboat/...` for the app's own data folder. Sources are mounted read-only. Destinations must
be on `/External`, `/Network` (restic only: snapshots need hard links) or `/Lifeboat`. A job
whose destination is on a drive that is not plugged in, or a share that is not connected,
fails instead of writing to the Umbrel's own disk. Also
per job: `enabled: false` pauses it, and `staleAfterHours` (default 26) sets when it counts
as overdue.

The `snapshots` layout is the one `immich-backup.sh` used:
`<path>/<UTC yyyymmdd_hhmmss>/<folder>/...`, a `latest` symlink, `.inprogress-*` until a run
succeeds, and a `.lock` both take with `flock`. So a job pointed at that script's folder
carries on its history, and the two never run at once. The Immich preset copies what
[Immich's docs](https://immich.app/docs/administration/backup-and-restore/) say to back up,
including the database dumps Immich writes to `backups` every night. Thumbnails and
transcoded videos are left out because Immich can make them again.

Immich keeps 14 database dumps, and each night's is a new file of about the same size, so a
snapshot can never hard-link it to the previous one. With `newestOnly: [backups]` (set by the
preset) each snapshot saves only the newest finished dump, plus hidden files like Immich's
`.immich` marker; a dump still being written (`*.tmp`) is skipped. The older dumps are still
in the snapshots taken on their own nights.

## Secrets: `.env`

Put them in `<app-data>/data/.env` (or Docker secrets of the same names) and restart the app:

```sh
LIFEBOAT_RESTIC_PASSWORD=...       # restic jobs; keep a copy elsewhere: no snapshot opens without it
LIFEBOAT_ALERT_WEBHOOK=            # optional: a Slack incoming webhook
# R2, for a restic job with r2: true
LIFEBOAT_R2_ACCESS_KEY_ID=...
LIFEBOAT_R2_SECRET_ACCESS_KEY=...
LIFEBOAT_R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
LIFEBOAT_R2_BUCKET=...
# Supabase, for the supabase job
LIFEBOAT_PG_URL=postgresql://lifeboat_ro:...@db.<ref>.supabase.co:5432/postgres
LIFEBOAT_SUPABASE_URL=https://<ref>.supabase.co
LIFEBOAT_SUPABASE_SERVICE_ROLE_KEY=...   # reads every Storage file; see below
LIFEBOAT_BUCKETS=                        # optional: a,b,c (default: every row in storage.buckets)
# Or, instead of the service role key, a backup user that Storage policies already let read everything:
# LIFEBOAT_SUPABASE_ANON_KEY=...
# LIFEBOAT_SUPABASE_S3_ENDPOINT=https://<ref>.supabase.co/storage/v1/s3
# LIFEBOAT_BACKUP_USER_EMAIL=...
# LIFEBOAT_BACKUP_USER_PASSWORD=...
```

An install from 0.1 (Supabase settings in `.env`, no `jobs.yml`) gets a `jobs.yml` with the
`supabase` job above on first start, using the same repo, R2 bucket and history.

`LIFEBOAT_PG_URL` must be a direct or session-mode (port 5432) connection, as `pg_dump` cannot
run through the transaction pooler. On the Supabase side:

```sql
create role lifeboat_ro login password '...' bypassrls;
grant pg_read_all_data to lifeboat_ro;
alter role lifeboat_ro set default_transaction_read_only = on;
```

That role dumps the database and lists `storage.objects`. It cannot read the file bytes.
`LIFEBOAT_SUPABASE_SERVICE_ROLE_KEY` downloads each object with `GET /storage/v1/object/...`.
The service role skips Storage policies. Lifeboat sends the key only on those GETs. The key
can do more than read, so it stays in `.env`.

This is the setup that backs up a Paraguay OS project. One Auth user cannot see every file there:

- Buckets: `documents`, `staging-documents`, `error-report-screenshots`, `task-attachments` (private) and `avatars` (public).
- Files are PDFs and images (JPEG, PNG, GIF, WebP, and HEIC/HEIF on `documents`).
- Paths look like `{company}/{client}/...`, `{company}/{process}/...`, `{company}/{lead}/...`, and `companies/{company}/tasks/{task}/{id}`.
- `documents` and `staging-documents` are limited to one company in the JWT. A referral user only sees objects named by their own rows. `role_model_gate` is a restrictive policy on `storage.objects`. `task-attachments` has no policy for signed-in users; the app itself downloads those with the service role.

`LIFEBOAT_BUCKETS` can limit the run. Left empty, every bucket is saved.

A project whose policies already let one user read every object can skip the service role and
set the backup user instead:

```sql
create policy lifeboat_backup_read on storage.objects for select to authenticated
  using ((select auth.jwt() ->> 'email') = '<backup user email>');
create policy lifeboat_backup_read on storage.buckets for select to authenticated
  using ((select auth.jwt() ->> 'email') = '<backup user email>');
```

If that user sees fewer objects than `storage.objects` has, the backup stops. A restrictive
policy still applies beside this one, so a project like Paraguay OS needs the service role key.

## Commands

The page has Run now for every job, and Restore and Drill for the Supabase job. The same,
from a shell on the Umbrel:

```sh
docker exec -it zot24-lifeboat_lifeboat_1 lifeboat jobs              # list jobs, check jobs.yml
docker exec -it zot24-lifeboat_lifeboat_1 lifeboat backup [job]      # one job, or every enabled job
docker exec -it zot24-lifeboat_lifeboat_1 lifeboat snapshots [job] [--from r2]
docker exec -it zot24-lifeboat_lifeboat_1 lifeboat restore <snapshot|latest> <target-postgres-url> /data/restores/<name> [--from r2]
docker exec -it zot24-lifeboat_lifeboat_1 lifeboat drill
```

To restore from a `snapshots` job, copy the folders of a snapshot back. To restore from a
restic `folders` job:

```sh
docker exec -it zot24-lifeboat_lifeboat_1 sh -c 'RESTIC_PASSWORD=$LIFEBOAT_RESTIC_PASSWORD \
  restic -r /umbrel/external/<drive>/<repo> restore latest --target /data/restores/<name>'
```

The Supabase restore fills an empty Postgres database (a plain Postgres 17, or a new
Supabase project) and the folder, then checks that every table has the rows in the snapshot
and every `storage.objects` row has its file. It refuses a target that is the source project,
by URL or by server. Extensions the target lacks are left out, and other `pg_restore` errors
are listed as warnings; the checks decide success. Without the Umbrel, run the same image
anywhere with the restic and R2 settings and `--from r2`.

## How it works

- **Plugins**: [`lifeboat/plugins.mjs`](lifeboat/plugins.mjs). A source's `prepare()` returns
  the folders to save; a destination's `save()` keeps them and `list()` shows its snapshots.
  [`lifeboat/jobs.mjs`](lifeboat/jobs.mjs) checks `jobs.yml`: unknown types, bad paths, two
  jobs writing one place, and a job writing into its own source are all refused.
- **Schedule**: every 30 seconds Lifeboat queues jobs whose daily time has passed since they
  last ran, and runs them one at a time. A time missed while the Umbrel was off runs when
  Lifeboat is back. A new job waits for its first time.
- **Mounts**: `${UMBREL_ROOT}/app-data` and `${UMBREL_ROOT}/home` read-only, and
  `${UMBREL_ROOT}/external` and `${UMBREL_ROOT}/network` read-write with `rslave` propagation,
  so a drive plugged in or a share added after the app started is seen. A drive or share counts
  as connected only if it is a mount point.
- **Supabase backup**: `pg_dumpall --roles-only` and `pg_dump -Fc` (all schemas except
  Supabase's internal ones). With the service role key, every `storage.objects` row is listed
  through the read-only role and downloaded with a Storage `GET`. Without it, Lifeboat signs
  in as the backup user and S3 `GET`s what that user can see. Either way the files land in a
  local mirror, so later runs only fetch what changed, and the dump and the files go into one
  restic snapshot. A file whose size does not match the listing is not kept.
- **Read-only**: all access to the Supabase project is in
  [`lifeboat/source.mjs`](lifeboat/source.mjs), and
  [`test/readonly-check.mjs`](test/readonly-check.mjs) fails the build if anything there could
  write.
- **R2**: `restic copy` and `forget` need lock files that a 30-day bucket lock will not let
  restic delete. So the local repo is mirrored file by file (`rclone copy --ignore-existing`),
  and a file is deleted from R2 only after it has been gone locally for 30 days. R2 is a full
  restic repo with the same snapshot IDs.
- **Alerts**: umbrelOS has no API for apps to post notifications, so a job with no success in
  `staleAfterHours` shows on the page, on the home-screen widget, and in Slack.
- **Drill**: the scratch database is a Postgres 17 server started inside the Lifeboat container
  on a Unix socket, not a separate container, so the app needs no Docker socket.

## Local proof

`./test/e2e.sh` runs it all against a fake Supabase (Supabase's Postgres, Auth and Storage
images), a fake R2 (MinIO) and a fake Umbrel (an Immich upload folder and a drive), with
made-up data. It needs only Docker and Node.
