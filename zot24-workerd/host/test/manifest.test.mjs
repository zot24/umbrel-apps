import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMITS, checkHostname, checkPath, deriveManifest, moduleType, parseConfig, readDeploy, stripJsonComments } from '../lib/manifest.mjs';

// The flight-tracking backend's wrangler.toml, as deployed to Cloudflare.
const SKYTRACE = `
name = "skytrace-backend"
main = "build/worker/shim.mjs"
compatibility_date = "2026-10-01"

[build]
command = "worker-build --release"

[triggers]
crons = ["* * * * *"]

[[durable_objects.bindings]]
name = "HUB"
class_name = "Hub"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["Hub"]

[dev]
ip = "127.0.0.1"
port = 8789
`;
const BUNDLE = [{ path: 'shim.js' }, { path: 'c5e01ddcf9767f91f4346dbd813b62f7a8d3a685-index_bg.wasm' }];
const derive = (config, opts = {}) => deriveManifest(config, { main: 'shim.js', files: BUNDLE, maxCompatibilityDate: '2026-11-27', ...opts });
const base = () => parseConfig('wrangler.toml', SKYTRACE);

test('the backend wrangler.toml becomes its manifest', () => {
  const { manifest, warnings } = derive(base(), { extraHostnames: ['Skytrace.Example.com.'] });
  assert.deepEqual(manifest, {
    name: 'skytrace-backend',
    main: 'shim.js',
    compatibilityDate: '2026-10-01',
    compatibilityFlags: [],
    modules: [
      { path: 'shim.js', type: 'esModule' },
      { path: 'c5e01ddcf9767f91f4346dbd813b62f7a8d3a685-index_bg.wasm', type: 'wasm' },
    ],
    vars: {},
    durableObjects: [{ binding: 'HUB', className: 'Hub', sqlite: true }],
    migrations: ['v1'],
    crons: ['* * * * *'],
    hostnames: ['skytrace.example.com'],
    extraHostnames: ['skytrace.example.com'],
  });
  assert.deepEqual(warnings, []);
});

test('vars, flags, routes and KV-backed Durable Objects', () => {
  const config = parseConfig(
    'wrangler.jsonc',
    `{
      // comments and trailing commas, as wrangler allows
      "name": "api", "main": "src/index.ts", "compatibility_date": "2026-09-01",
      "compatibility_flags": ["nodejs_compat"],
      "vars": { "MODE": "home", "LIMITS": { "max": 3 }, "URL": "https://x.test/a//b" },
      "routes": [{ "pattern": "api.example.com", "custom_domain": true }, "*.example.org/v1/*"],
      "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room" }] },
      "migrations": [{ "tag": "v1", "new_classes": ["Room"] }, { "tag": "v2", "new_sqlite_classes": ["Old"] }, { "tag": "v3", "deleted_classes": ["Old"] }],
      "observability": { "enabled": true },
      "env": { "staging": { "name": "api-staging" } },
    }`,
  );
  const { manifest, warnings } = derive(config);
  assert.deepEqual(manifest.vars, { MODE: 'home', LIMITS: { max: 3 }, URL: 'https://x.test/a//b' });
  assert.deepEqual(manifest.compatibilityFlags, ['nodejs_compat']);
  assert.deepEqual(manifest.hostnames, ['api.example.com', 'example.org']);
  assert.deepEqual(manifest.durableObjects, [{ binding: 'ROOM', className: 'Room', sqlite: false }]);
  assert.equal(warnings.length, 3);
  assert.match(warnings.join('\n'), /wildcard/);
  assert.match(warnings.join('\n'), /path is ignored/);
  assert.match(warnings.join('\n'), /\[env\.\*\]/);
});

test('bindings this runtime lacks are refused, empty ones are fine', () => {
  assert.throws(() => derive({ ...base(), kv_namespaces: [{ binding: 'KV', id: 'x' }] }), /"kv_namespaces" bindings are not supported/);
  assert.throws(() => derive({ ...base(), r2_buckets: [{ binding: 'B', bucket_name: 'b' }] }), /r2_buckets/);
  assert.throws(() => derive({ ...base(), services: [{ binding: 'S', service: 's' }] }), /services/);
  assert.doesNotThrow(() => derive({ ...base(), kv_namespaces: [] }));
});

