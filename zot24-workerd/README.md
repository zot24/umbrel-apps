# Workers

Runs your own Cloudflare Workers on the Umbrel with
[workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source Workers runtime. The
same Worker code and `wrangler.toml` deploy to Cloudflare or to this app. Outbound requests
leave from your home connection, so a Worker can call services that refuse Cloudflare's network.

- **App ID**: `zot24-workerd`
- **Port 8790** (the tile): status page and deploy API, behind the Umbrel login. `/deploy/*`
  skips that login and answers only to the deploy token.
- **Port 8791**: the Workers, and nothing else. On the Umbrel network:
  `http://zot24-workerd_workerd_1:8791`.
- **Image**: `ghcr.io/zot24/workerd-umbrel` (Node 22, workerd 1.20261127.1, amd64 and arm64)

This is for your own code. workerd is not a hardened sandbox, and a Worker here can use the
container's CPU and memory without limits. Do not deploy code you do not trust.

## Deploy a Worker

Open the tile and copy the deploy token. Then, on the computer that has the Worker project and
wrangler:

```sh
export WORKERD_URL=http://umbrel.local:8790
export WORKERD_TOKEN=...                  # from the tile
node workerd-deploy.mjs deploy ./my-worker --hostname api.example.com
```

`workerd-deploy.mjs` is in this folder and needs only Node 18 or newer. It runs
`wrangler deploy --dry-run --outdir` in the project (the bundle Cloudflare would get), and uploads
that bundle with the wrangler config. The app derives the Worker's manifest from the config,
starts the new version once on its own to check that it loads, and only then replaces the running
one. A Worker that does not load is refused and the old version keeps running.

`WRANGLER` sets how wrangler is run (default `npx wrangler`). Both variables can come from a
secret manager, for example `varlock run -- node workerd-deploy.mjs deploy .`.

```sh
printf %s "$VALUE" | node workerd-deploy.mjs secret put my-worker API_KEY   # value from stdin
node workerd-deploy.mjs secret delete my-worker API_KEY
node workerd-deploy.mjs list
node workerd-deploy.mjs delete my-worker [--purge]
```

A secret can be set before the first deploy. Setting or deleting one restarts that Worker, so its
in-memory state is lost and its Durable Objects reload from storage. Secret values are never
returned by the API or shown on the page. `delete` keeps the Worker's Durable Object data for a
redeploy under the same name, unless `--purge`.

Hostnames come from the config's `routes` (or `route`) and from `--hostname`. Hostnames given with
`--hostname` are kept by later deploys that give none; `--hostname ""` clears them.

## Public address

1. Deploy with `--hostname api.example.com`, or add the hostname to the Worker's `routes`.
2. In the Cloudflare Tunnel app, add a public hostname `api.example.com` with service
   `http://zot24-workerd_workerd_1:8791`.

The tunnel sends the hostname in the `Host` header, and this app sends the request to the Worker
that has that hostname, with the path unchanged. Without DNS, every Worker also answers at
`http://umbrel.local:8791/w/<name>/`, which reaches the Worker as `/`.

## What is supported

| Supported | Not yet |
|-----------|---------|
| ES module Workers built by wrangler: JavaScript, TypeScript, Rust/Wasm (workers-rs) | Service Worker syntax |
| `compatibility_date` up to 2026-11-27 and `compatibility_flags` | KV, R2, D1, Queues, Workflows, Hyperdrive, AI, Vectorize, Analytics Engine |
| Durable Objects of the same Worker, SQLite (`new_sqlite_classes`) or key-value (`new_classes`), and `deleted_classes` | `services` bindings, Durable Objects of another Worker (`script_name`) |
| Cron triggers (`triggers.crons`) | Static assets, `site`, tail consumers |
| `vars` (text and JSON) and secrets | `renamed_classes` and `transferred_classes` migrations |
| Routes and custom domains, by hostname | Path patterns and wildcards in routes (the hostname is used, with a warning) |
| WebSockets | `[env.*]` sections (the top-level config is deployed, with a warning) |
| `request.cf.country` from the tunnel's `CF-IPCountry` | The rest of `request.cf`, CPU and memory limits, more than one user |

A config with a binding from the right-hand column is refused at deploy, so a Worker never starts
without a binding it expects. Empty lists are fine.

Other differences from Cloudflare:

- **Cron**: expressions are read in Cloudflare's dialect, in UTC, with workerd's own parser (weekday
  1 is Sunday; `L`, `W` and `#` work). A Worker never overlaps itself: an occurrence that comes due
  while the Worker's previous run is still going is recorded as skipped. Failed runs are not
  retried, and minutes missed while the app was down are not made up. A run is given up after 15
  minutes.
- **Outbound requests** reach public addresses only, as on Cloudflare. Other apps on the Umbrel and
  the LAN are not reachable from a Worker.
- **Durable Objects** run in one place, the Umbrel. workerd evicts an idle object after about 10
  seconds, as Cloudflare hibernates one.
- **Logs**: `console.log` and uncaught errors go to the container log, each line tagged with the
  Worker's name (`docker logs zot24-workerd_workerd_1`). The page shows the last cron runs and the
  last errors; there is no log viewer.

## How it works

`host/server.mjs` starts one workerd process per Worker, from a generated Cap'n Proto config, and
restarts a process that exits, with a growing delay. Each process listens on two Unix sockets
inside the container: one goes straight to the Worker, the other to `host/control.js`, a small
internal Worker that fires the Worker's `scheduled()` handler and, as its tail Worker, reports
exceptions back to the host. Secrets reach workerd as environment variables of its process, so the
generated config holds none.

The admin port accepts connections only from the Umbrel app gateway (or the older `app_proxy`
container), the Umbrel host and loopback, so another app on the Umbrel network cannot read the
token from it. The deploy API compares the token in constant time and checks every name and file
path against a strict pattern: Worker names are Cloudflare's (lowercase letters, digits, dashes),
bundle paths are at most four plain parts with no part starting with a dot. A deploy is at most
40 MiB of files.

The data folder (`<app-data>/data/workerd`) holds everything that survives a restart or update:

```
token                  the deploy token (0600). Delete it and restart the app for a new one.
workers/<name>/        manifest.json and the bundle
secrets/<name>.json    the Worker's secrets (folder 0700, file 0600)
storage/<name>/do/     its Durable Objects, one SQLite file each
state/<name>.json      its last cron runs and errors
```

## Run it without Umbrel

```sh
docker compose -f docker-compose.local.yml up -d --build
# status page and deploy API on http://127.0.0.1:8790, Workers on http://127.0.0.1:8791
```

Tests, including an end-to-end run against the real workerd binary:

```sh
cd host && npm ci && node --test test/*.test.mjs
```
