import test from "node:test";
import assert from "node:assert/strict";
import worker, { parseRange } from "../src/index.js";

const ctx = { waitUntil() {} };
const assets = { fetch: async () => new Response("<!DOCTYPE html><title>t</title>", { headers: { "Content-Type": "text/html" } }) };
const baseEnv = { ASSETS: assets, APP_INSIGHTS_NAME: "ai-app", EXCLUDED_ROLE_NAME: "Role.X", DATA_START: "2024-06-01" };

test("parseRange defaults to DATA_START..today and validates input", () => {
  const now = new Date("2026-01-21T10:00:00Z");
  const p = q => parseRange(new URLSearchParams(q), { DATA_START: "2024-06-01" }, now);
  assert.deepEqual(p(""), { from: "2024-06-01", to: "2026-01-21", toExclusive: "2026-01-22" });
  assert.deepEqual(p("from=2020-01-01&to=2030-01-01"), { from: "2024-06-01", to: "2026-01-21", toExclusive: "2026-01-22" });
  assert.deepEqual(p("from=2025-12-31&to=2025-12-31"), { from: "2025-12-31", to: "2025-12-31", toExclusive: "2026-01-01" });
  assert.throws(() => p("from=2025-02-30"), /YYYY-MM-DD/);
  assert.throws(() => p("from=yesterday"), /YYYY-MM-DD/);
  assert.throws(() => p("from=2025-06-01&to=2025-05-01"), /on or before/);
});

test("fails closed when Access is not configured", async () => {
  for (const path of ["/", "/api/report"]) {
    const res = await worker.fetch(new Request(`https://reports.example.workers.dev${path}`), baseEnv, ctx);
    assert.equal(res.status, 503);
  }
});

test("ALLOW_UNAUTHENTICATED and USE_SAMPLE_DATA only work on localhost", async () => {
  const env = { ...baseEnv, ALLOW_UNAUTHENTICATED: "true", USE_SAMPLE_DATA: "true" };
  const remote = await worker.fetch(new Request("https://reports.example.workers.dev/api/report"), env, ctx);
  assert.equal(remote.status, 503);

  const local = await worker.fetch(new Request("http://localhost:8787/api/report"), env, ctx);
  assert.equal(local.status, 200);
  const model = await local.json();
  assert.ok(model.summary.total_scans > 0);
  assert.ok(model.weeks.length > 0);
  assert.equal("source" in model, false);
  assert.match(local.headers.get("Content-Security-Policy"), /default-src 'none'/);
});

test("rejects requests without a valid Access token", async () => {
  const env = { ...baseEnv, ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com", ACCESS_AUD: "aud" };
  const res = await worker.fetch(new Request("https://reports.example.workers.dev/"), env, ctx);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Forbidden" });
});

test("only GET and HEAD are allowed; unknown API paths are 404", async () => {
  const env = { ...baseEnv, ALLOW_UNAUTHENTICATED: "true" };
  assert.equal((await worker.fetch(new Request("http://localhost/api/report", { method: "POST" }), env, ctx)).status, 405);
  assert.equal((await worker.fetch(new Request("http://localhost/api/other"), env, ctx)).status, 404);
  const page = await worker.fetch(new Request("http://localhost/"), env, ctx);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");
});
