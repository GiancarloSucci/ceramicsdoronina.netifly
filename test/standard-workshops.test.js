// Standard workshops (hand-building sh-YYYYMMDD, pottery wheel sw-YYYYMMDD): generated sessions, blocked by the
// special workshops of the sheet, seats from the Apps Script rows, charged by create-checkout like any masterclass.
const test = require("node:test");
const assert = require("node:assert");
const std = require("../functions/_standard.js");
const src = require("../functions/_catalogue-source.js");
const { validateBody, buildLineItems } = require("../functions/create-checkout.js");

const NOW = Date.UTC(2026, 11, 7, 10); // Monday 7 Dec 2026
const U = {
  vasi: "https://docs.google.com/spreadsheets/d/e/V/pub?gid=1&output=csv",
  masterclass: "https://docs.google.com/spreadsheets/d/e/M/pub?gid=2&output=csv",
  certificati: "https://docs.google.com/spreadsheets/d/e/C/pub?gid=3&output=csv",
  nodates: "https://docs.google.com/spreadsheets/d/e/N/pub?gid=4&output=csv",
};
const env = { CATALOGUE_VASI_CSV_URL: U.vasi, CATALOGUE_MASTERCLASS_CSV_URL: U.masterclass, CATALOGUE_CERTIFICATI_CSV_URL: U.certificati, CATALOGUE_DATENOWORKSHOP_CSV_URL: U.nodates };
const NO = "data,nota\n12.12.2026,chiuso\n";
const VASI = "id,name_it,name_en,name_ru,img1,venduto,price_new\nv1,A,A,A,a.jpg,,10\n";
const CERT = "id,name_it,name_en,name_ru,img1,amount_eur\ngc-50,G,G,G,g.jpg,50\n";
const MC_HEAD = "id,name_it,name_en,name_ru,date,time,seats_total,seats_booked,price_1,img1";
const OLD = "mc1,Special,Special,Special,12.01.2026,11:00-13:15,8,0,100,a.jpg";
const mc = (...rows) => [MC_HEAD, ...rows].join("\n");
const fetchOf = (mcCsv, nodates = NO) => async (url) => {
  if (url === U.nodates && nodates === null) return new Response("x", { status: 503 });
  return new Response(url === U.vasi ? VASI : url === U.certificati ? CERT : url === U.nodates ? nodates : mcCsv, { status: 200 });
};
const load = (mcCsv, nodates = NO, e = env) => { src._reset(); return src.getCatalogue({ env: e, fetchImpl: fetchOf(mcCsv, nodates), soldList: [], now: () => NOW }); };

test("dateKey: sheet date formats, last date of a range, impossible dates", () => {
  assert.equal(std.dateKey("12.12.2026"), "20261212");
  assert.equal(std.dateKey("2026-12-12"), "20261212");
  assert.equal(std.dateKey("10.12.2026 - 12.12.2026"), "20261212");
  assert.equal(std.dateKey("31.02.2026"), null);
  assert.equal(std.dateKey(""), null);
});

test("sessions: from tomorrow, Friday 18:00 and Saturday/Sunday 11:00, both kinds, blocked dates skipped", () => {
  const all = std.sessions(NOW, new Set());
  assert.deepEqual(all.slice(0, 6).map((s) => [s.id, s.time]), [
    ["sh-20261211", "18:00-20:15"], ["sw-20261211", "18:00-20:15"],
    ["sh-20261212", "11:00-13:15"], ["sw-20261212", "11:00-13:15"],
    ["sh-20261213", "11:00-13:15"], ["sw-20261213", "11:00-13:15"],
  ]);
  assert.ok(all.every((s) => ["5", "6", "0"].includes(String(new Date(s.date + "T12:00:00Z").getUTCDay()))));
  assert.ok(!all.some((s) => s.date <= "2026-12-07"));
  const blocked = std.sessions(NOW, new Set(["20261212"]));
  assert.ok(!blocked.some((s) => s.date === "2026-12-12"));
  assert.ok(blocked.some((s) => s.date === "2026-12-13"));
});

test("datesIn / blockedDates: single dates, ISO, ranges (ends included), notes and impossible dates ignored", () => {
  assert.deepEqual(std.datesIn("12.12.2026"), ["20261212"]);
  assert.deepEqual(std.datesIn("2026-12-24"), ["20261224"]);
  assert.deepEqual(std.datesIn("24.12.2026 - 26.12.2026"), ["20261224", "20261225", "20261226"]);
  assert.deepEqual(std.datesIn("dal 24.12.2026 al 25.12.2026"), ["20261224", "20261225"]);
  assert.deepEqual(std.datesIn("sab 12 dic 2026"), ["20261212"]);
  assert.deepEqual(std.datesIn("12 декабря 2026"), ["20261212"]);
  assert.deepEqual(std.datesIn("12 December 2026"), ["20261212"]);
  assert.deepEqual(std.datesIn("Friday, December 25, 2026"), ["20261225"]);
  assert.deepEqual(std.datesIn("December 25th 2026"), ["20261225"]);
  assert.deepEqual(std.datesIn("31.02.2026"), []);
  assert.deepEqual(std.datesIn("ferie"), []);
  assert.deepEqual([...std.blockedDates([["data", "nota"], ["12.12.2026", "x"], ["13.12.2026"]])].sort(), ["20261212", "20261213"]);
});

