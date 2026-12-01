import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkBearer, loadOrCreateToken } from '../lib/auth.mjs';
import { hostIndex, hostOf, route } from '../lib/routing.mjs';
import { capnpString, parseLogLine, renderConfig } from '../lib/runtime.mjs';

const workers = [
  { name: 'skytrace-backend', hostnames: ['skytrace.example.com'] },
  { name: 'hello', hostnames: [] },
];
const index = hostIndex(workers);
const exists = (n) => workers.some((w) => w.name === n);

test('a Worker hostname wins, with the path unchanged', () => {
  assert.deepEqual(route('skytrace.example.com', '/v1/sources?x=1', index, exists), { name: 'skytrace-backend', path: '/v1/sources?x=1' });
  assert.deepEqual(route('SKYTRACE.example.com:8791', '/health', index, exists), { name: 'skytrace-backend', path: '/health' });
  // Its own /w/ paths are the Worker's, as on Cloudflare.
  assert.deepEqual(route('skytrace.example.com', '/w/hello/', index, exists), { name: 'skytrace-backend', path: '/w/hello/' });
});

test('/w/<name>/ reaches a Worker without DNS', () => {
  assert.deepEqual(route('umbrel.local:8791', '/w/hello/a/b?c=d', index, exists), { name: 'hello', path: '/a/b?c=d' });
  assert.deepEqual(route('umbrel.local:8791', '/w/hello', index, exists), { name: 'hello', path: '/' });
  assert.deepEqual(route('192.168.1.2', '/w/hello?x', index, exists), { name: 'hello', path: '/?x' });
});

test('anything else reaches no Worker', () => {
  for (const [host, url] of [
    ['umbrel.local', '/'],
    ['umbrel.local', '/w/'],
    ['umbrel.local', '/w/nope/'],
    ['umbrel.local', '/w/../deploy/v1/workers'],
    ['umbrel.local', '/w/%2e%2e/x'],
    ['umbrel.local', '/w/Hello/'],
    ['umbrel.local', '/deploy/v1/workers'],
    ['umbrel.local', '/api/status'],
    ['other.example.com', '/health'],
    ['', '/health'],
  ]) {
    assert.equal(route(host, url, index, exists), null, `${host} ${url}`);
  }
});

test('Host headers lose their port and case', () => {
  assert.equal(hostOf('API.Example.com:443'), 'api.example.com');
  assert.equal(hostOf('example.com.'), 'example.com');
  assert.equal(hostOf('[::1]:8791'), '[::1]');
  assert.equal(hostOf(undefined), '');
});

test('the deploy token is made once, private, and reused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'workerd-token-'));
  const file = path.join(dir, 'token');
  const token = loadOrCreateToken(file);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(loadOrCreateToken(file), token);
  writeFileSync(file, 'short\n');
  assert.notEqual(loadOrCreateToken(file), 'short');
});

test('bearer tokens: right, wrong, missing', () => {
  const token = 'a'.repeat(43);
  assert.equal(checkBearer(`Bearer ${token}`, token), 'ok');
  assert.equal(checkBearer(`bearer ${token}`, token), 'ok');
  assert.equal(checkBearer(`Bearer ${token}x`, token), 'wrong');
  assert.equal(checkBearer('Bearer nope', token), 'wrong');
  assert.equal(checkBearer(undefined, token), 'missing');
  assert.equal(checkBearer('', token), 'missing');
  assert.equal(checkBearer(`Basic ${token}`, token), 'missing');
  assert.equal(checkBearer(token, token), 'missing');
});

test('Cap\'n Proto strings escape everything outside printable ASCII', () => {
  assert.equal(capnpString('plain'), '"plain"');
  assert.equal(capnpString('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(capnpString('line\nnext\0'), '"line\\x0anext\\x00"');
  assert.equal(capnpString('é'), '"\\xc3\\xa9"');
});

const manifest = {
  name: 'skytrace-backend',
  main: 'shim.js',
  compatibilityDate: '2026-10-01',
  compatibilityFlags: ['nodejs_compat'],
  modules: [{ path: 'abc-index_bg.wasm', type: 'wasm' }, { path: 'shim.js', type: 'esModule' }],
  vars: { MODE: 'home "x"', LIMITS: { max: 3 }, FLYITALY_API_KEY: 'from-vars' },
  durableObjects: [{ binding: 'HUB', className: 'Hub', sqlite: true }],
  crons: ['* * * * *'],
  hostnames: [],
};
const render = (opts = {}) =>
  renderConfig({
    manifest,
    bundleDir: '/data/workers/skytrace-backend/bundle',
    configFile: '/tmp/workerd/skytrace-backend/workerd.capnp',
    httpSocket: '/tmp/workerd/skytrace-backend/http.sock',
    controlSocket: '/tmp/workerd/skytrace-backend/control.sock',
    hostSocket: '/tmp/workerd/host.sock',
    doDir: '/data/storage/skytrace-backend/do',
    controlScript: '/app/control.js',
    secretNames: ['FLYITALY_API_KEY'],
    ...opts,
  });

test('the generated config names secrets but never holds them', () => {
  const config = render();
  assert.match(config, /\(name = "FLYITALY_API_KEY", fromEnvironment = "WORKERD_SECRET_0"\)/);
  assert.doesNotMatch(config, /from-vars/, 'a secret replaces the var of the same name');
  assert.match(config, /\(name = "MODE", text = "home \\"x\\""\)/);
  assert.match(config, /\(name = "LIMITS", json = "\{\\"max\\":3\}"\)/);
});

test('the generated config: main module first, SQLite Durable Objects on disk, tail to control', () => {
  const config = render();
  const modules = [...config.matchAll(/\(name = "([^"]+)", (esModule|wasm) = embed "([^"]+)"\)/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(modules.slice(0, 2), [
    ['shim.js', 'esModule', '../../../data/workers/skytrace-backend/bundle/shim.js'],
    ['abc-index_bg.wasm', 'wasm', '../../../data/workers/skytrace-backend/bundle/abc-index_bg.wasm'],
  ]);
  assert.match(config, /\(className = "Hub", uniqueKey = "skytrace-backend-Hub", enableSql = true\)/);
  assert.match(config, /durableObjectStorage = \(localDisk = "do"\)/);
  assert.match(config, /disk = \(path = "\/data\/storage\/skytrace-backend\/do", writable = true\)/);
  assert.match(config, /tails = \["control"\]/);
  assert.match(config, /allow = \["public"\]/);
  assert.match(render({ doDir: null }), /durableObjectStorage = \(inMemory = void\)/);
});

test('workerd log lines: structured JSON or raw text', () => {
  assert.deepEqual(parseLogLine('{"timestamp":1,"level":"error","message":"boom"}'), { level: 'error', message: 'boom' });
  assert.deepEqual(parseLogLine('not json'), { level: 'log', message: 'not json' });
});

test('control.js is valid JavaScript with both handlers', async () => {
  const src = readFileSync(new URL('../control.js', import.meta.url), 'utf8');
  const mod = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  assert.equal(typeof mod.default.fetch, 'function');
  assert.equal(typeof mod.default.tail, 'function');
});
