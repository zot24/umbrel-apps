// workerd-umbrel: Cloudflare Workers on an Umbrel.
//
// Two HTTP servers:
//   WORKER_PORT (8791)  the Workers, by Host header or /w/<name>/. Nothing else.
//   ADMIN_PORT  (8790)  the status page and the deploy API, behind the Umbrel
//                       app gateway. Only the gateway, the Umbrel host and
//                       loopback may connect.
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import workerd from 'workerd';
import { checkBearer, loadOrCreateToken } from './lib/auth.mjs';
import { Scheduler, next as nextRun, parse as parseCron } from './lib/cron.mjs';
import { HttpError, LIMITS, checkBinding, checkName, checkSecret, deriveManifest, parseConfig, readDeploy } from './lib/manifest.mjs';
import { hostIndex, route } from './lib/routing.mjs';
import { CF_HEADER, Instance, renderConfig, secretEnvName } from './lib/runtime.mjs';
import { Store } from './lib/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR ?? '/data';
const RUN = process.env.RUN_DIR ?? '/tmp/workerd';
const ADMIN_PORT = Number(process.env.ADMIN_PORT ?? 8790);
const WORKER_PORT = Number(process.env.WORKER_PORT ?? 8791);
const WORKERS_URL = process.env.WORKERS_INTERNAL_URL ?? `http://localhost:${WORKER_PORT}`;
const WORKERS_PUBLISHED_PORT = process.env.WORKERS_PUBLISHED_PORT ?? String(WORKER_PORT);
const BIN = process.env.WORKERD_BIN ?? workerd.default;
const MAX_DATE = workerd.compatibilityDate;
const CONTROL = path.join(HERE, 'control.js');
const HOST_SOCKET = path.join(RUN, 'host.sock');
const KEEP_RUNS = 60;
const KEEP_ERRORS = 50;

const log = (msg) => process.stdout.write(`${new Date().toISOString()} ${msg}\n`);

const store = new Store(DATA);
const token = loadOrCreateToken(store.tokenFile);
await store.sweep();
const startedAt = Date.now();

// name -> { name, manifest, crons, instance, status, runs, errors, counts, ... }
const workers = new Map();

function entry(name) {
  return { name, manifest: null, crons: [], instance: null, status: 'stopped', runs: [], errors: [], counts: {}, restarts: 0, failures: 0, pendingCronErrors: new Map() };
}

// ---- history ---------------------------------------------------------------

const saveTimers = new Map();
function save(w) {
  clearTimeout(saveTimers.get(w.name));
  saveTimers.set(w.name, setTimeout(() => {
    store.writeState(w.name, { runs: w.runs, errors: w.errors, counts: w.counts }).catch((e) => log(`[${w.name}] could not save state: ${e.message}`));
  }, 1000));
}

function addError(w, source, message, key) {
  w.errors.push({ at: Date.now(), source, message: String(message).slice(0, 1000), ...(key ? { key } : {}) });
  if (w.errors.length > KEEP_ERRORS) w.errors.splice(0, w.errors.length - KEEP_ERRORS);
  save(w);
}

function addRun(w, run) {
  const key = `${run.cron}@${run.scheduledTime}`;
  if (!run.error && w.pendingCronErrors.has(key)) run.error = w.pendingCronErrors.get(key);
  w.pendingCronErrors.delete(key);
  w.runs.push(run);
  if (w.runs.length > KEEP_RUNS) w.runs.splice(0, w.runs.length - KEEP_RUNS);
  w.counts[run.outcome] = (w.counts[run.outcome] ?? 0) + 1;
  if (run.outcome !== 'ok') addError(w, 'cron', `cron "${run.cron}" ${run.outcome}${run.error ? `: ${run.error}` : ''}`, run.error ? undefined : key);
  save(w);
  const secs = (run.durationMs / 1000).toFixed(1);
  log(`[${w.name}] cron "${run.cron}" ${run.outcome}${run.outcome === 'skipped' ? '' : ` in ${secs} s`}${run.error ? `: ${run.error}` : ''}`);
}

// ---- processes ----------------------------------------------------------------

function workerLog(w, level, message) {
  const tag = level === 'log' || level === 'info' || level === 'debug' ? '' : `${level}: `;
  process.stdout.write(`${new Date().toISOString()} [${w.name}] ${tag}${message}\n`);
  // An uncaught exception also arrives from the tail, with a cleaner message.
  if (level === 'error' && !message.startsWith('Uncaught exception')) addError(w, 'log', message);
}

