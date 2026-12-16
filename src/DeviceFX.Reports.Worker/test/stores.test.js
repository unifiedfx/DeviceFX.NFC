import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { buildDownloadsModel, fetchAppleDaily, fetchDownloads, fetchGoogleDaily, parseDelimited, readText } from "../src/stores.js";

const toPem = (der, label) =>
  `-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...new Uint8Array(der))).match(/.{1,64}/g).join("\n")}\n-----END ${label}-----`;

async function keyPem(alg) {
  const pair = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  return { pem: toPem(await crypto.subtle.exportKey("pkcs8", pair.privateKey), "PRIVATE KEY"), publicKey: pair.publicKey };
}

const gzip = async text => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
const utf16 = text => {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff; out[1] = 0xfe;
  for (let i = 0; i < text.length; i++) { out[2 + i * 2] = text.charCodeAt(i) & 0xff; out[3 + i * 2] = text.charCodeAt(i) >> 8; }
  return out;
};

test("parseDelimited handles TSV, quoted CSV and CRLF", () => {
  assert.deepEqual(parseDelimited("A\tB\n1\t2\n", "\t"), [{ A: "1", B: "2" }]);
  assert.deepEqual(parseDelimited('Date,Name\r\n2026-01-05,"a, ""b"""\r\n', ","), [{ Date: "2026-01-05", Name: 'a, "b"' }]);
});

test("readText decodes gzip and UTF-16LE", async () => {
  assert.equal(await readText(new Response(await gzip("hello\tworld"))), "hello\tworld");
  assert.equal(await readText(new Response(utf16("Date,X\n"))), "Date,X\n");
});

test("buildDownloadsModel aligns days to Monday weeks and flags estimates", () => {
  const daily = new Map([["2026-01-05", 2], ["2026-01-11", 3], ["2026-01-12", 1.5], ["2026-01-13", 1.5]]);
  const model = buildDownloadsModel(
    { ios: { daily, estimated: new Set(["2026-01-12"]) } },
    { ios: { status: "ok" }, android: { status: "not_configured" } },
    { from: "2026-01-05", to: "2026-01-14" },
    new Date("2026-01-15T00:00:00Z"),
  );
  assert.deepEqual(model.weeks, [
    { week_start: "2026-01-05", ios: 5, android: null },
    { week_start: "2026-01-12", ios: 3, ios_estimated: true, android: null },
  ]);
  assert.equal(model.sources.ios.total, 8);
  assert.equal(model.sources.android.status, "not_configured");
});

test("Apple: signs an ES256 token, counts first-time downloads of the app, 404 is zero", async () => {
  const { pem, publicKey } = await keyPem({ name: "ECDSA", namedCurve: "P-256" });
  const env = { APPLE_ISSUER_ID: "issuer", APPLE_KEY_ID: "KEY123", APPLE_PRIVATE_KEY: pem.replace(/\n/g, "\\n"), APPLE_VENDOR_NUMBER: "8000", APPLE_APP_ID: "111" };
  const tsv = [
    "Provider\tSKU\tProduct Type Identifier\tUnits\tApple Identifier",
    "APPLE\tnfc\t1F\t4\t111", // counted
    "APPLE\tnfc\t3F\t9\t111", // re-download: ignored
    "APPLE\tnfc\t7F\t5\t111", // update: ignored
    "APPLE\tother\t1F\t7\t222", // another app: ignored
  ].join("\n");
  const seen = [];
  const fetchImpl = async url => {
    const u = new URL(url);
    seen.push(`${u.searchParams.get("filter[frequency]")} ${u.searchParams.get("filter[reportDate]")}`);
    if (u.searchParams.get("filter[reportDate]") === "2026-01-13") return new Response("{}", { status: 404 });
    return new Response(await gzip(tsv));
  };
  let token;
  const spy = async (url, init) => {
    token = init.headers.Authorization.slice(7);
    return fetchImpl(url, init);
  };
  const { daily } = await fetchAppleDaily(env, { from: "2026-01-12", to: "2026-01-20" }, new Date("2026-01-15T12:00:00Z"), spy);
  assert.deepEqual([...daily].sort(), [["2026-01-12", 4], ["2026-01-13", 0], ["2026-01-14", 4]]);
  assert.ok(seen.every(s => s.startsWith("DAILY")));

  const [h, p, sig] = token.split(".");
  const dec = s => JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/")));
  assert.deepEqual(dec(h), { alg: "ES256", kid: "KEY123", typ: "JWT" });
  assert.equal(dec(p).aud, "appstoreconnect-v1");
  const raw = Uint8Array.from(atob(sig.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, raw, new TextEncoder().encode(`${h}.${p}`)));
});

