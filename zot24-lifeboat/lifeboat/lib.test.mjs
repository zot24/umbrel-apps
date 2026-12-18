process.env.TZ = 'America/Asuncion';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import test from 'node:test';

const dir = mkdtempSync(`${tmpdir()}/lifeboat-test-`);
process.env.LIFEBOAT_CONFIG_FILE = `${dir}/jobs.yml`;
const { isDue, lastSlot, nextSlot, parseConfig, upsertJob, deleteJob, loadConfig, initialConfig } = await import('./jobs.mjs');
const { R2_MIN_AGE, countCopyRows, escapeGlob, olderFiles, parseRsyncStats, planPrune, planR2Deletes, snapshotName, snapshotTime, sources } = await import('./plugins.mjs');
const { assertDriveMounted, mountPoints, splitVirtual, toSystem } = await import('./paths.mjs');
const { migrateState } = await import('./state.mjs');
const { recordRun } = await import('./lib.mjs');
const { projectOf, signGet } = await import('./source.mjs');

const IMMICH = `timezone: America/Los_Angeles
jobs:
  # the photos
  - id: immich
    name: Immich photos
    schedule: "19:30"
    source:
      type: folders
      base: /Apps/immich/data/upload
      paths: [library, upload, backups, profile]
    destination:
      type: snapshots
      path: /External/backup/backup-umbrel-immich
      keep: 14
`;

test('next and last slots are the daily HH:MM in the configured time zone (Asuncion, UTC-3)', () => {
  assert.equal(nextSlot('03:00', new Date('2026-10-31T12:00:00Z')).toISOString(), '2026-11-01T06:00:00.000Z');
  assert.equal(nextSlot('03:00', new Date('2026-11-01T05:59:00Z')).toISOString(), '2026-11-01T06:00:00.000Z');
  assert.equal(nextSlot('03:00', new Date('2026-11-01T06:00:00Z')).toISOString(), '2026-11-02T06:00:00.000Z');
  assert.equal(lastSlot('03:00', new Date('2026-11-01T06:00:00Z')).toISOString(), '2026-11-01T06:00:00.000Z');
  assert.equal(lastSlot('03:00', new Date('2026-11-01T05:59:00Z')).toISOString(), '2026-10-31T06:00:00.000Z');
});

test('a job is due once per slot, and a new job waits for its first slot', () => {
  const job = { enabled: true, schedule: '03:00' };
  const at = (iso) => new Date(iso);
  assert.equal(isDue(job, { addedAt: '2026-11-01T07:00:00Z' }, at('2026-11-01T08:00:00Z')), false);
  assert.equal(isDue(job, { addedAt: '2026-11-01T07:00:00Z' }, at('2026-11-02T06:00:30Z')), true);
  assert.equal(isDue(job, { lastAttemptAt: '2026-11-02T06:00:31Z' }, at('2026-11-02T09:00:00Z')), false);
  // The Umbrel was off at 03:00: the run happens when Lifeboat is back.
  assert.equal(isDue(job, { lastAttemptAt: '2026-11-01T06:00:05Z' }, at('2026-11-02T14:00:00Z')), true);
  assert.equal(isDue({ ...job, enabled: false }, { lastAttemptAt: '2026-10-01T00:00:00Z' }, at('2026-11-02T14:00:00Z')), false);
});

test('an Immich folders-to-snapshots job is valid and gets defaults', () => {
  const { errors, jobs, timezone } = parseConfig(IMMICH);
  assert.deepEqual(errors, []);
  assert.equal(timezone, 'America/Los_Angeles');
  assert.equal(jobs[0].enabled, true);
  assert.equal(jobs[0].staleAfterHours, 26);
});

