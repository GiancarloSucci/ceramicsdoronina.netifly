// Reference copy of the Google Apps Script bound to the catalogue Google Sheet (documentation:
// the live copy is pasted in Extensions > Apps Script; keep both in sync).
// Web app: Execute as Me, Who has access: Anyone. Script property SECRET must equal
// CATALOGUE_WRITE_SECRET in Netlify. Contract v5 (v4 + oversold):
//   POST {"secret": "...", "session_id": "cs_...", "ids": ["v3", ...], "bookings": [{"id": "mc1", "seats": 2}, ...],
//         "customer": {"email", "name", "phone", "locale": "it|en|ru", "billing": {line1,line2,city,postal_code,state,country},
//                      "shipping": {name,line1,line2,city,postal_code,state,country}},        (customer: optional, all fields optional)
//         "order": {"total_cents", "currency", "created_iso", "lines": [{"id","kind":"vasi|masterclass|certificati","name","quantity","seats?","amount_cents"}]},
//         "consent": {"privacy": true, "email_marketing": true, "other_channels": false, "third_party": false,
//                     "privacy_version": "2026-11-04", "at": "ISO"}}   (order, consent: optional)
//   -> {"ok":true,"version":11,"sheet":"Vasi","marked":[...],"oversold":["v3"],
//       "booked":[{"id":"mc1","seats":2,"booked_after":2,"total":8,"overbooked":false,"duplicate":false,
//                  "calendar":{"status":"created|exists|skipped|failed","reason":"..."}}],
//       "orders":{"status":"ok|skipped|failed","reason":"...","rows":3}}
//    | {"ok":false,"error":"forbidden|bad_json|bad_ids|bad_sheet|bad_columns|bad_orders|bad_bookings"}
// ids: unique pieces, marked venduto = 'si' in the tab Vasi. `oversold` lists the ids that were ALREADY 'si' before this session
// marked them, i.e. someone else got the piece first (two customers paid for the same unique piece): the owner must refund this
// order. A Stripe retry of the same session is not a second sale: the tab Ordini remembers (session_id, id) for pieces too (seats
// cell 0, or the text 'oversold' when the session was flagged, so a retry repeats the warning if the first reply never arrived).
// Without session_id the sale cannot be told from a retry, so nothing is flagged. bookings: in the tab Masterclass the column
// seats_booked of the row with that id grows by `seats` (blank = 0), once per (session_id, id): the tab
// Ordini (created if missing; session_id, item_id, seats, at, event_id) remembers what was applied, so a Stripe
// retry reports duplicate:true and changes nothing. overbooked = booked_after > seats_total (a number; blank = unlimited): the booking
// is still recorded and the owner is told to refund or move it.
// ORDER LOG (v4): when `order` is sent, one row per order line goes to the PRIVATE tabs Ordini_Vasi, Ordini_Masterclass and
// Ordini_Certificati (created on first use) with the whole customer record (name, email, phone, billing and shipping address),
// the privacy consent and the marketing opposition. These tabs live ONLY in a separate spreadsheet, never in this one (this one
// may be published to the web): script property ORDERS_SPREADSHEET_ID names it (openById); when the property is missing the script
// creates a file named 'Ceramics Doronina - Ordini' in the owner's My Drive (private by default), stores its id in that property and
// logs its URL with Logger.log only. If that file cannot be opened or created the reply says orders failed (orders_sheet_unavailable);
// the order is never written to the bound spreadsheet. Never share that file publicly or publish it to the web.
// First columns of every order tab: data_ora, session_id, tipo, nome, email, telefono, consenso_email, consenso_altri_canali,
// consenso_terzi, consenso_ordine (SI/NO each). consenso_email = NO is highlighted light red, consenso_altri_canali / consenso_terzi = SI
// light green; basic filter on the header. authorize() creates the orders file AND the three tabs (header bold, frozen, filtered) and
// removes the empty default first sheet, so the owner sees the finished file before the first order; creating a tab on the first
// order stays as a fallback. A tab whose header differs from the expected one is never written to: orders failed, reason
// orders_layout_outdated (delete the old order tabs and run authorize again).
// A line already logged for (session_id, item_id) is skipped, so a Stripe retry never duplicates rows. Text cells that start with
// = + - @ (or a tab/CR) get a leading apostrophe so a customer cannot plant a spreadsheet formula. A problem with the order
// log never undoes marking or booking: it is reported in `orders`. `order` missing (older Netlify function) = orders skipped.
// Calendar: every booking gets ITS OWN event in the owner's calendar (never added to another booking's event),
// inviting the customer and the colleagues in the script property OWNER_GUEST_EMAIL (comma separated). Guests
// cannot see each other. A calendar problem never undoes the booking: it is reported in `calendar`. A retry of a
// booking whose event_id is still empty tries again. Run authorize() once from the editor to grant the permission.
// The Netlify function trusts an ok reply only when it names the sheet "Vasi" and, when bookings were
// sent, version 2 or later (an older script replies without them and is reported as "script_outdated").
var SHEET_NAME = 'Vasi'; // tab holding the vases
var ID_HEADER = 'id'; // column used to find the row
var SOLD_HEADER = 'venduto'; // column that receives the sold marker
var SOLD_VALUE = 'si';
var MC_SHEET_NAME = 'Masterclass'; // tab holding the workshops
var SEATS_BOOKED_HEADER = 'seats_booked'; // column that receives the booked seats
var SEATS_TOTAL_HEADER = 'seats_total';
var ORDERS_SHEET_NAME = 'Ordini'; // idempotency log: one row per applied booking
var ORDERS_HEADERS = ['session_id', 'item_id', 'seats', 'at', 'event_id'];
var OVERSOLD_MARK = 'oversold'; // text in the seats cell of the Ordini row of a piece that was already sold
var EVENT_ID_COL = 5; // 1-based column of event_id in Ordini
var TIME_ZONE = 'Europe/Rome';
var DEFAULT_DURATION_MS = 2 * 3600 * 1000; // a single time 'HH:MM' lasts 2 hours
var EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
var LOCALES = ['it', 'en', 'ru'];
var MAX_EMAIL = 254;
var MAX_NAME = 100;
var MAX_FIELD = 200; // any other customer or order text
var MAX_LINES = 50; // order lines per call
var ORDER_TABS = { vasi: 'Ordini_Vasi', masterclass: 'Ordini_Masterclass', certificati: 'Ordini_Certificati' };
var ORDERS_FILE_NAME = 'Ceramics Doronina - Ordini';
var ORDERS_ID_PROPERTY = 'ORDERS_SPREADSHEET_ID';
var ORDER_HEADERS = ['data_ora', 'session_id', 'tipo', 'nome', 'email', 'telefono', 'consenso_email', 'consenso_altri_canali', 'consenso_terzi', 'consenso_ordine',
  'item_id', 'prodotto', 'quantita', 'persone', 'importo_riga', 'valuta', 'totale_ordine',
  'fatt_indirizzo', 'fatt_cap', 'fatt_citta', 'fatt_provincia', 'fatt_paese',
  'sped_nome', 'sped_indirizzo', 'sped_cap', 'sped_citta', 'sped_provincia', 'sped_paese',
  'lingua', 'versione_informativa', 'data_consenso', 'calendar_event_id'];
