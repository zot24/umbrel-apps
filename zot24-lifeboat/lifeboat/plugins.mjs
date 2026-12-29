// Backup plugins. A job pairs one source (what to read) with one destination
// (how and where to keep it):
//
//   source.prepare(cfg, ctx)        -> { paths: [absolute dirs to save], exclude: [absolute files to skip], manifest }
//   destination.save(cfg, prep, ctx) -> a summary of the new snapshot
//   destination.list(cfg, ctx)       -> snapshots, newest first
//
// validate(cfg) returns a list of problems; places(cfg) / place(cfg) name the
// folders a job reads and writes, so overlapping jobs are refused.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readlink, rename, rm, rmdir, stat, statfs, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DESTINATION_ROOTS, SOURCE_ROOTS, assertDriveMounted, splitVirtual, toSystem } from './paths.mjs';
import * as source from './source.mjs';
import { DATA, readState, updateState } from './state.mjs';
import { childEnv, run, setting } from './util.mjs';

// rsync and restic read * ? [ and \\ in a pattern as wildcards; a backslash
// makes them match only themselves.
export const escapeGlob = (s) => s.replace(/[*?[\\]/g, '\\$&');
const sum = (values) => [...values].reduce((a, b) => a + b, 0);
const rootIn = (virtual, roots) => roots.includes(splitVirtual(virtual)?.root);
const orList = (roots) => `${roots.slice(0, -1).join(', ')} or ${roots.at(-1)}`;
// Snapshots hard-link unchanged files to the previous snapshot. Network shares
// can't be trusted with hard links, so only restic may save to /Network.
const SNAPSHOT_ROOTS = DESTINATION_ROOTS.filter((root) => root !== '/Network');
const isNameList = (v) => Array.isArray(v) && v.length > 0 && v.every((p) => typeof p === 'string' && p && !p.split('/').some((s) => s === '' || s === '.' || s === '..'));

// ---------------------------------------------------------------- sources

// Supabase-managed schemas with no project data, or data that is useless
// outside the project (vault secrets are sealed with the project's key).
export const SKIP_SCHEMAS = ['_analytics', '_realtime', '_supavisor', 'cron', 'dbdev', 'graphql', 'graphql_public', 'net', 'pgbouncer',
  'pgmq', 'pgsodium', 'pgsodium_masks', 'pgtle', 'realtime', 'repack', 'supabase_functions', 'tiger', 'tiger_data', 'topology', 'vault'];

// Restores read the manifest and files from this path inside each snapshot.
export const STAGE = `${DATA}/stage`;

const supabase = {
  label: 'Supabase project',
  destinations: ['restic'],
  validate: () => [],
  missing: () => source.missingSettings(),
  describe: () => (source.sourceProject() ? `Supabase ${source.sourceProject()}` : 'Supabase (not configured in .env)'),
  async prepare(cfg, { step }) {
    const db = `${STAGE}/db`;
    await rm(db, { recursive: true, force: true });
    await mkdir(db, { recursive: true });

    step('dumping database');
    await source.dumpRoles(`${db}/roles.sql`);
    await source.dumpDatabase(`${db}/database.dump`, SKIP_SCHEMAS);
    const counts = await dumpRowCounts(`${db}/database.dump`);

    step('pulling storage');
    const { fetched, ...storage } = await mirrorStorage(`${STAGE}/storage`);

    const manifest = { takenAt: new Date().toISOString(), project: source.sourceProject(), tables: counts.size, rows: sum(counts.values()), ...storage };
    await writeFile(`${STAGE}/manifest.json`, JSON.stringify(manifest, null, 2));
    return { paths: [STAGE], manifest: { ...manifest, fetched } };
  },
};

// Folders: any set of folders under one base. The Immich preset is the
// folders Immich's docs say to back up (library, upload, profile, and its
// own nightly database dumps in backups); thumbnails and transcoded videos
// are left out because Immich can make them again. Immich keeps 14 dumps of
// about the same size, and each is a new file, so no snapshot can link it to
// the last one: saving only the newest keeps one per snapshot.
export const PRESETS = {
  immich: { base: '/Apps/immich/data/upload', paths: ['library', 'upload', 'backups', 'profile'], newestOnly: ['backups'] },
};

// Of the files directly in a folder ({name, mtimeMs}), the names to skip so
// only the newest is saved. Hidden files (Immich's .immich marker) are always
// saved, and a file still being written (*.tmp) is never the newest.
export function olderFiles(files) {
  const visible = files.filter((f) => !f.name.startsWith('.'));
  const newest = visible.filter((f) => !f.name.endsWith('.tmp'))
    .reduce((a, f) => (!a || f.mtimeMs > a.mtimeMs || (f.mtimeMs === a.mtimeMs && f.name > a.name) ? f : a), null);
  return visible.filter((f) => f !== newest).map((f) => f.name).sort();
}

const folders = {
  label: 'Folders',
  validate(cfg) {
    const errors = [];
    if (!rootIn(cfg.base, SOURCE_ROOTS)) errors.push(`base must be a folder under ${SOURCE_ROOTS.join(', ')}`);
    if (!isNameList(cfg.paths)) errors.push('paths must list one or more folders inside base');
    else if (new Set(cfg.paths.map((p) => path.posix.basename(p))).size !== cfg.paths.length) errors.push('two paths end in the same folder name');
    if (cfg.newestOnly !== undefined && !(isNameList(cfg.newestOnly) && isNameList(cfg.paths) && cfg.newestOnly.every((p) => cfg.paths.includes(p)))) {
      errors.push('newestOnly must list folders that are also in paths');
    }
    return errors;
  },
  missing: () => [],
  places: (cfg) => (rootIn(cfg.base, SOURCE_ROOTS) && isNameList(cfg.paths) ? cfg.paths.map((p) => toSystem(`${cfg.base}/${p}`)) : []),
  describe: (cfg) => `${cfg.base}/{${cfg.paths.join(',')}}${cfg.newestOnly?.length ? ` (newest file only in ${cfg.newestOnly.join(', ')})` : ''}`,
  async prepare(cfg, { step }) {
    step('checking folders');
    assertDriveMounted(cfg.base);
    const paths = [];
    for (const p of cfg.paths) {
      const dir = toSystem(`${cfg.base}/${p}`);
      const st = await stat(dir).catch(() => null);
      if (!st?.isDirectory()) throw new Error(`source folder missing: ${cfg.base}/${p}`);
      paths.push(dir);
    }
    const exclude = [];
    for (const p of cfg.newestOnly ?? []) {
      const dir = toSystem(`${cfg.base}/${p}`);
      const files = [];
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.isFile()) files.push({ name: e.name, mtimeMs: (await stat(`${dir}/${e.name}`)).mtimeMs });
      }
      exclude.push(...olderFiles(files).map((name) => `${dir}/${name}`));
    }
    return { paths, exclude, manifest: { takenAt: new Date().toISOString(), base: cfg.base, folders: cfg.paths, skipped: exclude.length } };
  },
};

