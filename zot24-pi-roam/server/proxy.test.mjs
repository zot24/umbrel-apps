import assert from "node:assert/strict";
import test from "node:test";
import { buildForwardHeaders, extractOwnerPath, isSameOrigin, redactOwnerLinks, verifyPassword } from "./proxy.mjs";

test("extractOwnerPath extracts the one-time owner link path and fragment", () => {
  const sample = "Pi default listens on 18799. Open http://127.0.0.1:18799/_pi-roam/sign-in/owner/#abcDEF_123-xyz";
  assert.equal(extractOwnerPath(sample), "/_pi-roam/sign-in/owner/#abcDEF_123-xyz");
  assert.equal(extractOwnerPath("no link here"), null);
});

test("redactOwnerLinks masks owner tokens before logging", () => {
  const sample = "Open http://127.0.0.1:18799/_pi-roam/sign-in/owner/#secretToken123";
  assert.equal(redactOwnerLinks(sample), "Open http://127.0.0.1:18799/_pi-roam/sign-in/owner/#[redacted]");
});

test("verifyPassword uses exact match and rejects empty expected secret", () => {
  assert.equal(verifyPassword("secret123", "secret123"), true);
  assert.equal(verifyPassword("secret124", "secret123"), false);
  assert.equal(verifyPassword("short", "secret123"), false);
  assert.equal(verifyPassword("", ""), false);
});

test("isSameOrigin allows missing origin and matching host, rejects cross-origin", () => {
  assert.equal(isSameOrigin(undefined, "100.99.61.75:8799"), true);
  assert.equal(isSameOrigin("http://100.99.61.75:8799", "100.99.61.75:8799"), true);
  assert.equal(isSameOrigin("https://us-pc.taildde8b.ts.net", "us-pc.taildde8b.ts.net"), true);
  assert.equal(isSameOrigin("https://evil.example", "100.99.61.75:8799"), false);
  assert.equal(isSameOrigin("not-a-url", "100.99.61.75:8799"), false);
});

test("buildForwardHeaders strips forwarded headers and rewrites Host/Origin for local admission", () => {
  const out = buildForwardHeaders({
    host: "100.99.61.75:8799",
    origin: "http://100.99.61.75:8799",
    "x-forwarded-for": "100.83.159.122",
    "x-forwarded-host": "100.99.61.75:8799",
    "x-forwarded-proto": "http",
    forwarded: "for=100.83.159.122",
    accept: "text/html",
  });
  assert.equal(out.host, "127.0.0.1:18799");
  assert.equal(out.origin, "http://127.0.0.1:18799");
  assert.equal(out.accept, "text/html");
  assert.equal("x-forwarded-for" in out, false);
  assert.equal("x-forwarded-host" in out, false);
  assert.equal("x-forwarded-proto" in out, false);
  assert.equal("forwarded" in out, false);
});
