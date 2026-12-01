// Which Worker a request on the Worker port goes to.
import { NAME_RE } from './manifest.mjs';

// The Host header without its port, lowercased: "API.example.com:8791" -> "api.example.com".
export function hostOf(header) {
  const h = String(header ?? '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.replace(/:\d*$/, '').replace(/\.$/, '');
}

// Maps each hostname to its Worker's name.
export function hostIndex(workers) {
  const index = new Map();
  for (const w of workers) for (const h of w.hostnames ?? []) index.set(h, w.name);
  return index;
}

// The Worker and the path it sees, or null. A Worker's hostname wins, with
// the path unchanged, as on Cloudflare. Otherwise /w/<name>/<rest> reaches
// <name> with the path /<rest>, for use without DNS.
export function route(host, url, index, exists) {
  const byHost = index.get(hostOf(host));
  if (byHost) return { name: byHost, path: url };
  const m = /^\/w\/([^/?#]*)(\/[^?#]*)?(\?[^#]*)?$/.exec(url);
  if (!m || !NAME_RE.test(m[1]) || !exists(m[1])) return null;
  return { name: m[1], path: (m[2] || '/') + (m[3] || '') };
}