export const sources = { folders, supabase };

const COPY_LINE = /^COPY ((?:"(?:[^"]|"")+"|[^\s."]+)\.(?:"(?:[^"]|"")+"|[^\s."]+)) (?:\(.*\) )?FROM stdin;$/;

// Rows per table in a dump, read from its COPY blocks (one line per row).
export async function countCopyRows(stream) {
  const counts = new Map();
  let table = null;
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    if (table === null) {
      const m = line.match(COPY_LINE);
      if (m) counts.set((table = m[1]), 0);
    } else if (line === '\\.') table = null;
    else counts.set(table, counts.get(table) + 1);
  }
  return counts;
}

export async function dumpRowCounts(file) {
  const child = spawn('pg_restore', ['--data-only', '--file=-', file], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on('close', resolve));
  const counts = await countCopyRows(child.stdout);
  if ((await exited) !== 0) throw new Error(`pg_restore could not read ${file}: ${stderr.trim()}`);
  return counts;
}

export function safePath(...parts) {
  const segments = parts.flatMap((p) => p.split('/'));
  if (segments.some((s) => s === '' || s === '.' || s === '..')) throw new Error(`cannot store object "${parts.join('/')}" as a file`);
  return segments.join('/');
}

export async function walk(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else out.push(p);
  }
  return out;
}

