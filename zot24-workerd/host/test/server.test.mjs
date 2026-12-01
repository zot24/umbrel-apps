// End to end: server.mjs with the real workerd binary, a small Worker, and
// the deploy API over HTTP. Cron firing is covered by cron.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const free = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

const WRANGLER = `
name = "hello"
main = "src/index.js"
compatibility_date = "2026-10-01"
routes = [{ pattern = "hello.example.com", custom_domain = true }]

[vars]
GREETING = "hi"

[triggers]
crons = ["*/5 * * * *"]

[[durable_objects.bindings]]
name = "COUNTER"
class_name = "Counter"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Counter"]
`;

const WORKER = (version) => `
import { DurableObject } from 'cloudflare:workers';
export class Counter extends DurableObject {
  async fetch(req) {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS c (at INTEGER)');
    if (new URL(req.url).pathname === '/bump') this.ctx.storage.sql.exec('INSERT INTO c VALUES (?)', Date.now());
    return Response.json({ n: this.ctx.storage.sql.exec('SELECT count(*) AS n FROM c').one().n });
  }
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/bump' || url.pathname === '/count') return env.COUNTER.get(env.COUNTER.idFromName('a')).fetch(req);
    if (url.pathname === '/throw') throw new Error('boom from fetch');
    if (url.pathname === '/ws') {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener('message', (e) => server.send('echo:' + e.data));
      return new Response(null, { status: 101, webSocket: client });
    }
    return Response.json({ version: ${version}, url: req.url, greeting: env.GREETING, key: env.API_KEY ?? null, cf: req.cf ?? null });
  },
  async scheduled() {},
};
`;

const b64 = (s) => Buffer.from(s).toString('base64');

// fetch() will not send a Host header of our choosing.
const getWithHost = (url, headers) => new Promise((resolve, reject) => {
  http.get(url, { headers }, (res) => {
    let text = '';
    res.on('data', (c) => (text += c));
    res.on('end', () => resolve({ status: res.statusCode, text }));
  }).on('error', reject);
});
const body = (source, patch = {}) => ({
  config: { filename: 'wrangler.toml', text: WRANGLER },
  main: 'index.js',
  files: [{ path: 'index.js', data: b64(source) }],
  ...patch,
});

