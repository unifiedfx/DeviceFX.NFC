// Public "Total NFC Scans" badge (shields.io endpoint JSON), replacing the GetScanCount Azure Function.
//
// Runs the same configured query (BADGE_KQL_QUERY, copied from the Function's
// APP_INSIGHTS_KQL_QUERY, including its fixed baseline for expired telemetry) against the same
// Application Insights API, but signs in with Entra ID instead of the retired API key.
// Deliberately separate from the Access-protected dashboard Worker: this one is public and
// returns a single number.

import { runAppInsightsQuery } from "./azure.js";

const LABEL = "Total NFC Scans";
const STALE_FOR_MS = 24 * 60 * 60_000; // keep showing the last good count this long if Azure fails

let lastGood = null; // { message, fetchedAt }
let inFlight = null;

const REQUIRED = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "APP_INSIGHTS_APP_ID", "BADGE_KQL_QUERY"];

/** For tests. */
export function resetBadgeCache() {
  lastGood = null;
  inFlight = null;
}

function badge(message, color, isError = false) {
  // Same shape and key order as the Function; always HTTP 200 so the README badge renders.
  return new Response(JSON.stringify({ schemaVersion: 1, label: LABEL, message, color, isError }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": isError ? "no-store" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function fetchCount(env, fetchImpl) {
  const rows = await runAppInsightsQuery(env, env.BADGE_KQL_QUERY, fetchImpl);
  const value = rows?.[0]?.[0];
  const count = typeof value === "string" ? Number(value) : value;
  if (!Number.isSafeInteger(count)) {
    throw new Error(`Badge query must return a whole number in the first cell, got ${JSON.stringify(value)}`);
  }
  return String(count);
}

export async function handleBadge(env, fetchImpl = fetch, now = Date.now()) {
  const missing = REQUIRED.filter(name => !env[name]);
  if (missing.length) {
    console.warn("Badge not configured, missing:", missing.join(", "));
    return badge("unconfigured", "lightgrey", true);
  }

  const ttlMs = Math.max(60, Number(env.CACHE_TTL_SECONDS) || 600) * 1000;
  if (lastGood && now - lastGood.fetchedAt < ttlMs) return badge(lastGood.message, "blue");

  try {
    inFlight ??= fetchCount(env, fetchImpl).finally(() => (inFlight = null));
    const message = await inFlight;
    lastGood = { message, fetchedAt: now };
    return badge(message, "blue");
  } catch (err) {
    console.error("Badge query failed:", err.message);
    if (lastGood && now - lastGood.fetchedAt < STALE_FOR_MS) return badge(lastGood.message, "blue");
    return badge("error", "red", true);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    // "/" for the new badge URL; "/api/GetScanCount" mirrors the old Function path.
    if (pathname !== "/" && pathname !== "/api/GetScanCount") return new Response("Not found", { status: 404 });
    return handleBadge(env);
  },
};
