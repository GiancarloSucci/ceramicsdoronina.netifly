// Gift certificates in the Apps Script (v13): runs issueCertificates_ and the menu helpers in a vm with minimal fakes.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const CODE = fs.readFileSync(path.join(__dirname, "..", "tools", "apps-script", "Code.gs"), "utf8");

function world({ failMail = false } = {}) {
  const rows = []; // the tab Certificati_Emessi, header included
  const mails = [];
  const files = [];
  const tabs = {};
  const sheet = {
    getLastRow: () => rows.length,
    getRange: (r, c, nr = 1, nc = 1) => ({
      setValues: (vs) => { vs.forEach((v, i) => { rows[r - 1 + i] = v.slice(); }); return { setFontWeight() {} }; },
      getValues: () => rows.slice(r - 1, r - 1 + nr).map((x) => x.slice(c - 1, c - 1 + nc)),
      setValue: (v) => { rows[r - 1][c - 1] = v; },
      setDataValidation() {},
      setFontWeight() {},
    }),
    getDataRange: () => ({ getValues: () => rows.map((x) => x.slice()) }),
    setFrozenRows() {},
    appendRow: (v) => rows.push(v),
  };
  const target = { getSheetByName: (n) => (tabs[n] ? sheet : null), insertSheet: (n) => { tabs[n] = true; return sheet; }, getUrl: () => "u" };
  const ctx = {
    console, Date, JSON, String, Array, Object, Math, parseInt, RegExp, Error,
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => ({ ORDERS_SPREADSHEET_ID: "o", CERT_FOLDER_ID: "f" })[k] || null, setProperty() {} }) },
    SpreadsheetApp: { openById: () => target, newDataValidation: () => ({ requireValueInList() { return { build() { return {}; } }; } }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => "owner@example.com" }) },
    Utilities: { base64Decode: (s) => Buffer.from(s, "base64"), newBlob: (b, t, n) => ({ bytes: b, type: t, name: n }) },
    DriveApp: { getFolderById: () => ({ createFile: (b) => { files.push(b.name); return { getUrl: () => "https://drive/" + "x".repeat(28) } ; } }), getFileById: () => ({ getBlob: () => ({ name: "f.pdf" }) }) },
    GmailApp: { sendEmail: (to, subject, body, opts) => { if (failMail) throw new Error("quota"); mails.push({ to, subject, body, attach: opts && opts.attachments ? opts.attachments.length : 0 }); } },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  };
  ctx.LockService = { getScriptLock: () => ({ waitLock() {}, tryLock: () => true, releaseLock() {} }) };
  vm.createContext(ctx);
  vm.runInContext(CODE, ctx);
  return { ctx, rows, mails, files, send: () => ctx.processCertificateQueue() };
}

const CERT = { number: "CD-ABC234", id: "gc-50", format: "electronic", recipient: "Maria Rossi", from: "Anna", wishes: "Auguri", email: "buyer@example.com", persons: 2, locale: "it", valid_until: "13.12.2027", pdf_base64: Buffer.from("%PDF-1.4 test").toString("base64") };

test("issue: PDF saved and row 'pagato' / 'in coda' at once, no e-mail in the web call (it stays fast)", () => {
  const w = world();
  const r = w.ctx.issueCertificates_("cs_1", [CERT], {});
  assert.deepEqual(r, [{ number: "CD-ABC234", status: "issued", pdf: "saved", email: "queued" }]);
  assert.deepEqual(w.files, ["CD-ABC234.pdf"]);
  assert.equal(w.rows[0][0], "numero");
  assert.deepEqual([w.rows[1][0], w.rows[1][3], w.rows[1][4], w.rows[1][5], w.rows[1][14]], ["CD-ABC234", "pagato", "elettronica", "Maria Rossi", "in coda"]);
  assert.equal(w.mails.length, 0);
});

test("queue: the buyer gets the PDF, the owner a notification; the row becomes 'si'; a second run sends nothing", () => {
  const w = world();
  w.ctx.issueCertificates_("cs_1", [CERT], {});
  w.send();
  assert.deepEqual(w.mails.map((m) => [m.to, m.attach]), [["buyer@example.com", 1], ["owner@example.com", 0]]);
  assert.match(w.mails[0].subject, /CD-ABC234/);
  assert.match(w.mails[0].body, /workshop di gruppo/);
  assert.equal(w.rows[1][14], "si");
  w.send();
  assert.equal(w.mails.length, 2);
});

test("printed certificate: the buyer gets the pickup text without PDF, the owner the PDF to print", () => {
  const w = world();
  w.ctx.issueCertificates_("cs_2", [{ ...CERT, format: "printed", locale: "ru" }], {});
  w.send();
  assert.equal(w.rows[1][4], "stampata");
  assert.deepEqual(w.mails.map((m) => [m.to, m.attach]), [["buyer@example.com", 0], ["owner@example.com", 1]]);
  assert.match(w.mails[0].body, /Via San Donato 17r/);
  assert.match(w.mails[0].subject, /самовывоз/);
});

test("recipient e-mail: the recipient gets the gift card PDF too; printed: never", () => {
  const w = world();
  w.ctx.issueCertificates_("cs_6", [{ ...CERT, recipient_email: "maria@example.com", from: "Anna" }], {});
  w.send();
  assert.deepEqual(w.mails.map((m) => [m.to, m.attach]), [["buyer@example.com", 1], ["maria@example.com", 1], ["owner@example.com", 0]]);
  assert.match(w.mails[1].body, /Anna ti ha regalato/);
  assert.equal(w.rows[1][16], "maria@example.com");
  const p = world();
  p.ctx.issueCertificates_("cs_7", [{ ...CERT, format: "printed", recipient_email: "maria@example.com" }], {});
  p.send();
  assert.deepEqual(p.mails.map((m) => m.to), ["buyer@example.com", "owner@example.com"]);
});

test("a Stripe retry (same number) adds nothing and mails nothing again", () => {
  const w = world();
  w.ctx.issueCertificates_("cs_3", [CERT], {});
  w.send();
  const again = w.ctx.issueCertificates_("cs_3", [CERT], {});
  w.send();
  assert.deepEqual(again, [{ number: "CD-ABC234", status: "exists" }]);
  assert.equal(w.mails.length, 2);
  assert.equal(w.rows.length, 2);
});

test("bad data is refused; a mail failure is noted in the row; formulas are neutralised", () => {
  const w = world();
  assert.deepEqual(w.ctx.issueCertificates_("cs_4", [{ ...CERT, number: "X" }, { ...CERT, email: "nope", number: "CD-ABC235" }], {}).map((x) => x.status), ["failed", "failed"]);
  const f = world({ failMail: true });
  f.ctx.issueCertificates_("cs_5", [{ ...CERT, recipient: "=HYPERLINK(1)" }], {});
  f.send();
  assert.match(String(f.rows[1][14]), /^NO: quota/);
  assert.equal(f.rows[1][5], "'=HYPERLINK(1)");
});