async function pruneEmptyDirs(dir) {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await pruneEmptyDirs(path.join(dir, e.name));
  }
  await rmdir(dir).catch(() => {});
}

// Keep a local mirror of every object, so a run only GETs what changed.
async function mirrorStorage(root) {
  const buckets = await source.buckets();
  const expected = await source.objectCounts();
  await mkdir(root, { recursive: true });
  for (const name of await readdir(root)) {
    if (!buckets.includes(name)) await rm(path.join(root, name), { recursive: true, force: true });
  }
  let objects = 0;
  let bytes = 0;
  let fetched = 0;
  for (const bucket of buckets) {
    const keep = new Set();
    let listed = 0;
    for await (const o of source.listObjects(bucket)) {
      const file = path.join(root, safePath(bucket, o.key));
      keep.add(file);
      listed++;
      bytes += o.size;
      const st = await stat(file).catch(() => null);
      if (st?.size === o.size && Math.floor(st.mtimeMs / 1000) === Math.floor(o.lastModified / 1000)) continue;
      await mkdir(path.dirname(file), { recursive: true });
      await source.downloadObject(bucket, o.key, `${file}.lifeboat-part`);
      const got = await stat(`${file}.lifeboat-part`);
      if (o.size >= 0 && got.size !== o.size) {
        throw new Error(`bucket ${bucket}: ${o.key} is ${got.size} bytes on disk and ${o.size} in the listing`);
      }
      await utimes(`${file}.lifeboat-part`, o.lastModified, o.lastModified);
      await rename(`${file}.lifeboat-part`, file);
      fetched++;
    }
    if (listed < (expected[bucket] ?? 0)) {
      const why = source.usesServiceRole()
        ? 'storage.objects has more rows than the listing returned'
        : 'the backup user cannot see every object. Set the service role key so policies do not hide files';
      throw new Error(`bucket ${bucket}: saw ${listed} of ${expected[bucket]} objects; ${why}`);
    }
    for (const file of await walk(path.join(root, bucket))) if (!keep.has(file)) await rm(file);
    await pruneEmptyDirs(path.join(root, bucket));
    objects += listed;
  }
  return { buckets, objects, bytes, fetched };
}

// ----------------------------------------------------------- destinations

