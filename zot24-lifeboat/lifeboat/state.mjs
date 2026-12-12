// Lifeboat's state file and its one-job-at-a-time lock, shared by the server
// and by `docker exec ... lifeboat <command>` runs.
import { writeFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';

export const DATA = '/data';
const STATE = `${DATA}/state.json`;
const LOCK = `${DATA}/job.lock`;

export const log = (...a) => console.log(new Date().toISOString(), ...a);

// 0.1 kept one backup's result at the top level. It belongs to job "supabase" now.
export function migrateState(s) {
  if (!s.backup && !s.lastSuccessAt) return s;
  const { backup, lastSuccessAt, alertedAt, ...rest } = s;
  const jobs = { ...rest.jobs };
  jobs.supabase = { addedAt: rest.firstStartAt, lastAttemptAt: backup?.startedAt, ...jobs.supabase, backup, lastSuccessAt, alertedAt };
  return { ...rest, jobs };
}

export async function readState() {
  try {
    return migrateState(JSON.parse(await readFile(STATE, 'utf8')));
  } catch {
    return {};
  }
}

// Writes are serialized, so two patches in flight cannot lose each other.
let writing = Promise.resolve();
export function updateState(patch) {
  const next = writing.then(async () => {
    const current = await readState();
    const value = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
    await mkdir(DATA, { recursive: true });
    await writeFile(`${STATE}.tmp`, JSON.stringify(value, null, 2));
    await rename(`${STATE}.tmp`, STATE);
    return value;
  });
  writing = next.catch(() => {});
  return next;
}

export const updateJobState = (id, patch) =>
  updateState((s) => ({ ...s, jobs: { ...s.jobs, [id]: { ...s.jobs?.[id], ...patch } } }));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

export async function currentJob() {
  try {
    const held = JSON.parse(await readFile(LOCK, 'utf8'));
    return alive(held.pid) ? held : null;
  } catch (e) {
    // A lock being written right now is held.
    return e.code === 'ENOENT' ? null : { kind: 'job', pid: 0 };
  }
}

export const clearLock = () => rm(LOCK, { force: true });

export async function acquire(kind, job) {
  await mkdir(DATA, { recursive: true });
  try {
    const fh = await open(LOCK, 'wx');
    await fh.writeFile(JSON.stringify({ kind, job, pid: process.pid, startedAt: new Date().toISOString() }));
    await fh.close();
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const held = await currentJob();
    if (held) throw Object.assign(new Error(`busy: a ${held.kind}${held.job ? ` of ${held.job}` : ''} is running since ${held.startedAt}`), { busy: true });
    await clearLock();
    return acquire(kind, job);
  }
}

export function setStep(kind, job, startedAt, step) {
  log(`${kind}${job ? ` ${job}` : ''}: ${step}`);
  writeFileSync(LOCK, JSON.stringify({ kind, job, pid: process.pid, startedAt, step }));
}
