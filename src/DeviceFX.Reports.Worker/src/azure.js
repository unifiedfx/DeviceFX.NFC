// Azure Monitor access using an Entra ID app registration (client credentials).
// Read-only: the dashboard runs the fixed queries in queries.js against Log Analytics;
// the badge runs one configured query against the Application Insights API.

import { buildQueries } from "./queries.js";

export const LOG_ANALYTICS_SCOPE = "https://api.loganalytics.io/.default";
export const APP_INSIGHTS_SCOPE = "https://api.applicationinsights.io/.default";
const QUERY_TIMEOUT_MS = 30_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cachedTokens = new Map(); // scope -> { value, expiresAt }, shared by requests in this isolate

/** For tests. */
export function resetTokenCache() {
  cachedTokens.clear();
}

function requireSecret(env, name) {
  const value = env[name];
  if (!value) throw new Error(`Missing Worker secret ${name}`);
  return value;
}

export async function getAccessToken(env, fetchImpl = fetch, scope = LOG_ANALYTICS_SCOPE) {
  const cached = cachedTokens.get(scope);
  if (cached && cached.expiresAt > Date.now() + 5 * 60_000) return cached.value;

  const tenant = requireSecret(env, "AZURE_TENANT_ID");
  if (!GUID.test(tenant)) throw new Error("AZURE_TENANT_ID must be a GUID");
  const res = await fetchImpl(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: requireSecret(env, "AZURE_CLIENT_ID"),
      client_secret: requireSecret(env, "AZURE_CLIENT_SECRET"),
      scope,
    }),
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    // Entra error codes (e.g. AADSTS7000222 expired secret) are safe to log; never log the secret.
    throw new Error(`Entra token request failed (${res.status}): ${body.error ?? ""} ${body.error_codes ?? ""}`.trim());
  }
  cachedTokens.set(scope, { value: body.access_token, expiresAt: Date.now() + Number(body.expires_in ?? 3600) * 1000 });
  return body.access_token;
}

export async function runQuery(env, token, query, timespan, fetchImpl = fetch) {
  const workspace = requireSecret(env, "LOG_ANALYTICS_WORKSPACE_ID");
  if (!GUID.test(workspace)) throw new Error("LOG_ANALYTICS_WORKSPACE_ID must be a GUID");
  const res = await fetchImpl(`https://api.loganalytics.io/v1/workspaces/${workspace}/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, timespan }),
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) cachedTokens.delete(LOG_ANALYTICS_SCOPE);
    throw new Error(`Log Analytics query failed (${res.status}): ${body.error?.code ?? ""} ${body.error?.message ?? ""}`.trim());
  }
  // A 200 with an error object means partial results: fail rather than show wrong totals.
  if (body.error) throw new Error(`Log Analytics returned partial results: ${body.error.code ?? ""} ${body.error.message ?? ""}`.trim());

  const table = body.tables?.[0];
  if (!table) return [];
  const cols = table.columns.map(c => c.name);
  return table.rows.map(row => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

/**
 * Runs a query against the Application Insights API (classic schema: customEvents, requests, ...),
 * the same endpoint the old badge Function used with an API key. No timespan is sent, so the
 * API's default applies, as it did for the Function.
 */
export async function runAppInsightsQuery(env, query, fetchImpl = fetch) {
  const appId = requireSecret(env, "APP_INSIGHTS_APP_ID");
  if (!GUID.test(appId)) throw new Error("APP_INSIGHTS_APP_ID must be a GUID");
  const token = await getAccessToken(env, fetchImpl, APP_INSIGHTS_SCOPE);
  const res = await fetchImpl(`https://api.applicationinsights.io/v1/apps/${appId}/query?query=${encodeURIComponent(query)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) cachedTokens.delete(APP_INSIGHTS_SCOPE);
    throw new Error(`App Insights query failed (${res.status}): ${body.error?.code ?? ""} ${body.error?.message ?? ""}`.trim());
  }
  return body.tables?.[0]?.rows ?? [];
}

/** Runs the report queries for an inclusive date range and returns buildReportModel() input. */
export async function fetchRawDataset(env, range, now = new Date(), fetchImpl = fetch) {
  const queries = buildQueries(env.APP_INSIGHTS_NAME, env.EXCLUDED_ROLE_NAME);
  const timespan = `${range.from}T00:00:00Z/${range.toExclusive}T00:00:00Z`;
  const token = await getAccessToken(env, fetchImpl);
  const run = q => runQuery(env, token, q, timespan, fetchImpl);

  const [weekly, bounds, excluded, failures] = await Promise.all([
    run(queries.weekly),
    run(queries.bounds),
    run(queries.excluded),
    run(queries.failures),
  ]);

  return toRawDataset({ weekly, bounds, excluded, failures }, range, now);
}

/** Maps query rows (column name → value) to the shape buildReportModel() expects. */
export function toRawDataset({ weekly, bounds, excluded, failures }, range, now) {
  const b = bounds[0] ?? {};
  const e = excluded[0] ?? {};
  return {
    generated_at_utc: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    range: { from: range.from, to: range.to },
    weekly_rows: weekly.map(r => ({
      week_start: String(r.WeekStart).slice(0, 10),
      event_type: String(r.EventType ?? ""),
      result: String(r.Result ?? ""),
      count: Number(r.EventCount) || 0,
    })),
    bounds: {
      first_event_utc: Number(b.EventCount) ? b.MinTime ?? null : null,
      last_event_utc: Number(b.EventCount) ? b.MaxTime ?? null : null,
    },
    excluded: {
      request_count: Number(e.RequestCount) || 0,
      min_time: e.MinTime ?? null,
      max_time: e.MaxTime ?? null,
    },
    failure_reasons: failures.map(r => ({
      event_type: String(r.EventType ?? ""),
      message: String(r.Message ?? ""),
      count: Number(r.FailureCount) || 0,
    })),
  };
}