test('bad jobs are refused with every problem listed', () => {
  const bad = (yaml) => parseConfig(yaml).errors;
  assert.match(bad('jobs: [{id: A, schedule: "3am", source: {type: x}, destination: {type: y}}]').join('\n'), /id must be.*\n.*schedule.*\n.*source.type.*\n.*destination.type/);
  assert.match(bad('timezone: Mars/Base\njobs: []').join(), /not a known time zone/);
  assert.match(bad(IMMICH.replace('/External/backup/backup-umbrel-immich', '/Apps/immich/data/upload/library/x')).join(), /path must be a folder under \/External or \/Lifeboat/);
  assert.match(bad(IMMICH.replace('/External/backup/backup-umbrel-immich', '/Network/nas/Backup/immich')).join(), /path must be a folder under \/External or \/Lifeboat/);
  assert.deepEqual(bad(`jobs:\n  - {id: n, schedule: "03:00", source: {type: folders, base: /Home, paths: [Photos]}, destination: {type: restic, repo: "/Network/nas/Backup (Umbrel)/photos"}}`), []);
  assert.match(bad(`jobs:\n  - {id: n, schedule: "03:00", source: {type: folders, base: /Home, paths: [Photos]}, destination: {type: restic, repo: /etc/x}}`).join(), /repo must be a folder under \/External, \/Network or \/Lifeboat/);
  assert.match(bad(IMMICH.replace('/External/backup/backup-umbrel-immich', '/Lifeboat/../x')).join(), /path must be a folder/);
  assert.match(bad(IMMICH.replace('[library, upload, backups, profile]', '[library, ../../etc]')).join(), /paths must list/);
  assert.match(bad(IMMICH.replace('[library, upload, backups, profile]', '[a/library, b/library]')).join(), /same folder name/);
  assert.match(bad(`jobs:\n  - {id: s, schedule: "03:00", source: {type: supabase}, destination: {type: snapshots, path: /External/d/s}}`).join(), /supabase source can only be saved to restic/);
  assert.match(bad('jobs: [{id: a, schedule: "1:00"}').join(), /^YAML:/);
});

test('two jobs writing one place, or a job writing into its source, are refused', () => {
  const two = `${IMMICH}  - id: other
    schedule: "04:00"
    source: { type: folders, base: /Home, paths: [Photos] }
    destination: { type: snapshots, path: /External/backup/backup-umbrel-immich/nested }
`;
  assert.match(parseConfig(two).errors.join(), /jobs immich and other write to the same place/);
  const loop = `jobs:
  - id: loop
    schedule: "04:00"
    source: { type: folders, base: /External/backup, paths: [photos] }
    destination: { type: snapshots, path: /External/backup/photos/snaps }
`;
  assert.match(parseConfig(loop).errors.join(), /destination overlaps the source/);
});