function instanceFor(w, { dir, check = false, bundleDir }) {
  const secrets = store.readSecrets(w.name);
  const names = Object.keys(secrets).sort();
  const manifest = w.manifest;
  return new Instance({
    name: w.name,
    bin: BIN,
    dir,
    env: Object.fromEntries(names.map((k, i) => [secretEnvName(i), secrets[k]])),
    config: (sockets) =>
      renderConfig({ manifest, bundleDir, ...sockets, hostSocket: HOST_SOCKET, doDir: check ? null : store.doDir(w.name), controlScript: CONTROL, secretNames: names }),
    onLog: check ? () => {} : (level, message) => workerLog(w, level, message),
    // Called as a method of the Instance: a crash counts only for the live one.
    onExit: check
      ? () => {}
      : function (exit, tail) {
          if (w.instance === this) crashed(w, exit, tail);
        },
  });
}

async function startWorker(w, { retry = true } = {}) {
  clearTimeout(w.restartTimer);
  const inst = instanceFor(w, { dir: path.join(RUN, w.name), bundleDir: path.join(store.workerDir(w.name), 'bundle') });
  w.instance = inst;
  w.status = 'starting';
  try {
    await inst.start();
  } catch (e) {
    if (w.instance !== inst) return;
    w.status = 'failed';
    addError(w, 'process', e.message);
    log(`[${w.name}] did not start: ${e.message}`);
    if (retry) scheduleRestart(w);
    else throw e;
    return;
  }
  if (w.instance !== inst) return;
  w.status = 'running';
  w.startedAt = Date.now();
  log(`[${w.name}] running, workerd pid ${inst.pid}`);
}

function crashed(w, exit, tail) {
  w.status = 'crashed';
  addError(w, 'process', `workerd exited (${exit.signal ?? `code ${exit.code}`}): ${tail.join(' | ') || 'no output'}`);
  log(`[${w.name}] workerd exited (${exit.signal ?? `code ${exit.code}`})`);
  scheduleRestart(w);
}

function scheduleRestart(w) {
  if (Date.now() - (w.startedAt ?? 0) > 5 * 60_000) w.failures = 0;
  w.failures += 1;
  w.restarts += 1;
  const delay = Math.min(60_000, 1000 * 2 ** (w.failures - 1));
  clearTimeout(w.restartTimer);
  w.restartTimer = setTimeout(() => startWorker(w), delay);
}