var SESSION_COL = 2; // 1-based columns used for idempotency
var ITEM_COL = 11;
var EMAIL_COL = 7; // consenso_email; consenso_altri_canali = 8, consenso_terzi = 9, consenso_ordine = 10
var NO_COLOR = '#fde2e2'; // consenso_email = NO
var YES_COLOR = '#e2f3e2'; // consenso_altri_canali / consenso_terzi = SI
var DEFAULT_SHEET_NAMES = ['Foglio1', 'Sheet1', 'Foglio 1', 'Sheet 1', 'Лист1'];
var PHONE_COL = 6; // 1-based column of telefono: plain-text format so a leading + or 0 survives
var ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
var MAX_ITEMS = 30; // cap on ids and on bookings per call
var MAX_SEATS = 999; // persons in ONE booking (1..999; linear pricing is not limited to 20)
var VERSION = 17; // Version

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return out_({ ok: false, error: 'bad_json' });
  }
  var secret = PropertiesService.getScriptProperties().getProperty('SECRET');
  if (!secret || !body || body.secret !== secret) return out_({ ok: false, error: 'forbidden' });
  if (body.action === 'admin_allowlist') return out_({ ok: true, version: VERSION, allow: adminAllowlist_() });
  if (body.action === 'admin_orders') return out_({ ok: true, version: VERSION, orders: adminOrders_() });
  if (body.action === 'admin_stats') return out_({ ok: true, version: VERSION, stats: adminStats_() });
  if (body.action === 'admin_catalogue') return out_({ ok: true, version: VERSION, catalogue: adminCatalogue_() });
  if (body.action === 'admin_save') return out_(adminSave_(body));
  if (body.action === 'admin_nodates_read') return out_({ ok: true, version: VERSION, cells: adminNoDatesRead_() });
  if (body.action === 'admin_nodates_write') return out_(adminNoDatesWrite_(body));
  if (body.action === 'admin_visibility') return out_(adminVisibility_(body));
  var ids = body.ids === undefined ? [] : body.ids;
  if (!Array.isArray(ids) || ids.length > MAX_ITEMS || !ids.every(validId_)) return out_({ ok: false, error: 'bad_ids' });
  var bookings = body.bookings === undefined ? [] : body.bookings;
  if (!Array.isArray(bookings) || bookings.length > MAX_ITEMS || !bookings.every(validBooking_)) return out_({ ok: false, error: 'bad_bookings' });
  if (bookings.length && (typeof body.session_id !== 'string' || !body.session_id || body.session_id.length > 200)) return out_({ ok: false, error: 'bad_bookings' });

  var customer = cleanCustomer_(body.customer);
  var order = body.order === undefined ? undefined : cleanOrder_(body.order); // null = malformed
  var consent = cleanConsent_(body.consent);

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActive();
    var sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) return out_({ ok: false, error: 'bad_sheet' });
    var marked = [];
    var oversold = [];
    if (ids.length) {
      var data = sheet.getDataRange().getValues();
      var idCol = data[0].indexOf(ID_HEADER);
      var soldCol = data[0].indexOf(SOLD_HEADER);
      if (idCol < 0 || soldCol < 0) return out_({ ok: false, error: 'bad_columns' });
      // The idempotency log tells a retry of this session from a second sale; a log problem only disables the detection.
      var log = typeof body.session_id === 'string' && body.session_id && body.session_id.length <= 200 ? openLog_(ss) : { error: 'no_session' };
      for (var i = 1; i < data.length; i++) {
        var pid = String(data[i][idCol]);
        if (ids.indexOf(pid) < 0) continue;
        var wasSold = String(data[i][soldCol]).trim().toLowerCase() === SOLD_VALUE;
        sheet.getRange(i + 1, soldCol + 1).setValue(SOLD_VALUE);
        marked.push(pid);
        if (log.error) continue;
        var key = body.session_id + '|' + pid;
        var seen = log.done[key];
        if (seen) {
          if (seen.seats === OVERSOLD_MARK) oversold.push(pid);
        } else {
          log.sheet.appendRow([body.session_id, pid, wasSold ? OVERSOLD_MARK : 0, new Date().toISOString(), '']);
          log.done[key] = { row: log.next++, event: '', seats: wasSold ? OVERSOLD_MARK : '0' };
          if (wasSold) oversold.push(pid);
        }
      }
    }
    var booked = [];
    var events = {};
    if (bookings.length) {
      var res = book_(ss, String(body.session_id), bookings, customer);
      if (res.error) return out_({ ok: false, error: res.error });
      booked = res.booked;
      events = res.events;
    }
    var orders = order === undefined ? { status: 'skipped', reason: 'no_order', rows: 0 } : logOrder_(body.session_id, order, customer, consent, events);
    var reply = { ok: true, version: VERSION, sheet: SHEET_NAME, marked: marked, oversold: oversold, booked: booked, orders: orders };
    if (body.certificates !== undefined) reply.certificates = issueCertificates_(body.session_id, body.certificates, customer);
    return out_(reply);
  } finally {
    lock.releaseLock();
  }
}

function validId_(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

// Customer data goes into the calendar event (email, name, locale) and, with `order`, into the PRIVATE order tabs.
// Never logged, never written to the catalogue tabs.
function cleanCustomer_(c) {
  c = c && typeof c === 'object' ? c : {};
  var str = function (v, max) {
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  };
  var addr = function (a, withName) {
    a = a && typeof a === 'object' ? a : {};
    var o = {};
    ['line1', 'line2', 'city', 'postal_code', 'state', 'country'].concat(withName ? ['name'] : []).forEach(function (k) {
      o[k] = str(a[k], MAX_FIELD);
    });
    return o;
  };
  return {
    email: str(c.email, MAX_EMAIL), name: str(c.name, MAX_NAME), locale: LOCALES.indexOf(c.locale) >= 0 ? c.locale : 'it',
    phone: str(c.phone, MAX_FIELD), billing: addr(c.billing, false), shipping: addr(c.shipping, true)
  };
}

// {total_cents, currency, created_iso, lines:[{id, kind, name, quantity, seats, amount_cents}]} or null when malformed
// (not an object, lines not an array, more than MAX_LINES). `skipped` counts the lines that were dropped as invalid.
function cleanOrder_(o) {
  if (!o || typeof o !== 'object' || !Array.isArray(o.lines) || o.lines.length > MAX_LINES) return null;
  var int = function (v, max) {
    return typeof v === 'number' && v % 1 === 0 && v >= 0 && v <= max ? v : 0;
  };
  var lines = [];
  var skipped = 0;
  o.lines.forEach(function (l) {
    if (!l || typeof l !== 'object' || !validId_(l.id) || !ORDER_TABS.hasOwnProperty(l.kind)) {
      skipped++;
      return;
    }
    lines.push({
      id: l.id, kind: l.kind, name: typeof l.name === 'string' ? l.name.trim().slice(0, MAX_FIELD) : '',
      quantity: Math.max(1, int(l.quantity, 1000000)), seats: int(l.seats, MAX_SEATS), amount_cents: int(l.amount_cents, 1000000000)
    });
  });
  return {
    total_cents: int(o.total_cents, 1000000000), currency: typeof o.currency === 'string' ? o.currency.trim().slice(0, 10).toUpperCase() : '',
    created_iso: typeof o.created_iso === 'string' ? o.created_iso.trim().slice(0, 40) : '', lines: lines, skipped: skipped
  };
}

// Consent record: privacy (order processing), email (email marketing), channels (other channels), third (third parties).
// A payload from the previous contract (marketing_optout, no email_marketing) maps to email = not objected.
function cleanConsent_(c) {
  c = c && typeof c === 'object' ? c : {};
  var str = function (v) {
    return typeof v === 'string' ? v.trim().slice(0, 40) : '';
  };
  var email = c.email_marketing !== undefined ? c.email_marketing === true : c.marketing_optout !== undefined ? c.marketing_optout === false : false;
  return { privacy: c.privacy === true, email: email, channels: c.other_channels === true, third: c.third_party === true, version: str(c.privacy_version), at: str(c.at) };
}

function validBooking_(b) {
  return b && typeof b === 'object' && validId_(b.id) && typeof b.seats === 'number' && b.seats % 1 === 0 && b.seats >= 1 && b.seats <= MAX_SEATS;
}

// The idempotency tab Ordini (created if missing): {sheet, done, next} or {error:'bad_orders'}. done maps 'session|item' to
// {row, event, seats} (seats as text); next is the first free row. Call inside the script lock.
function openLog_(ss) {
  var orders = ss.getSheetByName(ORDERS_SHEET_NAME);
  if (!orders) {
    orders = ss.insertSheet(ORDERS_SHEET_NAME);
    orders.appendRow(ORDERS_HEADERS);
  }
  var odata = orders.getDataRange().getValues();
  var head = odata[0].join(',');
  var legacy = ORDERS_HEADERS.slice(0, 4).join(',');
  if (head === legacy) orders.getRange(1, EVENT_ID_COL).setValue(ORDERS_HEADERS[4]); // migration: v2 tab had no event_id
  else if (head !== ORDERS_HEADERS.join(',')) return { error: 'bad_orders' };
  var done = {};
  for (var j = 1; j < odata.length; j++) done[String(odata[j][0]) + '|' + String(odata[j][1])] = { row: j + 1, event: String(odata[j][4] || ''), seats: String(odata[j][2]) };
  return { sheet: orders, done: done, next: odata.length + 1 };
}

// STANDARD workshops: sessions 'sh-YYYYMMDD' (hand-building) and 'sw-YYYYMMDD' (pottery wheel) are generated by the Netlify
// function, not typed in the sheet. The first paid booking of one adds its row to the tab Masterclass (so seats_booked and
// the calendar event work like for any workshop); only Fri 18:00 and Sat/Sun 11:00 sessions are accepted.
var STD_RE = /^(sh|sw)-(\d{4})(\d{2})(\d{2})$/;
var STD_KINDS = {
  sh: { it: 'Workshop di modellazione a mano', en: 'Hand-building workshop', ru: 'Мастер-класс по ручной лепке', img: 'handbuilding.jpg' },
  sw: { it: 'Workshop di ceramica al tornio', en: 'Pottery wheel workshop', ru: 'Мастер-класс на гончарном круге', img: 'wheel.jpg' }
};
var STD_TIMES = { 5: '18:00-20:15', 6: '11:00-13:15', 0: '11:00-13:15' }; // getUTCDay(): Fri, Sat, Sun
var STD_SEATS = 6;
var STD_PRICE = 45;

// Appends the row of a standard session to `data` (the values of the tab) and to the sheet; returns its index in `data`, or -1.
function addStandardRow_(mc, data, id) {
  var m = STD_RE.exec(id);
  if (!m) return -1;
  var y = +m[2], mo = +m[3], d = +m[4];
  var day = new Date(Date.UTC(y, mo - 1, d, 12));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return -1;
  var time = STD_TIMES[day.getUTCDay()];
  if (!time) return -1;
  var k = STD_KINDS[m[1]];
  var values = {
    id: id, name_it: k.it, name_en: k.en, name_ru: k.ru,
    date: pad_(d) + '.' + pad_(mo) + '.' + y, time: time, level: 'Beginner',
    seats_total: STD_SEATS, seats_booked: 0, price_1: STD_PRICE, img1: k.img
  };
  var head = data[0];
  var row = head.map(function (h) { return values.hasOwnProperty(h) ? values[h] : ''; });
  var at = mc.getLastRow() + 1;
  ['date', 'time'].forEach(function (h) {
    var c = head.indexOf(h);
    if (c >= 0) mc.getRange(at, c + 1).setNumberFormat('@'); // plain text: the sheet must not turn '11.12.2026' into a date
  });
  mc.getRange(at, 1, 1, row.length).setValues([row]);
  data.push(row);
  return data.length - 1;
}

// Applies the bookings (call inside the script lock). Returns {booked: [...]} or {error}.
// A booking whose id is not in the tab Masterclass is simply not reported: the function then tells the owner.
function book_(ss, sessionId, bookings, customer) {
  var mc = ss.getSheetByName(MC_SHEET_NAME);
  if (!mc) return { error: 'bad_sheet' };
  var data = mc.getDataRange().getValues();
  var idCol = data[0].indexOf(ID_HEADER);
  var bookedCol = data[0].indexOf(SEATS_BOOKED_HEADER);
  var totalCol = data[0].indexOf(SEATS_TOTAL_HEADER);
  if (idCol < 0 || bookedCol < 0) return { error: 'bad_columns' };
  var lg = openLog_(ss);
  if (lg.error) return { error: lg.error };
  var orders = lg.sheet;
  var done = lg.done; // session|item -> {row: sheet row in Ordini, event: event_id or '', seats}
  var nextRow = lg.next;
  var disp = null; // display values of the tab Masterclass, read once and only when an event is needed
  var eventFor = function (rowIdx, b) {
    if (!disp) disp = mc.getDataRange().getDisplayValues();
    return createEvent_(disp, rowIdx, b, sessionId, customer);
  };
  var booked = [];
  var events = {}; // booking id -> calendar event id, for the order log
  for (var k = 0; k < bookings.length; k++) {
    var b = bookings[k];
    var row = -1;
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][idCol]) === b.id) {
        row = i;
        break;
      }
    }
    if (row < 0) row = addStandardRow_(mc, data, b.id);
    if (row < 0) continue;
    // seats_total blank (or no such column) means unlimited, as in the Netlify function: total null, never overbooked;
    // any other non-number: unknown (null too)
    var cell = totalCol >= 0 ? data[row][totalCol] : '';
    var total = typeof cell === 'number' ? cell : null;
    var current = Number(data[row][bookedCol]);
    if (isNaN(current)) current = 0; // blank or text counts as 0
    var prev = done[sessionId + '|' + b.id];
    if (prev) {
      var cal;
      if (prev.event) cal = { status: 'exists' };
      else {
        cal = eventFor(row, b); // a failed first attempt is retried here
        if (cal.eventId) {
          orders.getRange(prev.row, EVENT_ID_COL).setValue(cal.eventId);
          prev.event = cal.eventId;
        }
      }
      if (prev.event) events[b.id] = prev.event;
      booked.push({ id: b.id, seats: b.seats, booked_after: current, total: total, overbooked: total !== null && current > total, duplicate: true, calendar: publicCal_(cal) });
      continue;
    }
    var after = current + b.seats;
    mc.getRange(row + 1, bookedCol + 1).setValue(after);
    data[row][bookedCol] = after; // the same id twice in one call adds up
    orders.appendRow([sessionId, b.id, b.seats, new Date().toISOString(), '']);
    var entry = { row: nextRow++, event: '' };
    done[sessionId + '|' + b.id] = entry;
    var made = eventFor(row, b); // after the booking is recorded: a calendar problem never undoes it
    if (made.eventId) {
      orders.getRange(entry.row, EVENT_ID_COL).setValue(made.eventId);
      entry.event = made.eventId;
    }
    if (entry.event) events[b.id] = entry.event;
    booked.push({ id: b.id, seats: b.seats, booked_after: after, total: total, overbooked: total !== null && after > total, duplicate: false, calendar: publicCal_(made) });
  }
  return { booked: booked, events: events };
}

