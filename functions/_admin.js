"use strict";
// Admin area: Google sign-in verification, signed sessions and the allowlist.
// No password exists anywhere: the browser gets a Google ID token (Google Identity Services), the function verifies it
// (RS256 signature against Google's published keys, issuer, audience = our client id, expiry, email_verified), looks the
// address up in the allowlist and answers with a short-lived signed session token (HMAC-SHA256, ADMIN_SESSION_SECRET).
const crypto = require("crypto");

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const SESSION_TTL_MS = 8 * 3600 * 1000;
const CERTS_TTL_MS = 3600 * 1000;
const ROLES = ["admin", "viewer"];

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (s) => Buffer.from(String(s), "base64url");

let certsCache = { at: 0, keys: null };
function _resetCerts() { certsCache = { at: 0, keys: null }; }

async function googleKeys(fetchImpl, now) {
  if (certsCache.keys && now - certsCache.at < CERTS_TTL_MS) return certsCache.keys;
  const res = await fetchImpl(GOOGLE_CERTS_URL, { redirect: "error" });
  if (!res.ok) throw new Error("google_certs_unavailable");
  const body = JSON.parse(await res.text());
  if (!body || !Array.isArray(body.keys)) throw new Error("google_certs_invalid");
  certsCache = { at: now, keys: body.keys };
  return body.keys;
}

// Verifies a Google ID token. Returns {email, name} or throws Error("<reason>").
async function verifyGoogleIdToken(idToken, { clientId, fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  if (!clientId) throw new Error("not_configured");
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3 || parts.some((p) => !p) || String(idToken).length > 4096) throw new Error("bad_token");
  let header, payload;
  try {
    header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
    payload = JSON.parse(fromB64u(parts[1]).toString("utf8"));
  } catch (_) {
    throw new Error("bad_token");
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("bad_token");
  const keys = await googleKeys(fetchImpl, now);
  const jwk = keys.find((k) => k && k.kid === header.kid);
  if (!jwk) throw new Error("unknown_key");
  const ok = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: "jwk" }), fromB64u(parts[2]));
  if (!ok) throw new Error("bad_signature");
  const sec = Math.floor(now / 1000);
  if (!ISSUERS.includes(payload.iss)) throw new Error("bad_issuer");
  if (payload.aud !== clientId) throw new Error("bad_audience");
  if (!(typeof payload.exp === "number" && payload.exp > sec)) throw new Error("expired");
  if (typeof payload.iat === "number" && payload.iat > sec + 120) throw new Error("bad_token");
  if (payload.email_verified !== true || typeof payload.email !== "string" || !payload.email.includes("@")) throw new Error("email_not_verified");
  return { email: payload.email.trim().toLowerCase(), name: typeof payload.name === "string" ? payload.name.slice(0, 80) : "" };
}

// ---- signed session token: v1.<payload>.<hmac> ----
function signSession({ email, role }, secret, now = Date.now(), ttl = SESSION_TTL_MS) {
  if (!secret || String(secret).length < 24) throw new Error("not_configured");
  const body = b64u(JSON.stringify({ e: email, r: role, x: now + ttl }));
  const mac = b64u(crypto.createHmac("sha256", secret).update(`v1.${body}`).digest());
  return `v1.${body}.${mac}`;
}

function verifySession(token, secret, now = Date.now()) {
  if (!secret || String(secret).length < 24) return null;
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const expected = crypto.createHmac("sha256", secret).update(`v1.${parts[1]}`).digest();
  const got = fromB64u(parts[2]);
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  try {
    const p = JSON.parse(fromB64u(parts[1]).toString("utf8"));
    if (!(typeof p.x === "number" && p.x > now) || typeof p.e !== "string" || !ROLES.includes(p.r)) return null;
    return { email: p.e, role: p.r, expiresAt: p.x };
  } catch (_) {
    return null;
  }
}

// ---- allowlist: ADMIN_EMAILS (always admin; the safety net) + the tab Admin of the private orders file (via the Apps Script) ----
function parseAdminEmails(raw) {
  return String(raw || "").split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
}

// extra: [{email, role}] from the sheet. Returns "admin" | "viewer" | null.
function roleFor(email, env, extra) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return null;
  if (parseAdminEmails(env && env.ADMIN_EMAILS).includes(e)) return "admin";
  const row = (Array.isArray(extra) ? extra : []).find((x) => x && String(x.email).trim().toLowerCase() === e);
  return row && ROLES.includes(row.role) ? row.role : null;
}

module.exports = { verifyGoogleIdToken, signSession, verifySession, parseAdminEmails, roleFor, SESSION_TTL_MS, ROLES, _resetCerts };