test("Apple: weekly reports for complete weeks, monthly estimates past 52 weeks, expired reports left out", async () => {
  const { pem } = await keyPem({ name: "ECDSA", namedCurve: "P-256" });
  const env = { APPLE_ISSUER_ID: "i", APPLE_KEY_ID: "k", APPLE_PRIVATE_KEY: pem, APPLE_VENDOR_NUMBER: "1", APPLE_APP_ID: "111" };
  const calls = [];
  const fetchImpl = async url => {
    const q = new URL(url).searchParams;
    const freq = q.get("filter[frequency]"), date = q.get("filter[reportDate]");
    calls.push(`${freq} ${date}`);
    if (freq === "MONTHLY" && date === "2024-12") return Response.json({ errors: [{ code: "GONE_ERROR" }] }, { status: 410 });
    const units = freq === "MONTHLY" ? new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 0)).getUTCDate() : freq === "WEEKLY" ? 5 : 1;
    return new Response(`Product Type Identifier\tUnits\tApple Identifier\n1F\t${units}\t111\n`);
  };
  // Today 2026-02-10 (Tuesday): weekly reports reach back to Sundays on/after 2025-02-11.
  const now = new Date("2026-02-10T12:00:00Z");
  const { daily, estimated } = await fetchAppleDaily(env, { from: "2024-12-30", to: "2026-02-15" }, now, fetchImpl);
  const model = buildDownloadsModel({ ios: { daily, estimated } }, { ios: { status: "ok" } }, { from: "2024-12-30", to: "2026-02-15" }, now);
  const week = start => model.weeks.find(w => w.week_start === start);

  assert.deepEqual(week("2024-12-30"), { week_start: "2024-12-30", ios: 5, ios_estimated: true, android: null }); // Dec 30-31 expired, Jan 1-5 from monthly (1/day)
  assert.deepEqual(week("2025-02-03"), { week_start: "2025-02-03", ios: 7, ios_estimated: true, android: null }); // monthly estimate
  assert.deepEqual(week("2025-02-10"), { week_start: "2025-02-10", ios: 5, android: null }); // weekly report (Sunday 02-16)
  assert.deepEqual(week("2026-02-02"), { week_start: "2026-02-02", ios: 7, android: null }); // ended Sunday: daily reports
  assert.deepEqual(week("2026-02-09"), { week_start: "2026-02-09", ios: 1, android: null }); // current week: Monday only
  assert.equal(calls.filter(c => c.startsWith("WEEKLY")).length, 51);
  assert.ok(calls.includes("WEEKLY 2025-02-16") && !calls.includes("WEEKLY 2026-02-08"));
  assert.ok(!calls.some(c => c.startsWith("DAILY 2025")));
});

test("Apple: a week whose reports have all expired is null, not zero", async () => {
  const { pem } = await keyPem({ name: "ECDSA", namedCurve: "P-256" });
  const env = { APPLE_ISSUER_ID: "i", APPLE_KEY_ID: "k", APPLE_PRIVATE_KEY: pem, APPLE_VENDOR_NUMBER: "1", APPLE_APP_ID: "111" };
  const fetchImpl = async () => Response.json({ errors: [{ code: "GONE_ERROR" }] }, { status: 410 });
  const range = { from: "2024-11-04", to: "2024-11-10" };
  const now = new Date("2026-02-10T12:00:00Z");
  const { daily, estimated } = await fetchAppleDaily(env, range, now, fetchImpl);
  const model = buildDownloadsModel({ ios: { daily, estimated } }, { ios: { status: "ok" } }, range, now);
  assert.equal(model.weeks[0].ios, null);
  assert.equal(model.sources.ios.total, 0);
});