// Plain text cell: a leading = + - @ (or tab/CR) would be read as a formula, so it gets an apostrophe (consumed by Sheets, not shown).
function safeText_(v) {
  v = v === null || v === undefined ? '' : String(v);
  return /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

// The separate, private spreadsheet holding the order tabs (never the bound one). ORDERS_SPREADSHEET_ID when set; otherwise it is
// created once in the owner's My Drive, its id stored in that property and its URL logged with Logger.log only. `locked`: the caller
// already holds the script lock (doPost); otherwise (authorize) the lock is taken here, so two concurrent calls never create two files.
function ordersSpreadsheet_(locked) {
  var props = PropertiesService.getScriptProperties();
  var open = function (id) {
    return SpreadsheetApp.openById(String(id).trim());
  };
  var id = props.getProperty(ORDERS_ID_PROPERTY);
  if (id) return open(id);
  var lock = locked ? null : LockService.getScriptLock();
  if (lock) lock.waitLock(10000);
  try {
    id = props.getProperty(ORDERS_ID_PROPERTY); // another call may have created it while we waited
    if (id) return open(id);
    var created = SpreadsheetApp.create(ORDERS_FILE_NAME);
    props.setProperty(ORDERS_ID_PROPERTY, created.getId());
    Logger.log('Orders spreadsheet created (private, in My Drive): ' + created.getUrl());
    return created;
  } finally {
    if (lock) lock.releaseLock();
  }
}

function joinAddress_(a) {
  return [a.line1, a.line2].filter(function (x) { return x; }).join(', ');
}

// Returns the order tab `name` of `target`, creating it (header bold, frozen, filtered) when it does not exist or is empty.
// {sh, layout:'ok'|'outdated'}: a tab whose header row differs from ORDER_HEADERS is left alone.
function ensureOrderTab_(target, name) {
  var sh = target.getSheetByName(name);
  var data = sh ? sh.getDataRange().getValues() : [];
  if (!sh) sh = target.insertSheet(name);
  if (!data.length || !data[0].length) {
    sh.getRange(1, 1, 1, ORDER_HEADERS.length).setValues([ORDER_HEADERS]);
    sh.getRange(1, 1, 1, ORDER_HEADERS.length).setFontWeight('bold');
    sh.setFrozenRows(1);
    try {
      sh.getRange(1, 1, sh.getMaxRows(), ORDER_HEADERS.length).createFilter(); // filter on the header row (covers the rows below)
    } catch (err) {
      // a missing filter is only cosmetic
    }
    return { sh: sh, data: [ORDER_HEADERS], layout: 'ok' };
  }
  return { sh: sh, data: data, layout: data[0].join(',') === ORDER_HEADERS.join(',') ? 'ok' : 'outdated' };
}

// Deletes the empty default first sheet (Foglio1 / Sheet1) of a freshly created file, only when other sheets exist.
function removeDefaultSheet_(target) {
  try {
    var sheets = target.getSheets();
    if (sheets.length < 2) return;
    sheets.forEach(function (sh) {
      if (DEFAULT_SHEET_NAMES.indexOf(sh.getName()) >= 0 && sh.getLastRow() === 0 && target.getSheets().length > 1) target.deleteSheet(sh);
    });
  } catch (err) {
    // cosmetic only
  }
}

// Writes one row per order line in the private tab of its kind. Never throws; returns {status, reason?, rows}:
//   ok (all lines logged or already there; reason 'partial' when some line was dropped or failed), skipped (nothing to log), failed.
// `rows` counts the lines that are in the tabs after the call (new ones and the ones a retry found already there).
function logOrder_(sessionId, order, customer, consent, events) {
  try {
    if (!order) return { status: 'failed', reason: 'bad_order', rows: 0 };
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) return { status: 'failed', reason: 'bad_order', rows: 0 };
    if (!order.lines.length) return { status: 'skipped', reason: 'no_lines', rows: 0 };
    var target;
    try {
      target = ordersSpreadsheet_(true); // called inside doPost's script lock
    } catch (err) {
      return { status: 'failed', reason: 'orders_sheet_unavailable', rows: 0 };
    }
    var kinds = Object.keys(ORDER_TABS).filter(function (kind) {
      return order.lines.some(function (l) { return l.kind === kind; });
    });
    var tabs = {};
    for (var t = 0; t < kinds.length; t++) {
      var tab = ensureOrderTab_(target, ORDER_TABS[kinds[t]]);
      if (tab.layout !== 'ok') return { status: 'failed', reason: 'orders_layout_outdated', rows: 0 }; // nothing is written
      tabs[kinds[t]] = tab;
    }
    var rows = 0;
    var failed = order.skipped;
    var when = order.created_iso || new Date().toISOString();
    var money = function (cents) {
      return cents / 100;
    };
    kinds.forEach(function (kind) {
      var mine = order.lines.filter(function (l) { return l.kind === kind; });
      try {
        var sh = tabs[kind].sh;
        var data = tabs[kind].data;
        var done = {};
        for (var i = 1; i < data.length; i++) done[String(data[i][SESSION_COL - 1]) + '|' + String(data[i][ITEM_COL - 1])] = true;
        var fresh = [];
        mine.forEach(function (l) {
          var key = sessionId + '|' + l.id;
          if (done[key]) {
            rows++; // retry: already logged
            return;
          }
          done[key] = true; // the same id twice in one call is logged once
          var b = customer.billing;
          var sp = customer.shipping;
          var text = safeText_;
          var yn = function (v) {
            return v ? 'SI' : 'NO';
          };
          fresh.push([
            text(when), text(sessionId), text(kind), text(customer.name), text(customer.email), customer.phone, yn(consent.email), yn(consent.channels), yn(consent.third), yn(consent.privacy),
            text(l.id), text(l.name), l.quantity, l.seats || '', money(l.amount_cents), text(order.currency), money(order.total_cents),
            text(joinAddress_(b)), text(b.postal_code), text(b.city), text(b.state), text(b.country),
            text(sp.name), text(joinAddress_(sp)), text(sp.postal_code), text(sp.city), text(sp.state), text(sp.country),
            text(customer.locale), text(consent.version), text(consent.at), text(events[l.id] || '')
          ]);
        });
        if (fresh.length) {
          var first = sh.getLastRow() + 1;
          // the phone column is plain text (keeps +39 and leading zeros, never a formula); the value is written as is, without apostrophe
          sh.getRange(first, PHONE_COL, fresh.length, 1).setNumberFormat('@');
          fresh.forEach(function (r) {
            if (/^[=@\t\r]/.test(r[PHONE_COL - 1])) r[PHONE_COL - 1] = "'" + r[PHONE_COL - 1];
          });
          sh.getRange(first, 1, fresh.length, ORDER_HEADERS.length).setValues(fresh);
          fresh.forEach(function (r, k) {
            if (r[EMAIL_COL - 1] === 'NO') sh.getRange(first + k, EMAIL_COL, 1, 1).setBackground(NO_COLOR); // no email contact allowed: clearly visible
            if (r[EMAIL_COL] === 'SI') sh.getRange(first + k, EMAIL_COL + 1, 1, 1).setBackground(YES_COLOR); // other channels allowed
            if (r[EMAIL_COL + 1] === 'SI') sh.getRange(first + k, EMAIL_COL + 2, 1, 1).setBackground(YES_COLOR); // third parties allowed
          });
          rows += fresh.length;
        }
      } catch (err) {
        failed += mine.length;
      }
    });
    if (failed && !rows) return { status: 'failed', reason: 'write_error', rows: 0 };
    var res = { status: 'ok', rows: rows };
    if (failed) res.reason = 'partial';
    return res;
  } catch (err) {
    return { status: 'failed', reason: 'write_error', rows: 0 };
  }
}