test("the dates of the tab DateNoWorkshop have no standard sessions, the other days of the same weekend do", async () => {
  const r = await load(mc(OLD), "data\n12.12.2026\n19.12.2026 - 20.12.2026\n");
  const ids = r.standard.map((s) => s.id);
  assert.ok(ids.includes("sh-20261211") && ids.includes("sw-20261213") && ids.includes("sh-20261218"));
  assert.ok(!ids.some((id) => /2026(1212|1219|1220)$/.test(id)));
  assert.ok(!r.items["sh-20261212"]);
  assert.deepEqual(r.standardStatus, { dateNoWorkshop: "sheet", blockedDates: 3 });
});

test("DateNoWorkshop configured but unreadable: nothing is offered; not configured: every date is offered", async () => {
  const failing = await load(mc(OLD), null);
  assert.deepEqual(failing.standard, []);
  assert.equal(failing.standardStatus.dateNoWorkshop, "unavailable");
  assert.ok(!Object.keys(failing.items).some((id) => /^s[hw]-/.test(id)));
  const { CATALOGUE_DATENOWORKSHOP_CSV_URL, ...without } = env;
  const all = await load(mc(OLD), NO, without);
  assert.ok(all.standard.some((s) => s.id === "sh-20261212"));
  assert.equal(all.standardStatus.dateNoWorkshop, "not_configured");
});

test("the special workshops of the tab Masterclass no longer block anything", async () => {
  const r = await load(mc("mc9,S,S,S,18.12.2026,11:00,8,0,100,a.jpg"), "data\n");
  assert.ok(r.standard.some((s) => s.id === "sh-20261218"));
});

test("standard sessions are bookable items: 45 EUR per person, 6 seats, table pricing; sheet rows only give the seats booked", async () => {
  const r = await load(mc(
    "sh-20261211,Row,Row,Row,11.12.2026,18:00-20:15,6,4,45,a.jpg",
    "sh-20200101,Old,Old,Old,01.01.2020,11:00-13:15,6,0,45,a.jpg"
  ));
  const it = r.items["sh-20261211"];
  assert.equal(it.priceCents, 4500);
  assert.equal(it.seatsFree, 2);
  assert.equal(it.maxQty, 2);
  assert.equal(it.pricing, "table");
  assert.deepEqual(it.tiersCents.slice(0, 7), [4500, 9000, 13500, 18000, 22500, 27000, null]);
  assert.equal(r.items["sw-20261211"].seatsFree, 6);
  assert.equal(r.items["sh-20200101"], undefined, "a past sheet row is no longer offered");
  assert.ok(!r.tabs.masterclass.rows.some((x) => /^s[hw]-/.test(x.id)), "never shown as a card");
  const s = r.standard.find((x) => x.id === "sh-20261211");
  assert.deepEqual(s, { id: "sh-20261211", kind: "sh", date: "2026-12-11", time: "18:00-20:15", priceCents: 4500, seatsTotal: 6, seatsFree: 2 });
});

test("local bookings (paid, not yet in the CSV) reduce the free seats", async () => {
  const first = await load(mc(OLD));
  assert.equal(first.items["sw-20261211"].seatsFree, 6);
  src.markBookedLocal([{ id: "sw-20261211", seats: 2 }], { now: () => NOW, sessionId: "cs_1" });
  const r = await src.getCatalogue({ env, fetchImpl: fetchOf(mc(OLD)), soldList: [], now: () => NOW });
  assert.equal(r.items["sw-20261211"].seatsFree, 4);
});

test("without the sheet (snapshot) no standard sessions are offered", async () => {
  src._reset();
  const r = await src.getCatalogue({ env: {}, soldList: [], now: () => NOW });
  assert.deepEqual(r.standard || [], []);
  assert.ok(!Object.keys(r.items).some((id) => /^s[hw]-/.test(id)));
});

test("checkout charges a standard session server-side: 3 persons = 135 EUR; more than the free seats is refused", async () => {
  const r = await load(mc(OLD, "sw-20261211,R,R,R,11.12.2026,18:00,6,4,45,a.jpg"));
  const body = (items) => ({ items, consents: { privacy: true, marketing_optout: false } });
  const ok = validateBody(body([{ id: "sh-20261211", quantity: 3 }]), r.items, []);
  const lines = buildLineItems(ok.items, r.items, "https://ceramicsdoronina.it", "it");
  assert.equal(lines[0].price_data.unit_amount * lines[0].quantity, 13500);
  assert.match(lines[0].price_data.product_data.name, /^Workshop di modellazione a mano - 11\.12\.2026 18:00 \(3 persone\)$/);
  assert.throws(() => validateBody(body([{ id: "sw-20261211", quantity: 3 }]), r.items, []), { name: "ValidationError" });
  assert.throws(() => validateBody(body([{ id: "sh-20261212", quantity: 1 }]), r.items, []), { name: "ValidationError" }, "a blocked date is not bookable");
});
