# GitHub Runner

Self-hosted [GitHub Actions](https://docs.github.com/actions) runners on an Umbrel, for your
own private repositories. Jobs that ask for `runs-on: [self-hosted, umbrel]` run here, one
fresh container per job, instead of on GitHub's machines.

- **App ID**: `zot24-github-runner`
- **Port**: 3500 (setup page, behind Umbrel login). Runners are outbound-only.
- **GitHub account**: any. Runners register per repository, with a fine-grained token you create.

## Why: minutes

GitHub does not bill self-hosted runner minutes. Its billing docs say: "GitHub Actions usage is
free for self-hosted runners and for public repositories that use standard GitHub-hosted
runners" ([About billing for GitHub Actions](https://docs.github.com/billing/managing-billing-for-github-actions/about-billing-for-github-actions),
checked 2026-10-09). On 2025-12-16 GitHub announced a $0.002/minute "cloud platform charge" for
self-hosted runner usage from 2026-03-01, and added a note postponing it within two days, "to take
time to re-evaluate our approach", with no new date
([changelog](https://github.blog/changelog/2025-12-16-coming-soon-simpler-pricing-and-a-better-experience-for-github-actions/),
checked 2026-10-09). If that charge comes back, jobs run here would count toward plan minutes
again. Re-check both pages before relying on this.

## How it fits together

```
Umbrel
└── zot24-github-runner
    ├── manager   ghcr.io/zot24/github-runner-manager (setup page on :3500 + scheduler)
    │              state: data/manager/state.json (token, repos, job history), mode 0600
    └── dind      private Docker daemon, own network namespace, not on the Umbrel network
         └── ghr-umbrel-iiii-xxxxxx   one container per job, image = RUNNER_IMAGE
              (ghcr.io/zot24/github-runner-image: GitHub's official runner image
               plus zstd, build-essential and gh, pinned by digest)
```

1. Every 15 seconds the manager asks GitHub for queued jobs in the served repositories
   (`GET .../actions/runs?status=queued|in_progress`, then each run's jobs). Responses are cached
   by ETag; GitHub does not count a 304 against the rate limit, so an idle repository costs
   next to nothing.
2. A queued job is ours when its labels include `umbrel` and every label it asks for is one our
   runners carry: `self-hosted`, `umbrel`, `Linux`, and `X64` or `ARM64`. A job that asks only
   for `self-hosted` is left for whatever other runner it was meant for. A job whose run comes
   from a fork is never ours, whatever its labels (see Safety).
3. For each such job, up to the parallel-jobs cap, the manager asks GitHub for a just-in-time
   runner config for that repository (`POST .../actions/runners/generate-jitconfig`) and starts a
   new container from the runner image with it. JIT runners are ephemeral: one job, then they
   deregister.
4. When the container exits, the manager records the job and its result, then deletes the
   container and the job's work folder. The next job gets a new container. Only the
   repository's pnpm store stays (see Caches between jobs).
5. A runner that gets no job within 10 minutes (another runner took it, or it was cancelled) is
   deregistered and removed. A job still running after 6 hours 10 minutes is stopped.

## Using it

1. Create a fine-grained token at GitHub → Settings → Developer settings → Fine-grained tokens
   ([direct link](https://github.com/settings/personal-access-tokens/new)):
   - **Resource owner**: you (or the organization that owns the repositories).
   - **Repository access**: Only select repositories → the private repositories this runner
     should serve.
   - **Repository permissions**: **Administration: Read and write** and **Actions: Read-only**.
     Metadata: Read-only is added on its own. Nothing else.
2. Open the app and paste the token. It is checked with GitHub (`GET /user`) before it is saved.
   Classic tokens (`ghp_…`) are refused: they need the `repo` scope, which is full control of every
   repository you have.
3. Add the repositories. The page lists the private ones the token can see. Before saving one,
   the app checks that it is private, that the token can register runners on it, and that the
   token can read its job queue.
4. In each repository's workflows, change the jobs that should run here:

   ```yaml
   jobs:
     build:
       runs-on: [self-hosted, umbrel]
       steps:
         - uses: actions/checkout@v4
         - uses: actions/setup-node@v4
           with:
             node-version: 22
         - run: npm ci && npm test
   ```

   A job that needs Docker (`container:`, `services:`, `docker compose`) asks for
   `runs-on: [self-hosted, umbrel-docker]` instead, and needs Docker for jobs (see Safety).

   Pin a job to one architecture with `runs-on: [self-hosted, umbrel, X64]` (or `ARM64`).

### Which repositories it serves, and why the token needs what it needs

GitHub has no per-user runners. A runner belongs to a repository, an organization or an
enterprise, and a personal account only has repositories. So this app registers **per
repository**: each job's runner is registered on the repository the job is in. It serves exactly
the repositories listed on its page, and only while they are private. The token's own repository
selection is the outer fence: the app cannot serve a repository the token was not given.

- **Administration: Read and write** is the only permission GitHub accepts for registering a
  repository runner (`generate-jitconfig`, deleting a runner). No narrower one exists. It also
  covers repository settings, so keep the token's repository list to what this runner serves.
- **Actions: Read-only** lets the app see the job queue. Without it, it could not tell when to
  start a runner.

A GitHub App would need the same Administration permission. A fine-grained token is one paste
and no app to maintain; it expires on the date you pick, and the page shows that date.

## Safety

- **Private repositories only.** A self-hosted runner on a public repository can run code from
  anyone's fork pull request. Public repositories are refused when added, and every served
  repository's visibility is read again on every poll (every 15 seconds, before its queue). If one
  is made public, the next poll stops all its runners at once, a job in progress included (GitHub
  fails that job), and deletes their registrations. The app then serves it no new runner, even
  after it is private again, until you press **re-enable** on its row; that checks with GitHub
  that it is private before serving it. On a private repository only people with access can push
  or open pull requests; GitHub's "Run workflows from fork pull requests" setting for private
  repositories is off by default, keep it off.
- **Never a fork's code.** A queued job whose run's head repository is a fork is skipped whatever
  its labels: a pull request from a fork, and `pull_request_target`, which runs your workflow file
  for a fork's pull request and needs no setting at all (GitHub reports the fork as the head
  repository for both). So is a run whose head repository is gone (a deleted fork). Each one is
  logged once (job id, name, labels, run, event, the fork's name) and waits in GitHub's queue for
  another runner; the repository's row counts those that asked for this one. A served repository
  that is itself a fork has every run headed by a fork, so none of its jobs run here.
- **A fixed concurrency cap.** No more than 1 to 4 runners (default 2) exist at once, whatever is
  queued. Extra jobs wait in GitHub's queue.
- **Resource limits sized for an Umbrel.** CPU has no hard quota: a job may use every idle core,
  and jobs share the CPU by weight. All jobs run inside the app's Docker daemon (`dind`), which has a
  low CPU weight (`cpu_shares: 256`, cgroup v2 weight 10 against the default 100), so the Umbrel's
  other apps win when the CPU is busy. Memory is half the Umbrel's memory divided by the cap, with
  no swap, but never less than 1 GB and never more than 8 GB per job. Also 4096 processes and 6 h
  10 min of run time.
  - Above the memory floor a full set of runners stays within half the memory. On a 16 GB box at
    the default cap of 2: 4 GB per job, 8 GB for the set.
  - The floor wins when the cap is above half the memory in GB. A full set can then use cap × 1 GB,
    up to the whole box. On a 4 GB Pi at cap 4, the jobs can use all 4 GB. To stay within half,
    keep the cap at most half the memory in GB.
  - Until 0.1.8 each job also had a hard CPU quota of half the CPUs divided by the cap (0.67 CPU
    per job at cap 3 on a 4-core box), which left an idle box mostly unused.
  - Limits are set when a runner starts, so after raising the cap the runners already up keep
    their larger share until they finish. The page shows the actual values.
- **No access to the Umbrel's Docker.** No container of this app mounts the Umbrel's Docker
  socket, and there is no setting for it. Runners run inside a Docker daemon private to the app,
  on a bridge with inter-container traffic disabled; they reach the internet, not each other,
  other apps, or the Umbrel's Docker.
- **Docker for jobs is opt-in, and it is root on the Umbrel.** Off by default: jobs that ask for
  `[self-hosted, umbrel-docker]` wait on GitHub, and the page counts them. On, those jobs get a
  Docker runner: labels `self-hosted, umbrel-docker, Linux, X64` (or `ARM64`), the app's private
  daemon socket, and the daemon's own network, so ports a job publishes are on `localhost`. Only
  one Docker runner runs at a time: jobs on one daemon share its ports and container names, so two
  compose stacks with fixed ports would clash. `[self-hosted, umbrel]` jobs never get the socket;
  Docker runners do not carry `umbrel`, so GitHub never hands them such a job. The daemon runs
  privileged, so a job with it can start a privileged container and reach the Umbrel's disks and
  processes. The page asks you to type `docker` before turning it on. Only do that if every
  workflow, and every action those workflows use, is yours to trust.
- **Nothing survives a job, except the pnpm store.** Each job runs in a new container with a new
  work folder; both are deleted when it ends, along with the runner's credentials and tool cache.
  Each repository's pnpm store stays (see Caches between jobs). Jobs of one repository share it,
  so a job of that repository can change what a later job of it installs. Forks never run here. While no Docker job
  runs, the app also removes whatever jobs left in the private daemon (containers, networks,
  volumes), and once a day every image except the runner's own. Images a Docker job builds stay
  until then, so the next Docker job on the same Umbrel reuses them.
- **Reading a job's output.** The Job window's step output is read by a `docker exec` inside that
  job's own container, as `runner`, only while the window is open. The job controls that container
  (it has sudo), so it can change what the exec prints but gains nothing by it; the manager caps
  the reply at 64 KB, gives up after 5 s, and the page shows it as text. Nothing in the job's work
  folder is read from the manager's side, where the token is. A failed job's log is fetched from
  GitHub's API with the token; GitHub answers with a redirect to its log storage, which the app
  follows without the token.
- **The token stays in the manager.** A runner container only gets its own single-use JIT
  config. The runner reads it from the environment, masks it and removes it before running the
  job. Jobs run as `runner` with passwordless sudo inside their own container, so treat a job as
  able to read anything in that container.
- **The setup page** is behind the Umbrel login, and the manager answers only its own app proxy,
  the Umbrel host and itself, so another app on the Umbrel network cannot call it. Writes also
  need an `X-GHR-Request` header, which a page on another origin cannot send. Do not expose port
  3500 publicly.

## Coming from `ubuntu-latest`

The runner image is GitHub's own minimal one: Ubuntu 24.04 with git, curl, jq, unzip, tar, gzip,
python3 (no pip), ssh, sudo, the Docker CLI and buildx, and the Node.js builds the runner uses
for JavaScript actions. This app adds four packages on top (`runner/Dockerfile`):

- `zstd`, so `actions/cache` compresses the way GitHub-hosted runners do: caches saved there
  restore here and the reverse.
- `build-essential`: gcc, g++, make, libc headers, and with them binutils, patch, bzip2 and xz.
  Native npm modules, `cargo test` with C dependencies and the like build without an apt step.
- `gh`, the GitHub CLI, from GitHub's apt repository as on `ubuntu-latest`. Set `GH_TOKEN`
  (for example `${{ github.token }}`) in the step, as on GitHub-hosted runners.
- `docker compose`, the Compose plugin, from Docker's apt repository. It needs a daemon, so only
  `[self-hosted, umbrel-docker]` jobs can use it.

A GitHub-hosted `ubuntu-latest` has much more. What jobs will miss:

| Missing here | What to do |
|---|---|
| Node.js, Python packages/pip, Java, Go, Ruby, .NET SDK, Rust on `PATH` | `actions/setup-node`, `setup-python`, `setup-java`, `setup-go`, `ruby/setup-ruby`, `setup-dotnet`, `dtolnay/rust-toolchain` |
| A warm tool cache (`/opt/hostedtoolcache`) | The setup actions download on every job, because the work folder (where the cache lives) is wiped. |
| A useful `actions/setup-node` `cache:` | Leave `cache:` out. pnpm already copies its packages from the repository's store (see Caches between jobs), so the cache only adds a download of the whole store to each job, and an upload after each lockfile change. Without the store, the cache never restores: its key includes the store path, which is then under the job's own work folder. |
| cmake, pkg-config, `-dev` libraries (libssl-dev and the like) | `sudo apt-get update && sudo apt-get install -y …` |
| `zip`, `wget`, `rsync` | `sudo apt-get update && sudo apt-get install -y …` |
| Cloud CLIs (aws, az, gcloud), kubectl, helm, terraform | Install them in the job, or use their setup actions. |
| Docker daemon: `container:`, `services:`, `docker compose`, Docker actions | Turn on Docker for jobs (see Safety) and use `runs-on: [self-hosted, umbrel-docker]`. Docker runners share the private daemon's network, so `services:` ports are on `localhost` as on GitHub. One Docker job runs at a time. |
| Browsers (Chrome, Firefox) for Playwright, Puppeteer, Cypress | `npx playwright install --with-deps` and the like. |
| PostgreSQL, MySQL preinstalled | `services:` (needs Docker for jobs) or `sudo apt-get install`. |
| x86-64 everywhere | On an arm64 Umbrel (Raspberry Pi) runners are `ARM64`: x64-only binaries and actions fail. |
| A clean VM per job with ~14 GB free disk | A clean container per job; disk is the Umbrel's, shared with everything else. |

Leave a job on `ubuntu-latest` when it needs macOS or Windows, lots of disk, or anything above.

## What the page shows

- **Repositories:** queued jobs per repository, the oldest wait, and up to five waiting jobs with the
  reason they still wait here (a free runner, Docker for jobs off, or labels this Umbrel lacks).
  The queue is read across up to three pages of 100 runs per status. When GitHub cannot be read,
  the last numbers stay on the page marked stale, and no runner starts on them.
- **Runners:** each runner's job, linked to its log on GitHub and to its pull request (for a push
  to the default branch whose commit title names a merged one, as a squash or merge commit does,
  that pull request, marked merged), the step
  GitHub says is running, and its CPU and memory against its own limits (peak and average too).
  Every poll the app reads one-shot Docker stats of each runner's container; for a Docker job also
  of each container the job started since its runner did, which have no limit and are shown apart.
  Processes the kernel killed for memory are counted from the private daemon's `oom` events, a job
  process killed inside a runner that kept going included. Above the list: the whole Umbrel's CPU
  (busy, and waiting on disk), free memory and free disk, other apps included.
- **Job** (on a running runner): the links, waited and running times, usage, GitHub's list of the
  job's steps, and the current step's output as the runner writes it, before it is uploaded to
  GitHub (secrets are already masked in it). It comes from the runner's own log file, read every
  3 s while the window is open, and can trail by a few lines. The full log is on GitHub.
- **Recent jobs:** the newest 50 of up to seven days (2000 entries) kept in `state.json`, each with
  its run, attempt, job ID, commit, pool (light or Docker), GitHub's queued/started times, and its
  peak memory and average CPU against its limits. A job that did not succeed also keeps the step it
  stopped in. For one that failed, the app fetches GitHub's log of it once (a few seconds after it
  ends, when GitHub has it) and keeps the lines before its last error, with a flag when they show
  Node.js at its heap limit, an OOM kill, exit 137 or a full disk. Those lines and the runner's last
  lines are kept for the newest 50. Above the table: jobs, results, runner minutes, queue wait
  p50/p95, and jobs with an OOM kill or at 90% or more of their memory, for the last 24 hours and 7
  days, with the number of jobs behind the wait.

## More than one Umbrel

Two or more Umbrels can serve the same repository; each polls the queue and starts its own runners.
Each install picks a 4-hex install ID on first start (`state.json`, shown on the Runners panel) and
names its runners `umbrel-<install>-xxxxxx`. The hourly orphan sweep and **Remove runners from
GitHub** only touch registrations with this install's ID: another Umbrel's runner is offline for a
few seconds between registering and connecting, and before 0.1.5 one box could delete it. Names from
before 0.1.5 (`umbrel-xxxxxxxx`) belong to no install and are left alone; GitHub removes offline
ephemeral registrations after about a day.

## Removing it

1. On the app's page: Settings → **Remove runners from GitHub**. It pauses the app and deletes
   every registration it made (named `umbrel-<install>-xxxxxx`, where `<install>` is this app
   install's ID) from the served repositories.
2. Uninstall the app. Stopping it also deregisters idle runners; a job that is running when the
   app stops fails, and GitHub drops that ephemeral registration within a day on its own.
3. Revoke the token: GitHub → Settings → Developer settings → Fine-grained tokens.
4. Point the workflows back at `ubuntu-latest`, or their jobs wait in the queue until GitHub
   fails them after 24 hours.

A stale registration can also be removed by hand: repository → Settings → Actions → Runners →
the runner → Remove.

## Caches between jobs

Each served repository has a pnpm store at `data/cache/<owner>__<name>/pnpm-store`. Every runner
of that repository mounts it at `/ghr-cache/<owner>__<name>/pnpm-store` and gets
`npm_config_store_dir` (pnpm 9) and `pnpm_config_store_dir` (pnpm 10 and later). The first
`pnpm install` fills it, and the next jobs copy the packages from it instead of downloading them.
pnpm writes each file under a temporary name and renames it, so parallel jobs can share the store.

The app wipes every store once a week, and only while no runner is alive, so a store does not grow
for ever as the lockfile moves on. The next install fills it again. Without `CACHE_DIR` (and the
`data/cache` volume) the manager mounts no store, and each job downloads its packages.

Docker Hub images that jobs pull go through the [Docker Hub Cache](../zot24-docker-cache) app
when it is installed on the same Umbrel. The private daemon uses it as a registry mirror at
`http://host.docker.internal:25750`, the cache app's host port, because the daemon is not on the
Umbrel network. The first pull of an image is stored by the cache, and later pulls of it come at
LAN speed. Without the cache app, or while it is stopped, the daemon pulls from Docker Hub as
before. Images from ghcr.io and other registries, the runner image included, are not cached.

## Data

| Path (under the app data dir) | What |
|---|---|
| `data/manager/state.json` | Token, served repositories, settings, last 50 jobs (0600) |
| `data/dind/` | The private daemon's storage: the runner image, job containers, images pulled by jobs |
| `data/work/` | One work folder per running job (`/ghr/umbrel-iiii-xxxxxx`), deleted when the job ends |
| `data/cache/` | One pnpm store per repository (`/ghr-cache/<owner>__<name>/pnpm-store`), wiped once a week |
| `data/externals/` | Copy of the runner's Node.js builds, for container jobs (Docker for jobs only) |
| `data/sock/docker.sock` | The private daemon's socket (shared by dind and manager) |

## Images and updates

- `.github/workflows/build-github-runner.yml` builds two images for linux/amd64 + linux/arm64,
  runs the unit tests, and pins both digests into `docker-compose.yml` in one commit:
  - `manager/` → `ghcr.io/zot24/github-runner-manager` (the manager's `image:`).
  - `runner/` → `ghcr.io/zot24/github-runner-image`, what every job runs in (`RUNNER_IMAGE`,
    also pinned in `docker-compose.local.yml`). It is GitHub's `ghcr.io/actions/actions-runner`,
    pinned by digest in `runner/Dockerfile`, plus `zstd`, `build-essential` and `gh`.

  Both GHCR packages must be **public**: the Umbrel pulls them without credentials. The workflow
  tries to make them public; when it cannot, it logs a warning. After the first push of
  `github-runner-image` on `main`, check GitHub → Packages → `github-runner-image` → Package
  settings → Change visibility, and set it public by hand if needed. The app will not install
  until the manager's pin is on `main`; until the runner image's first pin lands, `RUNNER_IMAGE`
  still names GitHub's plain image. Pull requests that touch the app run the tests and build
  both images without pushing or pinning.
- `ci/update-runner.sh` + `.github/workflows/update-github-runner.yml` check the latest
  `actions/runner` release weekly and open a PR that bumps the `FROM` line in `runner/Dockerfile`
  and the app's patch version. Merging it rebuilds `github-runner-image` and re-pins it; update
  the app on the Umbrel after that pin commit lands. Keep up: a runner older than the latest
  release updates itself at the start of every job, a download of about 150 MB each time.
- Why build on GitHub's image and not use a community one such as `myoung34/github-runner`:
  GitHub's is built with each runner release for amd64 and arm64, is what Actions Runner
  Controller runs, and starts from a JIT config the manager hands it, so no long-lived credential
  is ever inside a runner. This app adds two apt packages on top and changes nothing else (same
  `runner` user, workdir and entrypoint). `myoung34/github-runner` is well maintained,
  multi-arch and has more tools preinstalled, but it registers itself from a PAT or GitHub App key
  passed in its own environment (left there for jobs to read unless `UNSET_CONFIG_VARS` is set),
  runs jobs as root by default, and in its usual setup re-registers by restarting the same
  container, which keeps the previous job's files.
- Why polling and not GitHub's runner scale set API (`actions/scaleset`): that client is in public
  preview, is a Go library, and documents multi-label scale sets for GitHub Enterprise Server but
  not how `runs-on: [self-hosted, umbrel]` maps onto them on github.com. Revisit when it is GA; it
  would also drop the need for Actions: Read.

## Local development

```
node --test manager/lib.test.mjs manager/test/scheduler.test.mjs
docker compose -f docker-compose.local.yml up -d
open http://localhost:3500
```

`manager/test/scheduler.test.mjs` runs the real `server.mjs` against a fake GitHub API
(`manager/test/fake-github.mjs`) and a fake Docker daemon on a unix socket
(`manager/test/fake-docker.mjs`): no Docker, no token, nothing registered.

Without real credentials, run against the fake GitHub API in `manager/test/fake-github.mjs`. It
queues one `[self-hosted, umbrel]` job on `fake/private-repo` and hands out JIT configs that
point back at itself, so a runner container starts and fails to connect. Nothing is registered
on github.com.

```
GITHUB_API_URL=http://fake-github:8080 IDLE_TIMEOUT_MS=60000 \
  docker compose -f docker-compose.local.yml --profile fake up -d
# token: github_pat_FAKE_0000000000000000000000   repo: fake/private-repo
```

The manager restarts on edits to `manager/*.mjs` (`node --watch`).