const DAY = 86_400_000;
export const R2_MIN_AGE = 30 * DAY;
const KEEP = ['--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '12', '--keep-yearly', 'unlimited'];

const R2 = {
  accessKeyId: setting('LIFEBOAT_R2_ACCESS_KEY_ID'),
  secretAccessKey: setting('LIFEBOAT_R2_SECRET_ACCESS_KEY'),
  endpoint: setting('LIFEBOAT_R2_ENDPOINT').replace(/\/$/, ''),
  bucket: setting('LIFEBOAT_R2_BUCKET'),
};
const RESTIC_PASSWORD = setting('LIFEBOAT_RESTIC_PASSWORD');

export const resticLocal = (repo) => ({ RESTIC_REPOSITORY: repo, RESTIC_PASSWORD, RESTIC_CACHE_DIR: `${DATA}/cache` });
// R2 aliases us-east-1 to its "auto" region.
export const resticR2 = () => ({
  RESTIC_REPOSITORY: `s3:${R2.endpoint}/${R2.bucket}`,
  RESTIC_PASSWORD,
  RESTIC_CACHE_DIR: `${DATA}/cache`,
  AWS_ACCESS_KEY_ID: R2.accessKeyId,
  AWS_SECRET_ACCESS_KEY: R2.secretAccessKey,
  AWS_DEFAULT_REGION: 'us-east-1',
});
const rcloneEnv = {
  RCLONE_CONFIG_R2_TYPE: 's3',
  RCLONE_CONFIG_R2_PROVIDER: 'Cloudflare',
  RCLONE_CONFIG_R2_ACCESS_KEY_ID: R2.accessKeyId,
  RCLONE_CONFIG_R2_SECRET_ACCESS_KEY: R2.secretAccessKey,
  RCLONE_CONFIG_R2_ENDPOINT: R2.endpoint,
  RCLONE_CONFIG_R2_REGION: 'us-east-1',
  RCLONE_CONFIG_R2_NO_CHECK_BUCKET: 'true',
};
const R2_REMOTE = `r2:${R2.bucket}`;
const REPO_FILES = ['/config', '/keys/**', '/snapshots/**', '/index/**', '/data/**'];

export const restic = (env, args) => run('restic', args, { env });
const rclone = (args, stdin) => run('rclone', args, { env: rcloneEnv, stdin });

const resticRepo = (cfg) => toSystem(cfg.repo);

const resticDestination = {
  label: 'Encrypted (restic)',
  validate(cfg) {
    const errors = [];
    if (!rootIn(cfg.repo, DESTINATION_ROOTS)) errors.push(`repo must be a folder under ${orList(DESTINATION_ROOTS)}`);
    if (cfg.r2 !== undefined && typeof cfg.r2 !== 'boolean') errors.push('r2 must be true or false');
    return errors;
  },
  missing(cfg) {
    const required = { LIFEBOAT_RESTIC_PASSWORD: RESTIC_PASSWORD };
    if (cfg.r2) Object.assign(required, { LIFEBOAT_R2_ACCESS_KEY_ID: R2.accessKeyId, LIFEBOAT_R2_SECRET_ACCESS_KEY: R2.secretAccessKey, LIFEBOAT_R2_ENDPOINT: R2.endpoint, LIFEBOAT_R2_BUCKET: R2.bucket });
    return Object.keys(required).filter((name) => !required[name]);
  },
  place: (cfg) => (rootIn(cfg.repo, DESTINATION_ROOTS) ? resticRepo(cfg) : null),
  describe: (cfg) => `restic ${cfg.repo}${cfg.r2 ? ' + R2' : ''}`,
  async save(cfg, { paths, exclude = [] }, { step }) {
    assertDriveMounted(cfg.repo);
    const repo = resticRepo(cfg);
    step('saving snapshot');
    if (!existsSync(`${repo}/config`)) {
      await mkdir(repo, { recursive: true });
      // A reinstall carries on the repo already in R2 instead of starting a new one.
      if (cfg.r2 && (await listR2()).has('config')) await rclone(['copy', R2_REMOTE, repo, ...REPO_FILES.flatMap((f) => ['--include', f])]);
      else await restic(resticLocal(repo), ['init']);
    }
    const { stdout } = await restic(resticLocal(repo), ['backup', '--json', '--quiet', '--host', 'lifeboat', '--tag', 'lifeboat', ...exclude.flatMap((f) => ['--exclude', escapeGlob(f)]), ...paths]);
    const summary = stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.message_type === 'summary');
    const snapshot = summary.snapshot_id;

    step('applying retention');
    await restic(resticLocal(repo), ['forget', '--prune', '--host', 'lifeboat', ...KEEP]);
    const result = { snapshot, addedBytes: summary.data_added ?? null, totalBytes: summary.total_bytes_processed ?? null };
    if (!cfg.r2) return result;

    step('copying to R2');
    const r2 = await mirrorToR2(repo, Date.now());
    await restic(resticR2(), ['--no-lock', 'cat', 'snapshot', snapshot]);
    return { ...result, r2 };
  },
  async list(cfg, { from = 'local' } = {}) {
    const repo = resticRepo(cfg);
    if (from === 'local' && !existsSync(`${repo}/config`)) return [];
    const { stdout } = await restic(from === 'r2' ? resticR2() : resticLocal(repo), ['--no-lock', 'snapshots', '--json']);
    return JSON.parse(stdout)
      .map((s) => ({ id: s.id, short: s.short_id, time: s.time, bytes: s.summary?.total_bytes_processed ?? null }))
      .reverse();
  },
};

