import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from './jobs.mjs';
import { toSystem } from './paths.mjs';
import { SKIP_SCHEMAS, STAGE, destinations, dumpRowCounts, readManifest, restic, resticLocal, resticR2, sources } from './plugins.mjs';
import * as source from './source.mjs';
import { DATA, acquire, clearLock, currentJob, log, readState, setStep, updateJobState, updateState } from './state.mjs';
import { run } from './util.mjs';

export { clearLock, currentJob, log, readState, updateState };
export const RESTORES = `${DATA}/restores`;
const TMP = `${DATA}/tmp`;

const sum = (values) => [...values].reduce((a, b) => a + b, 0);
export const redact = (url) => url.replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');
const psql = (url, args, stdin) => run('psql', ['-X', '-A', '-t', `--dbname=${url}`, ...args], { stdin });

// Settings a job still needs from .env.
export const missingFor = (job) => [...new Set([...(sources[job.source.type]?.missing(job.source) ?? []), ...(destinations[job.destination.type]?.missing(job.destination) ?? [])])];

export async function getJob(id) {
  const config = await loadConfig();
  const job = config.jobs.find((j) => j.id === id);
  if (!job) throw Object.assign(new Error(`no job ${id}`), { status: 404 });
  if (config.errors.length) throw Object.assign(new Error(`jobs.yml has problems: ${config.errors.join('; ')}`), { status: 400 });
  return job;
}

// The job that restore and drill work on: the Supabase one.
async function supabaseJob() {
  const { jobs } = await loadConfig();
  const job = jobs.find((j) => j.source.type === 'supabase');
  if (!job) throw Object.assign(new Error('restore and drill need a supabase job in jobs.yml'), { status: 400 });
  return job;
}

// Runs fn under the lock and records how it ended.
async function locked(kind, jobId, fn, record) {
  await acquire(kind, jobId);
  const startedAt = new Date().toISOString();
  const step = (s) => setStep(kind, jobId, startedAt, s);
  try {
    const result = await fn(step);
    const done = { ok: true, startedAt, finishedAt: new Date().toISOString(), ...result };
    await record(done);
    log(`${kind}${jobId ? ` ${jobId}` : ''}: ok`);
    return done;
  } catch (e) {
    if (!e.busy) await record({ ok: false, startedAt, finishedAt: new Date().toISOString(), error: e.message });
    log(`${kind}${jobId ? ` ${jobId}` : ''}: FAILED: ${e.message}`);
    throw e;
  } finally {
    if ((await currentJob())?.pid === process.pid) await clearLock();
  }
}

// --- backup ---

export async function backup(id) {
  const job = await getJob(id);
  const missing = missingFor(job);
  await updateJobState(job.id, { lastAttemptAt: new Date().toISOString() });
  return locked('backup', job.id, async (step) => {
    if (missing.length) throw new Error(`not configured: ${missing.join(', ')}`);
    const prepared = await sources[job.source.type].prepare(job.source, { job, step });
    const saved = await destinations[job.destination.type].save(job.destination, prepared, { job, step });
    return { ...prepared.manifest, ...saved };
  }, (done) => updateState((s) => recordRun(s, job.id, done)));
}

// The job's last result, and the numbers of its recent snapshots for the page.
export function recordRun(s, id, done) {
  const prev = s.jobs?.[id] ?? {};
  let runs = prev.runs;
  if (done.ok && done.snapshot) {
    runs = { ...runs, [done.snapshot]: { addedBytes: done.addedBytes ?? null, totalBytes: done.totalBytes ?? null } };
    runs = Object.fromEntries(Object.entries(runs).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 60));
  }
  return { ...s, jobs: { ...s.jobs, [id]: { ...prev, backup: done, runs, ...(done.ok && { lastSuccessAt: done.finishedAt }) } } };
}

// `lifeboat backup` with no job: every enabled job, one after another.
export async function backupAll() {
  const { jobs, errors } = await loadConfig();
  if (errors.length) throw new Error(`jobs.yml has problems: ${errors.join('; ')}`);
  const enabled = jobs.filter((j) => j.enabled);
  if (enabled.length === 1) return backup(enabled[0].id);
  const results = [];
  for (const job of enabled) results.push(await backup(job.id).catch((e) => ({ job: job.id, ok: false, error: e.message })));
  return results;
}

export async function snapshots(id, from = 'local') {
  const job = id ? await getJob(id) : await defaultJob();
  if (from === 'r2' && !job.destination.r2) throw Object.assign(new Error(`job ${job.id} does not copy to R2`), { status: 400 });
  const list = await destinations[job.destination.type].list(job.destination, { from });
  // Plain snapshots keep their run's numbers in the state, by snapshot name.
  const runs = (await readState()).jobs?.[job.id]?.runs ?? {};
  return list.map((s) => ({ ...s, ...(runs[s.id] && { addedBytes: runs[s.id].addedBytes, totalBytes: runs[s.id].totalBytes }) }));
}

async function defaultJob() {
  const { jobs } = await loadConfig();
  const job = jobs.find((j) => j.source.type === 'supabase') ?? (jobs.length === 1 ? jobs[0] : null);
  if (!job) throw Object.assign(new Error('name a job: lifeboat snapshots <job>'), { status: 400 });
  return job;
}

// --- restore and drill (Supabase job) ---

async function sameServer(targetUrl) {
  const identity = (url) => psql(url, ['-v', 'ON_ERROR_STOP=1', '-c', "select concat_ws('|', inet_server_addr(), inet_server_port(), current_database(), pg_postmaster_start_time())"]).then((r) => r.stdout.trim());
  const [a, b] = await Promise.all([source.serverIdentity().catch(() => null), identity(targetUrl)]);
  return a !== null && a === b;
}

