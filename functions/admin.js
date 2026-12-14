"use strict";
// Admin area API (step 1: sign-in and read-only dashboard).
//   POST ?action=login   {credential: <Google ID token>}  -> {token, user:{email,name,role}, expiresAt}
//   GET  ?action=data    Authorization: Bearer <token>    -> {user, offers:{vasi,masterclass,certificati}, orders:{...}}
// The browser keeps the token in sessionStorage and sends it as a Bearer header (the site and the functions are on different
// domains, so cookies would be third-party cookies, which Safari blocks). Every data call re-reads the allowlist, so removing an
// address in the sheet (tab Admin) ends that person's access at once. CORS: only ALLOWED_ORIGINS.
const crypto = require("crypto");
const admin = require("./_admin.js");
const { getCatalogue: defaultGetCatalogue } = require("./_catalogue-source.js");
const { isOriginAllowed, parseAllowedOrigins } = require("./create-checkout.js");
const { safeText } = require("./_shared.js");

const ALLOWLIST_TTL_MS = 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX = 12; // attempts per client per window (best effort: memory of this function instance)
const SCRIPT_TIMEOUT_MS = 9000;

let allowCache = { at: 0, list: null };
const attempts = new Map();
function _reset() { allowCache = { at: 0, list: null }; attempts.clear(); admin._resetCerts(); }

async function callScript(env, fetchImpl, payload) {
  const url = env.CATALOGUE_WRITE_URL;
  const secret = env.CATALOGUE_WRITE_SECRET;
  if (!url || !secret || !/^https:\/\/script\.google\.com\//.test(url)) throw new Error("script_not_configured");
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, ...payload }),
    redirect: "follow",
    signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS),
  });
  const body = JSON.parse(await res.text());
  if (!body || body.ok !== true || typeof body.version !== "number" || body.version < 16) throw new Error("script_outdated");
  return body;
}

async function sheetAllowlist(env, fetchImpl, now) {
  if (allowCache.list && now - allowCache.at < ALLOWLIST_TTL_MS) return allowCache.list;
  try {
    const body = await callScript(env, fetchImpl, { action: "admin_allowlist" });
    allowCache = { at: now, list: Array.isArray(body.allow) ? body.allow : [] };
    return allowCache.list;
  } catch (_) {
    return []; // the safety net (ADMIN_EMAILS) still works when the sheet cannot be read
  }
}

