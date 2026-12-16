# DeviceFX NFC Reports Workers

Two Cloudflare Workers built from this folder:

| Worker | Config | Access | Purpose |
|---|---|---|---|
| `devicefx-nfc-reports` | `wrangler.jsonc` | Cloudflare Access (one-time PIN) | Live NFC scan telemetry dashboard for named users. Tracking issue: unifiedfx/DeviceFX.NFC#21. |
| `devicefx-nfc-badge` | `wrangler.badge.jsonc` | Public | "Total NFC Scans" README badge; replaces the `GetScanCount` Azure Function. See [README badge](#readme-badge-worker). |

```
Browser ──► Cloudflare Access (one-time PIN, email allow-list)
              │
              ▼
        Worker on <name>.<subdomain>.workers.dev
         ├─ verifies the Access JWT on every request (fails closed)
         ├─ /            static dashboard (public/index.html, no embedded data)
         └─ /api/report  Entra ID token ─► Log Analytics query API (fixed KQL)
                         ─► report JSON, cached (CACHE_TTL_SECONDS)
```

> **This repository is public.** Never commit `.dev.vars`, credentials, recipient email
> addresses or report output. Environment identifiers go in Worker secrets.

## Files

| Path | Purpose |
|---|---|
| `public/index.html` | Dashboard page. Loads `/api/report` and escapes all telemetry text. |
| `src/index.js` | Router, Access check, `/api/report`, caching, security headers |
| `src/access.js` | Cloudflare Access JWT verification (RS256, `aud`, `iss`, `exp`) |
| `src/azure.js` | Entra ID client-credentials token and Log Analytics queries |
| `src/queries.js` | The only KQL the Worker runs (ported from `scripts/generate_nfc_scan_report.py`) |
| `src/report.js` | Builds the report model; same output as the Python script's `build_report_model()` |
| `src/stores.js` | App Store Connect and Google Play download counts for the chart overlay |
| `src/sample.js` | Made-up data for local development |
| `src/badge.js` | Badge Worker: runs `BADGE_KQL_QUERY` against the Application Insights API |

## API

`GET /api/report?from=YYYY-MM-DD&to=YYYY-MM-DD`

Both parameters are optional and inclusive. They default to `DATA_START` and today (UTC) and
are clamped to that window. Possible responses:

- `200`: the report model
- `400`: invalid dates
- `403`: no valid Access token
- `404`: no events in the range
- `502`: Azure query failed (details in the Worker logs)
- `503`: Access not configured

The response contains no subscription, workspace or resource IDs and no KQL.

`GET /api/downloads?from=YYYY-MM-DD&to=YYYY-MM-DD`

Weekly first-time app downloads (Monday weeks) for the chart's **App Downloads** overlay. Each store
has its own `status`: `ok`, `not_configured` or `error` (details only in the Worker logs). A week is
`null` when the store no longer has its report, and `*_estimated` marks weeks spread from a monthly
total. Responses are cached for `STORE_CACHE_TTL_SECONDS` (6 hours), or 10 minutes if a store failed.

## One-time setup

### 1. Azure: read-only identity for the Worker
1. Entra ID → App registrations → **New registration** (single tenant), e.g. `devicefx-nfc-reports-worker`.
2. Certificates & secrets → **New client secret**. Note the expiry and set a renewal reminder;
   the dashboard returns 502 once it expires.
3. On the Log Analytics workspace behind the App Insights resource: Access control (IAM) →
   **Log Analytics Reader** → the app registration. No other roles are needed.

### 2. Cloudflare: deploy and protect
1. Install dependencies: `npm install` (Node.js 20+).
2. Set the secrets (each command prompts for the value):
   ```bash
   npx wrangler secret put AZURE_TENANT_ID
   npx wrangler secret put AZURE_CLIENT_ID
   npx wrangler secret put AZURE_CLIENT_SECRET
   npx wrangler secret put LOG_ANALYTICS_WORKSPACE_ID
   ```
3. Deploy: `npx wrangler deploy`. Until `ACCESS_AUD` is set, every request returns 503 (fail closed).
4. Workers & Pages → the Worker → Settings → Domains & Routes → `workers.dev` →
   **Enable Cloudflare Access**. Copy the **AUD tag** it shows, then run:
   ```bash
   npx wrangler secret put ACCESS_AUD
   ```
5. Zero Trust → Integrations → **Identity providers** → add **One-time PIN**.
6. Zero Trust → Access controls → Applications → the Worker's application:
   - Login methods: **One-time PIN** only; turn on **Instant Auth**.
   - Policy: **Allow**, Include → **Emails**, listing each user by address.
   - Session duration as required (default 24h).
7. Keep **Preview URLs** off (`"preview_urls": false` in `wrangler.jsonc`).
8. Zero Trust → Settings → Admin controls → set an inactivity time so unused seats are released.

### Custom hostname (`reports.nfc.devicefx.com`)
The `devicefx.com` DNS zones are hosted outside Cloudflare, so the hostname uses
**Cloudflare for SaaS** on a zone that is on Cloudflare (`loginfx.com`):
1. On the SaaS zone: a proxied fallback origin record (`AAAA 100::`), set under
   SSL/TLS → Custom Hostnames → **Fallback Origin**, then **Add Custom Hostname**
   `reports.nfc.devicefx.com` with TXT certificate validation.
2. In the external DNS zone: `reports` **CNAME** to the fallback origin, plus the
   `_acme-challenge.reports` TXT values Cloudflare lists (keep all of them).
3. The route in `wrangler.jsonc` (`reports.nfc.devicefx.com/*` on the SaaS zone) sends the hostname to
   this Worker. Without it, requests reach the empty fallback origin and return 522.
4. Worker Access covers every hostname routed to the Worker, so the same login and `ACCESS_AUD` apply.
   Check in a private window that the hostname redirects to the Access login.

The Workers Builds API token needs **Workers Routes: Edit** on the SaaS zone to deploy the route.

### 3. Optional: app store downloads
Each store is used only when all of its secrets are set; otherwise the overlay shows it as
"not configured". Set them in the dashboard (Worker → Settings → Variables and Secrets, type
**Secret**) or with `npx wrangler secret put <NAME>`.

**Apple (App Store Connect Sales reports)**
- In App Store Connect → Users and Access → Integrations → App Store Connect API, create a team key
  with the **Sales** role (Finance also works). The `.p8` file can be downloaded only once.
- `APPLE_ISSUER_ID`, `APPLE_KEY_ID`: shown on that page.
- `APPLE_PRIVATE_KEY`: the whole `.p8` file, including the BEGIN/END lines.
- `APPLE_VENDOR_NUMBER`: Payments and Financial Reports.
- `APPLE_APP_ID`: the numeric Apple ID on the app's App Information page.

Apple keeps daily reports for 365 days, weekly for 52 weeks and monthly for 12 months. The Worker uses
weekly reports where it can, so the iOS line starts about a year back; older weeks have no data.

**Google Play (Cloud Storage export)**
- Create a Google Cloud service account and a JSON key for it.
- In Play Console → Users and permissions, invite its email with the **account** permission
  "View app information and download bulk reports (read-only)". Access can take up to a day to apply.
- `GOOGLE_SERVICE_ACCOUNT_JSON`: the whole key file.
- `GOOGLE_PLAY_BUCKET`: Play Console → Download reports → Statistics → **Copy Cloud Storage URI**,
  keeping only the `pubsite_prod_...` bucket name.
- `GOOGLE_PLAY_PACKAGE` is a plain variable in `wrangler.jsonc`.

### 4. Optional: shared cache
Each Worker instance caches reports in memory. To share the cache across Cloudflare locations, run
`npx wrangler kv namespace create REPORT_CACHE` and add the binding it prints to `wrangler.jsonc`.

## Local development

```bash
cp .dev.vars.example .dev.vars   # sample data, no login (localhost only)
npm install
npx wrangler dev
```

Open http://localhost:8787. `ALLOW_UNAUTHENTICATED` and `USE_SAMPLE_DATA` only take effect when
the request host is `localhost`, `127.0.0.1` or `[::1]`, so they cannot open up a deployed Worker.
To query real telemetry locally, set `USE_SAMPLE_DATA=false` and add the Azure values to `.dev.vars`.

`wrangler dev` needs Node.js. Under Bun it starts, but every request returns 503 because Bun's
`fetch()` ignores Miniflare's dispatcher.

## Tests

```bash
bun test
```

The tests cover:
- the report model: rounding, ISO weeks, zero and partial weeks, ordering, colours
- KQL name validation
- JWT verification: signature, audience, issuer, expiry, algorithm, unknown key
- date-range parsing
- fail-closed behaviour and the localhost-only dev flags

## Checking deployed access

Do these after each Access or policy change:
- In a private window, the `workers.dev` URL shows the Cloudflare Access login page.
- An address that is not on the list receives no PIN.
- An address on the list receives a PIN. Check junk and quarantine folders, especially at partner companies.
- `curl -i https://<worker>.workers.dev/api/report` (no cookie) does not return report data.

## README badge Worker

`devicefx-nfc-badge` returns the same shields.io JSON as the old `GetScanCount` Function. It
always returns HTTP 200, and the message is a count, `unconfigured` or `error`. It runs the
**same query** against the **same Application Insights API**. The only difference is how it
signs in: Entra ID (the dashboard's app registration) instead of the API key, which Microsoft is
retiring for queries.

The query is reused verbatim because it adds a fixed baseline for scans whose telemetry has
expired, so the badge stays a lifetime total. It is set as a secret, not stored in this repo.

Behaviour:
- **Caching:** the count is reused for `CACHE_TTL_SECONDS` (default 10 minutes).
- **Azure failures:** the last good count keeps showing for up to 24 hours before the badge says `error`.
- **Paths:** `/` and `/api/GetScanCount` both return the badge; everything else is 404.
- **No default query:** if any setting is missing the badge says `unconfigured`. It never falls
  back to a query without the baseline.

### Setup
1. **Azure role:** give the dashboard's app registration **Monitoring Reader** on the
   Application Insights resource, in addition to its Log Analytics Reader role on the workspace.
   The Application Insights API checks access on the component.
2. **Copy two values from the Function App** (Settings → Environment variables):
   `APP_INSIGHTS_APP_ID` and `APP_INSIGHTS_KQL_QUERY`. Keep a private copy of the query too: a
   Worker secret can't be read back once it is set.
3. **Set the secrets** on the badge Worker, either in the dashboard or with
   `npx wrangler secret put <NAME> -c wrangler.badge.jsonc`:
   - `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`: the same values as the dashboard
   - `APP_INSIGHTS_APP_ID`
   - `BADGE_KQL_QUERY`: the Function's `APP_INSIGHTS_KQL_QUERY`, unchanged
4. **Deploy** with `npx wrangler deploy -c wrangler.badge.jsonc`, or add a second Workers Builds
   connection with that as its deploy command. Use root `src/DeviceFX.Reports.Worker` and turn
   non-production branch builds off.

### Switching over from the Function
1. Compare the two counts. They should match, apart from scans made between the two requests:
   ```bash
   curl -s https://func-devicefx-nfc-badge-f2hwdqhrgzfjbqdc.eastus2-01.azurewebsites.net/api/GetScanCount
   curl -s https://devicefx-nfc-badge.<subdomain>.workers.dev/
   ```
2. Point the badge in the root `README.md` at the Worker:
   `https://img.shields.io/endpoint?url=<URL-encoded Worker URL>`.
3. After a few days of stable counts, decommission the Function:
   - Azure: the Function App, its storage account and the App Insights API key
   - The GitHub OIDC federated credential used by `.github/workflows/deploy-badge-function.yml`
   - The workflow itself, `src/DeviceFX.Function`, and `docs/badge-function.md`

### Request limits
The badge is public. On the Workers Free plan, the 100,000 requests a day limit is shared by
**all** Workers in the account, so heavy traffic to the badge could also stop the dashboard.
shields.io and GitHub cache badge responses, so normal traffic is small. The Workers Paid plan
removes this risk.
