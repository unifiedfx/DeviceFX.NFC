// App store download history for the dashboard's download overlay. Both sources are optional:
// a source without credentials reports status "not_configured" and the chart leaves it out.
//
// Apple:  App Store Connect API, Sales and Trends (SALES / SUMMARY), first-time downloads only.
//         Weekly reports for complete weeks, daily for the latest days, and monthly totals spread
//         evenly (flagged as estimated) once weekly reports have expired.
// Google: Play Console's Cloud Storage export (stats/installs/installs_<package>_<YYYYMM>_overview.csv),
//         "Daily User Installs". Play has no API for install counts.

import { addDays, formatDate, mondayOf, parseDate } from "./report.js";

const TIMEOUT_MS = 20_000;
const APPLE_DAILY_DAYS = 365;
const APPLE_CONCURRENCY = 8;
// Product Type Identifiers counted as first-time downloads: iPhone/iPod, universal, iPad, Mac.
// Re-downloads (3, 3F, 3T, F3) and updates (7, 7F, 7T, F7) are left out.
const APPLE_FIRST_DOWNLOAD = new Set(["1", "1F", "1T", "F1"]);
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/devstorage.read_only";

// ---------- JWT signing (WebCrypto) ----------

const ES256 = { key: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" } };
const RS256 = { key: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, sign: { name: "RSASSA-PKCS1-v1_5" } };

function b64url(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const b64urlJson = value => b64url(new TextEncoder().encode(JSON.stringify(value)));

/** PKCS#8 PEM to DER. Accepts real newlines or literal "\n" (single-line secrets). */
function pemToDer(pem) {
  const body = String(pem).replace(/\\n/g, "\n").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(body);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return der.buffer;
}

export async function signJwt(header, payload, pem, alg) {
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(pem), alg.key, false, ["sign"]);
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  // WebCrypto ECDSA signatures are raw r||s, which is the JWS format for ES256.
  const signature = await crypto.subtle.sign(alg.sign, key, new TextEncoder().encode(input));
  return `${input}.${b64url(signature)}`;
}

// ---------- helpers ----------

async function mapLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

/** Text from a response that may be gzip (Apple) and UTF-16 (Google) encoded. */
export async function readText(res) {
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder("utf-8").decode(bytes);
}

/** Rows of a delimited file as objects keyed by header. Handles quoted CSV fields. */
export function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === delimiter) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(v => v !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v !== "")) rows.push(row);
  const [header = [], ...data] = rows;
  return data.map(values => Object.fromEntries(header.map((h, i) => [h.trim(), (values[i] ?? "").trim()])));
}

function errorCode(text) {
  try {
    const e = JSON.parse(text)?.errors?.[0] ?? JSON.parse(text)?.error;
    return [e?.code ?? e?.status, e?.title ?? e?.message].filter(Boolean).join(" ").slice(0, 160);
  } catch {
    return "";
  }
}

// ---------- Apple ----------

export const appleConfigured = env =>
  Boolean(env.APPLE_ISSUER_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY && env.APPLE_VENDOR_NUMBER && env.APPLE_APP_ID);

async function appleToken(env, nowS) {
  return signJwt(
    { alg: "ES256", kid: env.APPLE_KEY_ID, typ: "JWT" },
    { iss: env.APPLE_ISSUER_ID, iat: nowS, exp: nowS + 15 * 60, aud: "appstoreconnect-v1" },
    env.APPLE_PRIVATE_KEY,
    ES256,
  );
}

/**
 * First-time downloads of APPLE_APP_ID in one Sales report.
 * 404: no sales in that period (0). 410: the report has expired (null = unknown).
 */