async function stopWorker(w) {
  clearTimeout(w.restartTimer);
  const inst = w.instance;
  w.status = 'stopped';
  if (inst) await inst.stop();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitReady(w, ms) {
  for (const until = Date.now() + ms; w.status !== 'running'; ) {
    if (Date.now() > until || !workers.has(w.name)) return false;
    await sleep(100);
  }
  return true;
}

// Starts the new version once with in-memory storage, so a bundle that does
// not load never replaces a running one.
async function check(manifest, staged) {
  const dir = path.join(RUN, `check-${Math.random().toString(16).slice(2, 14)}`);
  const inst = instanceFor({ name: manifest.name, manifest }, { dir, check: true, bundleDir: path.join(staged, 'bundle') });
  try {
    await inst.start(30_000);
  } finally {
    await inst.stop(2000);
    rmSync(dir, { recursive: true, force: true });
  }
}

function rssOf(pid) {
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}

// ---- cron ---------------------------------------------------------------------

const scheduler = new Scheduler({
  workers: () => [...workers.values()].filter((w) => w.crons.length > 0 && w.status !== 'stopped').map((w) => ({ name: w.name, crons: w.crons })),
  run: async (name, cron, time) => {
    const w = workers.get(name);
    if (!w || !(await waitReady(w, 30_000))) return { outcome: 'error', error: 'the Worker was not running' };
    return w.instance.scheduled(cron, time);
  },
  record: (name, run) => {
    const w = workers.get(name);
    if (w) addRun(w, run);
  },
});

// Reports from each Worker's tail (control.js), on a socket only workerd reaches.
const tailServer = http.createServer(async (req, res) => {
  try {
    const w = workers.get(req.headers['x-worker']);
    const body = await readBody(req, 256 * 1024);
    if (w && req.method === 'POST' && req.url === '/tail') {
      for (const e of JSON.parse(body.toString('utf8'))) {
        const what = e.cron !== undefined ? `cron "${e.cron}"` : e.method ? `${e.method} ${e.path} (${e.status ?? e.outcome})` : 'invocation';
        const why = e.exceptions?.length ? e.exceptions.map((x) => `${x.name}: ${x.message}`).join('; ') : `outcome ${e.outcome}`;
        if (e.cron !== undefined) {
          const key = `${e.cron}@${e.scheduledTime}`;
          const run = w.runs.find((r) => `${r.cron}@${r.scheduledTime}` === key);
          if (run) {
            run.error ??= why;
            // The run was recorded first: its error entry gets the exception now.
            const err = w.errors.find((x) => x.key === key);
            if (err) {
              err.message += `: ${why}`;
              delete err.key;
            }
            save(w);
          } else {
            w.pendingCronErrors.set(key, why);
            setTimeout(() => w.pendingCronErrors.delete(key), 20 * 60_000).unref();
          }
          process.stdout.write(`${new Date().toISOString()} [${w.name}] error: ${what} threw ${why}\n`);
        } else {
          addError(w, e.method ? 'fetch' : 'other', `${what}: ${why}`);
        }
      }
    }
    res.writeHead(204).end();
  } catch {
    res.writeHead(400).end();
  }
});

// ---- HTTP helpers -----------------------------------------------------------------

async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, `the body is larger than ${limit} bytes`);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `the body is larger than ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit) {
  try {
    return JSON.parse((await readBody(req, limit)).toString('utf8'));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'the body is not JSON');
  }
}

const SECURITY = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'no-referrer' };
function send(res, status, data, type = 'application/json') {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { ...SECURITY, 'content-type': type });
  res.end(type === 'application/json' ? `${JSON.stringify(data)}\n` : data);
}

function plain(res, status, text) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

// ---- the Worker port ----------------------------------------------------------------

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', CF_HEADER]);

// Request headers for workerd: hop-by-hop headers dropped, request.cf set
// from what the tunnel sends (Cloudflare adds CF-IPCountry), the client's
// address added when the tunnel did not.
function forwardHeaders(req, { upgrade = false } = {}) {
  const out = [];
  const raw = req.rawHeaders;
  let connectingIp = false;
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i].toLowerCase();
    if (HOP.has(k) && !(upgrade && k === 'upgrade')) continue;
    if (k === 'x-forwarded-proto' && !/^https?$/.test(raw[i + 1])) continue;
    if (k === 'cf-connecting-ip') connectingIp = true;
    out.push(raw[i], raw[i + 1]);
  }
  if (upgrade) out.push('Connection', 'Upgrade');
  if (!connectingIp && req.socket.remoteAddress) out.push('CF-Connecting-IP', req.socket.remoteAddress.replace(/^::ffff:/, ''));
  const country = req.headers['cf-ipcountry'];
  out.push(CF_HEADER, JSON.stringify(typeof country === 'string' && /^[A-Z0-9]{2}$/.test(country) ? { country } : {}));
  return out;
}

function target(req) {
  if (!req.url.startsWith('/')) return null;
  return route(req.headers.host, req.url, hostIndex([...workers.values()].map((w) => ({ name: w.name, hostnames: w.manifest?.hostnames }))), (n) => workers.has(n));
}

const RESPONSE_HOP = new Set(['connection', 'keep-alive', 'proxy-connection']);
const workerServer = http.createServer(async (req, res) => {
  const t = target(req);
  if (!t) return plain(res, 404, 'No Worker serves this address.\n');
  const w = workers.get(t.name);
  if (!w || !(await waitReady(w, 15_000))) return plain(res, 503, 'This Worker is not running. Its errors are on the status page.\n');
  const up = http.request({ socketPath: w.instance.httpSocket, method: req.method, path: t.path, headers: forwardHeaders(req) }, (upRes) => {
    const headers = [];
    for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
      if (!RESPONSE_HOP.has(upRes.rawHeaders[i].toLowerCase())) headers.push(upRes.rawHeaders[i], upRes.rawHeaders[i + 1]);
    }
    res.writeHead(upRes.statusCode, upRes.statusMessage, headers);
    upRes.pipe(res);
    upRes.on('error', () => res.destroy());
  });
  up.on('error', () => (res.headersSent ? res.destroy() : plain(res, 502, 'The Worker did not answer.\n')));
  res.on('close', () => {
    if (!res.writableFinished) up.destroy();
  });
  req.pipe(up);
});

// WebSockets: the upgrade request goes to workerd as is, then bytes flow both ways.
workerServer.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => {});
  const t = target(req);
  const w = t && workers.get(t.name);
  if (!w || !(await waitReady(w, 15_000))) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  const up = net.connect(w.instance.httpSocket, () => {
    const h = forwardHeaders(req, { upgrade: true });
    let head0 = `${req.method} ${t.path} HTTP/1.1\r\n`;
    for (let i = 0; i < h.length; i += 2) head0 += `${h[i]}: ${h[i + 1]}\r\n`;
    up.write(`${head0}\r\n`);
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('close', () => up.destroy());
});

// ---- the admin port ---------------------------------------------------------------

// Only the app gateway (the Umbrel login), the Umbrel host and loopback.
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

function summary(w) {
  const m = w.manifest;
  const now = Date.now();
  const nexts = w.crons.map((c) => nextRun(c, now)).filter((t) => t !== null);
  return {
    name: w.name,
    status: w.status,
    hostnames: m.hostnames,
    path: `/w/${w.name}/`,
    crons: m.crons,
    nextRun: nexts.length ? Math.min(...nexts) : null,
    cronRunning: scheduler.isRunning(w.name),
    compatibilityDate: m.compatibilityDate,
    compatibilityFlags: m.compatibilityFlags,
    deployedAt: m.deployedAt,
    bundleBytes: m.bundleBytes,
    vars: Object.keys(m.vars),
    secrets: Object.keys(store.readSecrets(w.name)).sort(),
    durableObjects: m.durableObjects,
    pid: w.status === 'running' ? w.instance?.pid : null,
    rssBytes: w.status === 'running' ? rssOf(w.instance?.pid) : null,
    startedAt: w.status === 'running' ? w.startedAt : null,
    restarts: w.restarts,
    counts: w.counts,
    runs: w.runs.slice(-15).reverse(),
    errors: w.errors.slice(-15).reverse(),
  };
}

function status() {
  return {
    token,
    workersUrl: WORKERS_URL,
    workersPort: WORKERS_PUBLISHED_PORT,
    runtime: { workerd: workerd.version, maxCompatibilityDate: MAX_DATE },
    host: { startedAt, rssBytes: process.memoryUsage().rss },
    workers: [...workers.values()].filter((w) => w.manifest).map(summary),
  };
}

// One change at a time: deploys, deletes and secrets.
let queue = Promise.resolve();
const exclusive = (fn) => {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
};

async function deploy(req) {
  const upload = readDeploy(await readJson(req, LIMITS.deployBytes));
  const config = parseConfig(upload.config.filename, upload.config.text);
  return exclusive(async () => {
    const name = checkName(upload.name ?? config.name);
    const previous = workers.get(name);
    const extraHostnames = upload.hostnames ?? previous?.manifest?.extraHostnames ?? [];
    const { manifest, warnings } = deriveManifest(config, { main: upload.main, files: upload.files, name, extraHostnames, maxCompatibilityDate: MAX_DATE });
    for (const other of workers.values()) {
      const taken = other.name !== name && other.manifest?.hostnames.find((h) => manifest.hostnames.includes(h));
      if (taken) throw new HttpError(409, `hostname ${taken} belongs to Worker ${other.name}`);
    }
    manifest.deployedAt = new Date().toISOString();
    manifest.bundleBytes = upload.files.reduce((n, f) => n + f.bytes.length, 0);

    const staged = await store.stage(manifest, upload.files);
    try {
      await check(manifest, staged);
    } catch (e) {
      await store.discard(staged);
      throw new HttpError(400, `the Worker does not start: ${e.message}`);
    }

    const w = previous ?? entry(name);
    if (!previous) Object.assign(w, (await store.readState(name)) ?? {});
    const old = { manifest: w.manifest, crons: w.crons };
    if (previous) await stopWorker(w);
    const { commit, undo } = await store.promote(name, staged);
    Object.assign(w, { manifest, crons: manifest.crons.map(parseCron), failures: 0 });
    workers.set(name, w);
    try {
      await startWorker(w, { retry: false });
    } catch (e) {
      await undo();
      if (previous) {
        Object.assign(w, old);
        startWorker(w);
      } else {
        workers.delete(name);
      }
      throw new HttpError(500, `the new version did not start, the old one is back: ${e.message}`);
    }
    await commit();
    log(`[${name}] deployed: ${manifest.modules.length} modules, ${manifest.bundleBytes} bytes, hostnames ${manifest.hostnames.join(', ') || 'none'}, crons ${manifest.crons.join(', ') || 'none'}`);
    return { ...summary(w), warnings };
  });
}

async function deployApi(req, res, parts) {
  const auth = checkBearer(req.headers.authorization, token);
  if (auth !== 'ok') {
    res.setHeader('www-authenticate', 'Bearer');
    return send(res, 401, { error: auth === 'missing' ? 'send the deploy token as "Authorization: Bearer <token>"' : 'wrong deploy token' });
  }
  // parts: ['deploy', 'v1', 'workers', name?, 'secrets'?, secret?]
  if (parts[1] !== 'v1' || parts[2] !== 'workers' || parts.length > 6) throw new HttpError(404, 'not found');
  const [, , , name, sub, secret] = parts;
  const m = req.method;
  if (name === undefined) {
    if (m === 'GET') return send(res, 200, { workers: [...workers.values()].filter((w) => w.manifest).map(summary) });
    if (m === 'POST') return send(res, 200, await deploy(req));
  } else if (sub === undefined && m === 'DELETE') {
    checkName(name);
    const purge = new URL(req.url, 'http://x').searchParams.get('purge') === '1';
    return send(res, 200, await exclusive(async () => {
      const w = workers.get(name);
      if (!w) throw new HttpError(404, `no Worker ${name}`);
      await stopWorker(w);
      workers.delete(name);
      await store.remove(name, { purge });
      log(`[${name}] deleted${purge ? ' with its storage' : ''}`);
      return { deleted: name, storageKept: !purge };
    }));
  } else if (sub === 'secrets' && secret !== undefined && (m === 'PUT' || m === 'DELETE')) {
    checkName(name);
    checkBinding(secret, 'secret name');
    const value = m === 'PUT' ? checkSecret(secret, (await readJson(req, LIMITS.secretRequestBytes)).value) : null;
    return send(res, 200, await exclusive(async () => {
      const secrets = store.readSecrets(name);
      if (m === 'PUT') {
        if (!(secret in secrets) && Object.keys(secrets).length >= LIMITS.secrets) throw new HttpError(400, `at most ${LIMITS.secrets} secrets`);
        secrets[secret] = value;
      } else {
        if (!(secret in secrets)) throw new HttpError(404, `no secret ${secret} for ${name}`);
        delete secrets[secret];
      }
      await store.writeSecrets(name, secrets);
      const w = workers.get(name);
      if (w?.manifest) {
        await stopWorker(w);
        await startWorker(w);
      }
      log(`[${name}] secret ${secret} ${m === 'PUT' ? 'set' : 'deleted'}${w ? ', Worker restarted' : ''}`);
      return { worker: name, secret, [m === 'PUT' ? 'set' : 'deleted']: true, restarted: Boolean(w) };
    }));
  }
  throw new HttpError(404, 'not found');
}

const adminServer = http.createServer(async (req, res) => {
  try {
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!(await allowed(ip))) return send(res, 403, { error: 'forbidden' });
    const { pathname } = new URL(req.url, 'http://x');
    const parts = pathname.split('/').slice(1);
    if (parts[0] === 'deploy') return await deployApi(req, res, parts);
    if (req.method === 'GET' && pathname === '/') return send(res, 200, await readFile(path.join(HERE, 'index.html')), 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && pathname === '/api/status') return send(res, 200, status());
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!e.status) log(`admin ${req.method} ${req.url.split('?')[0]}: ${e.stack ?? e.message}`);
    send(res, e.status ?? 500, { error: e.status ? e.message : 'internal error' });
  }
});

// ---- start ------------------------------------------------------------------------

// Sockets and generated configs from an earlier run are stale.
rmSync(RUN, { recursive: true, force: true });
mkdirSync(RUN, { recursive: true, mode: 0o700 });
await new Promise((resolve, reject) => tailServer.listen(HOST_SOCKET, resolve).on('error', reject));

for (const name of store.list()) {
  const w = entry(name);
  try {
    w.manifest = store.readManifest(name);
    w.crons = w.manifest.crons.map(parseCron);
  } catch (e) {
    log(`[${name}] cannot be loaded: ${e.message}`);
    continue;
  }
  Object.assign(w, (await store.readState(name)) ?? {});
  workers.set(name, w);
}
log(`workerd ${workerd.version} (compatibility dates up to ${MAX_DATE}); ${workers.size} Worker(s) in ${DATA}`);
await Promise.all([...workers.values()].map((w) => startWorker(w)));
scheduler.start();
workerServer.listen(WORKER_PORT, () => log(`Workers on port ${WORKER_PORT}`));
adminServer.listen(ADMIN_PORT, () => log(`status page and deploy API on port ${ADMIN_PORT}`));

async function shutdown(signal) {
  log(`${signal}: stopping`);
  scheduler.stop();
  workerServer.close();
  adminServer.close();
  await Promise.all([...workers.values()].map((w) => stopWorker(w)));
  await Promise.all([...workers.values()].map((w) => store.writeState(w.name, { runs: w.runs, errors: w.errors, counts: w.counts }).catch(() => {})));
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
