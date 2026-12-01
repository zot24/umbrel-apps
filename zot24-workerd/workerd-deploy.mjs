#!/usr/bin/env node
// Deploys a Worker project to the Workers app on an Umbrel.
//
//   workerd-deploy.mjs deploy <project-dir> [--config <file>] [--name <name>] [--hostname <host>]...
//   workerd-deploy.mjs secret put <worker> <NAME>      (the value is read from stdin)
//   workerd-deploy.mjs secret delete <worker> <NAME>
//   workerd-deploy.mjs list
//   workerd-deploy.mjs delete <worker> [--purge]
//
// WORKERD_URL    the app's address, e.g. http://umbrel.local:8790
// WORKERD_TOKEN  the deploy token from the app's page
// WRANGLER       how to run wrangler (default: npx wrangler)
//
// deploy runs `wrangler deploy --dry-run --outdir` in the project, the build
// Cloudflare would upload, and sends that bundle with the wrangler config.
// The app derives the Worker's manifest from the config. Hostnames given
// with --hostname are kept for later deploys that give none; --hostname ""
// clears them. Needs Node 18 or newer and nothing else.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Thrown, not exited, so the build folder is removed on the way out.
class Failure extends Error {}
const fail = (msg) => {
  throw new Failure(msg);
};

function settings() {
  const url = (process.env.WORKERD_URL ?? '').replace(/\/+$/, '');
  const token = process.env.WORKERD_TOKEN ?? '';
  if (!/^https?:\/\/[^/]+$/.test(url)) fail('set WORKERD_URL to the app address, e.g. http://umbrel.local:8790');
  if (!token) fail('set WORKERD_TOKEN to the deploy token shown on the app page');
  return { url, token };
}

async function call(method, route, body) {
  const { url, token } = settings();
  let res;
  try {
    res = await fetch(`${url}/deploy/v1${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    fail(`cannot reach ${url}: ${e.cause?.message ?? e.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text.slice(0, 300) };
  }
  if (!res.ok) fail(`${res.status}: ${data.error ?? text.slice(0, 300)}`);
  return data;
}

function flags(args, known) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    if (!known.includes(key)) fail(`unknown option ${a}`);
    if (key === 'purge') out.purge = true;
    else if (i + 1 >= args.length) fail(`${a} needs a value`);
    else if (key === 'hostname') (out.hostname ??= []).push(args[++i]);
    else out[key] = args[++i];
  }
  return out;
}

function files(dir, base = dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return files(full, base);
    return [path.relative(base, full).split(path.sep).join('/')];
  });
}

async function deploy(args) {
  const opts = flags(args, ['config', 'name', 'hostname']);
  const project = path.resolve(opts._[0] ?? '.');
  const config = opts.config
    ? path.resolve(project, opts.config)
    : ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'].map((f) => path.join(project, f)).find(existsSync);
  if (!config || !existsSync(config)) fail(`no wrangler.toml, wrangler.jsonc or wrangler.json in ${project}`);
  settings();

  const out = mkdtempSync(path.join(tmpdir(), 'workerd-deploy-'));
  try {
    const wrangler = (process.env.WRANGLER ?? 'npx wrangler').split(' ').filter(Boolean);
    const run = spawnSync(wrangler[0], [...wrangler.slice(1), 'deploy', '--dry-run', '--outdir', out, '--config', config], {
      cwd: project,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { WRANGLER_SEND_METRICS: 'false', ...process.env },
    });
    if (run.error) fail(`could not run ${wrangler.join(' ')}: ${run.error.message}`);
    if (run.status !== 0) fail('wrangler deploy --dry-run failed');

    // Source maps and wrangler's README are not modules.
    const bundle = files(out).filter((f) => !f.endsWith('.map') && f !== 'README.md');
    const entries = bundle.filter((f) => !f.includes('/') && /\.m?js$/.test(f));
    // wrangler names the bundled entry after `main`: build/worker/shim.mjs -> shim.js.
    const mainField = /^\s*"?main"?\s*[=:]\s*"([^"]+)"/m.exec(readFileSync(config, 'utf8'))?.[1] ?? '';
    const mainName = path.basename(mainField).replace(/\.[^.]+$/, '');
    const main = entries.length === 1 ? entries[0] : entries.find((f) => f.replace(/\.m?js$/, '') === mainName);
    if (!main) fail(`cannot tell the entry module among ${entries.join(', ') || 'no .js files'}`);

    const body = {
      config: { filename: `wrangler${path.extname(config)}`, text: readFileSync(config, 'utf8') },
      main,
      files: bundle.map((f) => ({ path: f, data: readFileSync(path.join(out, f)).toString('base64') })),
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.hostname ? { hostnames: opts.hostname.filter(Boolean) } : {}),
    };
    const size = body.files.reduce((n, f) => n + f.data.length * 0.75, 0);
    process.stderr.write(`Uploading ${bundle.length} files (${(size / 1024).toFixed(0)} KiB) to ${settings().url}\n`);
    const w = await call('POST', '/workers', body);
    for (const warning of w.warnings ?? []) process.stderr.write(`warning: ${warning}\n`);
    console.log(`Deployed ${w.name} (${w.status})`);
    console.log(`  path:      /w/${w.name}/ on the Workers port`);
    console.log(`  hostnames: ${w.hostnames.join(', ') || 'none'}`);
    console.log(`  crons:     ${w.crons.join(', ') || 'none'}`);
    console.log(`  secrets:   ${w.secrets.join(', ') || 'none'}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

async function readStdin() {
  if (process.stdin.isTTY) process.stderr.write('Enter the secret value, then Ctrl-D: ');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  // One trailing newline is the end of input, not part of the secret.
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function main(cmd, rest) {
  if (cmd === 'deploy') {
    await deploy(rest);
  } else if (cmd === 'secret' && (rest[0] === 'put' || rest[0] === 'delete') && rest.length === 3) {
    const [action, worker, name] = rest;
    if (action === 'put') {
      const value = await readStdin();
      if (!value) fail('the secret is empty');
      const r = await call('PUT', `/workers/${encodeURIComponent(worker)}/secrets/${encodeURIComponent(name)}`, { value });
      console.log(`Secret ${name} set for ${worker}${r.restarted ? '; the Worker restarted' : ''}`);
    } else {
      const r = await call('DELETE', `/workers/${encodeURIComponent(worker)}/secrets/${encodeURIComponent(name)}`);
      console.log(`Secret ${name} deleted from ${worker}${r.restarted ? '; the Worker restarted' : ''}`);
    }
  } else if (cmd === 'list') {
    const { workers } = await call('GET', '/workers');
    for (const w of workers) console.log(`${w.name}\t${w.status}\t${w.hostnames.join(',') || '-'}\t${w.crons.join(',') || '-'}\tsecrets: ${w.secrets.join(',') || '-'}`);
    if (workers.length === 0) console.log('No Workers deployed.');
  } else if (cmd === 'delete' && rest.length >= 1) {
    const opts = flags(rest, ['purge']);
    const r = await call('DELETE', `/workers/${encodeURIComponent(opts._[0])}${opts.purge ? '?purge=1' : ''}`);
    console.log(`Deleted ${r.deleted}${r.storageKept ? '; its Durable Object storage is kept for a redeploy' : ' and its storage'}`);
  } else {
    process.stderr.write(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
    process.exitCode = cmd ? 1 : 0;
  }
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  await main(cmd, rest);
} catch (e) {
  if (!(e instanceof Failure)) throw e;
  process.stderr.write(`workerd-deploy: ${e.message}\n`);
  process.exitCode = 1;
}