function publicCal_(c) {
  return c.reason ? { status: c.status, reason: c.reason } : { status: c.status };
}

// Owner colleagues invited to every event: script property OWNER_GUEST_EMAIL, comma separated, each validated.
function ownerGuests_() {
  var raw = PropertiesService.getScriptProperties().getProperty('OWNER_GUEST_EMAIL') || '';
  return raw.split(',').map(function (x) { return x.trim(); }).filter(function (x) { return EMAIL_RE.test(x); });
}

// Day-first dates (dd.mm.yyyy, dd/mm/yyyy, dd-mm-yyyy) or yyyy-mm-dd -> {y, m, d}, null when unparsable.
function parseDay_(text) {
  var m = /^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/.exec(text);
  var y, mo, d;
  if (m) {
    d = +m[1]; mo = +m[2]; y = +m[3];
  } else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text))) {
    y = +m[1]; mo = +m[2]; d = +m[3];
  } else return null;
  var check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return { y: y, m: mo, d: d };
}

// 'HH:MM-HH:MM' (hyphen or en/em dash, spaces allowed) or 'HH:MM' -> {start: [h, m], end: [h, m] | null}
function parseTimes_(text) {
  var m = /^(\d{1,2}):(\d{2})(?:\s*[-\u2013\u2014]\s*(\d{1,2}):(\d{2}))?$/.exec(text);
  if (!m) return null;
  var t = { start: [+m[1], +m[2]], end: m[3] === undefined ? null : [+m[3], +m[4]] };
  var okTime = function (x) { return !x || (x[0] < 24 && x[1] < 60); };
  return okTime(t.start) && okTime(t.end) ? t : null;
}

function pad_(n) {
  return (n < 10 ? '0' : '') + n;
}

function parseLocal_(day, hm) {
  return Utilities.parseDate(day.y + '-' + pad_(day.m) + '-' + pad_(day.d) + ' ' + pad_(hm[0]) + ':' + pad_(hm[1]), TIME_ZONE, 'yyyy-MM-dd HH:mm');
}

function personsLabel_(n, locale) {
  if (locale === 'en') return n === 1 ? '1 person' : n + ' people';
  if (locale === 'ru') {
    // general Russian plural rule: n%10 and n%100 (1, 21, 101 singular; 2-4, 22-24 paucal; 5-20, 11-14, 25-30 genitive plural)
    var m10 = n % 10;
    var m100 = n % 100;
    return n + (m10 === 1 && m100 !== 11 ? ' \u0447\u0435\u043b\u043e\u0432\u0435\u043a' : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? ' \u0447\u0435\u043b\u043e\u0432\u0435\u043a\u0430' : ' \u0447\u0435\u043b\u043e\u0432\u0435\u043a');
  }
  return n === 1 ? '1 persona' : n + ' persone';
}

// Creates the event of ONE booking in the owner's calendar (never touches an existing event, so independent groups
// never see each other). Never throws. Returns {status: created|skipped|failed, reason?, eventId?}.
function createEvent_(disp, rowIdx, b, sessionId, customer) {
  try {
    var cell = function (header) {
      var c = disp[0].indexOf(header);
      return c < 0 ? '' : String(disp[rowIdx][c]).trim();
    };
    var day = parseDay_(cell('date'));
    var times = parseTimes_(cell('time'));
    if (!day || !times) return { status: 'skipped', reason: 'bad_date' };
    var start = parseLocal_(day, times.start);
    var end = times.end ? parseLocal_(day, times.end) : new Date(start.getTime() + DEFAULT_DURATION_MS);
    if (end.getTime() <= start.getTime()) return { status: 'skipped', reason: 'bad_date' };
    if (start.getTime() <= Date.now()) return { status: 'skipped', reason: 'date_in_past' };

    var loc = customer.locale;
    var name = cell('name_' + loc) || cell('name_it') || cell('name_en') || cell('name_ru') || b.id;
    var title = name + ' (' + personsLabel_(b.seats, loc) + ')';
    var description = ['Masterclass: ' + b.id, 'Persons: ' + b.seats];
    if (customer.name) description.push('Customer: ' + customer.name);
    if (customer.email) description.push('Email: ' + customer.email);
    description.push('Booking reference: ' + sessionId.slice(-8));

    var guests = [];
    var notes = [];
    if (EMAIL_RE.test(customer.email)) guests.push(customer.email);
    else notes.push(customer.email ? 'customer_email_invalid' : 'no_customer_email');
    var owners = ownerGuests_();
    if (!owners.length) notes.unshift('owner_guest_missing');
    owners.forEach(function (g) {
      var dup = guests.some(function (x) { return x.toLowerCase() === g.toLowerCase(); });
      if (!dup) guests.push(g);
    });

    var calId = PropertiesService.getScriptProperties().getProperty('CALENDAR_ID');
    var cal = calId ? CalendarApp.getCalendarById(calId) : CalendarApp.getDefaultCalendar();
    var event = cal.createEvent(title, start, end, { guests: guests.join(','), sendInvites: true, description: description.join('\n') });
    var eventId = event.getId();
    try {
      event.setGuestsCanSeeGuests(false);
      event.setGuestsCanInviteOthers(false);
      event.setGuestsCanModify(false);
    } catch (err) {
      notes.push('privacy_flags_failed'); // the event exists and is recorded; the owner can set them by hand
    }
    var res = { status: 'created', eventId: eventId };
    if (notes.length) res.reason = notes.join(',');
    return res;
  } catch (err) {
    return { status: 'failed', reason: 'calendar_error' };
  }
}

// Public health check: opening the /exec URL in a browser shows which code is deployed. No secret, no data, only the version.
// ───────────────────────── GIFT CERTIFICATES (v13) ─────────────────────────
// `certificates` (sent by the Netlify webhook after a paid order of a personalised gift card): [{number, id, format 'electronic'|'printed',
// recipient, from, wishes, email (buyer), persons, locale, valid_until, pdf_base64}]. For each NEW number (a Stripe retry finds it
// already there and sends nothing again) the script: saves the PDF in a private Drive folder, writes a row in the tab Certificati_Emessi
// of the private orders file (state 'pagato') and sends the e-mails: the buyer gets the confirmation (electronic: with the PDF attached;
// printed: with the pickup address) and the owner gets the notification (printed: with the PDF attached to print). The row is written
// with email_inviata = 'in coda' and processCertificateQueue (time trigger, every minute) sends the mails, so doPost stays fast.
// Reply: [{number, status: 'issued'|'exists'|'failed', email: 'sent'|'failed:...', pdf: 'saved'|'missing'}].
var CERT_TAB = 'Certificati_Emessi';
var CERT_HEADERS = ['numero', 'data_ora', 'session_id', 'stato', 'formato', 'destinatario', 'mittente', 'dedica', 'persone', 'email_acquirente',
  'item_id', 'valido_fino', 'lingua', 'link_pdf', 'email_inviata', 'note', 'email_destinatario'];
