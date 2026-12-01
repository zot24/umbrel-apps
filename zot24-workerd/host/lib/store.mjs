// The data folder:
//
//   token                     the deploy token (0600)
//   workers/<name>/           one deployed Worker: manifest.json and bundle/
//   secrets/<name>.json       its secrets (folder 0700, files 0600)
//   storage/<name>/do/        its Durable Objects (SQLite)
//   state/<name>.json         its last cron runs and errors
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkName, validName } from './manifest.mjs';

export class Store {
  constructor(root) {
    this.root = root;
    this.workers = path.join(root, 'workers');
    this.secrets = path.join(root, 'secrets');
    this.storage = path.join(root, 'storage');
    this.state = path.join(root, 'state');
    for (const dir of [this.workers, this.storage, this.state]) mkdirSync(dir, { recursive: true, mode: 0o755 });
    mkdirSync(this.secrets, { recursive: true, mode: 0o700 });
    chmodSync(this.secrets, 0o700);
  }

  get tokenFile() {
    return path.join(this.root, 'token');
  }

  workerDir(name) {
    return path.join(this.workers, checkName(name));
  }

  doDir(name) {
    return path.join(this.storage, checkName(name), 'do');
  }

  // Names of the deployed Workers. Staging folders start with a dot.
  list() {
    return readdirSync(this.workers).filter(validName).sort();
  }

  readManifest(name) {
    return JSON.parse(readFileSync(path.join(this.workerDir(name), 'manifest.json'), 'utf8'));
  }

  // Writes a new version next to the live one. Returns its folder.
  async stage(manifest, files) {
    const dir = path.join(this.workers, `.staging-${manifest.name}-${randomBytes(6).toString('hex')}`);
    for (const f of files) {
      const file = path.join(dir, 'bundle', f.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, f.bytes, { mode: 0o644 });
    }
    await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return dir;
  }

  // Puts a staged version live. Returns a function that undoes it.
  async promote(name, staged) {
    const live = this.workerDir(name);
    const old = path.join(this.workers, `.old-${name}-${randomBytes(6).toString('hex')}`);
    const hadOld = await rename(live, old).then(() => true, (e) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    });
    await rename(staged, live);
    await mkdir(this.doDir(name), { recursive: true });
    return {
      commit: () => (hadOld ? rm(old, { recursive: true, force: true }) : undefined),
      undo: async () => {
        await rm(live, { recursive: true, force: true });
        if (hadOld) await rename(old, live);
      },
    };
  }

  async discard(dir) {
    await rm(dir, { recursive: true, force: true });
  }

  // Removes the code, the secrets and the history. Durable Object storage
  // stays unless `purge`, so a mistaken delete can be redeployed.
  async remove(name, { purge = false } = {}) {
    await rm(this.workerDir(name), { recursive: true, force: true });
    await rm(path.join(this.secrets, `${checkName(name)}.json`), { force: true });
    await rm(path.join(this.state, `${name}.json`), { force: true });
    if (purge) await rm(path.join(this.storage, name), { recursive: true, force: true });
  }

  readSecrets(name) {
    try {
      return JSON.parse(readFileSync(path.join(this.secrets, `${checkName(name)}.json`), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
  }

  async writeSecrets(name, secrets) {
    await atomicWrite(path.join(this.secrets, `${checkName(name)}.json`), JSON.stringify(secrets), 0o600);
  }

  async readState(name) {
    try {
      return JSON.parse(await readFile(path.join(this.state, `${checkName(name)}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  async writeState(name, state) {
    await atomicWrite(path.join(this.state, `${checkName(name)}.json`), JSON.stringify(state), 0o644);
  }

  // Staging and old folders that a crash left behind. An old version whose
  // replacement never went live is put back.
  async sweep() {
    for (const entry of readdirSync(this.workers)) {
      const old = /^\.old-(.+)-[0-9a-f]{12}$/.exec(entry);
      if (old && validName(old[1]) && !readdirSync(this.workers).includes(old[1])) {
        await rename(path.join(this.workers, entry), this.workerDir(old[1]));
      } else if (entry.startsWith('.staging-') || old) {
        await rm(path.join(this.workers, entry), { recursive: true, force: true });
      }
    }
  }
}

async function atomicWrite(file, data, mode) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, data, { mode });
  await rename(tmp, file);
}