async function start(env) {
  const child = spawn(process.execPath, [path.join(HERE, '..', 'server.mjs')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`http://127.0.0.1:${env.ADMIN_PORT}/healthz`).then((r) => r.ok, () => false);
    if (ok) return { child, log: () => out };
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start:\n${out}`);
}

const stop = (child) => new Promise((resolve) => {
  child.once('exit', resolve);
  child.kill('SIGTERM');
});

test('deploy, route, secrets, errors and restart against the real workerd', { timeout: 120_000 }, async (t) => {
  const data = mkdtempSync(path.join(tmpdir(), 'wd-data-'));
  const run = mkdtempSync(path.join(tmpdir(), 'wd-'));
  const env = { DATA_DIR: data, RUN_DIR: run, ADMIN_PORT: String(await free()), WORKER_PORT: String(await free()) };
  const admin = `http://127.0.0.1:${env.ADMIN_PORT}`;
  const workers = `http://127.0.0.1:${env.WORKER_PORT}`;
  let server = await start(env);
  t.after(async () => {
    await stop(server.child);
    rmSync(data, { recursive: true, force: true });
    rmSync(run, { recursive: true, force: true });
  });
  const token = readFileSync(path.join(data, 'token'), 'utf8').trim();
  const api = (method, route, json, auth = `Bearer ${token}`) =>
    fetch(`${admin}/deploy/v1${route}`, { method, headers: { authorization: auth, 'content-type': 'application/json' }, body: json ? JSON.stringify(json) : undefined });

  // The token: missing or wrong is refused.
  assert.equal((await api('GET', '/workers', null, '')).status, 401);
  assert.equal((await api('GET', '/workers', null, 'Bearer wrong')).status, 401);
  assert.equal((await api('POST', '/workers', body(WORKER(1)), 'Bearer wrong')).status, 401);
  assert.deepEqual(await (await api('GET', '/workers')).json(), { workers: [] });

  // A secret before the first deploy is used by it.
  assert.equal((await api('PUT', '/workers/hello/secrets/API_KEY', { value: 's3cret-value' })).status, 200);
  assert.equal(statSync(path.join(data, 'secrets', 'hello.json')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(data, 'secrets')).mode & 0o777, 0o700);

  const deployed = await api('POST', '/workers', body(WORKER(1)));
  assert.equal(deployed.status, 200, await deployed.clone().text());
  const d = await deployed.json();
  assert.equal(d.status, 'running');
  assert.deepEqual(d.hostnames, ['hello.example.com']);
  assert.deepEqual(d.secrets, ['API_KEY']);

  // Both routing forms.
  const byPath = await (await fetch(`${workers}/w/hello/x?y=1`)).json();
  assert.equal(byPath.url, `${workers}/x?y=1`);
  assert.equal(byPath.key, 's3cret-value');
  assert.deepEqual(byPath.cf, {});
  const byHost = JSON.parse((await getWithHost(`${workers}/x`, { host: 'hello.example.com', 'x-forwarded-proto': 'https', 'cf-ipcountry': 'PY' })).text);
  assert.equal(byHost.url, 'https://hello.example.com/x');
  assert.deepEqual(byHost.cf, { country: 'PY' });
  assert.equal((await fetch(`${workers}/`)).status, 404);

  // WebSockets pass through.
  const ws = new WebSocket(`ws://127.0.0.1:${env.WORKER_PORT}/w/hello/ws`);
  const echoed = await new Promise((resolve, reject) => {
    ws.onopen = () => ws.send('hi');
    ws.onmessage = (e) => resolve(e.data);
    ws.onerror = () => reject(new Error('websocket failed'));
  });
  ws.close();
  assert.equal(echoed, 'echo:hi');

  // The Worker port serves nothing of the app's own.
  for (const p of ['/api/status', '/deploy/v1/workers', '/', '/healthz', '/w/../deploy/v1/workers']) {
    assert.equal((await fetch(`${workers}${p}`, { headers: { authorization: `Bearer ${token}` } })).status, 404, p);
  }

  // Secret values never come back.
  const listing = await (await api('GET', '/workers')).text();
  const status = await (await fetch(`${admin}/api/status`)).text();
  assert.ok(!listing.includes('s3cret-value') && !status.includes('s3cret-value'));
  assert.ok(status.includes(token), 'the status page carries the token');

  // Traversal and bad names.
  const traversal = await fetch(`${admin}/deploy/v1/workers/..%2f..%2ftoken/secrets/X`, { method: 'PUT', headers: { authorization: `Bearer ${token}` }, body: '{"value":"x"}' });
  assert.equal(traversal.status, 400);
  const badFile = await api('POST', '/workers', body(WORKER(1), { files: [{ path: '../../token', data: b64('x') }] }));
  assert.equal(badFile.status, 400);
  assert.match((await badFile.json()).error, /not allowed/);

  // Durable Object storage, then a broken version that must not replace the good one.
  await fetch(`${workers}/w/hello/bump`);
  assert.deepEqual(await (await fetch(`${workers}/w/hello/bump`)).json(), { n: 2 });
  const broken = await api('POST', '/workers', body('export default { fetch( }'));
  assert.equal(broken.status, 400);
  assert.match((await broken.json()).error, /does not start/);
  assert.equal((await (await fetch(`${workers}/w/hello/`)).json()).version, 1);

  // An uncaught exception reaches the status page through the tail.
  assert.equal((await fetch(`${workers}/w/hello/throw`)).status, 500);
  let errors = [];
  for (let i = 0; i < 50 && !errors.length; i++) {
    await new Promise((r) => setTimeout(r, 100));
    errors = (await (await fetch(`${admin}/api/status`)).json()).workers[0].errors;
  }
  assert.match(errors[0]?.message ?? '', /GET \/throw .*Error: boom from fetch/);

  // A new version keeps the data; a restart of the app keeps everything.
  assert.equal((await api('POST', '/workers', body(WORKER(2)))).status, 200);
  assert.equal((await (await fetch(`${workers}/w/hello/`)).json()).version, 2);
  await stop(server.child);
  server = await start(env);
  assert.deepEqual(await (await fetch(`${workers}/w/hello/count`)).json(), { n: 2 });
  assert.equal((await (await fetch(`${workers}/w/hello/`)).json()).key, 's3cret-value');
  assert.deepEqual((await (await api('GET', '/workers')).json()).workers[0].hostnames, ['hello.example.com']);

  // Delete keeps storage unless purged.
  assert.equal((await api('DELETE', '/workers/hello')).status, 200);
  assert.equal((await fetch(`${workers}/w/hello/`)).status, 404);
  assert.equal(statSync(path.join(data, 'storage', 'hello', 'do')).isDirectory(), true);
  assert.equal((await api('DELETE', '/workers/hello')).status, 404);
});
