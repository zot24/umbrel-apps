import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Elyx canvas plugin (SW-134). Installed into the persistent /data plugin store
// once, after the server is up. If Pi Roam exits unexpectedly while Elyx is
// installed, the next start turns Elyx off in pi.json so the app still comes up.
const ELYX_SOURCE = "npm:@elyx-design/pi-roam-plugin";
const ELYX_NAME = "elyx";
const HOOK_DIR = join(process.env.HOME || "/data", ".pi-roam-hooks");
const ELYX_DONE = join(HOOK_DIR, "elyx-installed");
const ELYX_RUNNING = join(HOOK_DIR, "elyx-running");
const ELYX_DISABLED = join(HOOK_DIR, "elyx-disabled");
const PI_CONFIG = join(process.env.XDG_CONFIG_HOME || "/data/.config", "pi", "server", "default", "pi.json");

export function withPluginOff(configText, name) {
  const config = configText.trim() === "" ? {} : JSON.parse(configText);
  const plugins = config.plugins ?? {};
  const off = Array.isArray(plugins.off) ? plugins.off : [];
  if (!off.includes(name)) off.push(name);
  return JSON.stringify({ ...config, plugins: { ...plugins, off } }, null, 2) + "\n";
}

export function elyxListed(sourcesOutput) {
  return typeof sourcesOutput === "string" && sourcesOutput.includes("@elyx-design/pi-roam-plugin");
}

function runPi(args, timeout) {
  return new Promise((resolve) => {
    execFile("pi-roam", args, { timeout, env: process.env }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || "") + String(stderr || "") });
    });
  });
}

function disableElyx(reason) {
  mkdirSync(HOOK_DIR, { recursive: true });
  writeFileSync(ELYX_DISABLED, reason + "\n");
  try {
    mkdirSync(join(PI_CONFIG, ".."), { recursive: true });
    const text = existsSync(PI_CONFIG) ? readFileSync(PI_CONFIG, "utf8") : "";
    writeFileSync(PI_CONFIG, withPluginOff(text, ELYX_NAME));
    console.log("elyx: turned off in pi.json (" + reason + ")");
  } catch (err) {
    console.error("elyx: could not edit pi.json:", err instanceof Error ? err.message : String(err));
  }
}

async function ensureElyx() {
  if (existsSync(ELYX_DISABLED)) {
    console.log("elyx: disabled earlier; not installing");
    return;
  }
  for (let i = 0; i < 60 && !(await checkUpstream()); i++) await new Promise((r) => setTimeout(r, 1000));
  const sources = await runPi(["plugin", "sources"], 30_000);
  if (elyxListed(sources.out)) {
    mkdirSync(HOOK_DIR, { recursive: true });
    writeFileSync(ELYX_DONE, "present\n");
    writeFileSync(ELYX_RUNNING, "present\n");
    const list = await runPi(["plugin", "list"], 30_000);
    console.log("elyx: " + (list.out.split("\n").find((l) => /\belyx\b/.test(l)) || "listed").trim().replace(/\s+/g, " "));
    return;
  }
  if (existsSync(ELYX_DONE)) {
    console.log("elyx: removed by the owner; not reinstalling");
    return;
  }
  const install = await runPi(["plugin", "install", ELYX_SOURCE, "--yes"], 180_000);
  console.log("elyx: install " + (install.ok ? "ok" : "failed") + ": " + install.out.trim().replace(/\s+/g, " ").slice(0, 400));
  if (!install.ok) return;
  mkdirSync(HOOK_DIR, { recursive: true });
  writeFileSync(ELYX_DONE, "installed\n");
  writeFileSync(ELYX_RUNNING, "installed\n");
  const list = await runPi(["plugin", "list"], 30_000);
  console.log("elyx: " + (list.out.split("\n").find((l) => /\belyx\b/.test(l)) || "not listed").trim().replace(/\s+/g, " "));
}


