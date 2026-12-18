// Backup jobs live in /data/jobs.yml. The page edits the same file through
// the YAML document API, so comments written by hand survive a save from the
// page. Secrets never go in this file; they stay in the app's .env.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import YAML from 'yaml';
import { destinations, sources } from './plugins.mjs';
import { sourceProject } from './source.mjs';

export const CONFIG = process.env.LIFEBOAT_CONFIG_FILE || '/data/jobs.yml';
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_TZ = process.env.TZ || 'UTC';

const HEADER = `# Lifeboat backup jobs. Edit this file or use the app's page: both change it.
# Paths are the ones Umbrel's Files app shows: /Apps/<app>/..., /Home/...,
# /External/<drive>/..., /Network/<device>/<share>/... and /Lifeboat/...
# (this app's own data folder).
# Secrets (passwords, keys) stay in the app's .env file, never here.
`;

// What a new install starts with. An install that already backs up Supabase
// (settings in .env, no jobs.yml yet) keeps doing exactly that as job "supabase".
export function initialConfig() {
  const jobs = sourceProject()
    ? [{ id: 'supabase', name: 'Supabase', schedule: '03:00', source: { type: 'supabase' }, destination: { type: 'restic', repo: '/Lifeboat/repo', r2: true } }]
    : [];
  const doc = new YAML.Document({ timezone: DEFAULT_TZ, jobs: [] });
  for (const job of jobs) doc.get('jobs').items.push(styledNode(doc, job));
  return HEADER + doc.toString();
}

// Jobs written by Lifeboat read like hand-written ones: block style, short
// lists inline, and times quoted ("03:00" is a number to YAML 1.1 readers).
function styledNode(doc, value) {
  const node = doc.createNode(value);
  YAML.visit(node, {
    Map: (_, n) => { n.flow = false; },
    Seq: (_, n) => { n.flow = n.items.every((i) => YAML.isScalar(i)); },
    Scalar: (_, n) => { if (typeof n.value === 'string' && /^\d{1,2}:\d{2}$/.test(n.value)) n.type = 'QUOTE_DOUBLE'; },
  });
  return node;
}

export function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function validateJob(job, i) {
  const where = `job ${job?.id ?? `#${i + 1}`}`;
  if (!job || typeof job !== 'object') return [`job #${i + 1}: not a mapping`];
  const errors = [];
  if (!ID.test(String(job.id ?? ''))) errors.push(`${where}: id must be lowercase letters, digits and dashes`);
  if (job.name !== undefined && typeof job.name !== 'string') errors.push(`${where}: name must be text`);
  if (!TIME.test(String(job.schedule ?? ''))) errors.push(`${where}: schedule must be a daily time like "03:00"`);
  if (job.enabled !== undefined && typeof job.enabled !== 'boolean') errors.push(`${where}: enabled must be true or false`);
  if (job.staleAfterHours !== undefined && !(Number(job.staleAfterHours) >= 1)) errors.push(`${where}: staleAfterHours must be a number of hours`);
  const src = sources[job.source?.type];
  const dst = destinations[job.destination?.type];
  if (!src) errors.push(`${where}: source.type must be one of ${Object.keys(sources).join(', ')}`);
  else errors.push(...src.validate(job.source).map((e) => `${where}: source: ${e}`));
  if (!dst) errors.push(`${where}: destination.type must be one of ${Object.keys(destinations).join(', ')}`);
  else errors.push(...dst.validate(job.destination).map((e) => `${where}: destination: ${e}`));
  if (src && dst && src.destinations && !src.destinations.includes(job.destination.type)) {
    errors.push(`${where}: a ${job.source.type} source can only be saved to ${src.destinations.join(' or ')}`);
  }
  return errors;
}

// Parse and check a jobs file. Returns every problem, not just the first.
export function parseConfig(text) {
  const doc = YAML.parseDocument(text ?? '');
  if (doc.errors.length) return { doc, timezone: DEFAULT_TZ, jobs: [], errors: doc.errors.map((e) => `YAML: ${e.message.split('\n')[0]}`) };
  const data = doc.toJS() ?? {};
  const errors = [];
  if (typeof data !== 'object' || Array.isArray(data)) return { doc, timezone: DEFAULT_TZ, jobs: [], errors: ['the file must be a mapping with timezone and jobs'] };
  const timezone = data.timezone ?? DEFAULT_TZ;
  if (!validTimezone(timezone)) errors.push(`timezone "${timezone}" is not a known time zone (e.g. America/Los_Angeles)`);
  const jobs = data.jobs ?? [];
  if (!Array.isArray(jobs)) return { doc, timezone, jobs: [], errors: [...errors, 'jobs must be a list'] };
  jobs.forEach((job, i) => errors.push(...validateJob(job, i)));

  const seen = new Map();
  for (const job of jobs) {
    if (seen.has(job?.id)) errors.push(`job ${job.id}: the id is used twice`);
    seen.set(job?.id, job);
  }
  const of = (type) => jobs.filter((j) => j?.source?.type === type);
  if (of('supabase').length > 1) errors.push('only one supabase job is supported');
  if (jobs.filter((j) => j?.destination?.r2).length > 1) errors.push('only one job may copy to R2');
  // Two jobs writing one place would prune each other's snapshots.
  const places = jobs.map((j) => ({ id: j?.id, place: destinations[j?.destination?.type]?.place?.(j.destination) })).filter((p) => p.place);
  for (const a of places) for (const b of places) {
    if (a.id < b.id && (a.place.startsWith(`${b.place}/`) || b.place.startsWith(`${a.place}/`) || a.place === b.place)) {
      errors.push(`jobs ${a.id} and ${b.id} write to the same place`);
    }
  }
  // A job must never write into what it reads.
  for (const j of jobs) {
    const place = destinations[j?.destination?.type]?.place?.(j.destination);
    for (const p of sources[j?.source?.type]?.places?.(j.source) ?? []) {
      if (place && (place === p || place.startsWith(`${p}/`) || p.startsWith(`${place}/`))) errors.push(`job ${j.id}: the destination overlaps the source ${p}`);
    }
  }
  return {
    doc,
    timezone,
    jobs: jobs.map((j) => ({ enabled: true, staleAfterHours: 26, ...j, name: j?.name || j?.id })),
    errors,
  };
}

