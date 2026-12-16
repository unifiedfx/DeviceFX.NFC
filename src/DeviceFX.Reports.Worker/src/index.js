// Entry point: Access check on every request, then /api/report, /api/downloads or the static dashboard.

import { AccessError, getAccessToken, verifyAccessJwt } from "./access.js";
import { fetchRawDataset } from "./azure.js";
import { addDays, buildReportModel, formatDate, parseDate } from "./report.js";
import { sampleDownloadSeries, sampleRawDataset } from "./sample.js";
import { appleConfigured, buildDownloadsModel, fetchDownloads, googleConfigured } from "./stores.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CACHE_VERSION = "v1";
const STORE_ERROR_TTL_SECONDS = 600; // downloads response with a failed store

const SECURITY_HEADERS = {
  // The page uses inline script and styles only; data comes from this origin.
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; " +
    "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const memoryCache = new Map(); // key -> { body, expiresAt }; per isolate
const inFlight = new Map(); // key -> Promise<string>; one Azure query per key at a time

const isLocal = url => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

function withHeaders(response, extra = {}) {
  const res = new Response(response.body, response);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) res.headers.set(k, v);
  return res;
}

function json(status, data, extra = {}) {
  return withHeaders(
    new Response(typeof data === "string" ? data : JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }),
    { "Cache-Control": "no-store", ...extra },
  );
}

async function authenticate(request, env, url) {
  if (env.ALLOW_UNAUTHENTICATED === "true" && isLocal(url)) return { email: "local-dev" };
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    // Fail closed: without Access configured, nothing is served.
    throw new HttpError(503, "Cloudflare Access is not configured for this Worker");
  }
  return verifyAccessJwt(getAccessToken(request), { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD });
}

function validDate(value) {
  return DATE.test(value) && formatDate(parseDate(value)) === value;
}

/** Inclusive date range from ?from=YYYY-MM-DD&to=YYYY-MM-DD, clamped to DATA_START..today. */
export function parseRange(params, env, now = new Date()) {
  const today = formatDate(now.getTime());
  const dataStart = env.DATA_START && validDate(env.DATA_START) ? env.DATA_START : "2024-06-01";
  let from = params.get("from") || dataStart;
  let to = params.get("to") || today;
  if (!validDate(from) || !validDate(to)) throw new HttpError(400, "from and to must be dates in YYYY-MM-DD format");
  if (from < dataStart) from = dataStart;
  if (to > today) to = today;
  if (from > to) throw new HttpError(400, "from must be on or before to");
  return { from, to, toExclusive: formatDate(addDays(parseDate(to), 1)) };
}

async function loadReport(env, range, useSample) {
  const now = new Date();
  const raw = useSample ? sampleRawDataset(range, now) : await fetchRawDataset(env, range, now);
  const model = buildReportModel(raw);
  if (!model) throw new HttpError(404, "No NFC scan events in this date range");
  return JSON.stringify(model);
}

async function loadDownloads(env, range, useSample) {
  const now = new Date();
  if (useSample) {
    const series = sampleDownloadSeries(range, now);
    return JSON.stringify(buildDownloadsModel(series, { ios: { status: "ok" }, android: { status: "ok" } }, range, now));
  }
  return JSON.stringify(await fetchDownloads(env, range, now));
}

/**
 * Memory, then optional KV, then the loader (one load per key at a time).
 * ttl is seconds, or a function of the loaded body that returns seconds.
 */
async function cachedJson(key, ttl, loader, env, ctx) {
  const headers = cache => ({ "Cache-Control": "private, max-age=60", "X-Report-Cache": cache });
  const hit = memoryCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return json(200, hit.body, headers("memory"));

  if (env.REPORT_CACHE) {
    const stored = await env.REPORT_CACHE.get(key);
    if (stored) {
      memoryCache.set(key, { body: stored, expiresAt: Date.now() + 60_000 });
      return json(200, stored, headers("kv"));
    }
  }

  let pending = inFlight.get(key);
  if (!pending) {
    pending = loader().finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  const body = await pending;
  const seconds = typeof ttl === "function" ? ttl(body) : ttl;
  memoryCache.set(key, { body, expiresAt: Date.now() + seconds * 1000 });
  if (env.REPORT_CACHE) ctx.waitUntil(env.REPORT_CACHE.put(key, body, { expirationTtl: seconds }));
  return json(200, body, headers("miss"));
}

function handleReport(request, env, ctx, url) {
  const range = parseRange(url.searchParams, env);
  const useSample = env.USE_SAMPLE_DATA === "true" && isLocal(url);
  const key = `report:${CACHE_VERSION}:${useSample ? "sample" : "live"}:${range.from}:${range.to}`;
  const ttl = Math.max(60, Number(env.CACHE_TTL_SECONDS) || 600);
  return cachedJson(key, ttl, () => loadReport(env, range, useSample), env, ctx);
}

function handleDownloads(request, env, ctx, url) {
  const range = parseRange(url.searchParams, env);
  // Locally, real store credentials win over sample data, so downloads can be tried before Azure is set up.
  const useSample = env.USE_SAMPLE_DATA === "true" && isLocal(url) && !appleConfigured(env) && !googleConfigured(env);
  const key = `downloads:${CACHE_VERSION}:${useSample ? "sample" : "live"}:${range.from}:${range.to}`;
  // Store reports change once a day; a long TTL keeps App Store Connect calls low.
  const ttl = Math.max(600, Number(env.STORE_CACHE_TTL_SECONDS) || 21_600);
  // A store that failed is retried soon, so a short outage does not hide its line for hours.
  const ttlFor = body => (Object.values(JSON.parse(body).sources ?? {}).some(s => s.status === "error") ? STORE_ERROR_TTL_SECONDS : ttl);
  return cachedJson(key, ttlFor, () => loadDownloads(env, range, useSample), env, ctx);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "Method not allowed");
      await authenticate(request, env, url);

      if (url.pathname === "/api/report") return await handleReport(request, env, ctx, url);
      if (url.pathname === "/api/downloads") return await handleDownloads(request, env, ctx, url);
      if (url.pathname.startsWith("/api/")) throw new HttpError(404, "Not found");

      const asset = await env.ASSETS.fetch(request);
      return withHeaders(asset, { "Cache-Control": "private, no-cache" });
    } catch (err) {
      if (err instanceof AccessError) {
        console.warn("Access check failed:", err.message);
        return json(403, { error: "Forbidden" });
      }
      if (err instanceof HttpError) {
        if (err.status >= 500) console.error(err.message);
        return json(err.status, { error: err.message });
      }
      // Azure or configuration failures: details go to Worker logs, not to the browser.
      console.error("Report request failed:", err);
      return json(502, { error: "Could not load telemetry data. Try again later." });
    }
  },
};
