// Jobs name folders the way Umbrel's Files app shows them. The compose file
// mounts each root into the container: /Apps and /Home read-only, /External
// and /Network read-write (with rslave, so a drive plugged in or a share
// added later appears), and /Lifeboat is the app's own data folder.
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const ROOTS = {
  '/Apps': '/umbrel/apps',
  '/Home': '/umbrel/home',
  '/External': '/umbrel/external',
  '/Network': '/umbrel/network',
  '/Lifeboat': '/data',
};
export const SOURCE_ROOTS = ['/Apps', '/Home', '/External'];
export const DESTINATION_ROOTS = ['/External', '/Network', '/Lifeboat'];

// "/External/backup/x" -> { root: "/External", rest: "backup/x" }, or null.
export function splitVirtual(virtual) {
  if (typeof virtual !== 'string' || !virtual.startsWith('/')) return null;
  const clean = path.posix.normalize(virtual).replace(/\/$/, '');
  if (clean !== virtual.replace(/\/$/, '') || virtual.split('/').includes('..')) return null;
  const root = Object.keys(ROOTS).find((r) => clean === r || clean.startsWith(`${r}/`));
  return root ? { root, rest: clean.slice(root.length + 1) } : null;
}

export function toSystem(virtual) {
  const parts = splitVirtual(virtual);
  if (!parts) throw new Error(`not an Umbrel path: ${virtual} (use /Apps/..., /Home/..., /External/..., /Network/... or /Lifeboat/...)`);
  return parts.rest ? `${ROOTS[parts.root]}/${parts.rest}` : ROOTS[parts.root];
}

// Mount points as the kernel lists them, with \040-style escapes decoded.
export function mountPoints(mountinfo = readFileSync('/proc/self/mountinfo', 'utf8')) {
  return new Set(mountinfo.split('\n').filter(Boolean).map((line) =>
    line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))));
}

// A path on an external drive or a network share is only written while it is
// mounted. Without this, an unplugged drive or an offline share would leave an
// empty folder behind and the backup would fill the Umbrel's own disk instead.
export function assertDriveMounted(virtual, mounts = mountPoints()) {
  const parts = splitVirtual(virtual);
  if (parts?.root === '/External') {
    const drive = parts.rest.split('/')[0];
    if (!drive) throw new Error('pick a folder on a drive: /External/<drive>/...');
    if (!mounts.has(`${ROOTS['/External']}/${drive}`)) throw new Error(`drive "${drive}" is not mounted (is it plugged in?)`);
  }
  if (parts?.root === '/Network') {
    const [device, share] = parts.rest.split('/');
    if (!device || !share) throw new Error('pick a folder on a share: /Network/<device>/<share>/...');
    if (!mounts.has(`${ROOTS['/Network']}/${device}/${share}`)) throw new Error(`share "${device}/${share}" is not connected (add it in Files > Network)`);
  }
}

export const inside = (child, parent) => child === parent || child.startsWith(`${parent}/`);