function makeHandler({ env = process.env, fetchImpl = globalThis.fetch, getCatalogue = defaultGetCatalogue, now = Date.now } = {}) {
  return async function handler(event) {
    const requestId = (event.headers && event.headers["x-nf-request-id"]) || crypto.randomUUID();
    const lower = {};
    for (const [k, v] of Object.entries(event.headers || {})) lower[k.toLowerCase()] = v;
    const origin = lower.origin || "";
    const allowed = isOriginAllowed(origin, parseAllowedOrigins(env.ALLOWED_ORIGINS));
    const cors = allowed ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization", "Access-Control-Max-Age": "600", Vary: "Origin" } : {};
    const json = (statusCode, body) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "x-request-id": requestId, ...cors }, body: JSON.stringify(body) });
    const log = (level, obj) => console[level](JSON.stringify({ ...obj, request_id: requestId }));

    if (event.httpMethod === "OPTIONS") return { statusCode: allowed ? 204 : 403, headers: cors, body: "" };
    if (!allowed) return json(403, { error: "origin_not_allowed" });
    const action = (event.queryStringParameters && event.queryStringParameters.action) || "";
    const t = now();

    if (action === "login" && event.httpMethod === "POST") {
      const ip = lower["x-nf-client-connection-ip"] || lower["x-forwarded-for"] || "?";
      const list = (attempts.get(ip) || []).filter((x) => t - x < LOGIN_WINDOW_MS);
      if (list.length >= LOGIN_MAX) return json(429, { error: "too_many_attempts" });
      list.push(t);
      attempts.set(ip, list);
      let body;
      try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "{}"); } catch (_) { return json(400, { error: "bad_request" }); }
      let who;
      try {
        who = await admin.verifyGoogleIdToken(body && body.credential, { clientId: env.GOOGLE_CLIENT_ID, fetchImpl, now: t });
      } catch (err) {
        log("warn", { event: "admin_login_failed", reason: safeText(err && err.message, 40) });
        const notConfigured = err && err.message === "not_configured";
        // `reason` is one of our fixed words (bad_audience, expired, ...): it helps the owner to find a setup mistake and reveals nothing
        return json(notConfigured ? 500 : 401, { error: notConfigured ? "server_error" : "invalid_login", reason: safeText(err && err.message, 40) });
      }
      const sheetList = await sheetAllowlist(env, fetchImpl, t);
      const role = admin.roleFor(who.email, env, sheetList);
      if (!role) {
        const counts = { env_list: admin.parseAdminEmails(env.ADMIN_EMAILS).length, sheet_list: sheetList.length };
        log("warn", { event: "admin_login_denied", ...counts }); // never the address in the log
        // only counts: they show whether ADMIN_EMAILS is read and whether the sheet answered, never an address
        return json(403, { error: "not_authorized", reason: "not_listed", ...counts, signed_in_as: who.email }); // the address Google verified for the caller himself
      }
      let token;
      try { token = admin.signSession({ email: who.email, role }, env.ADMIN_SESSION_SECRET, t); } catch (_) { return json(500, { error: "server_error", reason: "session_secret_missing_or_short" }); }
      log("info", { event: "admin_login_ok", role });
      return json(200, { token, user: { email: who.email, name: who.name, role }, expiresAt: t + admin.SESSION_TTL_MS });
    }

    if (action === "data" && event.httpMethod === "GET") {
      const m = /^Bearer (\S+)$/.exec(lower.authorization || "");
      const sess = m ? admin.verifySession(m[1], env.ADMIN_SESSION_SECRET, t) : null;
      if (!sess) return json(401, { error: "unauthorized" });
      const role = admin.roleFor(sess.email, env, await sheetAllowlist(env, fetchImpl, t));
      if (!role) return json(403, { error: "not_authorized" });
      try {
        const cat = await getCatalogue({ fetchImpl, now, env }); // `now` is the clock FUNCTION getCatalogue expects
        const rows = (tab, kind) => (cat.tabs && cat.tabs[tab] ? cat.tabs[tab].rows : Object.entries(cat.items || {}).filter(([, v]) => v.type === kind).map(([id, v]) => ({ id, name_it: v.name_it, price: (v.priceCents || 0) / 100, venduto: v.sold ? "si" : "no" })));
        const tryScript = async (payload, field) => { try { return (await callScript(env, fetchImpl, payload))[field]; } catch (err) { log("warn", { event: "admin_script_unavailable", action: payload.action, reason: safeText(err && err.message, 40) }); return null; } };
        const [orders, statRows, catalogue, noCells] = await Promise.all([tryScript({ action: "admin_orders" }, "orders"), tryScript({ action: "admin_stats" }, "stats"), tryScript({ action: "admin_catalogue" }, "catalogue"), tryScript({ action: "admin_nodates_read" }, "cells")]);
        return json(200, {
          user: { email: sess.email, role },
          sources: cat.sources || null,
          offers: { vasi: rows("vasi", "physical"), masterclass: rows("masterclass", "masterclass"), certificati: rows("certificati", "digital") },
          standard: Array.isArray(cat.standard) ? cat.standard.slice(0, 300) : [],
          catalogue, // all rows of the three tabs incl. hidden ones (null: the script is older than version 16)
          stats: statRows ? admin.aggregateStats(statRows, t) : null,
          canEdit: role === "admin" && Boolean(catalogue),
          workshopDates: Array.isArray(noCells) ? admin.workshopDates(noCells, t) : null, // all offered Fri/Sat/Sun dates with their state (null: script older than 17)
          orders,
        });
      } catch (err) {
        log("error", { event: "admin_data_failed", message: safeText(err && err.message, 120) });
        return json(500, { error: "server_error" });
      }
    }
    if (action === "nodates" && event.httpMethod === "POST") {
      const m = /^Bearer (\S+)$/.exec(lower.authorization || "");
      const sess = m ? admin.verifySession(m[1], env.ADMIN_SESSION_SECRET, t) : null;
      if (!sess) return json(401, { error: "unauthorized" });
      const role = admin.roleFor(sess.email, env, await sheetAllowlist(env, fetchImpl, t));
      if (!role) return json(403, { error: "not_authorized" });
      if (role !== "admin") return json(403, { error: "read_only" });
      let body;
      try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "{}"); } catch (_) { return json(400, { error: "bad_request" }); }
      const isoDate = /^\d{4}-\d{2}-\d{2}$/;
      if (!body || !isoDate.test(body.from || "") || (body.to !== undefined && !isoDate.test(body.to || "")) || typeof body.blocked !== "boolean") return json(400, { error: "bad_request" });
      const days = admin.daysBetween(body.from, body.to || body.from);
      if (!days) return json(400, { error: "bad_range" });
      try {
        const cells = (await callScript(env, fetchImpl, { action: "admin_nodates_read" })).cells;
        if (!Array.isArray(cells)) return json(502, { error: "script_outdated" });
        const plan = admin.planNoDates(cells, days, body.blocked);
        if (!plan.writes.length && !plan.append.length) return json(200, { ok: true, changed: 0 });
        const out = await callScript(env, fetchImpl, { action: "admin_nodates_write", writes: plan.writes, append: plan.append, actor: sess.email });
        log("info", { event: "admin_nodates", blocked: body.blocked, days: days.length });
        return json(200, { ok: true, changed: out.changed || 0 });
      } catch (err) {
        log("error", { event: "admin_nodates_failed", message: safeText(err && err.message, 120) });
        return json(502, { error: "script_unavailable" });
      }
    }

    if ((action === "save" || action === "visibility") && event.httpMethod === "POST") {
      const m = /^Bearer (\S+)$/.exec(lower.authorization || "");
      const sess = m ? admin.verifySession(m[1], env.ADMIN_SESSION_SECRET, t) : null;
      if (!sess) return json(401, { error: "unauthorized" });
      const role = admin.roleFor(sess.email, env, await sheetAllowlist(env, fetchImpl, t));
      if (!role) return json(403, { error: "not_authorized" });
      if (role !== "admin") return json(403, { error: "read_only" });
      let body;
      try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "{}"); } catch (_) { return json(400, { error: "bad_request" }); }
      if (!body || !["vasi", "masterclass", "certificati"].includes(body.tab) || typeof body.id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(body.id)) return json(400, { error: "bad_request" });
      try {
        const payload = action === "save"
          ? { action: "admin_save", tab: body.tab, id: body.id, create: body.create === true, fields: body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? body.fields : {}, actor: sess.email }
          : { action: "admin_visibility", tab: body.tab, id: body.id, hidden: body.hidden === true, actor: sess.email };
        const res = await fetchImpl(env.CATALOGUE_WRITE_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ secret: env.CATALOGUE_WRITE_SECRET, ...payload }), redirect: "follow", signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS) });
        const out = JSON.parse(await res.text());
        if (out && out.ok === true) { log("info", { event: "admin_edit", action, tab: body.tab, id: body.id }); return json(200, { ok: true, id: out.id, created: out.created === true, hidden: out.hidden === true }); }
        const code = out && typeof out.error === "string" && /^[a-z_]{1,30}$/.test(out.error) ? out.error : "rejected";
        return json(400, { error: code, field: typeof out.field === "string" && /^[a-z0-9_-]{1,30}$/.test(out.field) ? out.field : undefined });
      } catch (err) {
        log("error", { event: "admin_edit_failed", message: safeText(err && err.message, 120) });
        return json(502, { error: "script_unavailable" });
      }
    }
    return json(404, { error: "not_found" });
  };
}

exports.handler = makeHandler();
exports.makeHandler = makeHandler;
exports._reset = _reset;