var CERT_STATES = ['pagato', 'pronto per il ritiro', 'consegnato', 'usato'];
var CERT_FOLDER_NAME = 'Ceramics Doronina - Certificati regalo';
var CERT_FOLDER_PROPERTY = 'CERT_FOLDER_ID';
var CERT_NO_RE = /^CD-[A-Z0-9]{6}$/;
var STUDIO_ADDRESS = 'Via San Donato 17r, Genova';
var KIND_NAMES = {
  'gc-50': { it: 'workshop di gruppo', en: 'group workshop', ru: 'групповой мастер-класс' },
  'gc-150': { it: 'workshop individuale', en: 'individual workshop', ru: 'индивидуальный мастер-класс' },
  'gc-200': { it: 'workshop per due', en: 'workshop for two', ru: 'мастер-класс для двоих' },
  'gc-test': { it: 'workshop (PROVA)', en: 'workshop (TEST)', ru: 'мастер-класс (ТЕСТ)' }
};

var CERT_MAIL = {
  it: {
    subjectE: 'La tua carta regalo Ceramics Doronina ({n})',
    bodyE: 'Ciao,\n\ngrazie per il tuo acquisto! In allegato trovi la carta regalo per un {kind}, per {to}.\n\nNumero: {n}\nValida fino al: {until}\n\nChi la riceve può concordare la data e l\'ora con noi, su prenotazione. Studio: {addr}.\n\nA presto,\nCeramics Doronina',
    subjectP: 'Carta regalo Ceramics Doronina {n}: ritiro in studio',
    bodyP: 'Ciao,\n\ngrazie per il tuo acquisto! Stiamo preparando la carta regalo stampata per un {kind}, per {to}.\n\nNumero: {n}\nValida fino al: {until}\n\nTi avviseremo appena è pronta: potrai ritirarla in studio, {addr}.\n\nA presto,\nCeramics Doronina',
    subjectG: 'Hai ricevuto una carta regalo Ceramics Doronina!',
    bodyG: 'Ciao {to},\n\n{from} ti ha regalato un {kind}! In allegato trovi la carta regalo.\n\nNumero: {n}\nValida fino al: {until}\n\nPer prenotare la data e l\'ora scrivici o passa in studio: {addr}.\n\nA presto,\nCeramics Doronina',
    subjectR: 'La tua carta regalo {n} è pronta per il ritiro',
    bodyR: 'Ciao,\n\nla carta regalo stampata {n} (per {to}) è pronta: puoi ritirarla in studio, {addr}.\n\nA presto,\nCeramics Doronina'
  },
  en: {
    subjectE: 'Your Ceramics Doronina gift card ({n})',
    bodyE: 'Hello,\n\nthank you for your purchase! Attached is the gift card for a {kind}, for {to}.\n\nNumber: {n}\nValid until: {until}\n\nThe recipient can agree the date and time with us, by prior booking. Studio: {addr}.\n\nSee you soon,\nCeramics Doronina',
    subjectP: 'Ceramics Doronina gift card {n}: pickup at the studio',
    bodyP: 'Hello,\n\nthank you for your purchase! We are preparing the printed gift card for a {kind}, for {to}.\n\nNumber: {n}\nValid until: {until}\n\nWe will let you know as soon as it is ready: you can collect it at the studio, {addr}.\n\nSee you soon,\nCeramics Doronina',
    subjectG: 'You have received a Ceramics Doronina gift card!',
    bodyG: 'Hello {to},\n\n{from} gave you a {kind}! The gift card is attached.\n\nNumber: {n}\nValid until: {until}\n\nTo book the date and time write to us or visit the studio: {addr}.\n\nSee you soon,\nCeramics Doronina',
    subjectR: 'Your gift card {n} is ready for pickup',
    bodyR: 'Hello,\n\nthe printed gift card {n} (for {to}) is ready: you can collect it at the studio, {addr}.\n\nSee you soon,\nCeramics Doronina'
  },
  ru: {
    subjectE: 'Ваш подарочный сертификат Ceramics Doronina ({n})',
    bodyE: 'Здравствуйте!\n\nСпасибо за покупку! Во вложении подарочный сертификат на {kind} для {to}.\n\nНомер: {n}\nДействителен до: {until}\n\nПолучатель может согласовать с нами дату и время занятия по предварительной записи. Студия: {addr}.\n\nДо встречи,\nCeramics Doronina',
    subjectP: 'Подарочный сертификат Ceramics Doronina {n}: самовывоз из студии',
    bodyP: 'Здравствуйте!\n\nСпасибо за покупку! Мы готовим печатный подарочный сертификат на {kind} для {to}.\n\nНомер: {n}\nДействителен до: {until}\n\nМы сообщим, как только он будет готов: забрать его можно в студии, {addr}.\n\nДо встречи,\nCeramics Doronina',
    subjectG: 'Вам подарили сертификат Ceramics Doronina!',
    bodyG: 'Здравствуйте, {to}!\n\n{from} дарит вам {kind}! Подарочный сертификат во вложении.\n\nНомер: {n}\nДействителен до: {until}\n\nЧтобы записаться на удобные дату и время, напишите нам или приходите в студию: {addr}.\n\nДо встречи,\nCeramics Doronina',
    subjectR: 'Ваш подарочный сертификат {n} готов к выдаче',
    bodyR: 'Здравствуйте!\n\nПечатный подарочный сертификат {n} (для {to}) готов: его можно забрать в студии, {addr}.\n\nДо встречи,\nCeramics Doronina'
  }
};

function certText_(tpl, c) {
  var names = KIND_NAMES[c.id] || KIND_NAMES['gc-50'];
  return String(tpl).replace(/\{n\}/g, c.number).replace(/\{to\}/g, c.recipient).replace(/\{until\}/g, c.valid_until)
    .replace(/\{from\}/g, c.from || ({ it: 'Un amico', en: 'A friend', ru: 'Друг' }[c.locale] || 'Un amico')).replace(/\{kind\}/g, names[c.locale] || names.it).replace(/\{addr\}/g, STUDIO_ADDRESS);
}

function ownerEmail_() {
  var p = PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL');
  return p && EMAIL_RE.test(p) ? p : Session.getEffectiveUser().getEmail();
}

function certFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(CERT_FOLDER_PROPERTY);
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (err) { /* recreated below */ }
  }
  var folder = DriveApp.createFolder(CERT_FOLDER_NAME);
  props.setProperty(CERT_FOLDER_PROPERTY, folder.getId());
  return folder;
}

// The tab Certificati_Emessi of the private orders file (created with header, frozen row and a drop-down on 'stato').
function certTab_(target) {
  var sh = target.getSheetByName(CERT_TAB);
  if (!sh) sh = target.insertSheet(CERT_TAB);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, CERT_HEADERS.length).setValues([CERT_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange(2, 4, 1000, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(CERT_STATES, true).build());
  }
  return sh;
}

function cleanCert_(c) {
  if (!c || typeof c !== 'object') return null;
  var str = function (v, max) { return String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max); };
  var out = {
    number: str(c.number, 20), id: str(c.id, 40), format: c.format === 'printed' ? 'printed' : 'electronic',
    recipient: str(c.recipient, 80), from: str(c.from, 80), wishes: str(c.wishes, 250), email: str(c.email, MAX_EMAIL), recipient_email: str(c.recipient_email, MAX_EMAIL),
    persons: Math.max(1, Math.min(20, parseInt(c.persons, 10) || 1)), locale: LOCALES.indexOf(c.locale) >= 0 ? c.locale : 'it',
    valid_until: str(c.valid_until, 12), pdf: typeof c.pdf_base64 === 'string' && /^[A-Za-z0-9+\/=]*$/.test(c.pdf_base64) ? c.pdf_base64 : ''
  };
  if (out.recipient_email && !EMAIL_RE.test(out.recipient_email)) out.recipient_email = '';
  if (!CERT_NO_RE.test(out.number) || !out.recipient || !EMAIL_RE.test(out.email)) return null;
  return out;
}

function sendCertMail_(c, kind, blob, to) {
  var m = CERT_MAIL[c.locale] || CERT_MAIL.it;
  var opts = { name: 'Ceramics Doronina' };
  if (blob) opts.attachments = [blob];
  GmailApp.sendEmail(to || c.email, certText_(m['subject' + kind], c), certText_(m['body' + kind], c), opts);
}

function issueCertificates_(sessionId, list, customer) {
  var results = [];
  if (!Array.isArray(list)) return results;
  var target;
  try {
    target = ordersSpreadsheet_(true);
  } catch (err) {
    return list.map(function () { return { status: 'failed', reason: 'orders_sheet_unavailable' }; });
  }
  var sh = certTab_(target);
  var numbers = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(function (r) { return String(r[0]); }) : [];
  list.slice(0, 3).forEach(function (raw) {
    var c = cleanCert_(raw);
    if (!c) { results.push({ status: 'failed', reason: 'bad_certificate' }); return; }
    if (numbers.indexOf(c.number) >= 0) { results.push({ number: c.number, status: 'exists' }); return; }
    var res = { number: c.number, status: 'issued', pdf: c.pdf ? 'saved' : 'missing' };
    var blob = null, link = '';
    if (c.pdf) {
      try {
        blob = Utilities.newBlob(Utilities.base64Decode(c.pdf), 'application/pdf', c.number + '.pdf');
        link = certFolder_().createFile(blob).getUrl();
      } catch (err) { res.pdf = 'failed'; }
    }
    sh.appendRow([c.number, new Date().toISOString(), String(sessionId || ''), CERT_STATES[0], c.format === 'printed' ? 'stampata' : 'elettronica',
      safeText_(c.recipient), safeText_(c.from), safeText_(c.wishes), c.persons, safeText_(c.email), c.id, c.valid_until, c.locale, link, 'in coda', blob ? '' : 'PDF mancante: generarlo a mano', safeText_(c.recipient_email)]);
    numbers.push(c.number);
    res.email = 'queued'; // the e-mails go out within a minute (processCertificateQueue), so this call stays fast
    results.push(res);
  });
  return results;
}

