# DeviceFX NFC Reports Worker

A Cloudflare Worker that serves a live, interactive NFC scan telemetry dashboard to a small
group of named users. Tracking issue: unifiedfx/DeviceFX.NFC#21.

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
| `src/sample.js` | Made-up data for local development |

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

### 3. Optional: shared cache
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
