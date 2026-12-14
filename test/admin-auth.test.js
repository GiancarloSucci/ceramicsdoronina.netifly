const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const a = require("../functions/_admin.js");

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const NOW = 1_800_000_000_000;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function token(over = {}, { kid = "k1", key = privateKey } = {}) {
  const head = b64({ alg: "RS256", kid, typ: "JWT" });
  const body = b64({ iss: "https://accounts.google.com", aud: "CLIENT", exp: Math.floor(NOW / 1000) + 600, iat: Math.floor(NOW / 1000), email: "Anna@Gmail.com", email_verified: true, name: "Anna", ...over });
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${sig}`;
}
const fetchKeys = async () => ({ ok: true, text: async () => JSON.stringify({ keys: [jwk] }) });
const verify = (t, o = {}) => a.verifyGoogleIdToken(t, { clientId: "CLIENT", fetchImpl: fetchKeys, now: NOW, ...o });
const reason = async (p) => { try { await p; return "ok"; } catch (e) { return e.message; } };

test("a valid Google token gives the lower-cased e-mail", async () => {
  a._resetCerts();
  assert.deepEqual(await verify(token()), { email: "anna@gmail.com", name: "Anna" });
});

test("tokens are refused for: wrong audience, issuer, expiry, unverified e-mail, unknown key, bad signature, garbage", async () => {
  a._resetCerts();
  assert.equal(await reason(verify(token({ aud: "OTHER" }))), "bad_audience");
  assert.equal(await reason(verify(token({ iss: "https://evil.example" }))), "bad_issuer");
  assert.equal(await reason(verify(token({ exp: Math.floor(NOW / 1000) - 1 }))), "expired");
  assert.equal(await reason(verify(token({ email_verified: false }))), "email_not_verified");
  assert.equal(await reason(verify(token({}, { kid: "zzz" }))), "unknown_key");
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  assert.equal(await reason(verify(token({}, { key: other }))), "bad_signature");
  assert.equal(await reason(verify("a.b")), "bad_token");
  assert.equal(await reason(verify("")), "bad_token");
  assert.equal(await reason(a.verifyGoogleIdToken(token(), { clientId: "", fetchImpl: fetchKeys, now: NOW })), "not_configured");
  const none = `${b64({ alg: "none", kid: "k1" })}.${b64({ aud: "CLIENT" })}.x`;
  assert.equal(await reason(verify(none)), "bad_token");
});

test("session token: signed, expires, tamper-proof", () => {
  const S = "x".repeat(32);
  const t = a.signSession({ email: "a@b.it", role: "admin" }, S, NOW);
  assert.deepEqual(a.verifySession(t, S, NOW + 1000), { email: "a@b.it", role: "admin", expiresAt: NOW + a.SESSION_TTL_MS });
  assert.equal(a.verifySession(t, S, NOW + a.SESSION_TTL_MS + 1), null, "expired");
  assert.equal(a.verifySession(t, "y".repeat(32), NOW), null, "other secret");
  const [v, p, m] = t.split(".");
  const forged = `${v}.${Buffer.from(JSON.stringify({ e: "evil@x.it", r: "admin", x: NOW + 1e9 })).toString("base64url")}.${m}`;
  assert.equal(a.verifySession(forged, S, NOW), null, "payload changed");
  assert.equal(a.verifySession("garbage", S, NOW), null);
  assert.throws(() => a.signSession({ email: "a@b.it", role: "admin" }, "short"), /not_configured/);
});

test("allowlist: ADMIN_EMAILS always admin; sheet rows give admin or viewer; others null", () => {
  const env = { ADMIN_EMAILS: "Giancarlo.Succi@gmail.com, ceramicsdoronina@gmail.com" };
  const extra = [{ email: "anna@gmail.com", role: "viewer" }, { email: "x@y.it", role: "boss" }];
  assert.equal(a.roleFor("giancarlo.succi@gmail.com", env, extra), "admin");
  assert.equal(a.roleFor("ANNA@gmail.com", env, extra), "viewer");
  assert.equal(a.roleFor("x@y.it", env, extra), null, "unknown role");
  assert.equal(a.roleFor("stranger@gmail.com", env, extra), null);
  assert.equal(a.roleFor("", env, extra), null);
  assert.deepEqual(a.parseAdminEmails("a@b.it; nope, C@D.it"), ["a@b.it", "c@d.it"]);
});

test("aggregateStats: revenue once per order, by week / month / year, by type and country", () => {
  const rows = [
    { data_ora: "2026-12-07T09:00:00.000Z", session_id: "s1", tipo: "vasi", importo_riga: "120", totale_ordine: "164", fatt_paese: "IT", lingua: "it" },
    { data_ora: "2026-12-07T09:00:00.000Z", session_id: "s1", tipo: "certificati", importo_riga: "44", totale_ordine: "164", fatt_paese: "IT", lingua: "it" },
    { data_ora: "2026-12-13T09:00:00.000Z", session_id: "s2", tipo: "masterclass", importo_riga: "45,00", totale_ordine: "45", fatt_paese: "DE", lingua: "en" },
    { data_ora: "2026-01-05T09:00:00.000Z", session_id: "s3", tipo: "vasi", importo_riga: 80, totale_ordine: 80, fatt_paese: "", sped_paese: "FR" },
    { data_ora: "garbage", session_id: "s4", tipo: "vasi", importo_riga: 1, totale_ordine: 1 },
    { data_ora: "2026-12-10T09:00:00.000Z", session_id: "", tipo: "vasi", importo_riga: 1, totale_ordine: 1 },
  ];
  const s = a.aggregateStats(rows, Date.parse("2026-12-13T10:00:00Z"));
  assert.deepEqual(s.total, { revenue: 289, orders: 3 });
  assert.deepEqual(s.thisMonth, { revenue: 209, orders: 2 });
  assert.deepEqual(s.thisYear, { revenue: 289, orders: 3 });
  assert.deepEqual(s.thisWeek, { revenue: 209, orders: 2 }, "ISO week 50 = Monday 7 .. Sunday 13 December 2026");
  assert.equal(s.periods.year[0].key, "2026");
  const dec = s.periods.month.find((m) => m.key === "2026-12");
  assert.deepEqual(dec.byType, { vasi: 120, certificati: 44, masterclass: 45 });
  assert.deepEqual(dec.byCountry, { IT: { amount: 164, orders: 1 }, DE: { amount: 45, orders: 1 } });
  assert.equal(s.periods.month.find((m) => m.key === "2026-01").byCountry.FR.amount, 80, "falls back to the shipping country");
});

test("DateNoWorkshop planner: block appends only new days; unblock rewrites the cells that contain them (ranges are split)", () => {
  const cells = [{ r: 2, c: 1, v: "Friday, December 25, 2026" }, { r: 3, c: 1, v: "2027-01-08 - 2027-01-12" }, { r: 4, c: 1, v: "15.01.2027" }];
  assert.deepEqual([...a.blockedFromCells(cells)].sort(), ["20261225", "20270108", "20270109", "20270110", "20270111", "20270112", "20270115"]);
  // block a range: only the days not yet blocked, compressed
  assert.deepEqual(a.planNoDates(cells, a.daysBetween("2026-12-24", "2026-12-27"), true), { writes: [], append: ["2026-12-24", "2026-12-26 - 2026-12-27"] });
  assert.deepEqual(a.planNoDates(cells, a.daysBetween("2026-12-25", "2026-12-25"), true), { writes: [], append: [] });
  // unblock one day: the single-date cell is cleared
  assert.deepEqual(a.planNoDates(cells, ["20261225"], false), { writes: [{ r: 2, c: 1, v: "" }], append: [] });
  // unblock the middle of a range: split in two (the first part stays in the cell, the second is appended)
  assert.deepEqual(a.planNoDates(cells, ["20270110"], false), { writes: [{ r: 3, c: 1, v: "2027-01-08 - 2027-01-09" }], append: ["2027-01-11 - 2027-01-12"] });
  // unblock an end
  assert.deepEqual(a.planNoDates(cells, ["20270108"], false), { writes: [{ r: 3, c: 1, v: "2027-01-09 - 2027-01-12" }], append: [] });
  // nothing to unblock
  assert.deepEqual(a.planNoDates(cells, ["20260101"], false), { writes: [], append: [] });
  assert.equal(a.daysBetween("2026-12-27", "2026-12-24"), null);
  assert.equal(a.daysBetween("2026-01-01", "2027-06-01"), null, "longer than 120 days");
});

test("workshopDates: all Fri/Sat/Sun of the horizon with the blocked flag", () => {
  const cells = [{ r: 2, c: 1, v: "2026-12-18" }];
  const list = a.workshopDates(cells, Date.parse("2026-12-14T10:00:00Z"));
  assert.equal(list[0].date, "2026-12-18");
  assert.equal(list[0].blocked, true);
  assert.deepEqual(list.slice(1, 3).map((x) => [x.date, x.blocked]), [["2026-12-19", false], ["2026-12-20", false]]);
  assert.ok(list.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date)));
});