let cached = { text: null, parsed: null };

// The file is read on every call (it is small), so a hand edit applies at once.
export async function loadConfig() {
  let text;
  try {
    text = await readFile(CONFIG, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    text = initialConfig();
    await writeConfigText(text);
  }
  if (cached.text !== text) cached = { text, parsed: parseConfig(text) };
  const { parsed } = cached;
  if (validTimezone(parsed.timezone) && process.env.TZ !== parsed.timezone) process.env.TZ = parsed.timezone;
  return { ...parsed, text };
}

async function writeConfigText(text) {
  await mkdir(CONFIG.replace(/\/[^/]+$/, ''), { recursive: true });
  await writeFile(`${CONFIG}.tmp`, text);
  await rename(`${CONFIG}.tmp`, CONFIG);
}

const invalid = (errors) => Object.assign(new Error(errors.join('; ')), { status: 400, errors });

// Replace the whole file (the page's YAML editor). Refuses anything invalid.
export async function saveConfigText(text) {
  const parsed = parseConfig(text);
  if (parsed.errors.length) throw invalid(parsed.errors);
  await writeConfigText(text.endsWith('\n') ? text : `${text}\n`);
  return loadConfig();
}

function editDoc(text, fn) {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw invalid(['fix the YAML in jobs.yml first']);
  if (!YAML.isSeq(doc.get('jobs'))) doc.set('jobs', doc.createNode([]));
  doc.get('jobs').flow = false;
  fn(doc, doc.get('jobs'));
  return doc.toString();
}

const stripDefaults = (job) => {
  const out = { ...job };
  if (out.enabled === true) delete out.enabled;
  if (Number(out.staleAfterHours) === 26) delete out.staleAfterHours;
  if (out.name === out.id) delete out.name;
  return out;
};

// Add or replace one job (the page's job form). previousId renames a job.
export async function upsertJob(job, previousId = job.id) {
  const { text } = await loadConfig();
  const next = editDoc(text, (doc, seq) => {
    const index = seq.items.findIndex((item) => item.get?.('id') === previousId);
    const node = styledNode(doc, stripDefaults(job));
    if (index === -1) seq.items.push(node);
    else seq.items[index] = node;
  });
  return saveConfigText(next);
}

export async function deleteJob(id) {
  const { text } = await loadConfig();
  const next = editDoc(text, (doc, seq) => {
    const index = seq.items.findIndex((item) => item.get?.('id') === id);
    if (index === -1) throw Object.assign(new Error(`no job ${id}`), { status: 404 });
    seq.items.splice(index, 1);
  });
  return saveConfigText(next);
}

export async function setTimezone(timezone) {
  if (!validTimezone(timezone)) throw invalid([`timezone "${timezone}" is not a known time zone`]);
  const { text } = await loadConfig();
  return saveConfigText(editDoc(text, (doc) => doc.set('timezone', timezone)));
}

export const configExists = () => existsSync(CONFIG);

// --- schedule: one daily time per job, in the configured time zone ---

// The most recent HH:MM at or before now.
export function lastSlot(time, now = new Date()) {
  const [h, m] = time.split(':').map(Number);
  const slot = new Date(now);
  slot.setHours(h, m, 0, 0);
  if (slot > now) {
    slot.setDate(slot.getDate() - 1);
    slot.setHours(h, m, 0, 0);
  }
  return slot;
}

// The next HH:MM strictly after now.
export function nextSlot(time, now = new Date()) {
  const [h, m] = time.split(':').map(Number);
  const slot = new Date(now);
  slot.setHours(h, m, 0, 0);
  if (slot <= now) {
    slot.setDate(slot.getDate() + 1);
    slot.setHours(h, m, 0, 0);
  }
  return slot;
}

// A job is due when its latest slot passed after it was last tried (or, for
// a new job, after Lifeboat first saw it). A slot missed while the Umbrel
// was off runs as soon as Lifeboat is back.
export function isDue(job, jobState = {}, now = new Date()) {
  if (!job.enabled) return false;
  const since = Date.parse(jobState.lastAttemptAt ?? jobState.addedAt ?? now.toISOString());
  return lastSlot(job.schedule, now).getTime() > since;
}