// Sends the e-mails of the rows marked 'in coda' (column email_inviata). Run every minute by a time trigger (installed by authorize()),
// so the web app answers the Netlify webhook quickly. A row is marked 'si' when its mails went out, 'NO: <reason>' otherwise.
function processCertificateQueue() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var sh = certTab_(ordersSpreadsheet_(true));
    var data = sh.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][14]) !== 'in coda') continue;
      var rec = {};
      CERT_HEADERS.forEach(function (h, k) { rec[h] = data[i][k]; });
      var c = certFromRec_(rec);
      var printed = rec.formato === 'stampata';
      var blob = null;
      var m = String(rec.link_pdf).match(/[-\w]{25,}/);
      try {
        if (m) blob = DriveApp.getFileById(m[0]).getBlob();
        if (printed) {
          sendCertMail_(c, 'P', null);
          GmailApp.sendEmail(ownerEmail_(), 'Da stampare: carta regalo ' + c.number + ' per ' + c.recipient,
            'Carta regalo stampata da preparare.\nNumero: ' + c.number + '\nDestinatario: ' + c.recipient + '\nDa parte di: ' + c.from + '\nDedica: ' + c.wishes +
            '\nCliente: ' + c.email + '\nValida fino al: ' + c.valid_until + '\nPDF: ' + (rec.link_pdf || 'mancante'), blob ? { attachments: [blob], name: 'Ceramics Doronina' } : { name: 'Ceramics Doronina' });
        } else {
          if (!blob) throw new Error('pdf_missing');
          sendCertMail_(c, 'E', blob);
          if (c.recipient_email) sendCertMail_(c, 'G', blob, c.recipient_email); // the recipient gets the gift card too
          GmailApp.sendEmail(ownerEmail_(), 'Venduta carta regalo elettronica ' + c.number, 'Numero: ' + c.number + '\nDestinatario: ' + c.recipient + '\nCliente: ' + c.email + '\nPDF: ' + rec.link_pdf, { name: 'Ceramics Doronina' });
        }
        sh.getRange(i + 1, 15).setValue('si');
      } catch (err) {
        sh.getRange(i + 1, 15).setValue('NO: ' + String(err && err.message || err).slice(0, 60));
      }
    }
  } finally {
    lock.releaseLock();
  }
}

// One time trigger, every minute, for processCertificateQueue (replaces an older one).
function installCertificateTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processCertificateQueue') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('processCertificateQueue').timeBased().everyMinutes(1).create();
}

// ── Menu 'Certificati' in the catalogue sheet: check, resend, 'ready for pickup', mark as used ──
function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('Certificati')
      .addItem('Verifica / segna come usato…', 'menuVerifyCert')
      .addItem('Reinvia email al cliente…', 'menuResendCert')
      .addItem('Avvisa: pronto per il ritiro…', 'menuReadyCert')
      .addItem('Apri elenco certificati', 'menuOpenCerts')
      .addToUi();
  } catch (err) { /* no UI (trigger or API call) */ }
}

function askCertNumber_(title) {
  var ui = SpreadsheetApp.getUi();
  var r = ui.prompt(title, 'Numero del certificato (es. CD-7K3QX9):', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return null;
  var n = String(r.getResponseText()).trim().toUpperCase();
  if (!CERT_NO_RE.test(n)) { ui.alert('Numero non valido.'); return null; }
  return n;
}

function findCert_(number) {
  var sh = certTab_(ordersSpreadsheet_(false));
  var data = sh.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][0]) === number) {
      var o = {};
      CERT_HEADERS.forEach(function (h, k) { o[h] = data[i][k]; });
      return { sh: sh, row: i + 1, rec: o };
    }
  }
  return null;
}

function certFromRec_(rec) {
  return { number: rec.numero, id: rec.item_id, recipient: rec.destinatario, from: rec.mittente, wishes: rec.dedica, email: rec.email_acquirente,
    persons: rec.persone, locale: LOCALES.indexOf(rec.lingua) >= 0 ? rec.lingua : 'it', valid_until: String(rec.valido_fino), recipient_email: String(rec.email_destinatario || '') };
}

function menuVerifyCert() {
  var ui = SpreadsheetApp.getUi();
  var n = askCertNumber_('Verifica certificato');
  if (!n) return;
  var f = findCert_(n);
  if (!f) { ui.alert('Certificato ' + n + ' NON trovato.'); return; }
  var r = f.rec;
  var info = 'Numero: ' + n + '\nStato: ' + r.stato + '\nDestinatario: ' + r.destinatario + '\nPersone: ' + r.persone + '\nValido fino al: ' + r.valido_fino + '\nFormato: ' + r.formato;
  if (r.stato === 'usato') { ui.alert('GIA\' USATO', info, ui.ButtonSet.OK); return; }
  if (r.stato === 'pagato') info += '\n\n(ATTENZIONE: la carta stampata non risulta ancora consegnata)';
  var a = ui.alert('Certificato valido', info + '\n\nSegnarlo come USATO?', ui.ButtonSet.YES_NO);
  if (a === ui.Button.YES) { f.sh.getRange(f.row, 4).setValue('usato'); ui.alert('Segnato come usato.'); }
}

function menuResendCert() {
  var ui = SpreadsheetApp.getUi();
  var n = askCertNumber_('Reinvia email');
  if (!n) return;
  var f = findCert_(n);
  if (!f) { ui.alert('Certificato ' + n + ' NON trovato.'); return; }
  var c = certFromRec_(f.rec);
  try {
    if (f.rec.formato === 'stampata') sendCertMail_(c, 'P', null);
    else {
      var m = String(f.rec.link_pdf).match(/[-\w]{25,}/);
      var blob = m ? DriveApp.getFileById(m[0]).getBlob() : null;
      if (!blob) { ui.alert('PDF non trovato nella cartella Drive.'); return; }
      sendCertMail_(c, 'E', blob);
    }
    ui.alert('Email inviata a ' + c.email + '.');
  } catch (err) { ui.alert('Invio non riuscito: ' + err); }
}

function menuReadyCert() {
  var ui = SpreadsheetApp.getUi();
  var n = askCertNumber_('Pronto per il ritiro');
  if (!n) return;
  var f = findCert_(n);
  if (!f) { ui.alert('Certificato ' + n + ' NON trovato.'); return; }
  if (f.rec.formato !== 'stampata') { ui.alert('Questo certificato e\' elettronico: non serve il ritiro.'); return; }
  try {
    sendCertMail_(certFromRec_(f.rec), 'R', null);
    f.sh.getRange(f.row, 4).setValue('pronto per il ritiro');
    ui.alert('Avviso inviato a ' + f.rec.email_acquirente + '. Stato: pronto per il ritiro.');
  } catch (err) { ui.alert('Invio non riuscito: ' + err); }
}

function menuOpenCerts() {
  var url = certTab_(ordersSpreadsheet_(false)).getParent().getUrl();
  SpreadsheetApp.getUi().alert('Elenco certificati (foglio Certificati_Emessi):\n' + url);
}

// ───────────────────────── ADMIN AREA (read-only calls for the Netlify admin function) ─────────────────────────
// admin_allowlist: the active rows of the tab Admin (private orders file; created with the first admins on first use): [{email, role}].
// admin_orders: the latest rows of the order tabs and of Certificati_Emessi, only the columns the dashboard shows.
var ADMIN_TAB = 'Admin';
var ADMIN_HEADERS = ['email', 'nome', 'ruolo', 'attivo'];
var ADMIN_SEED = [
  ['ceramicsdoronina@gmail.com', 'Ceramics Doronina', 'admin', 'si'],
  ['ceramistdoronina@gmail.com', 'Ceramist Doronina', 'admin', 'si'],
  ['annadoronina2805@gmail.com', 'Anna Doronina', 'admin', 'si'],
  ['giancarlo.succi@gmail.com', 'Giancarlo Succi', 'admin', 'si'],
  ['giancarlo@giancarlosucci.com', 'Giancarlo Succi', 'admin', 'si']
];
var ADMIN_ORDER_COLS = ['data_ora', 'session_id', 'tipo', 'nome', 'email', 'item_id', 'prodotto', 'quantita', 'persone', 'importo_riga', 'valuta', 'totale_ordine', 'lingua'];
var ADMIN_CERT_COLS = ['numero', 'data_ora', 'stato', 'formato', 'destinatario', 'mittente', 'persone', 'email_acquirente', 'email_destinatario', 'valido_fino', 'email_inviata', 'link_pdf'];
var ADMIN_MAX_ROWS = 200;