const LISTEN_PORT = Number(process.env.PORT || 8799);
const INTERNAL_PORT = Number(process.env.PI_ROAM_INTERNAL_PORT || 18799);
const INTERNAL_HOST = "127.0.0.1";
const APP_PASSWORD = process.env.APP_PASSWORD || "";

export function verifyPassword(provided, expected = APP_PASSWORD) {
  if (!expected || typeof provided !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractOwnerPath(output) {
  if (typeof output !== "string") return null;
  const match = output.match(/(\/_pi-roam\/sign-in\/owner\/#[A-Za-z0-9_.-]+)/);
  return match ? match[1] : null;
}

export function redactOwnerLinks(text) {
  if (typeof text !== "string") return "";
  return text.replace(/(\/_pi-roam\/sign-in\/owner\/#)[A-Za-z0-9_.-]+/g, "$1[redacted]");
}

export function isSameOrigin(originHeader, hostHeader) {
  if (!originHeader) return true;
  if (!hostHeader) return false;
  try {
    return new URL(originHeader).host.toLowerCase() === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}

export function buildForwardHeaders(rawHeaders, internalHost = INTERNAL_HOST, internalPort = INTERNAL_PORT) {
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    // Chord refuses loopback requests carrying forwarded headers unless verified
    // by a registered relay; strip proxy forwarding headers after our own
    // same-origin check so Umbrel's app_proxy traffic is admitted locally.
    if (lower === "forwarded" || lower.startsWith("x-forwarded-")) continue;
    headers[k] = v;
  }
  headers.host = `${internalHost}:${internalPort}`;
  if (headers.origin) {
    headers.origin = `http://${internalHost}:${internalPort}`;
  }
  return headers;
}

function mintOwnerPath() {
  return new Promise((resolve, reject) => {
    execFile("pi-roam", [], { timeout: 15_000, env: process.env }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`pi-roam owner-link failed: ${err.message}${stderr ? " — " + stderr.trim() : ""}`));
        return;
      }
      const path = extractOwnerPath(stdout);
      if (!path) {
        reject(new Error("pi-roam did not return an owner sign-in link"));
        return;
      }
      resolve(path);
    });
  });
}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function loginPageHtml(errorMsg = "") {
  const errBlock = errorMsg
    ? `<p class="err">${errorMsg.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]))}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pi Roam · Owner Sign-in</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#f8fafc;font:16px/1.5 system-ui,-apple-system,sans-serif}
  main{width:min(92vw,380px);background:#1e293b;border:1px solid #334155;border-radius:14px;padding:28px;box-shadow:0 20px 40px rgba(0,0,0,.35)}
  h1{margin:0 0 8px;font-size:20px}
  p{margin:0 0 18px;color:#94a3b8;font-size:14px}
  label{display:block;font-size:13px;margin-bottom:6px;color:#cbd5e1}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:15px}
  button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:8px;background:#38bdf8;color:#0f172a;font-weight:600;font-size:15px;cursor:pointer}
  button:hover{background:#7dd3fc}
  .err{color:#fca5a5;background:#450a0a;border:1px solid #7f1d1d;border-radius:8px;padding:8px 10px;margin-bottom:14px;font-size:13px}
</style>
</head>
<body>
<main>
  <h1>Pi Roam Owner Sign-in</h1>
  <p>Enter the Pi Roam app password from your Umbrel dashboard to mint a one-time owner sign-in link for this browser.</p>
  ${errBlock}
  <form method="POST" action="/_umbrel/login">
    <label for="password">App Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button type="submit">Sign in as Owner</button>
  </form>
</main>
</body>
</html>`;
}

function checkUpstream() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: INTERNAL_HOST, port: INTERNAL_PORT, path: "/", timeout: 3000 },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 400);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

