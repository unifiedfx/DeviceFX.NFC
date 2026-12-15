import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { handleBadge, resetBadgeCache } from "../src/badge.js";
import { resetTokenCache } from "../src/azure.js";

const QUERY = "print 1000 + toscalar(customEvents | count)";
const env = {
  AZURE_TENANT_ID: "11111111-1111-1111-1111-111111111111",
  AZURE_CLIENT_ID: "22222222-2222-2222-2222-222222222222",
  AZURE_CLIENT_SECRET: "test-secret",
  APP_INSIGHTS_APP_ID: "33333333-3333-3333-3333-333333333333",
  BADGE_KQL_QUERY: QUERY,
  CACHE_TTL_SECONDS: "600",
};

/** Fake Entra + App Insights. `answer` is the first cell, or an Error to fail the query. */
function fakeAzure(answer) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("https://login.microsoftonline.com/")) {
      return Response.json({ access_token: "tok", expires_in: 3600 });
    }
    if (answer instanceof Error) return Response.json({ error: { code: "Boom", message: answer.message } }, { status: 500 });
    return Response.json({ tables: [{ name: "PrimaryResult", columns: [{ name: "print_0" }], rows: [[answer]] }] });
  };
  return { fetchImpl, calls };
}

const body = async res => res.json();

beforeEach(() => {
  resetBadgeCache();
  resetTokenCache();
});

test("returns the configured query's count in the Function's exact format", async () => {
  const { fetchImpl, calls } = fakeAzure(5914);
  const res = await handleBadge(env, fetchImpl, 1_000);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"schemaVersion":1,"label":"Total NFC Scans","message":"5914","color":"blue","isError":false}');

  const tokenCall = calls[0];
  assert.match(tokenCall.url, /login\.microsoftonline\.com\/11111111-.*\/oauth2\/v2\.0\/token$/);
  assert.equal(new URLSearchParams(tokenCall.init.body).get("scope"), "https://api.applicationinsights.io/.default");

  const queryCall = calls[1];
  assert.equal(
    queryCall.url,
    `https://api.applicationinsights.io/v1/apps/33333333-3333-3333-3333-333333333333/query?query=${encodeURIComponent(QUERY)}`,
  );
  assert.equal(queryCall.init.headers.Authorization, "Bearer tok");
});

test("reuses the cached count within the TTL and refreshes after it", async () => {
  const first = fakeAzure(10);
  await handleBadge(env, first.fetchImpl, 0);
  const cached = fakeAzure(20);
  assert.equal((await body(await handleBadge(env, cached.fetchImpl, 599_000))).message, "10");
  assert.equal(cached.calls.length, 0);
  assert.equal((await body(await handleBadge(env, cached.fetchImpl, 601_000))).message, "20");
});

test("serves the last good count for up to a day when Azure fails, then shows error", async () => {
  await handleBadge(env, fakeAzure(42).fetchImpl, 0);
  const failing = fakeAzure(new Error("down"));
  assert.deepEqual(await body(await handleBadge(env, failing.fetchImpl, 700_000)), {
    schemaVersion: 1, label: "Total NFC Scans", message: "42", color: "blue", isError: false,
  });
  const late = await body(await handleBadge(env, failing.fetchImpl, 25 * 3600_000));
  assert.equal(late.message, "error");
  assert.equal(late.color, "red");
  assert.equal(late.isError, true);
});

test("missing configuration shows unconfigured, never a default query", async () => {
  const { fetchImpl, calls } = fakeAzure(1);
  const { BADGE_KQL_QUERY, ...noQuery } = env;
  const res = await body(await handleBadge(noQuery, fetchImpl, 0));
  assert.deepEqual([res.message, res.color, res.isError], ["unconfigured", "lightgrey", true]);
  assert.equal(calls.length, 0);
});

test("a non-integer result is an error", async () => {
  for (const bad of [12.5, "abc", null]) {
    resetBadgeCache();
    const res = await body(await handleBadge(env, fakeAzure(bad).fetchImpl, 0));
    assert.equal(res.message, "error", `value ${JSON.stringify(bad)}`);
  }
  resetBadgeCache();
  assert.equal((await body(await handleBadge(env, fakeAzure("7002").fetchImpl, 0))).message, "7002");
});

test("routes: / and /api/GetScanCount only, GET and HEAD only", async () => {
  const unconfigured = {};
  assert.equal((await worker.fetch(new Request("https://b.example.workers.dev/"), unconfigured)).status, 200);
  assert.equal((await worker.fetch(new Request("https://b.example.workers.dev/api/GetScanCount"), unconfigured)).status, 200);
  assert.equal((await worker.fetch(new Request("https://b.example.workers.dev/api/report"), unconfigured)).status, 404);
  assert.equal((await worker.fetch(new Request("https://b.example.workers.dev/", { method: "POST" }), unconfigured)).status, 405);
});