async function appleUnits(env, token, frequency, reportDate, fetchImpl) {
  const q = new URLSearchParams({
    "filter[frequency]": frequency,
    "filter[reportType]": "SALES",
    "filter[reportSubType]": "SUMMARY",
    "filter[vendorNumber]": String(env.APPLE_VENDOR_NUMBER),
    "filter[reportDate]": reportDate,
    "filter[version]": "1_0",
  });
  const res = await fetchImpl(`https://api.appstoreconnect.apple.com/v1/salesReports?${q}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/a-gzip" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return 0;
  if (res.status === 410) return null;
  if (!res.ok) throw new Error(`App Store Connect ${frequency} ${reportDate}: HTTP ${res.status} ${errorCode(await res.text().catch(() => ""))}`);
  const appId = String(env.APPLE_APP_ID);
  return parseDelimited(await readText(res), "\t")
    .filter(r => r["Apple Identifier"] === appId && APPLE_FIRST_DOWNLOAD.has(r["Product Type Identifier"]))
    .reduce((sum, r) => sum + (Number(r.Units) || 0), 0);
}

/**
 * Apple keeps daily reports for 365 days, weekly (Monday-Sunday) for 52 weeks and monthly for 12 months.
 * Complete weeks use the weekly report (one call per week, stored on the week's Monday). The current
 * week and the week just ended use daily reports, since weekly reports appear a day or two after Sunday.
 * Weeks past the weekly window use the month's total spread over its days (flagged as estimated).
 * Days whose reports have expired stay absent, and the chart leaves those weeks out.
 */
export async function fetchAppleDaily(env, range, now = new Date(), fetchImpl = fetch) {
  const today = parseDate(formatDate(now.getTime()));
  const from = parseDate(range.from);
  const last = Math.min(parseDate(range.to), addDays(today, -1)); // today's report is not published yet
  const weeklyFrom = addDays(today, -7 * 52);
  const dailyFrom = addDays(today, -APPLE_DAILY_DAYS);
  const token = await appleToken(env, Math.floor(now.getTime() / 1000));
  const daily = new Map();
  const estimated = new Set();
  const add = (day, units) => daily.set(day, (daily.get(day) ?? 0) + units);

  const weekly = [], days = [], monthDays = new Map(); // "YYYY-MM" -> [day, ...]
  for (let w = mondayOf(from); w <= last; w = addDays(w, 7)) {
    const sunday = addDays(w, 6);
    const weekDays = [];
    for (let d = Math.max(w, from); d <= Math.min(sunday, last); d = addDays(d, 1)) weekDays.push(d);
    if (sunday <= addDays(today, -3) && sunday >= weeklyFrom) weekly.push(w);
    else if (weekDays.every(d => d >= dailyFrom)) days.push(...weekDays);
    else for (const d of weekDays) {
      const month = formatDate(d).slice(0, 7);
      monthDays.set(month, [...(monthDays.get(month) ?? []), d]);
    }
  }

  await mapLimit(weekly, APPLE_CONCURRENCY, async w => {
    const units = await appleUnits(env, token, "WEEKLY", formatDate(addDays(w, 6)), fetchImpl);
    if (units !== null) add(formatDate(w), units);
  });
  await mapLimit(days, APPLE_CONCURRENCY, async d => {
    const units = await appleUnits(env, token, "DAILY", formatDate(d), fetchImpl);
    if (units !== null) add(formatDate(d), units);
  });
  await mapLimit([...monthDays], APPLE_CONCURRENCY, async ([month, monthList]) => {
    const units = await appleUnits(env, token, "MONTHLY", month, fetchImpl);
    if (units === null) return;
    const first = parseDate(`${month}-01`);
    const length = new Date(Date.UTC(new Date(first).getUTCFullYear(), new Date(first).getUTCMonth() + 1, 0)).getUTCDate();
    for (const d of monthList) {
      add(formatDate(d), units / length);
      estimated.add(formatDate(d));
    }
  });
  return { daily, estimated };
}

// ---------- Google Play ----------

export const googleConfigured = env => Boolean(env.GOOGLE_SERVICE_ACCOUNT_JSON && env.GOOGLE_PLAY_BUCKET && env.GOOGLE_PLAY_PACKAGE);

async function googleToken(env, nowS, fetchImpl) {
  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (!sa.client_email || !sa.private_key) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not a service account key");
  const assertion = await signJwt(
    { alg: "RS256", typ: "JWT", ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) },
    { iss: sa.client_email, scope: GOOGLE_SCOPE, aud: "https://oauth2.googleapis.com/token", iat: nowS, exp: nowS + 3600 },
    sa.private_key,
    RS256,
  );
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Google token request failed (${res.status}): ${body.error ?? ""}`.trim());
  return body.access_token;
}

/** YYYY-MM-DD from a Play report date ("2026-05-04" or "May 4, 2026"). */
function playDate(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const ms = Date.parse(`${value} UTC`);
  return Number.isNaN(ms) ? null : formatDate(ms);
}

