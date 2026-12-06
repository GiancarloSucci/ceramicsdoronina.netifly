// functions/_standard.js
// STANDARD workshops (hand-building "sh-YYYYMMDD" and pottery wheel "sw-YYYYMMDD"): virtual sessions generated
// from a fixed weekly schedule (Fri 18:00, Sat 11:00, Sun 11:00; 2h15; 45 EUR per person; 6 seats), paid 100%
// online through the normal checkout. They are NOT rows of the Google Sheet: a session only gets a row in the tab
// Masterclass (written by the Apps Script) when its first booking is paid, so the seats booked survive.
// The dates listed in the tab DateNoWorkshop of the sheet are blocked, even on a Friday/Saturday/Sunday. The leading underscore keeps Netlify from treating this file as a function.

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

// "12.12.2026", "12/12/2026", "2026-12-12" and written months ("12 dicembre 2026", "sab 12 dic 2026", "December 12, 2026" without
// the comma, "12 декабря 2026"): the month is recognised by its first three letters (it, en, ru).
const MONTHS = { gen: 1, jan: 1, янв: 1, feb: 2, фев: 2, mar: 3, мар: 3, apr: 4, апр: 4, mag: 5, may: 5, май: 5, мая: 5, giu: 6, jun: 6, июн: 6, lug: 7, jul: 7, июл: 7, ago: 8, aug: 8, авг: 8, set: 9, sep: 9, сен: 9, ott: 10, oct: 10, окт: 10, nov: 11, ноя: 11, dic: 12, dec: 12, дек: 12 };
const DATE_RE = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b|\b(\d{4})-(\d{1,2})-(\d{1,2})\b|(?<![\d\p{L}])(\d{1,2})\.?\s+(\p{L}{3,})\.?,?\s+(\d{4})(?!\d)|(\p{L}{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/gu;
const RANGE_SEP = /^\s*(?:-|\u2013|\u2014|\.\.\.|to|al|a|fino al)\s*$/i;
const MAX_RANGE_DAYS = 366;

// All the dates of ONE cell of the tab DateNoWorkshop, as "YYYYMMDD": every date written in it ("12.12.2026", "2026-12-12"),
// and a range "24.12.2026 - 26.12.2026" (also "to" / "al") expands to every day of it, ends included.
function datesIn(text) {
  const s = String(text == null ? "" : text);
  const found = [];
  let m;
  DATE_RE.lastIndex = 0;
  while ((m = DATE_RE.exec(s))) {
    let y, mo, d;
    if (m[3]) { y = +m[3]; mo = +m[2]; d = +m[1]; }
    else if (m[4]) { y = +m[4]; mo = +m[5]; d = +m[6]; }
    else if (m[7]) {
      mo = MONTHS[m[8].slice(0, 3).toLowerCase()];
      if (!mo) continue;
      y = +m[9]; d = +m[7];
    } else {
      // "December 25, 2026" (the way Google Sheets writes a long English date)
      mo = MONTHS[m[10].slice(0, 3).toLowerCase()];
      if (!mo) continue;
      y = +m[12]; d = +m[11];
    }
    const chk = new Date(Date.UTC(y, mo - 1, d, 12));
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) continue;
    found.push({ at: m.index, end: m.index + m[0].length, t: chk.getTime() });
  }
  const out = [];
  const key = (t) => { const x = new Date(t); return `${x.getUTCFullYear()}${pad(x.getUTCMonth() + 1)}${pad(x.getUTCDate())}`; };
  if (found.length === 2 && RANGE_SEP.test(s.slice(found[0].end, found[1].at)) && found[0].t <= found[1].t && (found[1].t - found[0].t) / 864e5 < MAX_RANGE_DAYS) {
    for (let t = found[0].t; t <= found[1].t; t += 864e5) out.push(key(t));
    return out;
  }
  for (const f of found) out.push(key(f.t));
  return out;
}

// Set of the blocked dates ("YYYYMMDD") of the tab DateNoWorkshop: rows = parsed CSV (array of arrays). The tab has no
// required header: every date found in any cell counts (headers and notes without a date are ignored).
function blockedDates(rows) {
  const out = new Set();
  for (const r of rows || []) for (const c of r) for (const k of datesIn(c)) out.add(k);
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

module.exports = { PRICE_CENTS, SEATS_TOTAL, HORIZON_DAYS, SLOTS, KINDS, isStandardId, dateKey, romeToday, datesIn, blockedDates, sessions, itemOf };
