// What a deploy carries, checked strictly, and the manifest derived from the
// Worker's wrangler config.
import { parse as parseToml } from 'smol-toml';
import { parse as parseCron } from './cron.mjs';

export const LIMITS = {
  // A deploy request is JSON with the bundle files base64-encoded.
  deployBytes: 64 * 1024 * 1024,
  bundleBytes: 40 * 1024 * 1024,
  files: 200,
  pathChars: 200,
  pathDepth: 4,
  configBytes: 256 * 1024,
  hostnames: 32,
  crons: 10,
  vars: 64,
  varBytes: 64 * 1024,
  secrets: 64,
  secretBytes: 32 * 1024,
  secretRequestBytes: 64 * 1024,
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (message) => new HttpError(400, message);

// Cloudflare's Worker names: lowercase letters, digits and dashes.
export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Binding and secret names: JavaScript identifiers.
export const BINDING_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
// One path segment: no leading dot, so never `.`, `..` or a hidden file.
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FLAG_RE = /^[a-z0-9_]{1,100}$/;

export const validName = (name) => typeof name === 'string' && NAME_RE.test(name);
export const validBinding = (name) => typeof name === 'string' && BINDING_RE.test(name);

export function checkName(name, what = 'Worker name') {
  if (!validName(name)) throw bad(`${what} must be 1 to 63 lowercase letters, digits or dashes, not starting or ending with a dash`);
  return name;
}

export function checkBinding(name, what = 'binding name') {
  if (!validBinding(name)) throw bad(`${what} "${String(name).slice(0, 80)}" must be a JavaScript identifier of at most 64 characters`);
  return name;
}

// A bundle file's path, relative to the bundle folder.
export function checkPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > LIMITS.pathChars) throw bad('a file path must be 1 to 200 characters');
  const segments = path.split('/');
  if (segments.length > LIMITS.pathDepth || !segments.every((s) => SEGMENT_RE.test(s))) {
    throw bad(`file path "${path.slice(0, 80)}" is not allowed: use letters, digits, ".", "-" and "_", at most ${LIMITS.pathDepth} levels, no part starting with "."`);
  }
  return path;
}

export function checkHostname(host) {
  const h = typeof host === 'string' ? host.trim().toLowerCase().replace(/\.$/, '') : '';
  if (h.length === 0 || h.length > 253 || !h.split('.').every((l) => LABEL_RE.test(l))) {
    throw bad(`hostname "${String(host).slice(0, 80)}" is not a valid hostname`);
  }
  return h;
}

const MODULE_TYPES = {
  js: 'esModule',
  mjs: 'esModule',
  cjs: 'commonJsModule',
  wasm: 'wasm',
  bin: 'data',
  txt: 'text',
  html: 'text',
  sql: 'text',
  json: 'json',
};

export function moduleType(path) {
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : '';
  const type = MODULE_TYPES[ext];
  if (!type) throw bad(`file "${path}" has a type the runtime cannot load (.${Object.keys(MODULE_TYPES).join(', .')})`);
  return type;
}

// JSONC: drops comments and trailing commas outside strings.
export function stripJsonComments(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function parseConfig(filename, text) {
  if (typeof text !== 'string' || text.length > LIMITS.configBytes) throw bad('the wrangler config is missing or larger than 256 KiB');
  try {
    if (/\.toml$/i.test(filename)) return parseToml(text);
    if (/\.jsonc?$/i.test(filename)) return JSON.parse(stripJsonComments(text));
  } catch (e) {
    throw bad(`${filename}: ${e.message.split('\n')[0]}`);
  }
  throw bad('the wrangler config must be wrangler.toml, wrangler.json or wrangler.jsonc');
}

// Config keys this runtime acts on.
const SUPPORTED = new Set(['name', 'main', 'compatibility_date', 'compatibility_flags', 'vars', 'durable_objects', 'migrations', 'triggers', 'routes', 'route']);
// Keys that only matter to wrangler or to Cloudflare's dashboard.
const IGNORED = new Set([
  '$schema', 'account_id', 'workers_dev', 'preview_urls', 'build', 'dev', 'rules', 'no_bundle', 'find_additional_modules',
  'base_dir', 'preserve_file_names', 'minify', 'keep_names', 'upload_source_maps', 'observability', 'logpush', 'placement',
  'limits', 'tsconfig', 'keep_vars', 'send_metrics', 'define', 'alias', 'jsx_factory', 'jsx_fragment', 'legacy_env',
  'usage_model', 'node_compat', 'first_party_worker', 'python_modules', 'compliance_region',
]);
// Bindings that this runtime does not provide. A Worker that has them would
// find them missing at run time, so the deploy is refused instead.
const UNSUPPORTED = [
  'kv_namespaces', 'r2_buckets', 'd1_databases', 'queues', 'services', 'analytics_engine_datasets', 'ai', 'vectorize',
  'hyperdrive', 'browser', 'workflows', 'send_email', 'dispatch_namespaces', 'mtls_certificates', 'assets', 'site',
  'version_metadata', 'images', 'secrets_store_secrets', 'ratelimits', 'unsafe', 'containers', 'pipelines', 'wasm_modules',
  'text_blobs', 'data_blobs', 'tail_consumers', 'streaming_tail_consumers', 'worker_loaders', 'vpc_services', 'media',
  'unsafe_hello_world', 'cloudchamber', 'logfwdr', 'durable_object_namespaces', 'flagship', 'artifacts', 'stream',
];

const isEmpty = (v) => v == null || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
const strings = (v, what) => {
  if (v == null) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) throw bad(`${what} must be a list of strings`);
  return v;
};

