const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { makeHandler, _reset } = require("../functions/admin.js");

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1" };
const NOW = 1_800_000_000_000;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(email, over = {}) {
  const head = b64({ alg: "RS256", kid: "k1" });
  const body = b64({ iss: "accounts.google.com", aud: "CLIENT", exp: Math.floor(NOW / 1000) + 600, iat: Math.floor(NOW / 1000), email, email_verified: true, name: "N", ...over });
  return `${head}.${body}.${crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
}
const ORIGIN = "https://ceramicsdoronina.it";
const env = { ALLOWED_ORIGINS: ORIGIN, GOOGLE_CLIENT_ID: "CLIENT", ADMIN_SESSION_SECRET: "s".repeat(40), ADMIN_EMAILS: "boss@gmail.com", CATALOGUE_WRITE_URL: "https://script.google.com/macros/s/X/exec", CATALOGUE_WRITE_SECRET: "SEC" };
function fetchFake({ allow = [{ email: "viewer@gmail.com", role: "viewer" }] } = {}) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push(url);
    if (String(url).includes("googleapis.com")) return { ok: true, text: async () => JSON.stringify({ keys: [jwk] }) };
    const body = JSON.parse(opts.body);
    if (body.secret !== "SEC") return { ok: true, text: async () => JSON.stringify({ ok: false, error: "forbidden" }) };
    if (body.action === "admin_allowlist") return { ok: true, text: async () => JSON.stringify({ ok: true, version: 15, allow }) };
    if (body.action === "admin_orders") return { ok: true, text: async () => JSON.stringify({ ok: true, version: 15, orders: { vasi: [{ item_id: "v1" }], masterclass: [], certificati: [], emessi: [] } }) };
    return { ok: true, text: async () => "{}" };
  };
  f.calls = calls;
  return f;
}
const getCatalogue = async () => ({ items: {}, sources: { vasi: "sheet" }, tabs: { vasi: { headers: ["id"], rows: [{ id: "v1" }] }, masterclass: null, certificati: { headers: ["id"], rows: [{ id: "gc-50" }] } }, standard: [] });
const mk = (fetchImpl = fetchFake()) => makeHandler({ env, fetchImpl, getCatalogue, now: () => NOW });
const req = (method, action, { headers = {}, body } = {}) => ({ httpMethod: method, headers: { origin: ORIGIN, ...headers }, queryStringParameters: { action }, body: body === undefined ? undefined : JSON.stringify(body) });

test("login: allowed address gets a session; a stranger is refused; the origin must be allowed", async () => {
  _reset();
  const h = mk();
  const ok = await h(req("POST", "login", { body: { credential: idToken("boss@gmail.com") } }));
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).user.role, "admin");
  assert.equal(ok.headers["Access-Control-Allow-Origin"], ORIGIN);
  const viewer = await h(req("POST", "login", { body: { credential: idToken("Viewer@gmail.com") } }));
  assert.equal(JSON.parse(viewer.body).user.role, "viewer");
  const no = await h(req("POST", "login", { body: { credential: idToken("stranger@gmail.com") } }));
  assert.equal(no.statusCode, 403);
  assert.equal(JSON.parse(no.body).signed_in_as, "stranger@gmail.com", "the caller sees which address Google verified");
  const bad = await h(req("POST", "login", { body: { credential: idToken("boss@gmail.com", { aud: "OTHER" }) } }));
  assert.equal(bad.statusCode, 401);
  const evil = await h({ ...req("POST", "login", { body: { credential: idToken("boss@gmail.com") } }), headers: { origin: "https://evil.example" } });
  assert.equal(evil.statusCode, 403);
});

test("data: needs a valid session; shows offers and orders; a removed address loses access at once", async () => {
  _reset();
  const f = fetchFake();
  const h = mk(f);
  assert.equal((await h(req("GET", "data"))).statusCode, 401);
  assert.equal((await h(req("GET", "data", { headers: { authorization: "Bearer nope" } }))).statusCode, 401);
  const login = JSON.parse((await h(req("POST", "login", { body: { credential: idToken("viewer@gmail.com") } }))).body);
  const auth = { authorization: `Bearer ${login.token}` };
  const r = await h(req("GET", "data", { headers: auth }));
  assert.equal(r.statusCode, 200);
  const d = JSON.parse(r.body);
  assert.deepEqual([d.user.role, d.offers.vasi[0].id, d.offers.certificati[0].id, d.orders.vasi[0].item_id], ["viewer", "v1", "gc-50", "v1"]);
  _reset();
  const gone = makeHandler({ env, fetchImpl: fetchFake({ allow: [] }), getCatalogue, now: () => NOW });
  assert.equal((await gone(req("GET", "data", { headers: auth }))).statusCode, 403, "removed from the sheet");
});

test("login rate limit: too many attempts from one client are refused", async () => {
  _reset();
  const h = mk();
  let last;
  for (let i = 0; i < 14; i++) last = await h(req("POST", "login", { headers: { "x-nf-client-connection-ip": "9.9.9.9" }, body: { credential: "x.y.z" } }));
  assert.equal(last.statusCode, 429);
});

test("data with the REAL catalogue reader (snapshot, no sheet links): no crash, offers come back", async () => {
  _reset();
  const f = fetchFake();
  const real = makeHandler({ env, fetchImpl: f, now: () => NOW }); // default getCatalogue
  const login = JSON.parse((await real(req("POST", "login", { body: { credential: idToken("boss@gmail.com") } }))).body);
  const r = await real(req("GET", "data", { headers: { authorization: `Bearer ${login.token}` } }));
  assert.equal(r.statusCode, 200, r.body);
  const d = JSON.parse(r.body);
  assert.ok(Array.isArray(d.offers.vasi) && d.offers.vasi.length > 0);
});
