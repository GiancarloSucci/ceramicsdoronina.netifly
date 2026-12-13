"use strict";
// Personalised gift card: number, validity, PDF.
// The PDF is the template image (A5 portrait, the lower 40% is empty paper) with the recipient, the wishes and the
// number written on it. Text uses the embedded Noto Serif (Latin, Greek and Cyrillic), so Russian names work.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ASSETS = path.join(__dirname, "certificate-assets");
const TEMPLATE_BY_ID = { "gc-50": "gruppo", "gc-150": "individuale", "gc-200": "due", "gc-test": "prova" };
const A5 = { w: 419.53, h: 595.28 };
const VALID_YEARS = 1;
const STUDIO = "Via San Donato 17r, Genova";

const L = {
  it: { for: "Per", from: "Da parte di", persons1: "Valida per una persona", personsN: (n) => `Valida per ${n} persone`, two: "Valida per due persone", no: "Numero", until: "Valida fino al" },
  en: { for: "For", from: "From", persons1: "Valid for one person", personsN: (n) => `Valid for ${n} people`, two: "Valid for two people", no: "Number", until: "Valid until" },
  ru: { for: "Для", from: "От", persons1: "Действителен для одного человека", personsN: (n) => `Действителен для ${n} человек`, two: "Действителен для двоих", no: "Номер", until: "Действителен до" },
};

// CD-XXXXXX, deterministic from the Checkout session id and the position: a retried webhook builds the same number.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O/1/I/L
function certNumber(sessionId, index = 0) {
  const h = crypto.createHash("sha256").update(`${sessionId}:${index}`).digest();
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[h[i] % ALPHABET.length];
  return `CD-${out}`;
}

const pad = (n) => String(n).padStart(2, "0");
function validUntil(fromMs) {
  const d = new Date(fromMs);
  d.setUTCFullYear(d.getUTCFullYear() + VALID_YEARS);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

// Reads metadata gc_<n>_{id,fmt,to,from,wish,mail} (written by create-checkout) and the paid quantities.
function parseCertificates(metadata, lineItems = []) {
  const md = metadata || {};
  const out = [];
  for (let n = 1; n <= 3; n++) {
    const id = md[`gc_${n}_id`];
    if (!id) continue;
    const li = (lineItems || []).find((x) => x && x.price && x.price.product && x.price.product.metadata && x.price.product.metadata.item_id === id);
    out.push({
      id: String(id),
      format: md[`gc_${n}_fmt`] === "printed" ? "printed" : "electronic",
      recipient: String(md[`gc_${n}_to`] || ""),
      from: String(md[`gc_${n}_from`] || ""),
      wishes: String(md[`gc_${n}_wish`] || ""),
      recipient_email: String(md[`gc_${n}_mail`] || ""),
      persons: li && Number.isInteger(li.quantity) ? li.quantity : 1,
    });
  }
  return out;
}

function wrap(font, text, size, maxW) {
  const lines = [];
  for (const para of String(text).split(/\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(t, size) <= maxW) line = t;
      else { if (line) lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

// cert: {id, recipient, from, wishes, persons, number, validUntil}; locale it|en|ru. Returns a Buffer.
async function buildPdf(cert, locale = "it", deps = {}) {
  const { PDFDocument, rgb } = deps.pdfLib || require("pdf-lib");
  const fontkit = deps.fontkit || require("@pdf-lib/fontkit");
  const tpl = TEMPLATE_BY_ID[cert.id];
  if (!tpl) throw new Error("unknown_certificate_template");
  const t = L[locale] || L.it;
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(`Ceramics Doronina - ${cert.number}`);
  doc.setAuthor("Ceramics Doronina");
  const font = await doc.embedFont(fs.readFileSync(path.join(ASSETS, "NotoSerif-Regular.ttf")), { subset: true });
  const page = doc.addPage([A5.w, A5.h]);
  const jpg = await doc.embedJpg(fs.readFileSync(path.join(ASSETS, `${tpl}.jpg`)));
  page.drawImage(jpg, { x: 0, y: 0, width: A5.w, height: A5.h });

  const ink = rgb(0.42, 0.16, 0.14);   // burgundy
  const soft = rgb(0.35, 0.3, 0.28);
  const cx = A5.w / 2;
  const centered = (text, y, size, color) => {
    const w = font.widthOfTextAtSize(text, size);
    page.drawText(text, { x: Math.max(20, cx - w / 2), y, size, font, color });
  };
  let y = A5.h * (1 - 0.62); // top of the text area (about 62% down the page)
  centered(t.for, y, 12, soft);
  y -= 30;
  for (const line of wrap(font, cert.recipient, 26, A5.w - 80).slice(0, 2)) { centered(line, y, 26, ink); y -= 30; }
  y -= 8;
  if (cert.wishes) {
    for (const line of wrap(font, cert.wishes, 12.5, A5.w - 90).slice(0, 7)) { centered(line, y, 12.5, soft); y -= 17; }
    y -= 6;
  }
  if (cert.from) { centered(`${t.from} ${cert.from}`, y, 13, ink); y -= 22; }
  const who = cert.id === "gc-200" ? t.two : cert.persons > 1 ? t.personsN(cert.persons) : t.persons1;
  centered(who, 92, 12, soft);
  centered(`${t.no} ${cert.number}  ·  ${t.until} ${cert.validUntil}`, 74, 10.5, soft);
  centered(`Ceramics Doronina  ·  ${STUDIO}`, 58, 10, soft);
  return Buffer.from(await doc.save());
}

module.exports = { certNumber, validUntil, parseCertificates, buildPdf, TEMPLATE_BY_ID, STUDIO };
