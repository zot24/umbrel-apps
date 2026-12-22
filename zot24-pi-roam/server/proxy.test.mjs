import assert from "node:assert/strict";
import test from "node:test";
import { extractOwnerPath, isSameOrigin, verifyPassword } from "./proxy.mjs";

test("extractOwnerPath extracts the one-time owner link path and fragment", () => {
  const sample = "Pi default listens on 18799. Open http://127.0.0.1:18799/_pi-roam/sign-in/owner/#abcDEF_123-xyz";
  assert.equal(extractOwnerPath(sample), "/_pi-roam/sign-in/owner/#abcDEF_123-xyz");
  assert.equal(extractOwnerPath("no link here"), null);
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