function adminTab_(target) {
  var sh = target.getSheetByName(ADMIN_TAB);
  if (!sh) {
    sh = target.insertSheet(ADMIN_TAB);
    sh.getRange(1, 1, 1 + ADMIN_SEED.length, ADMIN_HEADERS.length).setValues([ADMIN_HEADERS].concat(ADMIN_SEED));
    sh.getRange(1, 1, 1, ADMIN_HEADERS.length).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function adminAllowlist_() {
  var data = adminTab_(ordersSpreadsheet_(false)).getDataRange().getValues();
  var head = data.length ? data[0].map(String) : [];
  var iE = head.indexOf('email'), iR = head.indexOf('ruolo'), iA = head.indexOf('attivo');
  var out = [];
  for (var i = 1; i < data.length; i++) {
    var email = String(data[i][iE] || '').trim().toLowerCase();
    var role = String(data[i][iR] || '').trim().toLowerCase();
    var active = String(data[i][iA] || '').trim().toLowerCase();
    if (EMAIL_RE.test(email) && (role === 'admin' || role === 'viewer') && (active === 'si' || active === 'sì' || active === 'yes' || active === 'true')) out.push({ email: email, role: role });
  }
  return out;
}

function adminRows_(sh, cols) {
  if (!sh) return [];
  var data = sh.getDataRange().getValues();
  if (data.length < 2) return [];
  var head = data[0].map(String);
  var idx = cols.map(function (c) { return head.indexOf(c); });
  var rows = [];
  for (var i = data.length - 1; i >= 1 && rows.length < ADMIN_MAX_ROWS; i--) {
    var o = {};
    cols.forEach(function (c, k) {
      var v = idx[k] < 0 ? '' : data[i][idx[k]];
      o[c] = v instanceof Date ? v.toISOString() : String(v === null || v === undefined ? '' : v).slice(0, 300);
    });
    rows.push(o);
  }
  return rows; // newest first
}

function adminOrders_() {
  var target = ordersSpreadsheet_(false);
  var out = { vasi: [], masterclass: [], certificati: [], emessi: [] };
  Object.keys(ORDER_TABS).forEach(function (kind) { out[kind] = adminRows_(target.getSheetByName(ORDER_TABS[kind]), ADMIN_ORDER_COLS); });
  out.emessi = adminRows_(target.getSheetByName(CERT_TAB), ADMIN_CERT_COLS);
  return out;
}

// ── Admin: statistics, catalogue editing (v16) ──
// admin_stats: every order line (compact) for the revenue / analytics tab.
var ADMIN_STATS_COLS = ['data_ora', 'session_id', 'tipo', 'importo_riga', 'totale_ordine', 'fatt_paese', 'sped_paese', 'lingua'];
var ADMIN_STATS_MAX = 20000;
function adminStats_() {
  var target = ordersSpreadsheet_(false);
  var out = [];
  Object.keys(ORDER_TABS).forEach(function (kind) {
    var sh = target.getSheetByName(ORDER_TABS[kind]);
    if (!sh) return;
    var data = sh.getDataRange().getValues();
    if (data.length < 2) return;
    var head = data[0].map(String);
    var idx = ADMIN_STATS_COLS.map(function (c) { return head.indexOf(c); });
    for (var i = 1; i < data.length && out.length < ADMIN_STATS_MAX; i++) {
      var o = {};
      ADMIN_STATS_COLS.forEach(function (c, k) {
        var v = idx[k] < 0 ? '' : data[i][idx[k]];
        o[c] = v instanceof Date ? v.toISOString() : String(v === null || v === undefined ? '' : v).slice(0, 80);
      });
      out.push(o);
    }
  });
  return out;
}

// Catalogue tabs (the bound spreadsheet) and the fields the admin page may write, with their type.
var CAT_TABS = { vasi: 'Vasi', masterclass: 'Masterclass', certificati: 'Certificati' };
var T_TEXT = 'text', T_LONG = 'long', T_MONEY = 'money', T_INT = 'int', T_SOLD = 'sold', T_DATE = 'date', T_TIME = 'time', T_IMG = 'img';
var ADMIN_FIELDS = {
  vasi: { name_ru: T_TEXT, name_it: T_TEXT, name_en: T_TEXT, short_ru: T_LONG, short_it: T_LONG, short_en: T_LONG, long_ru: T_LONG, long_it: T_LONG, long_en: T_LONG,
    height: T_TEXT, diameter: T_TEXT, material: T_TEXT, 'material-en': T_TEXT, 'material-ru': T_TEXT, technique: T_TEXT, 'technique-en': T_TEXT, 'technique-ru': T_TEXT,
    finish: T_TEXT, 'finish-en': T_TEXT, 'finish-ru': T_TEXT, img1: T_IMG, img2: T_IMG, img3: T_IMG, img4: T_IMG, img5: T_IMG, img6: T_IMG, venduto: T_SOLD, price_old: T_MONEY, price_new: T_MONEY },
  masterclass: { name_it: T_TEXT, name_en: T_TEXT, name_ru: T_TEXT, short_it: T_LONG, short_en: T_LONG, short_ru: T_LONG, long_it: T_LONG, long_en: T_LONG, long_ru: T_LONG,
    date: T_DATE, time: T_TIME, level: T_TEXT, seats_total: T_INT, price_1: T_MONEY, price_2: T_MONEY, price_3: T_MONEY, price_4: T_MONEY, price_5: T_MONEY, price_6: T_MONEY, price_7: T_MONEY, price_8: T_MONEY, img1: T_IMG },
  certificati: { name_it: T_TEXT, name_en: T_TEXT, name_ru: T_TEXT, short_it: T_LONG, short_en: T_LONG, short_ru: T_LONG, long_it: T_LONG, long_en: T_LONG, long_ru: T_LONG, img1: T_IMG, amount_eur: T_MONEY }
};
var NEW_ID_RE = { vasi: /^v[0-9]{1,5}$/, masterclass: /^mc[0-9]{1,5}$/, certificati: /^gc-[a-z0-9][a-z0-9-]{0,24}$/ };
var VISIBLE_HEADER = 'visibile';
var ADMIN_LOG_TAB = 'Admin_Log';

function adminCatSheet_(tab) {
  if (!CAT_TABS.hasOwnProperty(tab)) return null;
  return SpreadsheetApp.getActive().getSheetByName(CAT_TABS[tab]);
}

// All columns the page may show (editable fields, id, seats_booked read-only, visibile), every row, newest sheet order.
function adminCatalogue_() {
  var out = {};
  Object.keys(CAT_TABS).forEach(function (tab) {
    var sh = adminCatSheet_(tab);
    if (!sh) { out[tab] = { headers: [], rows: [] }; return; }
    var data = sh.getDataRange().getDisplayValues();
    if (!data.length) { out[tab] = { headers: [], rows: [] }; return; }
    var head = data[0].map(function (h) { return String(h).trim().toLowerCase(); });
    var shown = ['id'].concat(Object.keys(ADMIN_FIELDS[tab])).concat(tab === 'masterclass' ? ['seats_booked'] : []).concat([VISIBLE_HEADER]).filter(function (h) { return head.indexOf(h) >= 0 || h === VISIBLE_HEADER; });
    var rows = [];
    for (var i = 1; i < data.length; i++) {
      var o = {};
      var any = false;
      shown.forEach(function (h) {
        var k = head.indexOf(h);
        o[h] = k < 0 ? '' : String(data[i][k]).slice(0, 2000);
        if (o[h]) any = true;
      });
      if (any && o.id) rows.push(o);
    }
    out[tab] = { headers: shown, rows: rows };
  });
  return out;
}

// Validates one value of the given type. Returns {ok, value, number?} (number: a numeric cell) or {ok:false}.
function adminValue_(type, raw) {
  var v = String(raw === null || raw === undefined ? '' : raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').trim();
  if (type === T_TEXT) return v.length <= 300 ? { ok: true, value: v } : { ok: false };
  if (type === T_LONG) return v.length <= 3000 ? { ok: true, value: v } : { ok: false };
  if (v === '') return { ok: true, value: '' };
  if (type === T_MONEY) {
    var n = Number(v.replace(',', '.'));
    return isFinite(n) && n >= 0 && n <= 99999 && /^[0-9]+([.,][0-9]{1,2})?$/.test(v) ? { ok: true, value: n, number: true } : { ok: false };
  }
  if (type === T_INT) {
    return /^[0-9]{1,4}$/.test(v) ? { ok: true, value: Number(v), number: true } : { ok: false };
  }
  if (type === T_SOLD) { var l = v.toLowerCase(); return l === 'si' || l === 'no' ? { ok: true, value: l } : { ok: false }; }
  if (type === T_DATE) return /^(\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})$/.test(v) ? { ok: true, value: v, text: true } : { ok: false };
  if (type === T_TIME) return /^([01]?\d|2[0-3]):[0-5]\d(\s*-\s*([01]?\d|2[0-3]):[0-5]\d)?$/.test(v) ? { ok: true, value: v, text: true } : { ok: false };
  if (type === T_IMG) return v === '-' || /^[A-Za-z0-9_.-]{1,80}\.(jpg|jpeg|png|webp)$/i.test(v) ? { ok: true, value: v } : { ok: false };
  return { ok: false };
}

function adminLog_(actor, action, tab, id, details) {
  try {
    var target = ordersSpreadsheet_(true);
    var sh = target.getSheetByName(ADMIN_LOG_TAB) || target.insertSheet(ADMIN_LOG_TAB);
    if (sh.getLastRow() === 0) { sh.getRange(1, 1, 1, 6).setValues([['data_ora', 'utente', 'azione', 'scheda', 'id', 'dettagli']]); sh.getRange(1, 1, 1, 6).setFontWeight('bold'); sh.setFrozenRows(1); }
    sh.appendRow([new Date().toISOString(), safeText_(String(actor).slice(0, 120)), action, tab, safeText_(String(id).slice(0, 40)), safeText_(String(details).slice(0, 2000))]);
  } catch (err) { /* the log never blocks the edit */ }
}

// admin_save {tab, id, create: boolean, fields: {col: value}, actor}
function adminSave_(body) {
  var tab = String(body.tab || '');
  var sh = adminCatSheet_(tab);
  if (!sh) return { ok: false, error: 'bad_tab' };
  var id = String(body.id || '').trim();
  if (!ID_RE.test(id)) return { ok: false, error: 'bad_id' };
  if (body.create === true && !NEW_ID_RE[tab].test(id)) return { ok: false, error: 'bad_new_id' };
  var fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
  var allowed = ADMIN_FIELDS[tab];
  var names = Object.keys(fields);
  if (!names.length || names.length > 40) return { ok: false, error: 'no_fields' };
  var clean = {};
  for (var i = 0; i < names.length; i++) {
    if (!allowed.hasOwnProperty(names[i])) return { ok: false, error: 'bad_field', field: names[i] };
    var chk = adminValue_(allowed[names[i]], fields[names[i]]);
    if (!chk.ok) return { ok: false, error: 'bad_value', field: names[i] };
    clean[names[i]] = chk;
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var data = sh.getDataRange().getValues();
    var head = data[0].map(function (h) { return String(h).trim().toLowerCase(); });
    var idCol = head.indexOf('id');
    if (idCol < 0) return { ok: false, error: 'bad_columns' };
    var rowIdx = -1;
    for (var r = 1; r < data.length; r++) if (String(data[r][idCol]).trim() === id) { rowIdx = r; break; }
    if (body.create === true && rowIdx >= 0) return { ok: false, error: 'id_exists' };
    if (body.create !== true && rowIdx < 0) return { ok: false, error: 'not_found' };
    for (var f = 0; f < names.length; f++) if (head.indexOf(names[f]) < 0) return { ok: false, error: 'missing_column', field: names[f] };
    var rowNo;
    if (body.create === true) {
      var blank = head.map(function (h) { return h === 'id' ? id : ''; });
      sh.appendRow(blank);
      rowNo = sh.getLastRow();
    } else {
      rowNo = rowIdx + 1;
    }
    var changes = [];
    names.forEach(function (n) {
      var col = head.indexOf(n) + 1;
      var cell = sh.getRange(rowNo, col);
      var old = body.create === true ? '' : String(data[rowIdx][col - 1]);
      var c = clean[n];
      if (c.text) cell.setNumberFormat('@'); // dates / times stay text
      cell.setValue(c.number ? c.value : safeText_(String(c.value)));
      changes.push(n + ': ' + old.slice(0, 80) + ' -> ' + String(c.value).slice(0, 80));
    });
    adminLog_(body.actor || '?', body.create === true ? 'create' : 'update', tab, id, changes.join(' | '));
    return { ok: true, version: VERSION, id: id, created: body.create === true };
  } finally {
    lock.releaseLock();
  }
}

// admin_visibility {tab, id, hidden: boolean, actor}: the column 'visibile' (created at the end when missing); 'no' hides the row from the site.
function adminVisibility_(body) {
  var tab = String(body.tab || '');
  var sh = adminCatSheet_(tab);
  if (!sh) return { ok: false, error: 'bad_tab' };
  var id = String(body.id || '').trim();
  if (!ID_RE.test(id)) return { ok: false, error: 'bad_id' };
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var data = sh.getDataRange().getValues();
    var head = data[0].map(function (h) { return String(h).trim().toLowerCase(); });
    var idCol = head.indexOf('id');
    if (idCol < 0) return { ok: false, error: 'bad_columns' };
    var vCol = head.indexOf(VISIBLE_HEADER);
    if (vCol < 0) { vCol = head.length; sh.getRange(1, vCol + 1).setValue(VISIBLE_HEADER); sh.getRange(1, vCol + 1).setFontWeight('bold'); }
    for (var r = 1; r < data.length; r++) {
      if (String(data[r][idCol]).trim() === id) {
        sh.getRange(r + 1, vCol + 1).setValue(body.hidden === true ? 'no' : '');
        adminLog_(body.actor || '?', body.hidden === true ? 'hide' : 'show', tab, id, '');
        return { ok: true, version: VERSION, id: id, hidden: body.hidden === true };
      }
    }
    return { ok: false, error: 'not_found' };
  } finally {
    lock.releaseLock();
  }
}

// ── Admin: the tab DateNoWorkshop (dates without standard workshops) (v17) ──
var NODATES_TAB = 'DateNoWorkshop';
var NODATE_VALUE_RE = /^\d{4}-\d{2}-\d{2}( - \d{4}-\d{2}-\d{2})?$/;

// The non-empty cells as displayed: [{r, c, v}] (1-based).
function adminNoDatesRead_() {
  var sh = SpreadsheetApp.getActive().getSheetByName(NODATES_TAB);
  if (!sh) return [];
  var data = sh.getDataRange().getDisplayValues();
  var out = [];
  for (var r = 0; r < data.length && out.length < 2000; r++) {
    for (var c = 0; c < data[r].length; c++) {
      var v = String(data[r][c]).trim();
      if (v) out.push({ r: r + 1, c: c + 1, v: v.slice(0, 120) });
    }
  }
  return out;
}

// admin_nodates_write {writes: [{r, c, v}], append: [text], actor}: v / text are '' (writes only: clears the cell), 'YYYY-MM-DD' or
// 'YYYY-MM-DD - YYYY-MM-DD'. A write may only change a cell that already has text. Nothing else can be written to this tab.
function adminNoDatesWrite_(body) {
  var writes = Array.isArray(body.writes) ? body.writes : [];
  var append = Array.isArray(body.append) ? body.append : [];
  if (writes.length > 200 || append.length > 200) return { ok: false, error: 'too_many' };
  for (var i = 0; i < writes.length; i++) {
    var w = writes[i];
    if (!w || !(w.r >= 1 && w.r <= 5000) || !(w.c >= 1 && w.c <= 50) || typeof w.v !== 'string' || (w.v !== '' && !NODATE_VALUE_RE.test(w.v))) return { ok: false, error: 'bad_write' };
  }
  for (var j = 0; j < append.length; j++) if (typeof append[j] !== 'string' || !NODATE_VALUE_RE.test(append[j])) return { ok: false, error: 'bad_write' };
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActive();
    var sh = ss.getSheetByName(NODATES_TAB);
    if (!sh) { sh = ss.insertSheet(NODATES_TAB); sh.appendRow(['data']); }
    var changes = [];
    writes.forEach(function (w) {
      var cell = sh.getRange(w.r, w.c);
      var old = String(cell.getDisplayValue());
      if (!old.trim()) return;
      cell.setNumberFormat('@');
      cell.setValue(w.v);
      changes.push(old.slice(0, 60) + ' -> ' + (w.v || '(vuoto)'));
    });
    append.forEach(function (t) {
      sh.appendRow([t]);
      sh.getRange(sh.getLastRow(), 1).setNumberFormat('@');
      sh.getRange(sh.getLastRow(), 1).setValue(t);
      changes.push('+ ' + t);
    });
    if (changes.length) adminLog_(body.actor || '?', 'nodates', NODATES_TAB, '', changes.join(' | '));
    return { ok: true, version: VERSION, changed: changes.length };
  } finally {
    lock.releaseLock();
  }
}