export async function restore(snapshot, targetUrl, folder, from = 'local') {
  const job = await supabaseJob();
  return locked('restore', job.id, (step) => restoreInto(job, snapshot, targetUrl, folder, from, step), (done) => updateState({ restore: done }));
}

async function restoreInto(job, snapshot, targetUrl, folder, from, step) {
  const repoEnv = from === 'r2' ? resticR2() : resticLocal(toSystem(job.destination.repo));
  const readArgs = from === 'r2' ? ['--no-lock'] : [];
  step('checking target');
  const [snap] = JSON.parse((await restic(repoEnv, ['--no-lock', 'snapshots', '--json', snapshot])).stdout);
  if (!snap) throw new Error(`no snapshot ${snapshot}`);
  const manifest = await readManifest(repoEnv, snap.id);
  const target = source.projectOf(targetUrl);
  if (target === source.sourceProject() || target === manifest.project || (await sameServer(targetUrl))) {
    throw new Error(`refusing to restore into the source project (${target})`);
  }
  if ((await readdir(folder).catch(() => [])).length) throw new Error(`${folder} is not empty`);

  step('restoring files');
  await mkdir(folder, { recursive: true });
  await restic(repoEnv, [...readArgs, 'restore', `${snap.id}:${STAGE}`, '--target', folder]);

  step('restoring database');
  const errors = await restoreDatabase(`${folder}/db`, targetUrl);

  step('verifying');
  const checked = await verify(folder, targetUrl, manifest.buckets);
  return { snapshot: snap.id, target: redact(targetUrl), folder, restoreErrors: errors, ...checked };
}

async function restoreDatabase(dir, url) {
  const roles = [...(await readFile(`${dir}/roles.sql`, 'utf8')).matchAll(/^CREATE ROLE ("(?:[^"]|"")+"|[^\s";]+);$/gm)].map((m) => m[1]);
  const createRoles = roles.map((r) => `DO $lb$ BEGIN CREATE ROLE ${r} NOLOGIN; EXCEPTION WHEN duplicate_object OR insufficient_privilege THEN NULL; END $lb$;`);
  if (createRoles.length) await psql(url, ['-v', 'ON_ERROR_STOP=1'], createRoles.join('\n'));

  // Leave out extensions the target cannot install (Supabase's own, on plain
  // Postgres), and grants inside the schemas a backup skips.
  const available = new Set((await psql(url, ['-v', 'ON_ERROR_STOP=1', '-c', 'select name from pg_available_extensions'])).stdout.split('\n').filter(Boolean));
  const toc = (await run('pg_restore', ['--list', `${dir}/database.dump`])).stdout.split('\n').filter((line) => {
    const ext = line.match(/^\d+; \d+ \d+ (?:EXTENSION - |COMMENT - EXTENSION )"?([^"\s]+)"?/);
    if (ext) return available.has(ext[1]);
    const acl = line.match(/^\d+; \d+ \d+ ACL (\S+) /);
    return !(acl && SKIP_SCHEMAS.includes(acl[1]));
  });
  await writeFile(`${dir}/restore.list`, toc.join('\n'));
  const result = await run('pg_restore', ['--no-owner', `--use-list=${dir}/restore.list`, `--dbname=${url}`, `${dir}/database.dump`]).catch((e) => e);
  return result.stderr.split('\n').filter((l) => l.startsWith('pg_restore: error:'));
}

// Every table has the rows its dump has, and every storage object row has its bytes.
async function verify(folder, url, buckets) {
  const expected = await dumpRowCounts(`${folder}/db/database.dump`);
  const tables = [...expected.keys()];
  const { stdout } = await psql(url, [], tables.map((t, i) => `select ${i}, count(*) from only ${t};`).join('\n'));
  const got = new Map(stdout.split('\n').filter(Boolean).map((l) => l.split('|').map(Number)));
  const problems = tables.flatMap((t, i) => (got.get(i) === expected.get(t) ? [] : [`${t}: ${expected.get(t)} rows in backup, ${got.get(i) ?? 'no table'} restored`]));

  const { stdout: raw } = await psql(url, ['-v', 'ON_ERROR_STOP=1', '-z', '-0', '-c', "select bucket_id, name, coalesce(metadata->>'size', '-1') from storage.objects"]);
  const fields = raw.split('\0');
  let objects = 0;
  let bytes = 0;
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [bucket, name, size] = fields.slice(i, i + 3);
    if (!buckets.includes(bucket)) continue;
    const st = await stat(path.join(folder, 'storage', bucket, name)).catch(() => null);
    if (!st || (size !== '-1' && st.size !== Number(size))) problems.push(`storage object ${bucket}/${name} has no matching file`);
    else {
      objects++;
      bytes += st.size;
    }
  }
  if (problems.length) throw new Error(`${problems.length} checks failed: ${problems.slice(0, 10).join('; ')}`);
  return { tables: tables.length, rows: sum(expected.values()), objects, bytes };
}

export async function drill() {
  const job = await supabaseJob();
  return locked('drill', job.id, async (step) => {
    await mkdir(TMP, { recursive: true });
    const dir = await mkdtemp(`${TMP}/drill-`);
    const pg = ['-D', `${dir}/pg`];
    try {
      step('starting scratch Postgres');
      await run('initdb', [...pg, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-sync']);
      await run('pg_ctl', [...pg, '-w', '-l', `${dir}/pg.log`, '-o', `-c listen_addresses='' -k ${dir} -c fsync=off`, 'start']);
      const url = `postgresql://postgres@localhost/postgres?host=${encodeURIComponent(dir)}`;
      return await restoreInto(job, 'latest', url, `${dir}/files`, 'local', step);
    } finally {
      await run('pg_ctl', [...pg, '-m', 'immediate', 'stop']).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }, (done) => updateState({ drill: done }));
}