test('config mistakes are refused with a reason', () => {
  const cases = [
    [{ name: 'Bad_Name' }, /lowercase letters/],
    [{ name: '-x' }, /lowercase letters/],
    [{ compatibility_date: '2027-01-01' }, /newer than this runtime supports \(2026-11-27\)/],
    [{ compatibility_date: 'soon' }, /compatibility_date/],
    [{ compatibility_flags: ['ok', 'Bad Flag'] }, /compatibility flag/],
    [{ triggers: { crons: ['* * * * 0'] } }, /outside 1-7/],
    [{ triggers: { crons: Array(11).fill('* * * * *') } }, /at most 10/],
    [{ migrations: [] }, /Hub has no migration/],
    [{ migrations: [{ tag: 'v1', renamed_classes: [{ from: 'A', to: 'B' }] }] }, /renamed_classes is not supported/],
    [{ durable_objects: { bindings: [{ name: 'HUB', class_name: 'Hub', script_name: 'other' }] } }, /another Worker/],
    [{ vars: { HUB: 'x' } }, /HUB is used twice/],
    [{ vars: { 'not-ident': 'x' } }, /JavaScript identifier/],
    [{ routes: ['bad host!/*'] }, /not a valid hostname/],
  ];
  for (const [patch, why] of cases) assert.throws(() => derive({ ...base(), ...patch }), why, JSON.stringify(patch));
  assert.throws(() => derive(base(), { main: 'other.js' }), /entry module/);
  assert.throws(() => derive(base(), { extraHostnames: ['*.example.com'] }), /not a valid hostname/);
});

test('config files: TOML, JSON, JSONC, nothing else', () => {
  assert.equal(parseConfig('wrangler.json', '{"name":"a"}').name, 'a');
  assert.throws(() => parseConfig('wrangler.toml', 'name = '), /wrangler\.toml/);
  assert.throws(() => parseConfig('wrangler.yaml', 'name: a'), /must be wrangler\.toml/);
  assert.deepEqual(JSON.parse(stripJsonComments('{"a": "http://x//y \\" /* not a comment */", /* b */ "c": [1, 2,], // d\n}')), { a: 'http://x//y " /* not a comment */', c: [1, 2] });
});

test('bundle paths cannot leave the bundle folder', () => {
  for (const ok of ['shim.js', 'chunks/a-1.js', 'x/y/z/w.wasm']) assert.equal(checkPath(ok), ok);
  for (const bad of ['../x.js', 'a/../../x.js', '/etc/passwd', '.hidden.js', 'a/./b.js', 'a\\b.js', 'a//b.js', '', 'a/b/c/d/e.js', 'x'.repeat(201), 'a b.js', 'a/%2e%2e/b.js']) {
    assert.throws(() => checkPath(bad), /not allowed|1 to 200/, JSON.stringify(bad));
  }
});

test('module types follow wrangler bundle output', () => {
  assert.equal(moduleType('shim.js'), 'esModule');
  assert.equal(moduleType('a.wasm'), 'wasm');
  assert.equal(moduleType('q.sql'), 'text');
  assert.throws(() => moduleType('run.sh'), /cannot load/);
});

test('hostnames are normalised and checked', () => {
  assert.equal(checkHostname(' API.Example.COM. '), 'api.example.com');
  assert.equal(checkHostname('umbrel'), 'umbrel');
  for (const bad of ['', 'a..b', '-a.com', 'a_b.com', 'a.com/x', 'a.com:80', `${'a'.repeat(64)}.com`]) assert.throws(() => checkHostname(bad), /hostname/, bad);
});

const b64 = (s) => Buffer.from(s).toString('base64');
const upload = (patch = {}) => ({
  config: { filename: 'wrangler.toml', text: SKYTRACE },
  main: 'shim.js',
  files: [{ path: 'shim.js', data: b64('export default {}') }, { path: 'a.wasm', data: b64('\0asm') }],
  ...patch,
});

test('a deploy request is read strictly', () => {
  const r = readDeploy(upload());
  assert.deepEqual(r.files.map((f) => [f.path, f.bytes.length]), [['shim.js', 17], ['a.wasm', 4]]);
  const bad = [
    [{ config: { filename: '../wrangler.toml', text: '' } }, /config.filename/],
    [{ files: [] }, /1 to 200 files/],
    [{ files: Array.from({ length: LIMITS.files + 1 }, (_, i) => ({ path: `m${i}.js`, data: '' })) }, /1 to 200 files/],
    [{ files: [{ path: '../../etc/cron.d/x.js', data: b64('x') }] }, /not allowed/],
    [{ files: [{ path: 'a.js', data: 'not base64!' }] }, /base64/],
    [{ files: [{ path: 'a.js', data: '' }, { path: 'a.js', data: '' }] }, /twice/],
    [{ files: [{ path: 'a', data: '' }, { path: 'a/b.js', data: '' }] }, /cannot load|file and a folder/],
    [{ files: [{ path: 'a.js', data: '' }, { path: 'a.js/b.js', data: '' }] }, /both a file and a folder/],
    [{ name: '../x' }, /lowercase letters/],
    [{ hostnames: 'a.com' }, /hostnames must be a list/],
  ];
  for (const [patch, why] of bad) assert.throws(() => readDeploy(upload(patch)), why, JSON.stringify(patch).slice(0, 80));
});

test('the bundle size limit counts decoded bytes', () => {
  const big = Buffer.alloc(LIMITS.bundleBytes / 2 + 1).toString('base64');
  assert.throws(() => readDeploy(upload({ files: [{ path: 'a.js', data: big }, { path: 'b.wasm', data: big }] })), /larger than 40 MiB/);
});