export function startProxy() {
  // A previous run that ended uncleanly while Elyx was loaded: switch Elyx off before starting.
  if (existsSync(ELYX_RUNNING) && !existsSync(ELYX_DISABLED)) {
    disableElyx("Pi Roam stopped unexpectedly on the previous run");
  }
  rmSync(ELYX_RUNNING, { force: true });

  const piProc = spawn("pi-roam", ["server", "--port", String(INTERNAL_PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  piProc.stdout.on("data", (chunk) => {
    process.stdout.write(redactOwnerLinks(chunk.toString("utf8")));
  });
  piProc.stderr.on("data", (chunk) => {
    process.stderr.write(redactOwnerLinks(chunk.toString("utf8")));
  });

  let shuttingDown = false;
  piProc.on("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(`pi-roam server exited unexpectedly (code=${code}, signal=${signal})`);
      if (existsSync(ELYX_RUNNING) && !existsSync(ELYX_DISABLED)) {
        disableElyx("Pi Roam exited unexpectedly while Elyx was installed");
      }
      process.exit(code || 1);
    }
  });

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (urlPath === "/_umbrel/healthz") {
      const ok = await checkUpstream();
      res.writeHead(ok ? 200 : 503, { "content-type": "text/plain; charset=utf-8" });
      res.end(ok ? "ok\n" : "starting\n");
      return;
    }

    if (urlPath === "/_umbrel/login") {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(loginPageHtml());
        return;
      }
      if (req.method === "POST") {
        if (!isSameOrigin(req.headers.origin, req.headers.host)) {
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
          res.end("Cross-origin login forbidden\n");
          return;
        }
        try {
          const raw = await readBody(req);
          const ct = (req.headers["content-type"] || "").toLowerCase();
          let password = "";
          if (ct.includes("application/json")) {
            password = JSON.parse(raw)?.password || "";
          } else {
            password = new URLSearchParams(raw).get("password") || "";
          }
          if (!verifyPassword(password)) {
            if ((req.headers.accept || "").includes("application/json")) {
              res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
              res.end(JSON.stringify({ error: "Invalid password" }));
            } else {
              res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
              res.end(loginPageHtml("Incorrect app password."));
            }
            return;
          }
          const ownerPath = await mintOwnerPath();
          if ((req.headers.accept || "").includes("application/json")) {
            res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify({ path: ownerPath }));
          } else {
            res.writeHead(303, { Location: ownerPath, "cache-control": "no-store" });
            res.end();
          }
        } catch (err) {
          console.error("owner-link error:", err instanceof Error ? err.message : String(err));
          res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(loginPageHtml("Pi Roam server is still starting. Please try again in a few seconds."));
        }
        return;
      }
      res.writeHead(405, { Allow: "GET, POST" });
      res.end();
      return;
    }

    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Cross-origin request forbidden\n");
      return;
    }

    const upstreamReq = http.request(
      {
        host: INTERNAL_HOST,
        port: INTERNAL_PORT,
        method: req.method,
        path: req.url,
        headers: buildForwardHeaders(req.headers),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end("Pi Roam upstream unavailable\n");
    });

    req.pipe(upstreamReq);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const upstreamSocket = net.connect(INTERNAL_PORT, INTERNAL_HOST, () => {
      const headers = buildForwardHeaders(req.headers);
      const rawLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(headers)) {
        if (Array.isArray(v)) {
          for (const item of v) rawLines.push(`${k}: ${item}`);
        } else if (v !== undefined) {
          rawLines.push(`${k}: ${v}`);
        }
      }
      upstreamSocket.write(rawLines.join("\r\n") + "\r\n\r\n");
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstreamSocket.destroy());
  });

  server.listen(LISTEN_PORT, "0.0.0.0", () => {
    console.log(`pi-roam proxy listening on 0.0.0.0:${LISTEN_PORT} -> ${INTERNAL_HOST}:${INTERNAL_PORT}`);
  });

  ensureElyx().catch((err) => console.error("elyx: hook error:", err instanceof Error ? err.message : String(err)));

  function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    rmSync(ELYX_RUNNING, { force: true });
    server.close();
    if (!piProc.killed) piProc.kill(sig);
    setTimeout(() => process.exit(0), 5000).unref();
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startProxy();
}
