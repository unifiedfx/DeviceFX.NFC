import test from "node:test";
import assert from "node:assert/strict";
import { AccessError, getAccessToken, verifyAccessJwt } from "../src/access.js";

const TEAM = "example.cloudflareaccess.com";
const AUD = "test-aud-tag";

const enc = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");

async function makeSigner(kid = "k1") {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid };
  const sign = async (payload, header = { alg: "RS256", kid }) => {
    const data = `${enc(header)}.${enc(payload)}`;
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(data));
    return `${data}.${Buffer.from(sig).toString("base64url")}`;
  };
  return { jwk, sign };
}

const now = 1_800_000_000;
const goodPayload = { aud: [AUD], iss: `https://${TEAM}`, email: "user@example.com", exp: now + 3600, nbf: now - 10 };

test("verifyAccessJwt accepts a valid token and rejects tampered ones", async () => {
  const { jwk, sign } = await makeSigner();
  const other = await makeSigner("k1"); // same kid, different key
  let fetches = 0;
  const fetchJwks = async url => {
    fetches++;
    assert.equal(url, `https://${TEAM}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }));
  };
  const opts = { teamDomain: TEAM, aud: AUD };

  const payload = await verifyAccessJwt(await sign(goodPayload), opts, fetchJwks, now);
  assert.equal(payload.email, "user@example.com");

  const reject = async (token, pattern) =>
    assert.rejects(verifyAccessJwt(token, opts, fetchJwks, now), e => e instanceof AccessError && pattern.test(e.message));

  await reject(null, /Missing/);
  await reject("not.a.jwt", /Malformed/);
  await reject(await other.sign(goodPayload), /signature/);
  await reject(await sign({ ...goodPayload, aud: ["other-app"] }), /different application/);
  await reject(await sign({ ...goodPayload, iss: "https://evil.cloudflareaccess.com" }), /issuer/);
  await reject(await sign({ ...goodPayload, exp: now - 3600 }), /expired/);
  await reject(await sign(goodPayload, { alg: "HS256", kid: "k1" }), /algorithm/);
  await reject(await sign(goodPayload, { alg: "RS256", kid: "unknown" }), /Unknown signing key/);
  assert.ok(fetches >= 2, "unknown kid triggers a key refresh");
});

test("getAccessToken reads the header first, then the CF_Authorization cookie", () => {
  assert.equal(getAccessToken(new Request("https://x/", { headers: { "Cf-Access-Jwt-Assertion": "h" } })), "h");
  assert.equal(getAccessToken(new Request("https://x/", { headers: { Cookie: "a=1; CF_Authorization=c; b=2" } })), "c");
  assert.equal(getAccessToken(new Request("https://x/")), null);
});
