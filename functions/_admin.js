"use strict";
// Admin area: Google sign-in verification, signed sessions and the allowlist.
// No password exists anywhere: the browser gets a Google ID token (Google Identity Services), the function verifies it
// (RS256 signature against Google's published keys, issuer, audience = our client id, expiry, email_verified), looks the
// address up in the allowlist and answers with a short-lived signed session token (HMAC-SHA256, ADMIN_SESSION_SECRET).
const crypto = require("crypto");
const standard = require("./_standard.js");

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

// ---- revenue and analytics ----
// rows: [{data_ora, session_id, tipo, importo_riga, totale_ordine, fatt_paese, sped_paese, lingua}] (one per order line, from the
// private order tabs). Revenue of an order = its total (`totale_ordine`: after discounts, with shipping), counted ONCE per session;
// the amount by type is the sum of the line amounts. Buckets use Europe/Rome dates: week (ISO, Monday first), month, year.
const euros = (v) => { const n = Number(String(v == null ? "" : v).replace(",", ".")); return Number.isFinite(n) ? n : 0; };
const ROME = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" });
function romeParts(ms) { const p = Object.fromEntries(ROME.formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return { y: +p.year, m: +p.month, d: +p.day }; }
function isoWeekKey({ y, m, d }) {
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3); // the Thursday of this week decides the year
  const jan4 = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((t - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
function bucketKeys(ms) {
  const p = romeParts(ms);
  return { week: isoWeekKey(p), month: `${p.y}-${String(p.m).padStart(2, "0")}`, year: String(p.y) };
}

function aggregateStats(rows, now = Date.now()) {
  const sessions = new Map(); // session -> {ms, total, country, types:{}}
  for (const r of Array.isArray(rows) ? rows : []) {
    const ms = Date.parse(r.data_ora);
    const sid = String(r.session_id || "");
    if (!sid || !Number.isFinite(ms)) continue;
    let s = sessions.get(sid);
    if (!s) { s = { ms, total: 0, country: String(r.fatt_paese || r.sped_paese || "").trim().toUpperCase().slice(0, 2) || "?", lang: String(r.lingua || "").trim().toLowerCase().slice(0, 2) || "?", types: {} }; sessions.set(sid, s); }
    s.total = Math.max(s.total, euros(r.totale_ordine));
    const t = String(r.tipo || "?").trim().toLowerCase().slice(0, 20) || "?";
    s.types[t] = (s.types[t] || 0) + euros(r.importo_riga);
  }
  const periods = { week: new Map(), month: new Map(), year: new Map() };
  const add = (kind, key, s) => {
    let b = periods[kind].get(key);
    if (!b) { b = { key, revenue: 0, orders: 0, byType: {}, byCountry: {} }; periods[kind].set(key, b); }
    b.revenue += s.total; b.orders += 1;
    for (const [t, a] of Object.entries(s.types)) b.byType[t] = (b.byType[t] || 0) + a;
    const c = (b.byCountry[s.country] = b.byCountry[s.country] || { amount: 0, orders: 0 });
    c.amount += s.total; c.orders += 1;
  };
  let revenue = 0;
  for (const s of sessions.values()) {
    const k = bucketKeys(s.ms);
    add("week", k.week, s); add("month", k.month, s); add("year", k.year, s);
    revenue += s.total;
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  const out = (kind, keep) => [...periods[kind].values()].sort((a, b) => (a.key < b.key ? 1 : -1)).slice(0, keep).map((b) => ({
    key: b.key, revenue: r2(b.revenue), orders: b.orders,
    byType: Object.fromEntries(Object.entries(b.byType).map(([t, a]) => [t, r2(a)])),
    byCountry: Object.fromEntries(Object.entries(b.byCountry).map(([c, v]) => [c, { amount: r2(v.amount), orders: v.orders }])),
  }));
  const now_ = bucketKeys(now);
  const cur = (kind, key) => { const b = periods[kind].get(key); return { revenue: r2(b ? b.revenue : 0), orders: b ? b.orders : 0 }; };
  return {
    currency: "EUR",
    total: { revenue: r2(revenue), orders: sessions.size },
    thisWeek: cur("week", now_.week), thisMonth: cur("month", now_.month), thisYear: cur("year", now_.year),
    periods: { week: out("week", 26), month: out("month", 24), year: out("year", 10) },
  };
}

// ---- tab DateNoWorkshop: which dates are blocked, and the edits that block / unblock dates ----
// cells: [{r, c, v}] = the non-empty cells of the tab (1-based row / column, as displayed). Dates are "YYYYMMDD" internally.
const iso = (k) => `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6)}`;
const keyOfMs = (t) => { const x = new Date(t); return `${x.getUTCFullYear()}${String(x.getUTCMonth() + 1).padStart(2, "0")}${String(x.getUTCDate()).padStart(2, "0")}`; };
const msOfKey = (k) => Date.UTC(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6), 12);

function blockedFromCells(cells) {
  const out = new Set();
  for (const c of cells || []) for (const k of standard.datesIn(c.v)) out.add(k);
  return out;
}

// sorted keys -> ["YYYY-MM-DD", "YYYY-MM-DD - YYYY-MM-DD", ...] (consecutive days become a range)
function compressDates(keys) {
  const sorted = [...new Set(keys)].sort();
  const out = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && msOfKey(sorted[j + 1]) - msOfKey(sorted[j]) === 864e5) j++;
    out.push(i === j ? iso(sorted[i]) : `${iso(sorted[i])} - ${iso(sorted[j])}`);
    i = j + 1;
  }
  return out;
}

function daysBetween(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T12:00:00Z`), b = Date.parse(`${toIso}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a || (b - a) / 864e5 > 120) return null;
  const out = [];
  for (let t = a; t <= b; t += 864e5) out.push(keyOfMs(t));
  return out;
}

// Returns {writes: [{r, c, v}], append: [text]}: to BLOCK, the days not yet blocked are appended as new rows; to UNBLOCK, every cell
// that contains one of the days is rewritten with the days that remain (a range is split), the extra pieces are appended.
function planNoDates(cells, dayKeys, blocked) {
  const wanted = new Set(dayKeys);
  if (blocked) {
    const already = blockedFromCells(cells);
    return { writes: [], append: compressDates(dayKeys.filter((k) => !already.has(k))) };
  }
  const writes = [], append = [];
  for (const c of cells || []) {
    const ds = standard.datesIn(c.v);
    if (!ds.some((k) => wanted.has(k))) continue;
    const parts = compressDates(ds.filter((k) => !wanted.has(k)));
    writes.push({ r: c.r, c: c.c, v: parts.length ? parts[0] : "" });
    append.push(...parts.slice(1));
  }
  return { writes, append };
}

// all the Fri/Sat/Sun dates offered in the next days, with their blocked state: [{date, blocked}]
function workshopDates(cells, nowMs) {
  const blocked = blockedFromCells(cells);
  const seen = new Set();
  const out = [];
  for (const s of standard.sessions(nowMs, null)) {
    if (seen.has(s.date)) continue;
    seen.add(s.date);
    out.push({ date: s.date, time: s.time, blocked: blocked.has(s.date.replace(/-/g, "")) });
  }
  return out;
}

module.exports = {
  planNoDates, workshopDates, blockedFromCells, compressDates, daysBetween,
  aggregateStats, verifyGoogleIdToken, signSession, verifySession, parseAdminEmails, roleFor, SESSION_TTL_MS, ROLES, _resetCerts };
