// The deploy token: made on first start, kept in the data folder.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

export function loadOrCreateToken(file) {
  try {
    const token = readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return token;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const token = randomBytes(32).toString('base64url');
  // 'w' and not 'wx': a too-short token file is replaced.
  writeFileSync(file, `${token}\n`, { mode: 0o600, flag: 'w' });
  return token;
}

const digest = (s) => createHash('sha256').update(s).digest();

// 'ok', 'missing' or 'wrong' for an Authorization header.
export function checkBearer(header, token) {
  const m = /^Bearer[ ]+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return 'missing';
  // Equal-length digests, so the comparison takes the same time whatever was sent.
  return timingSafeEqual(digest(m[1]), digest(token)) ? 'ok' : 'wrong';
}
