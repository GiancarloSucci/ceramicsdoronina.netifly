// functions/stripe-webhook.js
// Receives signed Stripe events and notifies the owner about:
//   checkout.session.completed               paid -> "New paid order"; not yet paid -> "AWAITING PAYMENT, do not ship"
//   checkout.session.async_payment_succeeded -> "New paid order" (payment confirmed)
//   checkout.session.async_payment_failed    -> "PAYMENT FAILED, do not ship"
// Env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, OWNER_NOTIFY_WEBHOOK_URL (optional, https only),
// CATALOGUE_WRITE_URL / CATALOGUE_WRITE_SECRET (optional, see _catalogue-source.js).
// Paid orders also mark the ordered one-off physical pieces (maxQty 1) as sold in the Google
// Sheet (tab Vasi) and book the ordered masterclass seats (session metadata `bookings`, "mc1:2,mc3:1")
// in the tab Masterclass (column seats_booked), in ONE Apps Script call (contract v3: POST
// {secret, session_id, ids, bookings, customer}, reply {ok, version:3, sheet:"Vasi", marked, booked:[{id, seats,
// booked_after, total, overbooked, duplicate, calendar:{status, reason?}}]}). The script creates one calendar event
// per booking and invites the customer (email, name and locale go only into that POST, never into logs or answers);
// a missing, failed or skipped event becomes an ACTION line for the owner and calendar: "partial" in the 200 answer. Marking problems never change the 200 answer to Stripe:
// the owner is told to mark by hand. Booked seats also count locally for 15 minutes (per session id, so
// Stripe retries never count twice), until the published CSV catches up.
// Contract v4 (script version 10): the same ONE POST of every paid session also carries `order` ({total_cents, currency,
// created_iso, lines:[{id, kind: vasi|masterclass|certificati, name, quantity, seats?, amount_cents}]}), the extended
// `customer` (phone, billing and shipping address) and `consent` (privacy, email_marketing, other_channels, third_party, notice version,
// from the session metadata). The script logs one row per line in its PRIVATE tabs Ordini_Vasi / Ordini_Masterclass /
// Ordini_Certificati and replies `orders:{status, reason?, rows}`; the 200 answer shows it as `orders`
// (ok | partial | none | failed:<code>). Even a session with nothing to mark or book (e.g. only gift certificates)
// makes that call. Customer data goes only into that POST: never into logs, the 200 answer or the owner chat message.
// Idempotency: stateless. Stripe may retry/duplicate deliveries (same event.id);
// the notification is informational only, so a duplicate is harmless. event.id is logged
// so duplicates can be spotted. Customer PII (name, email, phone, address, note) is never
// logged; only ids, totals, currency, payment status and country.
const crypto = require("crypto");
const { defaultStripeFactory, decodeBody, safeText, parseBookings } = require("./_shared.js");
const catalogueSource = require("./_catalogue-source.js");
const certLib = require("./_certificate.js");

const HANDLED = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
];
const FIELD_MAX = 200;
const NOTE_MAX = 500;
const NOTIFY_TIMEOUT_MS = 5000;
// Netlify sync functions stop at 10 s: marking (3 attempts x 5 s worst case) must not starve the owner notification.
const MARK_DEADLINE_MS = 4000;
const CERT_DEADLINE_MS = 9000; // a call that carries gift card PDFs
const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_ORDER_LINES = 50;

// Neutralises chat-markup injection in customer-controlled text: escapes & < >
// (so "<!channel>", "<http://..|x>" and "<@U1>" cannot form links or mentions) and
// breaks leading @-mentions ("@channel", "@here") with a zero-width space.
function clean(v, max = FIELD_MAX) {
  return String(v == null ? "" : v)
    .slice(0, max)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/(^|\s)@/g, "$1@​");
}

function addressText(name, addr) {
  if (!addr) return "";
  return [clean(name), clean(addr.line1), clean(addr.line2), [clean(addr.postal_code), clean(addr.city)].filter(Boolean).join(" "), clean(addr.state), clean(addr.country)]
    .filter(Boolean)
    .join(", ");
}