// The hostname of a route: `api.example.com/*`, `{ pattern, zone_name }` or
// `{ pattern, custom_domain = true }`. Paths and wildcards cannot be routed
// here: a hostname belongs to one Worker, with all its paths.
export function routeHostname(route, warnings) {
  const pattern = typeof route === 'string' ? route : route?.pattern;
  if (typeof pattern !== 'string') throw bad('a route must be a string or have a "pattern"');
  const rest = pattern.replace(/^[a-z]+:\/\//i, '');
  const slash = rest.indexOf('/');
  let host = slash < 0 ? rest : rest.slice(0, slash);
  const path = slash < 0 ? '' : rest.slice(slash);
  if (host.startsWith('*')) {
    host = host.replace(/^\*\.?/, '');
    warnings.push(`route "${pattern}": the wildcard is ignored, only ${host} is routed here`);
  }
  if (path && path !== '/' && path !== '/*') warnings.push(`route "${pattern}": the path is ignored, every path of ${host} goes to this Worker`);
  return checkHostname(host);
}

// Derives the manifest from a parsed wrangler config. `main` is the bundle's
// entry file; `extraHostnames` are hostnames given at deploy time.
export function deriveManifest(config, { main, files, name: nameOverride, extraHostnames = [], maxCompatibilityDate }) {
  if (config == null || typeof config !== 'object' || Array.isArray(config)) throw bad('the wrangler config is not a table');
  const warnings = [];
  for (const key of UNSUPPORTED) {
    if (!isEmpty(config[key])) throw bad(`"${key}" bindings are not supported by this runtime yet; remove them or deploy this Worker to Cloudflare`);
  }
  for (const key of Object.keys(config)) {
    if (key === 'env') warnings.push('[env.*] sections are ignored: the top-level config is deployed');
    else if (!SUPPORTED.has(key) && !IGNORED.has(key) && !UNSUPPORTED.includes(key)) warnings.push(`"${key}" is not used by this runtime`);
  }

  const name = checkName(nameOverride ?? config.name);
  const date = config.compatibility_date;
  if (typeof date !== 'string' || !DATE_RE.test(date) || Number.isNaN(Date.parse(date))) throw bad('compatibility_date must be a date like "2026-10-01"');
  if (maxCompatibilityDate && date > maxCompatibilityDate) {
    throw bad(`compatibility_date ${date} is newer than this runtime supports (${maxCompatibilityDate}); update the app or use an older date`);
  }
  const flags = strings(config.compatibility_flags, 'compatibility_flags');
  for (const f of flags) if (!FLAG_RE.test(f)) throw bad(`compatibility flag "${f.slice(0, 80)}" is not valid`);

  const paths = new Set(files.map((f) => f.path));
  if (!paths.has(main) || moduleType(main) !== 'esModule') throw bad(`the entry module "${main}" must be one of the uploaded .js or .mjs files`);

  // Durable Object classes and their storage, from the migrations in order.
  const sqlite = new Set();
  const kv = new Set();
  const migrations = config.migrations ?? [];
  if (!Array.isArray(migrations)) throw bad('migrations must be a list');
  for (const m of migrations) {
    for (const key of ['renamed_classes', 'transferred_classes']) {
      if (!isEmpty(m?.[key])) throw bad(`migration "${m.tag}": ${key} is not supported by this runtime yet`);
    }
    for (const c of strings(m?.new_sqlite_classes, 'new_sqlite_classes')) sqlite.add(checkBinding(c, 'class name'));
    for (const c of strings(m?.new_classes, 'new_classes')) kv.add(checkBinding(c, 'class name'));
    for (const c of strings(m?.deleted_classes, 'deleted_classes')) {
      sqlite.delete(c);
      kv.delete(c);
    }
  }
  const durableObjects = [];
  const doBindings = config.durable_objects?.bindings ?? [];
  if (!Array.isArray(doBindings)) throw bad('durable_objects.bindings must be a list');
  for (const b of doBindings) {
    checkBinding(b?.name);
    checkBinding(b?.class_name, 'class name');
    if (b.script_name && b.script_name !== name) throw bad(`Durable Object binding ${b.name}: classes of another Worker (script_name) are not supported`);
    if (!sqlite.has(b.class_name) && !kv.has(b.class_name)) throw bad(`Durable Object class ${b.class_name} has no migration that creates it`);
    durableObjects.push({ binding: b.name, className: b.class_name, sqlite: sqlite.has(b.class_name) });
  }

  const vars = {};
  if (config.vars != null && (typeof config.vars !== 'object' || Array.isArray(config.vars))) throw bad('vars must be a table');
  for (const [key, v] of Object.entries(config.vars ?? {})) {
    checkBinding(key, 'var name');
    if (JSON.stringify(v).length > LIMITS.varBytes) throw bad(`var ${key} is larger than 64 KiB`);
    vars[key] = v instanceof Date ? v.toISOString() : v;
  }
  if (Object.keys(vars).length > LIMITS.vars) throw bad(`at most ${LIMITS.vars} vars`);

  const crons = strings(config.triggers?.crons, 'triggers.crons');
  if (crons.length > LIMITS.crons) throw bad(`at most ${LIMITS.crons} cron triggers`);
  for (const c of crons) {
    try {
      parseCron(c);
    } catch (e) {
      throw bad(e.message);
    }
  }

  const routes = [...(config.route ? [config.route] : []), ...(Array.isArray(config.routes) ? config.routes : [])];
  if (config.routes != null && !Array.isArray(config.routes)) throw bad('routes must be a list');
  const routeHosts = routes.map((r) => routeHostname(r, warnings));
  const extra = strings(extraHostnames, 'hostnames').map(checkHostname);
  const hostnames = [...new Set([...routeHosts, ...extra])];
  if (hostnames.length > LIMITS.hostnames) throw bad(`at most ${LIMITS.hostnames} hostnames`);

  const names = [...Object.keys(vars), ...durableObjects.map((d) => d.binding)];
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw bad(`binding name ${dup} is used twice`);

  return {
    manifest: {
      name,
      main,
      compatibilityDate: date,
      compatibilityFlags: flags,
      modules: files.map((f) => ({ path: f.path, type: moduleType(f.path) })),
      vars,
      durableObjects,
      migrations: migrations.map((m) => m?.tag).filter((t) => typeof t === 'string'),
      crons,
      hostnames,
      extraHostnames: extra,
    },
    warnings,
  };
}

// Checks a deploy request body and decodes its files.
// { config: { filename, text }, main, files: [{ path, data (base64) }], name?, hostnames? }
export function readDeploy(body) {
  if (body == null || typeof body !== 'object') throw bad('the body must be a JSON object');
  const { config, main, files, name, hostnames } = body;
  if (!config || typeof config.filename !== 'string' || typeof config.text !== 'string') throw bad('config must be { filename, text }');
  if (!/^wrangler\.(toml|json|jsonc)$/.test(config.filename)) throw bad('config.filename must be wrangler.toml, wrangler.json or wrangler.jsonc');
  if (!Array.isArray(files) || files.length === 0 || files.length > LIMITS.files) throw bad(`files must be a list of 1 to ${LIMITS.files} files`);
  let total = 0;
  const seen = new Set();
  const decoded = files.map((f) => {
    const path = checkPath(f?.path);
    if (seen.has(path)) throw bad(`file "${path}" is listed twice`);
    seen.add(path);
    if (typeof f.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data)) throw bad(`file "${path}" must have base64 data`);
    const bytes = Buffer.from(f.data, 'base64');
    total += bytes.length;
    if (total > LIMITS.bundleBytes) throw bad(`the bundle is larger than ${LIMITS.bundleBytes / 1024 / 1024} MiB`);
    moduleType(path);
    return { path, bytes };
  });
  // A file and a folder of the same name cannot both exist on disk.
  for (const p of seen) {
    for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) {
      if (seen.has(p.slice(0, i))) throw bad(`"${p.slice(0, i)}" is both a file and a folder`);
    }
  }
  if (typeof main !== 'string') throw bad('main must name the entry module');
  if (name !== undefined) checkName(name);
  if (hostnames !== undefined && !Array.isArray(hostnames)) throw bad('hostnames must be a list');
  return { config, main: checkPath(main), files: decoded, name, hostnames };
}

export function checkSecret(name, value) {
  checkBinding(name, 'secret name');
  if (typeof value !== 'string') throw bad('the secret value must be a string');
  if (Buffer.byteLength(value) > LIMITS.secretBytes) throw bad('the secret is larger than 32 KiB');
  if (value.includes('\0')) throw bad('the secret contains a NUL byte');
  return value;
}
