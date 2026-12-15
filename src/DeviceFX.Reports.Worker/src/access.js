// Verifies the Cloudflare Access JWT on every request: a second check behind Access itself,
// so the dashboard stays closed if Access is ever switched off or bypassed.
// https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

const JWKS_TTL_MS = 60 * 60_000;
const CLOCK_SKEW_S = 60;
let jwksCache = null; // { url, keys, fetchedAt }

export class AccessError extends Error {}

const b64urlToBytes = s => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
};
const b64urlToJson = s => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function getKeys(teamDomain, fetchImpl, forceRefresh) {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  if (!forceRefresh && jwksCache?.url === url && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) return jwksCache.keys;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Could not fetch Access signing keys (${res.status})`);
  const { keys } = await res.json();
  jwksCache = { url, keys: keys ?? [], fetchedAt: Date.now() };
  return jwksCache.keys;
}

export function getAccessToken(request) {
  const header = request.headers.get("Cf-Access-Jwt-Assertion");
  if (header) return header;
  const cookie = request.headers.get("Cookie") ?? "";
  return cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1] ?? null;
}

/**
 * @returns {Promise<object>} the verified JWT payload (has `email` for one-time PIN users)
 * @throws {AccessError} when the token is missing or invalid
 */
export async function verifyAccessJwt(token, { teamDomain, aud }, fetchImpl = fetch, nowS = Date.now() / 1000) {
  if (!token) throw new AccessError("Missing Cloudflare Access token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("Malformed token");

  let header, payload;
  try {
    header = b64urlToJson(parts[0]);
    payload = b64urlToJson(parts[1]);
  } catch {
    throw new AccessError("Malformed token");
  }
  if (header.alg !== "RS256") throw new AccessError("Unexpected token algorithm");

  let keys = await getKeys(teamDomain, fetchImpl, false);
  let jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) {
    keys = await getKeys(teamDomain, fetchImpl, true); // keys rotate: refresh once
    jwk = keys.find(k => k.kid === header.kid);
  }
  if (!jwk) throw new AccessError("Unknown signing key");

  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) throw new AccessError("Invalid token signature");

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(aud)) throw new AccessError("Token is for a different application");
  if (payload.iss !== `https://${teamDomain}`) throw new AccessError("Token issuer mismatch");
  if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_S < nowS) throw new AccessError("Token expired");
  if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_S > nowS) throw new AccessError("Token not yet valid");
  return payload;
}