export async function fetchGoogleDaily(env, range, now = new Date(), fetchImpl = fetch) {
  const bucket = String(env.GOOGLE_PLAY_BUCKET);
  const pkg = String(env.GOOGLE_PLAY_PACKAGE);
  if (!/^pubsite_prod_[a-z0-9_]+$/i.test(bucket)) throw new Error("GOOGLE_PLAY_BUCKET must be the pubsite_prod_... bucket ID");
  if (!/^[A-Za-z0-9_.]+$/.test(pkg)) throw new Error("GOOGLE_PLAY_PACKAGE is not a package name");
  const token = await googleToken(env, Math.floor(now.getTime() / 1000), fetchImpl);
  const auth = { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) };
  const base = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o`;

  const names = [];
  let pageToken = "";
  do {
    const q = new URLSearchParams({ prefix: `stats/installs/installs_${pkg}_`, fields: "items(name),nextPageToken" });
    if (pageToken) q.set("pageToken", pageToken);
    const res = await fetchImpl(`${base}?${q}`, auth);
    if (!res.ok) throw new Error(`Cloud Storage list failed: HTTP ${res.status} ${errorCode(await res.text().catch(() => ""))}`);
    const body = await res.json();
    names.push(...(body.items ?? []).map(i => i.name));
    pageToken = body.nextPageToken ?? "";
  } while (pageToken);

  const fromMonth = range.from.slice(0, 7).replace("-", "");
  const toMonth = range.to.slice(0, 7).replace("-", "");
  const files = names.filter(n => {
    const m = n.match(/_(\d{6})_overview\.csv$/);
    return m && m[1] >= fromMonth && m[1] <= toMonth;
  });

  const daily = new Map();
  await mapLimit(files, 4, async name => {
    const res = await fetchImpl(`${base}/${encodeURIComponent(name)}?alt=media`, auth);
    if (!res.ok) throw new Error(`Cloud Storage download failed for ${name}: HTTP ${res.status}`);
    for (const row of parseDelimited(await readText(res), ",")) {
      const day = playDate(row.Date ?? "");
      if (day && day >= range.from && day <= range.to) daily.set(day, Number(row["Daily User Installs"]) || 0);
    }
  });
  return { daily, estimated: new Set() };
}

// ---------- weekly model ----------

/** Weekly totals aligned to the report's Monday weeks. Sources that failed or are not configured are null. */
export function buildDownloadsModel(series, sources, range, now = new Date()) {
  const weeks = [];
  const last = mondayOf(parseDate(range.to));
  for (let w = mondayOf(parseDate(range.from)); w <= last; w = addDays(w, 7)) {
    const week = { week_start: formatDate(w) };
    for (const key of ["ios", "android"]) {
      const s = series[key];
      if (!s) { week[key] = null; continue; }
      let total = 0, known = false, estimated = false;
      for (let d = 0; d < 7; d++) {
        const day = formatDate(addDays(w, d));
        if (s.daily.has(day)) { known = true; total += s.daily.get(day); }
        if (s.estimated.has(day)) estimated = true;
      }
      week[key] = known ? Math.round(total) : null; // null: the store no longer has data for this week
      if (estimated) week[`${key}_estimated`] = true;
    }
    weeks.push(week);
  }
  for (const key of ["ios", "android"]) {
    if (sources[key]?.status === "ok") sources[key].total = weeks.reduce((sum, w) => sum + (w[key] ?? 0), 0);
  }
  return { generated_at_utc: now.toISOString().replace(/\.\d{3}Z$/, "Z"), range: { from: range.from, to: range.to }, sources, weeks };
}

export async function fetchDownloads(env, range, now = new Date(), fetchImpl = fetch) {
  const loaders = { ios: [appleConfigured, fetchAppleDaily], android: [googleConfigured, fetchGoogleDaily] };
  const sources = {};
  const series = {};
  await Promise.all(
    Object.entries(loaders).map(async ([key, [configured, load]]) => {
      if (!configured(env)) {
        sources[key] = { status: "not_configured" };
        return;
      }
      try {
        series[key] = await load(env, range, now, fetchImpl);
        sources[key] = { status: "ok" };
      } catch (err) {
        // Details go to Worker logs; the browser only learns that the source failed.
        console.error(`${key} downloads failed:`, err.message);
        sources[key] = { status: "error" };
      }
    }),
  );
  return buildDownloadsModel(series, sources, range, now);
}