function doGet() {
  return out_({ ok: true, script: 'ceramicsdoronina-catalogue', version: VERSION });
}

// Run once from the editor (Run > authorize) to grant the Google Calendar permission; returns the calendar name.
// Run it again after pasting a new version of this script: version 10 needs the permission to open other spreadsheets
// (the separate orders file, created on the first run with its three tabs: look for 'Ceramics Doronina - Ordini' in My Drive; its URL is in the execution log),
// and the deployed web app only works once that permission has been granted.
function authorize() {
  var target = ordersSpreadsheet_(false); // asks for the permission to create/open the separate orders file (and creates it on first run)
  Object.keys(ORDER_TABS).forEach(function (kind) {
    ensureOrderTab_(target, ORDER_TABS[kind]); // the three tabs exist, with their header, before the first order
  });
  try {
    certTab_(target); // v13: the tab Certificati_Emessi
    DriveApp.getRootFolder(); // asks for the Drive permission (PDF folder) ...
    GmailApp.getAliases(); // ... and the Gmail one (certificate e-mails)
    installCertificateTrigger_(); // sends the queued certificate e-mails every minute (asks for the trigger permission)
  } catch (err) {
    Logger.log('Certificates setup incomplete: ' + err);
  }
  removeDefaultSheet_(target); // the empty Foglio1 / Sheet1 of the new file
  return CalendarApp.getDefaultCalendar().getName();
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
