#!/usr/bin/env bash
# The local proof, with made-up data and credentials only: a fake Supabase
# project and a fake R2, then backup, restore, refusal, drill, folder jobs
# (plain hard-linked snapshots and restic) on a fake Umbrel drive, the
# read-only checks, the 26-hour alert and screenshots (written to test/out/).
set -euo pipefail
cd "$(dirname "$0")/.."

SECRET=fake-jwt-secret-for-the-local-proof-only-0000
LB_ANON_KEY=$(node test/jwt.mjs anon "$SECRET")
LB_SERVICE_KEY=$(node test/jwt.mjs service_role "$SECRET")
export LB_ANON_KEY LB_SERVICE_KEY COMPOSE_PROJECT_NAME=lifeboat-e2e
SOURCE_URL=postgresql://lifeboat_ro:fake-readonly-password@db:5432/postgres
TARGET_URL=postgresql://postgres:fake-target-password@target:5432/postgres
OUT=test/out
mkdir -p "$OUT"

dc() { docker compose -f docker-compose.local.yml "$@"; }
step() { printf '\n=== %s\n' "$*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# Runs a command in a service and waits for it. The command runs detached,
# so a remote Docker daemon dropping the exec stream cannot cut it short.
inside() {
  local service=$1 id=$RANDOM$RANDOM rc
  shift
  dc exec -T -d "$service" sh -c "mkdir -p /tmp/e2e && { $(printf '%q ' "$@"); } > /tmp/e2e/$id.out 2>&1; echo \$? > /tmp/e2e/$id.rc"
  until dc exec -T "$service" test -f "/tmp/e2e/$id.rc"; do sleep 2; done
  dc exec -T "$service" cat "/tmp/e2e/$id.out"
  rc=$(dc exec -T "$service" cat "/tmp/e2e/$id.rc")
  return "${rc//[^0-9]/}"
}
lb() { inside lifeboat lifeboat "$@"; }
# POST to Lifeboat's API from inside its container, as the page does.
api() { inside lifeboat node -e "fetch('http://127.0.0.1:7746' + process.argv[1], { method: 'POST', headers: { 'content-type': 'application/json', 'x-lifeboat': '1' }, body: process.argv[2] }).then(async (r) => { console.log(await r.text()); process.exit(r.ok ? 0 : 1); })" "$@"; }
drive() { dc exec -T fakefs sh -c "$1" </dev/null; }
sql() { dc exec -T target psql -U postgres -d postgres -Atc "$1"; }

step "start a fake Supabase project, a fake R2, an empty target and a fake Umbrel drive"
dc down -v --remove-orphans >/dev/null 2>&1 || true
dc up -d --build --wait

step "seed FAKE data"
dc exec -T db psql -q -U supabase_admin -d postgres -f /seed.sql
inside gateway node /app/seed-storage.mjs

step "an install that backs up Supabase (settings in .env, no jobs.yml) gets that as job \"supabase\""
lb jobs | tee "$OUT/jobs-initial.json"
grep -q '"id": "supabase"' "$OUT/jobs-initial.json" || fail "no supabase job in the first jobs.yml"

step "backup"
lb backup | tee "$OUT/backup.json"
step "second backup: only changed objects are fetched"
lb backup | tee "$OUT/backup2.json"
grep -q '"fetched": 0' "$OUT/backup2.json" || fail "second backup fetched objects again"
lb snapshots

step "the R2 copy is a restic repo of its own"
lb snapshots --from r2

step "restore refuses the source project"
DB_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(dc ps -q db)")
for url in "$SOURCE_URL" "postgresql://supabase_admin:fake-postgres-password@$DB_IP:5432/postgres"; do
  if out=$(lb restore latest "$url" /data/restores/refused 2>&1); then fail "restore into $url was not refused"; fi
  grep -q 'refusing to restore into the source project' <<<"$out" || fail "unexpected error: $out"
  echo "refused: ${url/:*@/://***@}"
done

step "restore into a fresh Postgres"
lb restore latest "$TARGET_URL" /data/restores/e2e | tee "$OUT/restore.json"
for q in "select count(*) from public.residents" "select count(*) from public.bookings" "select count(*) from auth.users" "select count(*) from storage.objects"; do
  echo "target: $q -> $(sql "$q")"
done

step "drill"
lb drill | tee "$OUT/drill.json"

step "reinstall: a new local repo carries on the history in R2"
FIRST=$(grep -o '"snapshot": "[0-9a-f]*"' "$OUT/backup.json" | cut -d'"' -f4)
inside lifeboat rm -rf /data/repo /data/stage /data/cache
lb backup > "$OUT/backup-reinstalled.json"
lb snapshots | grep -q "\"id\": \"$FIRST\"" || fail "the first snapshot did not come back from R2"
echo "first snapshot ${FIRST:0:8} is back, and a new one was added"

step "folder jobs: seed a fake Immich upload folder and an immich-backup.sh snapshot"
drive '
  set -e
  u=/apps/immich/data/upload
  mkdir -p $u/library/admin/2026/11 $u/upload/x $u/backups $u/profile/admin $u/thumbs/x $u/encoded-video/x
  head -c 3000000 /dev/urandom > $u/library/admin/2026/11/IMG_0001.jpg
  head -c 2000000 /dev/urandom > $u/library/admin/2026/11/IMG_0002.heic
  echo uploading > $u/upload/x/part.jpg
  echo dump > $u/backups/immich-db-backup-20261211T020000-v3.4.2-pg14.19.sql.gz
  echo older > $u/backups/immich-db-backup-20261210T020000-v3.4.2-pg14.19.sql.gz
  touch -d "2026-12-10 02:00" $u/backups/immich-db-backup-20261210T020000-v3.4.2-pg14.19.sql.gz
  echo half > $u/backups/immich-db-backup-20261212T020000-v3.4.2-pg14.19.sql.gz.tmp
  echo marker > $u/backups/.immich
  echo avatar > $u/profile/admin/me.jpg
  echo regenerable > $u/thumbs/x/t.webp
  d=/drive/backup-umbrel-immich
  mkdir -p $d/20260101_000000/library/admin/2026/11
  cp -p $u/library/admin/2026/11/IMG_0001.jpg $d/20260101_000000/library/admin/2026/11/
  ln -sfn 20260101_000000 $d/latest
  touch $d/.lock
  chown -R 1000:1000 /drive /share
'

step "add the Immich job from the page's API"
IMMICH='{"job":{"id":"immich","name":"Immich photos","schedule":"19:30","source":{"type":"folders","base":"/Apps/immich/data/upload","paths":["library","upload","backups","profile"],"newestOnly":["backups"]},"destination":{"type":"snapshots","path":"/External/backup/backup-umbrel-immich","keep":3}}}'
api /api/jobs "$IMMICH"
if api /api/jobs '{"job":{"id":"Bad Id","schedule":"3am","source":{"type":"folders","base":"/etc","paths":["x"]},"destination":{"type":"snapshots","path":"/Apps/x"}}}' > "$OUT/bad-job.json" 2>&1; then fail "an invalid job was accepted"; fi
grep -q 'schedule must be' "$OUT/bad-job.json" || fail "invalid job refused for the wrong reason: $(cat "$OUT/bad-job.json")"
lb jobs > "$OUT/jobs.json"
grep -q '"id": "immich"' "$OUT/jobs.json" || fail "the immich job is not in jobs.yml"

step "Immich job: the first snapshot hard-links what the script's snapshot already had"
lb backup immich | tee "$OUT/immich1.json"
S1=$(grep -o '"snapshot": "[0-9_]*"' "$OUT/immich1.json" | cut -d'"' -f4)
D=/drive/backup-umbrel-immich
drive "test \"\$(readlink $D/latest)\" = $S1" || fail "latest does not point at $S1"
drive "test -f $D/$S1/backups/immich-db-backup-20261211T020000-v3.4.2-pg14.19.sql.gz && test -f $D/$S1/profile/admin/me.jpg && test -f $D/$S1/upload/x/part.jpg" || fail "a folder is missing from $S1"
drive "test ! -e $D/$S1/thumbs && test ! -e $D/$S1/encoded-video" || fail "thumbnails were copied"
drive "ls -A $D/$S1/backups" | tee "$OUT/immich1-backups.txt"
test "$(tr '\n' ' ' < "$OUT/immich1-backups.txt")" = ".immich immich-db-backup-20261211T020000-v3.4.2-pg14.19.sql.gz " || fail "backups should hold only .immich and the newest finished dump"
grep -q '"skipped": 2' "$OUT/immich1.json" || fail "the run should report 2 skipped dumps"
echo "only the newest database dump was saved"
drive "test \$(stat -c %i $D/$S1/library/admin/2026/11/IMG_0001.jpg) = \$(stat -c %i $D/20260101_000000/library/admin/2026/11/IMG_0001.jpg)" || fail "IMG_0001 was copied again instead of linked"
echo "IMG_0001 is a hard link to the script's snapshot"

step "second and third runs: unchanged photos take no space, a changed one does, retention keeps 3"
sleep 1
lb backup immich > "$OUT/immich2.json"
S2=$(grep -o '"snapshot": "[0-9_]*"' "$OUT/immich2.json" | cut -d'"' -f4)
grep -q '"addedBytes": 0' "$OUT/immich2.json" || fail "the second run copied data: $(grep addedBytes "$OUT/immich2.json")"
drive "test \$(stat -c %i $D/$S2/library/admin/2026/11/IMG_0002.heic) = \$(stat -c %i $D/$S1/library/admin/2026/11/IMG_0002.heic)" || fail "IMG_0002 was not linked"
drive 'head -c 1000000 /dev/urandom > /apps/immich/data/upload/library/admin/2026/11/IMG_0002.heic'
sleep 1
lb backup immich > "$OUT/immich3.json"
S3=$(grep -o '"snapshot": "[0-9_]*"' "$OUT/immich3.json" | cut -d'"' -f4)
grep -q '"addedBytes": 1000000' "$OUT/immich3.json" || fail "the third run should copy exactly the changed photo: $(grep addedBytes "$OUT/immich3.json")"
drive "test \$(stat -c %i $D/$S3/library/admin/2026/11/IMG_0002.heic) != \$(stat -c %i $D/$S2/library/admin/2026/11/IMG_0002.heic)" || fail "the changed photo is linked to the old one"
drive "test ! -e $D/20260101_000000 && test -d $D/$S1 && test -d $D/$S2 && test -d $D/$S3" || fail "retention did not keep the newest 3"
drive "ls $D" | tee "$OUT/immich-drive.txt"
lb snapshots immich > "$OUT/immich-snapshots.json"
grep -q '"latest": true' "$OUT/immich-snapshots.json" || fail "the snapshot list has no latest"

step "the job waits while immich-backup.sh holds the lock"
if inside lifeboat sh -c "flock -n /umbrel/external/backup/backup-umbrel-immich/.lock sleep 6 & sleep 1; lifeboat backup immich" > "$OUT/locked.txt" 2>&1; then fail "a backup ran while the script held the lock"; fi
grep -q 'holds' "$OUT/locked.txt" || fail "unexpected: $(cat "$OUT/locked.txt")"
echo "refused while locked: ok"
sleep 6

step "nothing is written to a drive that is not plugged in"
api /api/jobs '{"job":{"id":"unplugged","schedule":"04:00","source":{"type":"folders","base":"/Apps/immich/data/upload","paths":["profile"]},"destination":{"type":"snapshots","path":"/External/nodrive/photos"}}}' >/dev/null
if lb backup unplugged > "$OUT/unplugged.txt" 2>&1; then fail "a backup ran to a drive that is not mounted"; fi
grep -q 'drive "nodrive" is not mounted' "$OUT/unplugged.txt" || fail "unexpected: $(cat "$OUT/unplugged.txt")"
inside lifeboat test ! -e /umbrel/external/nodrive/photos || fail "it created the folder anyway"
api /api/jobs/unplugged/delete '{}' >/dev/null
echo "refused: ok"

step "the same photos as an encrypted restic job, added by editing jobs.yml"
inside lifeboat sh -c 'cat /data/jobs.yml' > "$OUT/jobs.yml"
cat >> "$OUT/jobs.yml" <<'YAML'
  # added by hand in the e2e test
  - id: immich-restic
    schedule: "05:00"
    source: { type: folders, base: /Apps/immich/data/upload, paths: [library, backups], newestOnly: [backups] }
    destination: { type: restic, repo: /External/backup/immich-restic }
YAML
api /api/config "$(node -e 'console.log(JSON.stringify({ text: require("fs").readFileSync(process.argv[1], "utf8") }))' "$OUT/jobs.yml")"
lb backup immich-restic | tee "$OUT/immich-restic.json"
lb snapshots immich-restic | grep -q '"short"' || fail "no restic snapshot for immich-restic"
inside lifeboat sh -c 'RESTIC_PASSWORD="$LIFEBOAT_RESTIC_PASSWORD" restic -r /umbrel/external/backup/immich-restic ls latest' > "$OUT/immich-restic-ls.txt"
grep -q 'immich-db-backup-20261211T' "$OUT/immich-restic-ls.txt" && grep -q '/backups/.immich' "$OUT/immich-restic-ls.txt" || fail "restic is missing the newest dump or .immich"
if grep -q 'immich-db-backup-20261210T\|\.tmp' "$OUT/immich-restic-ls.txt"; then fail "restic saved an older or unfinished dump"; fi
inside lifeboat grep -q 'added by hand in the e2e test' /data/jobs.yml || fail "the hand-written comment was lost"

step "an encrypted job can save to a network share, and never to one that is not connected"
api /api/jobs '{"job":{"id":"offsite","schedule":"06:00","source":{"type":"folders","base":"/Apps/immich/data/upload","paths":["library"]},"destination":{"type":"restic","repo":"/Network/nas/Backup/immich"}}}' >/dev/null
lb backup offsite | tee "$OUT/offsite.json"
inside lifeboat sh -c 'RESTIC_PASSWORD="$LIFEBOAT_RESTIC_PASSWORD" restic -r /umbrel/network/nas/Backup/immich ls latest' > "$OUT/offsite-ls.txt"
grep -q 'IMG_0001.jpg' "$OUT/offsite-ls.txt" || fail "the share's restic repo is missing IMG_0001.jpg"
drive "test -f /share/immich/config" || fail "no restic repo on the share"
api /api/jobs '{"job":{"id":"offline","schedule":"06:30","source":{"type":"folders","base":"/Apps/immich/data/upload","paths":["profile"]},"destination":{"type":"restic","repo":"/Network/nas/Offline/immich"}}}' >/dev/null
if lb backup offline > "$OUT/offline.txt" 2>&1; then fail "a backup ran to a share that is not connected"; fi
grep -q 'share "nas/Offline" is not connected' "$OUT/offline.txt" || fail "unexpected: $(cat "$OUT/offline.txt")"
inside lifeboat test ! -e /umbrel/network/nas/Offline || fail "it created the folder anyway"
if api /api/jobs '{"job":{"id":"plain-share","schedule":"07:00","source":{"type":"folders","base":"/Apps/immich/data/upload","paths":["profile"]},"destination":{"type":"snapshots","path":"/Network/nas/Backup/plain"}}}' > "$OUT/plain-share.txt" 2>&1; then fail "plain snapshots were allowed on a share"; fi
api /api/jobs/offsite/delete '{}' >/dev/null
api /api/jobs/offline/delete '{}' >/dev/null
echo "network share: ok"

step "read-only proof"
node test/readonly-check.mjs
node --test --test-reporter=tap lifeboat/lib.test.mjs test/readonly-check.test.mjs 2>&1 | grep -E '^# (pass|fail)'
dc exec -T gateway cat /tmp/requests.log > "$OUT/requests.log"
echo "requests Lifeboat made, by side and method:"
awk '{print $1, $2}' "$OUT/requests.log" | sort | uniq -c
if grep -E '^supabase ' "$OUT/requests.log" | grep -vE '^supabase GET |^supabase POST /auth/v1/token\?grant_type=password 200$'; then
  fail "a request to the source other than a GET or the sign-in"
fi
grep -qE '^r2 .* 403 ' "$OUT/requests.log" && fail "R2's lock rejected a request"
if inside lifeboat psql "$SOURCE_URL" -c "create table public.lifeboat_probe (id int)"; then fail "the read-only role can write"; fi
echo "the source role cannot write: ok"

step "screenshot"
inside browser npx -y playwright@1.56.1 screenshot --full-page --viewport-size=1200,1060 --wait-for-timeout=1500 http://lifeboat:7746/ /tmp/lifeboat.png
docker cp "$(dc ps -q browser):/tmp/lifeboat.png" "$OUT/lifeboat.png"

step "alert after 26 hours without a successful backup"
inside lifeboat node -e "const fs = require('fs'); const s = JSON.parse(fs.readFileSync('/data/state.json')); s.jobs.supabase.lastSuccessAt = new Date(Date.now() - 27 * 3600e3).toISOString(); delete s.jobs.supabase.alertedAt; fs.writeFileSync('/data/state.json', JSON.stringify(s));"
dc restart lifeboat >/dev/null
dc up -d --wait lifeboat >/dev/null
for _ in $(seq 1 60); do dc exec -T gateway grep -q '^webhook POST' /tmp/requests.log && break; sleep 3; done
dc exec -T gateway grep '^webhook POST' /tmp/requests.log || fail "no webhook alert"
inside browser node -e "fetch('http://lifeboat:7746/widgets/status').then((r) => r.text()).then(console.log)" | tee "$OUT/widget.json"
grep -q OVERDUE "$OUT/widget.json" || fail "widget does not show OVERDUE"
inside browser npx -y playwright@1.56.1 screenshot --full-page --viewport-size=1200,1060 --wait-for-timeout=1500 http://lifeboat:7746/ /tmp/overdue.png
docker cp "$(dc ps -q browser):/tmp/overdue.png" "$OUT/lifeboat-overdue.png"

step "all checks passed"