function paymentKind(session) {
  return session.payment_status === "paid" || session.payment_status === "no_payment_required" ? "paid" : "awaiting";
}

const HEADERS = {
  paid: "New paid order",
  awaiting: "AWAITING PAYMENT, do not ship (payment not confirmed yet)",
  failed: "PAYMENT FAILED, do not ship (asynchronous payment failed)",
};

// kind: "paid" | "awaiting" | "failed" (defaults from session.payment_status)
function buildOrderSummary(session, lineItems = [], itemIds = "", kind = paymentKind(session), bookings = parseBookings(session.metadata && session.metadata.bookings)) {
  const cd = session.customer_details || {};
  const sd = session.shipping_details || session.collected_information?.shipping_details || null;
  const shipText = sd && sd.address ? addressText(sd.name, sd.address) : "";
  const billText = cd.address ? addressText(cd.name, cd.address) : "";
  const names = lineItems.map((li) => `${li.quantity || 1} x ${clean(li.description || li.name || "item")}`);
  const note = (session.custom_fields || []).find((f) => f.key === "note");
  const noteText = note && note.text && note.text.value ? clean(note.text.value, NOTE_MAX) : "";
  const total = typeof session.amount_total === "number" ? (session.amount_total / 100).toFixed(2) : "?";
  const ids = itemIds || (session.metadata && session.metadata.item_ids) || "";
  return [
    HEADERS[kind] || HEADERS.awaiting,
    `Session: ${session.id}`,
    `Payment status: ${session.payment_status || "?"}`,
    `Customer: ${clean(cd.name)} (${clean(cd.email)}) ${clean(cd.phone)}`.trim(),
    shipText ? `Ship to: ${shipText}` : "Shipping: none (digital order)",
    billText ? `Billing: ${billText}` : "",
    `Items: ${names.length ? names.join("; ") : clean(ids) || "(unknown)"}`,
    `Catalogue ids: ${clean(ids)}`,
    bookings.length ? `Masterclass persons: ${bookings.map((b) => `${clean(b.id, 40)} x ${b.seats}`).join("; ")}` : "",
    `Total: ${total} ${clean(String(session.currency || "eur").toUpperCase(), 10)}`,
    noteText ? `Note: ${noteText}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function isHttpsUrl(u) {
  try {
    return new URL(u).protocol === "https:";
  } catch (_) {
    return false;
  }
}

// Pluggable owner notification: structured log line + optional JSON POST.
// Returns true when the summary was delivered to OWNER_NOTIFY_WEBHOOK_URL.
async function notifyOwner(summary, env = process.env, fetchImpl = globalThis.fetch, requestId) {
  console.info(JSON.stringify({ event: "owner_notification", request_id: requestId, length: summary.length }));
  const url = env.OWNER_NOTIFY_WEBHOOK_URL;
  if (!url) return false;
  if (!isHttpsUrl(url)) {
    console.error(JSON.stringify({ event: "notify_config_invalid", request_id: requestId, variable: "OWNER_NOTIFY_WEBHOOK_URL", reason: "must be an https URL" }));
    return false;
  }
  if (!fetchImpl) return false;
  let res;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: summary, summary }),
      redirect: "error",
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
  } catch (err) {
    // Never propagate the original error: its message/cause may contain the URL.
    const e = new Error("notify_fetch_failed");
    e.name = "NotifyFetchError";
    e.code = (err && (err.code || (err.cause && err.cause.code))) || (err && err.name) || "unknown";
    throw e;
  }
  if (!res.ok) throw new Error("notify_webhook_status_" + res.status);
  return true;
}

// Ids of the unique pieces (physical, maxQty 1) among the ordered catalogue ids.
function uniquePieceIds(itemIds, items) {
  const ids = String(itemIds || "").split(",").map((x) => x.trim()).filter(Boolean);
  return [...new Set(ids)].filter((id) => Object.prototype.hasOwnProperty.call(items, id) && items[id].type === "physical" && items[id].maxQty === 1);
}

const str = (v, max = FIELD_MAX) => (typeof v === "string" ? v.trim().slice(0, max) : "");

function addressFields(a) {
  const out = {};
  if (a && typeof a === "object") for (const k of ["line1", "line2", "city", "postal_code", "state", "country"]) if (str(a[k])) out[k] = str(a[k]);
  return out;
}

// Customer of the order POST: email, name, phone, billing and shipping address (everything Stripe collected).
function buildCustomer(sess) {
  const cd = sess.customer_details || {};
  const sd = sess.shipping_details || sess.collected_information?.shipping_details || null;
  const c = {};
  if (str(cd.email, 254)) c.email = str(cd.email, 254);
  if (str(cd.name)) c.name = str(cd.name);
  if (str(cd.phone)) c.phone = str(cd.phone);
  const billing = addressFields(cd.address);
  if (Object.keys(billing).length) c.billing = billing;
  if (sd && sd.address) {
    const shipping = { ...(str(sd.name) ? { name: str(sd.name) } : {}), ...addressFields(sd.address) };
    if (Object.keys(shipping).length) c.shipping = shipping;
  }
  if (Object.keys(c).length) c.locale = ["it", "en", "ru"].includes(sess.locale) ? sess.locale : "it";
  return c;
}

// Consent evidence copied from the session metadata written by create-checkout: privacy_accepted, consent_email, consent_channels,
// consent_third_party, privacy_version, consent_at. Sessions created before the four consents carry marketing_optout instead
// (email_marketing = not objected); sessions with no consent metadata at all are all false ("not recorded").
function buildConsent(sess) {
  const md = (sess && sess.metadata) || {};
  const email = md.consent_email !== undefined ? md.consent_email === "1" : md.marketing_optout !== undefined ? md.marketing_optout !== "1" : false;
  return { privacy: md.privacy_accepted === "1", email_marketing: email, other_channels: md.consent_channels === "1", third_party: md.consent_third_party === "1", privacy_version: str(md.privacy_version, 40), at: str(md.consent_at, 40) };
}

function lineKind(item) {
  if (!item) return null;
  if (item.type === "physical") return "vasi";
  return Array.isArray(item.tiersCents) ? "masterclass" : "certificati";
}

// Lines of the order for the private tabs. Ids come from the Stripe product metadata (listLineItems expanded) or, when
// that is missing, from the session's item_ids when the counts match; with no Stripe lines at all the lines are
// rebuilt from item_ids/bookings and the catalogue. `skipped` counts lines whose catalogue kind is unknown.
function buildOrder(sess, lineItems, itemIds, bookings, items) {
  const ids = String(itemIds || "").split(",").map((x) => x.trim()).filter(Boolean);
  const seatsById = new Map(bookings.map((b) => [b.id, b.seats]));
  const lines = [];
  let skipped = 0;
  const push = (id, name, quantity, amount) => {
    const item = items && Object.prototype.hasOwnProperty.call(items, id) ? items[id] : null;
    const kind = lineKind(item) || (seatsById.has(id) ? "masterclass" : null);
    if (!ID_RE.test(id) || !kind || lines.length >= MAX_ORDER_LINES) {
      skipped++;
      return;
    }
    const line = { id, kind, name: str(name) || str(item && (item.name_it || item.name)) || id, quantity: Number.isInteger(quantity) && quantity >= 1 ? quantity : 1, amount_cents: Number.isInteger(amount) && amount >= 0 ? amount : 0 };
    if (kind === "masterclass" && seatsById.has(id)) {
      line.seats = seatsById.get(id);
      line.quantity = 1;
    }
    lines.push(line);
  };
  if (lineItems.length) {
    const positional = lineItems.length === ids.length;
    lineItems.forEach((li, i) => {
      const prod = li && li.price && typeof li.price.product === "object" && li.price.product ? li.price.product : null;
      const fromProduct = prod && prod.metadata && typeof prod.metadata.item_id === "string" ? prod.metadata.item_id : "";
      const id = fromProduct || (positional ? ids[i] : "");
      push(id, (li && (li.description || (prod && prod.name))) || "", li && li.quantity, li && (Number.isInteger(li.amount_total) ? li.amount_total : li.amount_subtotal));
    });
  }
  if (!lines.length && ids.length) {
    // no Stripe lines, or none could be tied to a catalogue id: rebuild the lines from item_ids and the catalogue
    skipped = 0;
    for (const id of ids) {
      const item = items && Object.prototype.hasOwnProperty.call(items, id) ? items[id] : null;
      const amount = item && Number.isInteger(item.priceCents) && !seatsById.has(id) ? item.priceCents : 0;
      push(id, "", 1, amount);
    }
  }
  const created = typeof sess.created === "number" ? new Date(sess.created * 1000) : new Date();
  return {
    order: {
      total_cents: Number.isInteger(sess.amount_total) && sess.amount_total >= 0 ? sess.amount_total : 0,
      currency: str(String(sess.currency || "eur"), 10).toLowerCase(),
      created_iso: created.toISOString(),
      lines,
    },
    skipped,
  };
}

function makeHandler({
  stripeFactory = defaultStripeFactory,
  env = process.env,
  notify = notifyOwner,
  getCatalogue = catalogueSource.getCatalogue,
  markSold = catalogueSource.markSold,
  markSoldLocal = catalogueSource.markSoldLocal,
  markBookedLocal = catalogueSource.markBookedLocal,
  fetchImpl = globalThis.fetch,
} = {}) {
  return async function handler(event) {
    const headers = event.headers || {};
    const lower = {};
    for (const k of Object.keys(headers)) lower[k.toLowerCase()] = headers[k];
    const requestId = lower["x-nf-request-id"] || crypto.randomUUID();
    const log = (level, obj) => console[level](JSON.stringify({ ...obj, request_id: requestId }));
    const res = (statusCode, body) => ({ statusCode, headers: { "Content-Type": "application/json", "x-request-id": requestId }, body: JSON.stringify(body) });

    if (event.httpMethod !== "POST") return res(405, { error: "method_not_allowed" });
    if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
      log("error", { event: "config_missing", variable: "STRIPE_SECRET_KEY/STRIPE_WEBHOOK_SECRET" });
      return res(500, { error: "server_error" });
    }
    const signature = lower["stripe-signature"];
    const raw = decodeBody(event);

    let stripe;
    try {
      stripe = stripeFactory(env.STRIPE_SECRET_KEY);
    } catch (err) {
      log("error", { event: "unexpected_error", name: err && err.name, message: safeText(err && err.message, 200) });
      return res(500, { error: "server_error" });
    }

    let stripeEvent;
    try {
      stripeEvent = stripe.webhooks.constructEvent(raw, signature, env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      log("warn", { event: "webhook_bad_signature", type: err && err.type, message: safeText(err && err.message, 200) });
      return res(400, { error: "invalid_signature" });
    }
    if (!HANDLED.includes(stripeEvent.type)) return res(200, { received: true, ignored: true });

    const session = stripeEvent.data.object;
    const kind =
      stripeEvent.type === "checkout.session.async_payment_failed"
        ? "failed"
        : stripeEvent.type === "checkout.session.async_payment_succeeded"
          ? "paid"
          : paymentKind(session);
    try {
      let lineItems = [];
      try {
        const list = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100, expand: ["data.price.product"] });
        lineItems = list.data || [];
      } catch (_) {
        log("warn", { event: "list_line_items_failed", session_id: session.id });
      }
      const itemIds = (session.metadata && session.metadata.item_ids) || "";
      // Marks the ordered unique pieces as sold and books the masterclass seats (one Apps Script call).
      // Returns the lines for the owner ("ACTION: ..." / "OVERBOOKED ...", joined by newlines), "" when all
      // went well. Never throws: marking problems must not turn into a non-200 answer to Stripe.
      let sheetOutcome; // shown in Stripe's delivery log: ok | nothing_to_record | failed:<reason>
      let calendarOutcome = "none"; // ok | partial | none (nothing to book, or no customer email)
      let scriptVersion; // contract version the deployed Apps Script answered with (1 = no version field, an old script)
      let certsOutcome; // per certificate: <status>/<email>/<pdf> as the script answered, shown in Stripe's delivery log
      let ordersOutcome = "none"; // ok | partial | none (nothing to log, or not configured) | failed:<code>
      const oversold = []; // unique pieces someone else had already bought (ids only), shown in Stripe's delivery log
      const calendarIssues = []; // "<id>:<reason>" per booking without an event, shown in Stripe's delivery log (ids and fixed reasons only)
      const recordPaid = async (ids, sess, evt) => {
        let pieces = [];
        let localDone = false;
        const bookings = parseBookings(sess.metadata && sess.metadata.bookings);
        const book = bookings.map((b) => `${b.id}:${b.seats}`);
        const lines = [];
        const customer = buildCustomer(sess);
        const hasCustomer = Boolean(customer.email);
        let order = null; // {order, skipped}: the order POSTed for the private tabs
        const ordersAction = (why) => {
          ordersOutcome = `failed:${safeText(why, 40)}`;
          return `ACTION: record this order in the orders sheet manually (${clean(why, 60)})`;
        };
        const calendarLine = (id, reason) => {
          calendarIssues.push(`${clean(id, 40)}:${clean(reason, 60)}`);
          return `ACTION: create the calendar event for ${clean(id, 40)} manually (${clean(reason, 60)})`;
        };
        const manual = (why) => {
          const out = [];
          const hint = why === "script_outdated" ? " (Apps Script needs updating)" : "";
          if (pieces.length) out.push(`ACTION: mark ${pieces.join(", ")} as sold in the sheet manually${hint}`);
          for (const b of bookings) out.push(`ACTION: add ${b.seats} seats to ${b.id} in the sheet manually (seats_booked)${hint}`);
          if (hasCustomer) {
            calendarOutcome = "partial";
            for (const b of bookings) out.push(calendarLine(b.id, why === "script_outdated" ? "Apps Script needs updating" : "sheet update failed"));
          }
          if (order && order.order.lines.length && why !== "not_configured") out.push(ordersAction(why)); // not_configured: the order log is simply off
          return out;
        };
        const localEffects = () => {
          if (pieces.length) markSoldLocal(pieces); // sold at once, before the published CSV catches up
          if (bookings.length) markBookedLocal(bookings, { sessionId: sess.id }); // seats taken at once, once per session
          localDone = true;
        };
        try {
          let items = null;
          if (ids || bookings.length) ({ items } = await getCatalogue({ fetchImpl, env }));
          if (ids) pieces = uniquePieceIds(ids, items);
          order = buildOrder(sess, lineItems, ids, bookings, items);
          // personalised gift cards: number + PDF per card (deterministic number, so Stripe retries rebuild the same one)
          const certificates = [];
          const wantedCerts = certLib.parseCertificates(sess.metadata, lineItems);
          for (let ci = 0; ci < wantedCerts.length; ci++) {
            const wc = wantedCerts[ci];
            const entry = { ...wc, email: customer.email || wc.recipient_email, number: certLib.certNumber(sess.id, ci), valid_until: certLib.validUntil(typeof sess.created === "number" ? sess.created * 1000 : Date.now()), locale: ["it", "en", "ru"].includes(customer.locale) ? customer.locale : "it" };
            try {
              entry.pdf_base64 = (await certLib.buildPdf({ id: entry.id, recipient: entry.recipient, from: entry.from, wishes: entry.wishes, persons: entry.persons, number: entry.number, validUntil: entry.valid_until }, entry.locale)).toString("base64");
            } catch (err) {
              log("error", { event: "certificate_pdf_failed", session_id: sess.id, id: entry.id, message: safeText(err && err.message, 120) });
              lines.push(`ACTION: the PDF of certificate ${entry.number} could not be generated: create it manually`);
            }
            certificates.push(entry);
          }
          const hasWork = pieces.length > 0 || bookings.length > 0;
          const hasOrder = order.order.lines.length > 0;
          if (!hasWork) sheetOutcome = "nothing_to_record";
          if (!hasWork && !hasOrder) return "";
          if (hasWork) localEffects();
          let timer;
          const deadline = new Promise((resolve) => {
            timer = setTimeout(() => resolve({ ok: false, reason: "deadline" }), certificates.length ? CERT_DEADLINE_MS : MARK_DEADLINE_MS);
          });
          const r = await Promise.race([markSold(pieces, { fetchImpl, env, bookings, sessionId: sess.id, customer, order: order.order, consent: buildConsent(sess), certificates }), deadline]).finally(() => clearTimeout(timer));
          if (r && r.ok) {
            if (hasWork) sheetOutcome = "ok";
            scriptVersion = r.version;
            if (certificates.length) {
              if (!r.certificates || !(r.version >= 14)) { certsOutcome = ["script_outdated"]; lines.push("ACTION: the Apps Script is older than version 14: the gift card PDFs and e-mails may NOT have been sent"); }
              else certsOutcome = r.certificates.map((c) => [c.number, c.status || c.reason || "?", c.email, c.pdf].filter(Boolean).join("/"));
            }
            if (hasOrder) {
              const o = r.orders;
              if (!o) lines.push(ordersAction("script_outdated"));
              else if (o.status === "ok") ordersOutcome = o.reason === "partial" || order.skipped ? "partial" : "ok";
              else lines.push(ordersAction(o.reason || o.status));
              if (ordersOutcome === "partial") lines.push("ACTION: some order lines are missing in the orders sheet, check it manually");
            }
            if (hasCustomer && bookings.length) calendarOutcome = "ok"; // downgraded to partial below
            if (pieces.length) log("info", { event: "sold_marked", session_id: sess.id, event_id: evt.id, ids: pieces });
            for (const id of Array.isArray(r.oversold) ? r.oversold : []) {
              if (!pieces.includes(id) || oversold.includes(id)) continue;
              oversold.push(id);
              log("warn", { event: "piece_oversold", session_id: sess.id, event_id: evt.id, id });
              lines.push(`OVERSOLD ${clean(id, 40)}: refund this order (already sold to someone else)`);
            }
            if (bookings.length) {
              log("info", { event: "seats_booked", session_id: sess.id, event_id: evt.id, bookings: book });
              const reply = new Map((Array.isArray(r.booked) ? r.booked : []).map((b) => [b.id, b]));
              for (const b of bookings) {
                const e = reply.get(b.id);
                if (!e) {
                  log("warn", { event: "seats_book_unconfirmed", session_id: sess.id, event_id: evt.id, id: b.id });
                  lines.push(`ACTION: add ${b.seats} seats to ${b.id} in the sheet manually (seats_booked)`);
                  if (hasCustomer) {
                    calendarOutcome = "partial";
                    lines.push(calendarLine(b.id, "booking not in the sheet"));
                  }
                  continue;
                }
                if (e.overbooked) {
                  log("warn", { event: "seats_overbooked", session_id: sess.id, event_id: evt.id, id: b.id });
                  lines.push(`OVERBOOKED ${b.id}: refund this booking or move it`);
                }
                if (!hasCustomer) continue; // no invitation without a customer email: nothing to report
                const c = e.calendar;
                if (c && (c.status === "created" || c.status === "exists")) continue;
                calendarOutcome = "partial";
                // no calendar field = a v2 script that was not updated; ids and reasons only in the log, never email or name
                const why = c ? c.reason || c.status : "Apps Script needs updating";
                if (c) log("warn", { event: c.status === "failed" ? "calendar_failed" : "calendar_skipped", session_id: sess.id, event_id: evt.id, id: b.id, reason: safeText(why, 60) });
                lines.push(calendarLine(b.id, why));
              }
            }
            return lines.join("\n");
          }
          const reason = (r && r.reason) || "unknown";
          if (!hasWork) {
            // nothing to mark or book: only the order log failed (not_configured = the feature is simply off)
            if (reason === "not_configured") return "";
            log("warn", { event: "orders_log_failed", session_id: sess.id, event_id: evt.id, reason: safeText(reason, 60) });
            return ordersAction(reason);
          }
          sheetOutcome = `failed:${safeText(reason, 40)}`;
          if (reason === "not_configured") log("warn", { event: "sold_mark_not_configured", session_id: sess.id, event_id: evt.id, ids: pieces, bookings: book });
          else log("warn", { event: "sold_mark_failed", session_id: sess.id, event_id: evt.id, ids: pieces, bookings: book, reason: safeText(reason, 60) });
          return manual(reason).join("\n");
        } catch (err) {
          try {
            if (!localDone) localEffects();
          } catch (_) {}
          sheetOutcome = "failed:error";
          log("warn", { event: "sold_mark_failed", session_id: sess.id, event_id: evt.id, ids: pieces, bookings: book, reason: "error", name: err && err.name });
          return manual("error").join("\n");
        }
      };
      const logNotConfigured = () => {
        // No PII here: this is the only trace the owner has when no channel is configured.
        const sd = session.shipping_details || session.collected_information?.shipping_details || null;
        const country = (sd && sd.address && sd.address.country) || (session.customer_details && session.customer_details.address && session.customer_details.address.country) || null;
        log("warn", {
          event: "owner_notify_not_configured",
          session_id: session.id,
          event_id: stripeEvent.id,
          item_ids: itemIds,
          amount_total: session.amount_total,
          currency: session.currency,
          payment_status: session.payment_status,
          country,
          kind,
        });
      };
      if (!env.OWNER_NOTIFY_WEBHOOK_URL) logNotConfigured();
      let summary = buildOrderSummary(session, lineItems, itemIds, kind);
      if (kind === "paid") {
        // Stripe retries are harmless: the Apps Script sets sold=true again and skips a session/item it already booked.
        const manual = await recordPaid(itemIds, session, stripeEvent);
        if (manual) summary += `\n${manual}`;
      }
      const delivered = await notify(summary, env, undefined, requestId);
      if (env.OWNER_NOTIFY_WEBHOOK_URL && delivered === false) logNotConfigured(); // invalid URL: nothing was sent
      log("info", { event: "order_completed", event_type: stripeEvent.type, kind, event_id: stripeEvent.id, session_id: session.id, item_ids: itemIds, amount_total: session.amount_total, payment_status: session.payment_status });
      return res(200, sheetOutcome ? { received: true, sheet: sheetOutcome, calendar: calendarOutcome, orders: ordersOutcome, ...(scriptVersion ? { script_version: scriptVersion } : {}), ...(certsOutcome ? { certificates: certsOutcome } : {}), ...(calendarIssues.length ? { calendar_issues: calendarIssues } : {}), ...(oversold.length ? { oversold } : {}) } : { received: true });
    } catch (err) {
      const out = { event: "webhook_processing_failed", event_id: stripeEvent.id, session_id: session.id, name: err && err.name };
      if (err && err.name === "NotifyFetchError") out.code = err.code; // never the URL
      else out.message = safeText(err && err.message, 200);
      log("error", out);
      return res(500, { error: "server_error" }); // Stripe will retry
    }
  };
}

exports.handler = makeHandler();
exports.makeHandler = makeHandler;
exports.buildOrderSummary = buildOrderSummary;
exports.notifyOwner = notifyOwner;
exports.clean = clean;
exports.uniquePieceIds = uniquePieceIds;
exports.buildOrder = buildOrder;
exports.buildCustomer = buildCustomer;
exports.buildConsent = buildConsent;