test('a fresh install without Supabase settings starts with no jobs', () => {
  assert.deepEqual(parseConfig(initialConfig()).jobs, []);
  assert.match(initialConfig(), /^# Lifeboat backup jobs/);
});

test('the page edits jobs.yml in place and keeps hand-written comments', async () => {
  writeFileSync(process.env.LIFEBOAT_CONFIG_FILE, IMMICH);
  await upsertJob({ id: 'home', name: 'Home', schedule: '04:00', source: { type: 'folders', base: '/Home', paths: ['Documents'] }, destination: { type: 'restic', repo: '/External/backup/home-restic' } });
  await upsertJob({ id: 'immich', name: 'Immich photos', schedule: '20:00', source: { type: 'folders', base: '/Apps/immich/data/upload', paths: ['library', 'upload', 'backups', 'profile'] }, destination: { type: 'snapshots', path: '/External/backup/backup-umbrel-immich', keep: 14 } });
  const text = readFileSync(process.env.LIFEBOAT_CONFIG_FILE, 'utf8');
  assert.match(text, /# the photos/);
  assert.match(text, /schedule: "?20:00"?/);
  assert.deepEqual((await loadConfig()).jobs.map((j) => j.id), ['immich', 'home']);
  await assert.rejects(upsertJob({ id: 'home', schedule: 'never', source: { type: 'folders' }, destination: { type: 'restic' } }), /schedule/);
  await deleteJob('home');
  assert.deepEqual((await loadConfig()).jobs.map((j) => j.id), ['immich']);
  assert.equal(process.env.TZ, 'America/Los_Angeles');
  process.env.TZ = 'America/Asuncion';
});

test('Umbrel paths map onto the container mounts, and nothing escapes them', () => {
  assert.equal(toSystem('/Apps/immich/data/upload'), '/umbrel/apps/immich/data/upload');
  assert.equal(toSystem('/External/backup/x/'), '/umbrel/external/backup/x');
  assert.equal(toSystem('/Lifeboat/repo'), '/data/repo');
  assert.equal(toSystem('/Network/nas/Backup (Umbrel)/immich'), '/umbrel/network/nas/Backup (Umbrel)/immich');
  assert.equal(splitVirtual('/Network/../etc'), null);
  assert.equal(splitVirtual('/External/../etc'), null);
  assert.equal(splitVirtual('/etc/passwd'), null);
  assert.equal(splitVirtual('relative/path'), null);
  assert.throws(() => toSystem('/Applications/x'), /not an Umbrel path/);
});

test('writes to an external drive need the drive mounted', () => {
  const mounts = mountPoints('337 52 8:1 / /umbrel/external/backup rw,relatime shared:544 - ext4 /dev/sda1 rw\n338 52 8:2 / /umbrel/external/My\\040Drive rw - ext4 /dev/sdb1 rw\n');
  assert.doesNotThrow(() => assertDriveMounted('/External/backup/backup-umbrel-immich', mounts));
  assert.doesNotThrow(() => assertDriveMounted('/External/My Drive/x', mounts));
  assert.throws(() => assertDriveMounted('/External/unplugged/x', mounts), /drive "unplugged" is not mounted/);
  assert.doesNotThrow(() => assertDriveMounted('/Lifeboat/repo', mounts));
});

test('writes to a network share need the share connected', () => {
  const mounts = mountPoints('412 52 0:60 / /umbrel/network/nas/Backup\\040(Umbrel) rw,relatime shared:601 - cifs //nas/Backup\\040(Umbrel) rw\n');
  assert.doesNotThrow(() => assertDriveMounted('/Network/nas/Backup (Umbrel)/immich', mounts));
  assert.throws(() => assertDriveMounted('/Network/nas/Other/immich', mounts), /share "nas\/Other" is not connected/);
  assert.throws(() => assertDriveMounted('/Network/nas', mounts), /pick a folder on a share/);
});

test('snapshot names match immich-backup.sh, and retention keeps the newest', () => {
  assert.equal(snapshotName(new Date('2026-11-29T21:37:38.123Z')), '20261129_213738');
  assert.equal(snapshotTime('20261129_213738'), '2026-11-29T21:37:38Z');
  const names = ['20260825_233604', '20261129_172340', '20261129_191546', '20261129_213738', 'latest', '.lock', '.inprogress-x', 'lost+found'];
  assert.deepEqual(planPrune(names, 2, '20261129_213738'), ['20260825_233604', '20261129_172340']);
  assert.deepEqual(planPrune(names, 14, '20261129_213738'), []);
  // "latest" is never pruned, even if it is somehow not the newest.
  assert.deepEqual(planPrune(names, 1, '20260825_233604'), ['20261129_172340', '20261129_191546']);
});

test('newestOnly saves only the newest file, never a hidden or unfinished one', () => {
  const dump = (d, mtimeMs) => ({ name: `immich-db-backup-202612${d}T020000-v3.4.2-pg14.19.sql.gz`, mtimeMs });
  assert.deepEqual(olderFiles([{ name: '.immich', mtimeMs: 9 }, dump(11, 1), dump(13, 3), dump(12, 2)]), [dump(11).name, dump(12).name]);
  // A dump still being written is skipped, and the last finished one is saved.
  assert.deepEqual(olderFiles([dump(12, 2), { name: `${dump(13).name}.tmp`, mtimeMs: 3 }]), [`${dump(13).name}.tmp`]);
  // Same time: the later name wins.
  assert.deepEqual(olderFiles([dump(13, 5), dump(12, 5)]), [dump(12).name]);
  assert.deepEqual(olderFiles([{ name: '.immich', mtimeMs: 1 }]), []);
  assert.equal(escapeGlob('a*b?[c]\\d'), 'a\\*b\\?\\[c]\\\\d');

  const folders = (extra) => sources.folders.validate({ base: '/Apps/immich/data/upload', paths: ['library', 'backups'], ...extra });
  assert.deepEqual(folders({ newestOnly: ['backups'] }), []);
  assert.deepEqual(folders({}), []);
  assert.match(folders({ newestOnly: ['thumbs'] }).join(), /newestOnly must list folders that are also in paths/);
  assert.match(folders({ newestOnly: 'backups' }).join(), /newestOnly/);
  assert.match(sources.folders.describe({ base: '/Apps/x', paths: ['a', 'b'], newestOnly: ['b'] }), /newest file only in b/);
});

test('reads rsync --stats', () => {
  const out = `Number of files: 52,310 (reg: 50,000, dir: 2,310)
Number of created files: 12
Number of regular files transferred: 12
Total file size: 215,975,616,011 bytes
Total transferred file size: 115,123,456 bytes
`;
  assert.deepEqual(parseRsyncStats(out), { files: 12, totalBytes: 215975616011, addedBytes: 115123456 });
});

test('0.1 state becomes job "supabase", and runs are kept per snapshot', () => {
  const old = { firstStartAt: 'a', lastSuccessAt: 'b', alertedAt: 'c', backup: { ok: true, startedAt: 's' }, drill: { ok: true }, r2Gone: {} };
  const s = migrateState(old);
  assert.deepEqual(s.jobs.supabase, { addedAt: 'a', lastAttemptAt: 's', backup: { ok: true, startedAt: 's' }, lastSuccessAt: 'b', alertedAt: 'c' });
  assert.equal(s.backup, undefined);
  assert.deepEqual(s.drill, { ok: true });
  assert.deepEqual(migrateState(s), s);
  const next = recordRun(s, 'immich', { ok: true, finishedAt: 'f', snapshot: '20261211_033000', addedBytes: 5, totalBytes: 10 });
  assert.deepEqual(next.jobs.immich.runs, { '20261211_033000': { addedBytes: 5, totalBytes: 10 } });
  assert.equal(next.jobs.immich.lastSuccessAt, 'f');
  const failed = recordRun(next, 'immich', { ok: false, finishedAt: 'g', error: 'x' });
  assert.equal(failed.jobs.immich.lastSuccessAt, 'f');
  assert.equal(failed.jobs.immich.backup.error, 'x');
});

test('R2 keeps a file until it has been gone locally for 30 days', () => {
  const now = Date.parse('2026-10-31T00:00:00Z');
  const remote = ['config', 'data/aa/new', 'data/bb/gone-today', 'data/cc/gone-29d', 'data/dd/gone-30d'];
  const local = new Set(['config', 'data/aa/new']);
  const gone = { 'data/cc/gone-29d': now - R2_MIN_AGE + 86_400_000, 'data/dd/gone-30d': now - R2_MIN_AGE, 'data/ee/already-deleted': 0 };
  const { remove, waiting } = planR2Deletes(remote, local, gone, now);
  assert.deepEqual(remove, ['data/dd/gone-30d']);
  assert.deepEqual(waiting, { 'data/bb/gone-today': now, 'data/cc/gone-29d': gone['data/cc/gone-29d'] });
});

test('counts COPY rows per table, including quoted names and escaped newlines', async () => {
  const dump = [
    'SET statement_timeout = 0;',
    'COPY public.residents (id, notes) FROM stdin;',
    '1\tmulti\\nline',
    '2\t\\N',
    '\\.',
    'COPY public."Weird ""Table""" ("odd col") FROM stdin;',
    'a|b',
    '\\.',
    'COPY app.empty (id) FROM stdin;',
    '\\.',
    "SELECT pg_catalog.setval('public.seq', 3, true);",
  ].join('\n');
  const counts = await countCopyRows(Readable.from([dump]));
  assert.deepEqual([...counts], [['public.residents', 2], ['public."Weird ""Table"""', 1], ['app.empty', 0]]);
});

test('finds the Supabase project behind direct, pooled and other URLs', () => {
  assert.equal(projectOf('postgresql://ro:x@db.abcdefghijklmnop.supabase.co:5432/postgres'), 'abcdefghijklmnop');
  assert.equal(projectOf('postgresql://ro.abcdefghijklmnop:x@aws-0-sa-east-1.pooler.supabase.com:6543/postgres'), 'abcdefghijklmnop');
  assert.equal(projectOf('postgres://u:p@target:5432/app'), 'target:5432/app');
  assert.equal(projectOf('postgres://u:p@target/postgres'), 'target:5432/postgres');
});

test('signs S3 GETs as in the AWS SigV4 example', () => {
  const headers = signGet({
    url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'),
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(headers.authorization, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
});
