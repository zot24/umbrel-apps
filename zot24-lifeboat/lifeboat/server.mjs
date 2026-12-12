import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { lookup } from 'node:dns/promises';
import path from 'node:path';
import { DEFAULT_TZ, deleteJob, isDue, loadConfig, nextSlot, saveConfigText, setTimezone, upsertJob, validTimezone } from './jobs.mjs';
import { RESTORES, backup, clearLock, currentJob, drill, log, missingFor, readState, restore, snapshots } from './lib.mjs';
import { PRESETS, destinations, sources } from './plugins.mjs';
import { updateJobState, updateState } from './state.mjs';
import { setting } from './util.mjs';

const PORT = 7746;
const HERE = path.dirname(new URL(import.meta.url).pathname);
const WEBHOOK = setting('LIFEBOAT_ALERT_WEBHOOK');
const HOUR = 3_600_000;

const describe = (job) => ({
  source: { type: job.source.type, label: sources[job.source.type]?.label, summary: sources[job.source.type]?.describe(job.source) },
  destination: { type: job.destination.type, label: destinations[job.destination.type]?.label, summary: destinations[job.destination.type]?.describe(job.destination) },
});

async function status() {
  const config = await loadConfig();
  const s = await readState();
  const running = await currentJob();
  const valid = !config.errors.length;
  // With problems in jobs.yml, the page still lists what it can, so it can be fixed.
  const jobs = config.jobs.filter((job) => job && typeof job === 'object' && job.source && job.destination).map((job) => {
    const js = s.jobs?.[job.id] ?? {};
    const since = Date.parse(js.lastSuccessAt ?? js.addedAt ?? new Date().toISOString());
    return {
      id: job.id,
      name: job.name,
      enabled: job.enabled,
      schedule: job.schedule,
      config: job,
      ...(valid ? describe(job) : {}),
      missing: valid ? missingFor(job) : [],
      nextRun: valid && job.enabled ? nextSlot(job.schedule).toISOString() : null,
      lastSuccessAt: js.lastSuccessAt ?? null,
      stale: job.enabled && Date.now() - since > job.staleAfterHours * HOUR,
      staleAfterHours: job.staleAfterHours,
      backup: js.backup ?? null,
      queued: queue.includes(job.id),
      running: running?.job === job.id && running.kind === 'backup' ? running : null,
    };
  });
  return {
    timezone: validTimezone(config.timezone) ? config.timezone : DEFAULT_TZ,
    configErrors: config.errors,
    jobs,
    running,
    hasSupabase: valid && config.jobs.some((j) => j.source.type === 'supabase'),
    drill: s.drill ?? null,
    restore: s.restore ?? null,
    presets: PRESETS,
  };
}

// --- scheduler: a minute tick queues due jobs; the queue runs one at a time ---

const queue = [];
let draining = false;

async function drain() {
  if (draining) return;
  draining = true;
  try {
    let waited = 0;
    while (queue.length) {
      const id = queue[0];
      try {
        await backup(id);
      } catch (e) {
        // A drill, restore or shell run holds the lock: try again each
        // minute, for up to two hours.
        if (e.busy && waited++ < 120) {
          await new Promise((r) => setTimeout(r, 60_000));
          continue;
        }
      }
      waited = 0;
      queue.shift();
    }
  } finally {
    draining = false;
  }
}

function enqueue(id) {
  if (!queue.includes(id)) queue.push(id);
  drain();
}

async function tick() {
  const config = await loadConfig();
  if (config.errors.length) return;
  const s = await readState();
  for (const job of config.jobs) {
    // Lifeboat starts a new job's clock when it first sees it, so adding a
    // job never fires it at once for a time already past today.
    if (!s.jobs?.[job.id]?.addedAt) await updateJobState(job.id, { addedAt: new Date().toISOString() });
    else if (isDue(job, s.jobs[job.id])) enqueue(job.id);
  }
}

// --- alerts ---