// --- R2: an append-only mirror of the local repo, files compared by size ---

// A file leaves R2 only once it has been gone from the local repo for 30
// days. Everything it held was then in some repo state of the last 30 days,
// so the R2 copy stays a consistent restic repo, and it is at least 30 days
// old, so the bucket's Object Lock allows the delete.
export function planR2Deletes(remote, local, gone, now) {
  const remove = [];
  const waiting = {};
  for (const file of remote) {
    if (local.has(file)) continue;
    const since = gone[file] ?? now;
    if (now - since >= R2_MIN_AGE) remove.push(file);
    else waiting[file] = since;
  }
  return { remove, waiting };
}

async function listLocalRepo(repo) {
  const files = new Map();
  for (const file of await walk(repo)) {
    const rel = path.relative(repo, file);
    if (!rel.startsWith('locks/')) files.set(rel, (await stat(file)).size);
  }
  return files;
}

async function listR2() {
  const { stdout } = await rclone(['lsf', '-R', '--files-only', '--format', 'sp', '--separator', '\t', R2_REMOTE]);
  return new Map(stdout.split('\n').filter(Boolean).map((l) => {
    const [size, file] = l.split('\t');
    return [file, Number(size)];
  }));
}

async function mirrorToR2(repo, now) {
  await rclone(['copy', repo, R2_REMOTE, '--exclude', '/locks/**', '--ignore-existing']);
  const local = await listLocalRepo(repo);
  const remote = await listR2();
  const short = [...local].filter(([file, size]) => remote.get(file) !== size);
  if (short.length) throw new Error(`R2 copy is missing ${short.length} files, e.g. ${short[0][0]}`);
  const repoFiles = [...remote.keys()].filter((f) => f === 'config' || /^(keys|snapshots|index|data)\//.test(f));
  const { remove, waiting } = planR2Deletes(repoFiles, local, (await readState()).r2Gone ?? {}, now);
  if (remove.length) await rclone(['delete', R2_REMOTE, '--files-from-raw', '-'], remove.join('\n'));
  await updateState({ r2Gone: waiting });
  return { files: remote.size - remove.length, deleted: remove.length, held: Object.keys(waiting).length };
}

// --- snapshots: plain folders, hard-linked to the previous snapshot ---
//
// The layout of immich-backup.sh, so its snapshots carry on as this job's
// history: <path>/<UTC yyyymmdd_hhmmss>/<folder>/..., a "latest" symlink,
// work in .inprogress-<ts> until a run fully succeeds, and a .lock that the
// script flocks too, so the two never run at once. A file unchanged since
// the previous snapshot is a hard link to it and takes no extra space.

export const SNAPSHOT_NAME = /^\d{8}_\d{6}$/;

export const snapshotName = (date = new Date()) => date.toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);

export function snapshotTime(name) {
  const m = name.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
}

// The oldest snapshots past `keep`. Never the one "latest" points at.
export function planPrune(names, keep, latest) {
  const sorted = names.filter((n) => SNAPSHOT_NAME.test(n)).sort();
  return sorted.slice(0, Math.max(0, sorted.length - keep)).filter((n) => n !== latest);
}

// "Number of regular files transferred: 1,234" and friends, from rsync --stats.
export function parseRsyncStats(out) {
  const num = (label) => {
    const m = out.match(new RegExp(`^${label}: ([\\d,]+)`, 'm'));
    return m ? Number(m[1].replace(/,/g, '')) : 0;
  };
  return {
    files: num('Number of regular files transferred'),
    totalBytes: num('Total file size'),
    addedBytes: num('Total transferred file size'),
  };
}

// Hold an exclusive flock on `file` for as long as the returned release()
// is not called, from a child `flock` process (Node has no flock call).
function holdFlock(file) {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', ['-n', file, 'cat'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    child.on('error', (e) => done(reject, e));
    child.on('exit', () => done(reject, Object.assign(new Error(`another backup holds ${file} (is immich-backup.sh still running?)`), { busy: true })));
    setTimeout(() => done(resolve, () => new Promise((r) => { child.once('exit', r); child.stdin.end(); })), 400);
  });
}

