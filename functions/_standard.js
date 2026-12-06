// functions/_standard.js
// STANDARD workshops (hand-building "sh-YYYYMMDD" and pottery wheel "sw-YYYYMMDD"): virtual sessions generated
// from a fixed weekly schedule (Fri 18:00, Sat 11:00, Sun 11:00; 2h15; 45 EUR per person; 6 seats), paid 100%
// online through the normal checkout. They are NOT rows of the Google Sheet: a session only gets a row in the tab
// Masterclass (written by the Apps Script) when its first booking is paid, so the seats booked survive.
// A date on which the sheet lists a SPECIAL workshop (any other Masterclass row) is blocked: it is booked as that
// special workshop only. The leading underscore keeps Netlify from treating this file as a function.

const PRICE_CENTS = 4500;
const SEATS_TOTAL = 6;
const HORIZON_DAYS = 90;
const TZ = "Europe/Rome";
const SLOTS = { 5: "18:00-20:15", 6: "11:00-13:15", 0: "11:00-13:15" }; // getUTCDay(): Fri, Sat, Sun
const KINDS = {
  sh: {
    image: "images/masterclass/handbuilding.jpg",
    name_it: "Workshop di modellazione a mano", name_en: "Hand-building workshop", name_ru: "Мастер-класс по ручной лепке",
  },
  sw: {
    image: "images/masterclass/wheel.jpg",
    name_it: "Workshop di ceramica al tornio", name_en: "Pottery wheel workshop", name_ru: "Мастер-класс на гончарном круге",
  },
};
const ID_RE = /^(sh|sw)-(\d{4})(\d{2})(\d{2})$/;
const pad = (n) => String(n).padStart(2, "0");

const isStandardId = (id) => ID_RE.test(String(id));

// "12.12.2026", "12/12/2026", "2026-12-12" (also inside longer text; the last date counts) -> "YYYYMMDD" or null.
function dateKey(text) {
  const s = String(text == null ? "" : text);
  const found = [];
  let m;
  const dmy = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/g;
  while ((m = dmy.exec(s))) found.push({ at: m.index, y: +m[3], m: +m[2], d: +m[1] });
  const iso = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g;
  while ((m = iso.exec(s))) found.push({ at: m.index, y: +m[1], m: +m[2], d: +m[3] });
  if (!found.length) return null;
  found.sort((a, b) => a.at - b.at);
  const f = found[found.length - 1];
  const chk = new Date(Date.UTC(f.y, f.m - 1, f.d));
  if (chk.getUTCFullYear() !== f.y || chk.getUTCMonth() !== f.m - 1 || chk.getUTCDate() !== f.d) return null;
  return `${f.y}${pad(f.m)}${pad(f.d)}`;
}

// Today in Europe/Rome as {y, m, d}.
function romeToday(nowMs) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(nowMs));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

// Dates (YYYYMMDD) of the special workshops of the sheet: every row of the Masterclass tab that is not a standard one.
function specialDates(rows) {
  const out = new Set();
  for (const r of rows || []) {
    if (isStandardId(r.id)) continue;
    const k = dateKey(r.row && r.row.date);
    if (k) out.add(k);
  }
  return out;
}

// Sessions from tomorrow to HORIZON_DAYS ahead on Fri/Sat/Sun, minus the blocked dates:
// [{id, kind, date: "YYYY-MM-DD", time, ...}] sorted by date, then kind (sh before sw).
function sessions(nowMs, blocked) {
  const t = romeToday(nowMs);
  const out = [];
  for (let i = 1; i <= HORIZON_DAYS; i++) {
    const d = new Date(Date.UTC(t.y, t.m - 1, t.d + i, 12));
    const time = SLOTS[d.getUTCDay()];
    if (!time) continue;
    const key = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
    if (blocked && blocked.has(key)) continue;
    const date = `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}`;
    for (const kind of ["sh", "sw"]) out.push({ id: `${kind}-${key}`, kind, date, time });
  }
  return out;
}

// Catalogue item of one session (same shape as a validated seat-schema row). `booked` = seats already booked.
function itemOf(s, booked) {
  const k = KINDS[s.kind];
  const seatsBooked = Math.max(0, booked || 0);
  const seatsFree = Math.max(0, SEATS_TOTAL - seatsBooked);
  const tiersCents = Array.from({ length: 20 }, (_, i) => (i < SEATS_TOTAL ? PRICE_CENTS * (i + 1) : null));
  return {
    type: "digital", name_it: k.name_it, name_en: k.name_en, name_ru: k.name_ru,
    priceCents: PRICE_CENTS, image: k.image, maxQty: Math.min(seatsFree, SEATS_TOTAL), sold: seatsFree === 0,
    tiersCents, seatsTotal: SEATS_TOTAL, seatsBooked, seatsFree, pricing: "table", tracked: true, maxGroup: SEATS_TOTAL,
    standard: { date: s.date, time: s.time },
  };
}

module.exports = { PRICE_CENTS, SEATS_TOTAL, HORIZON_DAYS, SLOTS, KINDS, isStandardId, dateKey, romeToday, specialDates, sessions, itemOf };