const ago = (iso) => {
  if (!iso) return 'never';
  const h = (Date.now() - Date.parse(iso)) / HOUR;
  return h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`;
};

async function checkAlerts() {
  const st = await status();
  const s = await readState();
  for (const job of st.jobs.filter((j) => j.stale)) {
    const { alertedAt } = s.jobs?.[job.id] ?? {};
    if (alertedAt && alertedAt > (job.lastSuccessAt ?? '') && Date.now() - Date.parse(alertedAt) < 24 * HOUR) continue;
    const text = `Lifeboat: no successful backup of ${job.name} in over ${job.staleAfterHours} hours (last success: ${job.lastSuccessAt ?? 'never'}).` +
      (job.backup?.error ? ` Last error: ${job.backup.error}` : '');
    log(`ALERT ${text}`);
    if (WEBHOOK) {
      const res = await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }).catch((e) => e);
      if (!res.ok) {
        log(`alert webhook failed: ${res.status ?? res.message}`);
        continue;
      }
    }
    await updateJobState(job.id, { alertedAt: new Date().toISOString() });
  }
}

// Umbrel home-screen widget: the closest native surface to a notification.
async function widget() {
  const st = await status();
  const enabled = st.jobs.filter((j) => j.enabled);
  const failing = enabled.filter((j) => j.stale || j.backup?.ok === false);
  const oldest = enabled.map((j) => j.lastSuccessAt).sort((a, b) => (a ?? '') < (b ?? '') ? -1 : 1)[0];
  const next = enabled.map((j) => j.nextRun).sort()[0];
  const time = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: st.timezone });
  return {
    type: 'four-stats',
    refresh: '1m',
    link: '',
    items: [
      { title: 'Status', text: st.configErrors.length ? 'CONFIG' : failing.some((j) => j.stale) ? 'OVERDUE' : failing.length ? 'FAILED' : enabled.length ? 'OK' : 'NO JOBS', subtext: st.running ? st.running.kind : '' },
      { title: 'Jobs OK', text: `${enabled.length - failing.length}/${enabled.length}`, subtext: '' },
      { title: 'Oldest backup', text: enabled.length ? ago(oldest) : '-', subtext: oldest ? 'ago' : '' },
      { title: 'Next run', text: next ? time(next) : '-', subtext: st.timezone.split('/').pop().replace(/_/g, ' ') },
    ],
  };
}

// --- HTTP ---

// Only the app proxy (Umbrel login), the Umbrel host (widgets) and loopback may connect.
const PEERS = new Set(['127.0.0.1', '::1']);
try {
  for (const line of readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1)) {
    const gw = line.trim().split(/\s+/)[2];
    if (gw && gw !== '00000000' && gw.length === 8) PEERS.add(Buffer.from(gw, 'hex').reverse().join('.'));
  }
} catch {}
const APP_PROXY_HOST = process.env.APP_PROXY_HOST || '';
let proxyIps = new Set();
let lookedUpAt = 0;
async function allowed(ip) {
  if (PEERS.has(ip) || proxyIps.has(ip)) return true;
  if (APP_PROXY_HOST && Date.now() - lookedUpAt > 2000) {
    lookedUpAt = Date.now();
    proxyIps = new Set((await lookup(APP_PROXY_HOST, { all: true }).catch(() => [])).map((a) => a.address));
  }
  return proxyIps.has(ip);
}

const body = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (d) => {
    data += d;
    if (data.length > 1_000_000) reject(httpError(413, 'too large'));
  });
  req.on('end', () => {
    try {
      resolve(JSON.parse(data || '{}'));
    } catch {
      reject(httpError(400, 'body must be JSON'));
    }
  });
});

const httpError = (status, message) => Object.assign(new Error(message), { status });

async function start(fn) {
  const running = await currentJob();
  if (running) throw httpError(409, `busy: a ${running.kind} is running`);
  fn().catch(() => {});
  return { started: true };
}

const routes = {
  'GET /api/status': status,
  'GET /api/config': async () => ({ text: (await loadConfig()).text }),
  'POST /api/config': async (req) => {
    const { text } = await body(req);
    if (typeof text !== 'string') throw httpError(400, 'text is required');
    const saved = await saveConfigText(text);
    tick().catch(() => {});
    return { ok: true, jobs: saved.jobs.length };
  },
  'POST /api/timezone': async (req) => {
    const { timezone } = await body(req);
    await setTimezone(String(timezone ?? ''));
    return { ok: true };
  },
  'POST /api/jobs': async (req) => {
    const { job, previousId } = await body(req);
    if (!job || typeof job !== 'object') throw httpError(400, 'job is required');
    const { jobs } = await loadConfig();
    if (job.id !== previousId && jobs.some((j) => j?.id === job.id)) throw httpError(409, `a job with id ${job.id} already exists`);
    await upsertJob(job, previousId || job.id);
    if (previousId && previousId !== job.id) await updateState((s) => ({ ...s, jobs: { ...s.jobs, [job.id]: s.jobs?.[previousId], [previousId]: undefined } }));
    tick().catch(() => {});
    return { ok: true };
  },
  'POST /api/jobs/:id/delete': async (req, id) => {
    await deleteJob(id);
    return { ok: true };
  },
  'POST /api/jobs/:id/run': async (req, id) => {
    const { jobs } = await loadConfig();
    if (!jobs.some((j) => j.id === id)) throw httpError(404, `no job ${id}`);
    enqueue(id);
    return { queued: true };
  },
  'GET /api/jobs/:id/snapshots': (req, id) => snapshots(id),
  'GET /widgets/status': widget,
  'POST /api/drill': () => start(drill),
  'POST /api/restore': async (req) => {
    const { snapshot, targetUrl, folder } = await body(req);
    if (!/^[\w.-]+$/.test(folder ?? '') || folder.startsWith('.')) throw httpError(400, 'folder: letters, digits, dot, dash and underscore only');
    if (!/^postgres(ql)?:\/\//.test(targetUrl ?? '')) throw httpError(400, 'target must be a postgres:// URL');
    return start(() => restore(snapshot || 'latest', targetUrl, path.join(RESTORES, folder)));
  },
};

function route(method, pathname) {
  if (routes[`${method} ${pathname}`]) return [routes[`${method} ${pathname}`]];
  const m = pathname.match(/^\/api\/jobs\/([a-z0-9-]+)\/([a-z]+)$/);
  const fn = m && routes[`${method} /api/jobs/:id/${m[2]}`];
  return fn ? [fn, m[1]] : [null];
}

http.createServer(async (req, res) => {
  const send = (code, data, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN' });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  try {
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!(await allowed(ip))) return send(403, { error: 'forbidden' });
    const { pathname } = new URL(req.url, 'http://x');
    if (req.method === 'GET' && pathname === '/') return send(200, await readFile(path.join(HERE, 'index.html')), 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/healthz') return send(200, { ok: true });
    // A cross-site page cannot set this header without a preflight, which is never approved.
    if (req.method !== 'GET' && req.headers['x-lifeboat'] !== '1') return send(403, { error: 'missing header' });
    const [fn, id] = route(req.method, pathname);
    if (!fn) return send(404, { error: 'not found' });
    return send(200, await fn(req, id));
  } catch (e) {
    if (!e.status) log(`[${req.method} ${req.url}] ${e.message}`);
    send(e.status ?? 500, { error: e.message, ...(e.errors && { errors: e.errors }) });
  }
}).listen(PORT, async () => {
  const { jobs, errors, timezone } = await loadConfig();
  log(`lifeboat listening on ${PORT}; ${jobs.length} jobs, time zone ${timezone}${errors.length ? `; jobs.yml problems: ${errors.join('; ')}` : ''}`);
});

await clearLock();
if (!(await readState()).firstStartAt) await updateState({ firstStartAt: new Date().toISOString() });
const every = (ms, fn, name) => setInterval(() => fn().catch((e) => log(`${name}: ${e.message}`)), ms);
every(30_000, tick, 'schedule');
every(10 * 60_000, checkAlerts, 'alert check');
tick().catch((e) => log(`schedule: ${e.message}`));
setTimeout(() => checkAlerts().catch(() => {}), 60_000);