const snapshotsDestination = {
  label: 'Plain folders (snapshots)',
  validate(cfg) {
    const errors = [];
    if (!rootIn(cfg.path, SNAPSHOT_ROOTS)) errors.push(`path must be a folder under ${orList(SNAPSHOT_ROOTS)}`);
    if (!(Number.isInteger(cfg.keep ?? 14) && (cfg.keep ?? 14) >= 1)) errors.push('keep must be a whole number of snapshots, at least 1');
    return errors;
  },
  missing: () => [],
  place: (cfg) => (rootIn(cfg.path, SNAPSHOT_ROOTS) ? toSystem(cfg.path) : null),
  describe: (cfg) => `${cfg.path} (keep ${cfg.keep ?? 14})`,
  async save(cfg, { paths, exclude = [] }, { step }) {
    assertDriveMounted(cfg.path);
    const dest = toSystem(cfg.path);
    const keep = cfg.keep ?? 14;
    await mkdir(dest, { recursive: true });
    const release = await holdFlock(`${dest}/.lock`);
    try {
      // Leftovers from a crashed or failed run are incomplete.
      for (const name of await readdir(dest)) if (name.startsWith('.inprogress-')) await rm(`${dest}/${name}`, { recursive: true, force: true });

      const ts = snapshotName();
      if (existsSync(`${dest}/${ts}`)) throw new Error(`a snapshot named ${ts} already exists; try again in a second`);
      const work = `${dest}/.inprogress-${ts}`;
      const latest = await readlink(`${dest}/latest`).catch(() => null);
      const base = latest && (await stat(`${dest}/${latest}`).catch(() => null))?.isDirectory() ? `${dest}/${latest}` : null;
      await mkdir(work);
      const totals = { files: 0, totalBytes: 0, addedBytes: 0 };
      for (const dir of paths) {
        step(`copying ${path.basename(dir)}`);
        const skip = exclude.filter((f) => f.startsWith(`${dir}/`)).map((f) => `--exclude=/${path.basename(dir)}/${escapeGlob(f.slice(dir.length + 1))}`);
        const { stdout } = await run('rsync', ['-a', '--delete', '--stats', ...skip, ...(base ? [`--link-dest=${base}`] : []), dir, `${work}/`]);
        const s = parseRsyncStats(stdout);
        for (const k of Object.keys(totals)) totals[k] += s[k];
      }

      // Only a fully successful run becomes a snapshot.
      await rename(work, `${dest}/${ts}`);
      await rm(`${dest}/.latest-new`, { force: true });
      await symlink(ts, `${dest}/.latest-new`);
      await rename(`${dest}/.latest-new`, `${dest}/latest`);

      step('applying retention');
      const pruned = planPrune(await readdir(dest), keep, ts);
      for (const name of pruned) await rm(`${dest}/${name}`, { recursive: true, force: true });

      const fs = await statfs(dest);
      return { snapshot: ts, base: latest, ...totals, pruned, freeBytes: fs.bavail * fs.bsize };
    } finally {
      await release();
    }
  },
  async list(cfg) {
    const dest = toSystem(cfg.path);
    const names = await readdir(dest).catch(() => []);
    const latest = await readlink(`${dest}/latest`).catch(() => null);
    return names.filter((n) => SNAPSHOT_NAME.test(n)).sort().reverse()
      .map((n) => ({ id: n, short: n, time: snapshotTime(n), latest: n === latest, path: `${cfg.path}/${n}` }));
  },
};

export const destinations = { snapshots: snapshotsDestination, restic: resticDestination };

export async function readManifest(repoEnv, snapshotId) {
  return JSON.parse((await restic(repoEnv, ['--no-lock', 'dump', snapshotId, `${STAGE}/manifest.json`])).stdout);
}