test("Google: reads UTF-16 overview CSVs for the range from the bucket", async () => {
  const { pem } = await keyPem({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" });
  const env = {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "sa@x.iam.gserviceaccount.com", private_key: pem, private_key_id: "abc" }),
    GOOGLE_PLAY_BUCKET: "pubsite_prod_rev_123",
    GOOGLE_PLAY_PACKAGE: "com.devicefx.nfc",
  };
  const csv = "Date,Package Name,Daily Device Installs,Daily User Installs\n2026-01-04,com.devicefx.nfc,9,3\n2026-01-05,com.devicefx.nfc,9,4\n";
  const fetchImpl = async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(init.body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      return Response.json({ access_token: "tok" });
    }
    assert.equal(init.headers.Authorization, "Bearer tok");
    if (url.includes("?prefix=") || url.includes("&prefix=") || url.includes("o?")) {
      if (!url.includes("alt=media")) {
        return Response.json({ items: [
          { name: "stats/installs/installs_com.devicefx.nfc_202512_overview.csv" },
          { name: "stats/installs/installs_com.devicefx.nfc_202601_overview.csv" },
          { name: "stats/installs/installs_com.devicefx.nfc_202601_country.csv" },
        ] });
      }
    }
    assert.match(decodeURIComponent(url), /_202601_overview\.csv\?alt=media$/);
    return new Response(utf16(csv));
  };
  const { daily } = await fetchGoogleDaily(env, { from: "2026-01-05", to: "2026-01-20" }, new Date("2026-01-21T00:00:00Z"), fetchImpl);
  assert.deepEqual([...daily], [["2026-01-05", 4]]);
});

test("fetchDownloads reports each source's status without leaking errors", async () => {
  const env = { GOOGLE_SERVICE_ACCOUNT_JSON: "{}", GOOGLE_PLAY_BUCKET: "pubsite_prod_rev_1", GOOGLE_PLAY_PACKAGE: "com.x" };
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    const model = await fetchDownloads(env, { from: "2026-01-05", to: "2026-01-11" }, new Date("2026-01-12T00:00:00Z"), async () => assert.fail("no fetch"));
    assert.deepEqual(model.sources, { ios: { status: "not_configured" }, android: { status: "error" } });
    assert.deepEqual(model.weeks, [{ week_start: "2026-01-05", ios: null, android: null }]);
  } finally {
    console.error = original;
  }
  assert.ok(errors.some(e => e.includes("android downloads failed")));
});

test("/api/downloads serves sample data on localhost and stays behind Access elsewhere", async () => {
  const ctx = { waitUntil() {} };
  const env = { ALLOW_UNAUTHENTICATED: "true", USE_SAMPLE_DATA: "true", DATA_START: "2024-06-01" };
  const remote = await worker.fetch(new Request("https://reports.example.workers.dev/api/downloads"), env, ctx);
  assert.equal(remote.status, 503);
  const res = await worker.fetch(new Request("http://localhost:8787/api/downloads?from=2026-01-05&to=2026-02-01"), env, ctx);
  assert.equal(res.status, 200);
  const model = await res.json();
  assert.equal(model.weeks.length, 4);
  assert.equal(model.sources.ios.status, "ok");
  assert.ok(model.weeks.every(w => Number.isInteger(w.ios) && Number.isInteger(w.android)));
});

test("/api/downloads caches a failed store for 10 minutes and a healthy response for the full TTL", async () => {
  const puts = [];
  const kv = { get: async () => null, put: async (key, value, options) => puts.push(options.expirationTtl) };
  const ctx = { waitUntil() {} };
  const base = { ALLOW_UNAUTHENTICATED: "true", DATA_START: "2024-06-01", STORE_CACHE_TTL_SECONDS: "21600", REPORT_CACHE: kv };
  // An invalid bucket makes the Google source fail before any network call.
  const failing = { ...base, GOOGLE_SERVICE_ACCOUNT_JSON: "{}", GOOGLE_PLAY_BUCKET: "not-a-play-bucket", GOOGLE_PLAY_PACKAGE: "com.example.app" };
  const originalError = console.error;
  console.error = () => {};
  try {
    const res = await worker.fetch(new Request("http://localhost:8787/api/downloads?from=2025-03-03&to=2025-03-30"), failing, ctx);
    assert.equal((await res.json()).sources.android.status, "error");
  } finally {
    console.error = originalError;
  }
  const healthy = await worker.fetch(new Request("http://localhost:8787/api/downloads?from=2025-04-07&to=2025-05-04"), base, ctx);
  assert.equal((await healthy.json()).sources.android.status, "not_configured");
  assert.deepEqual(puts, [600, 21600]);
});
