const test = require("node:test");
const assert = require("node:assert");
const c = require("../functions/_certificate.js");

test("certNumber: deterministic CD-XXXXXX, different per session and position", () => {
  assert.match(c.certNumber("cs_live_1", 0), /^CD-[2-9A-HJKMNP-Z]{6}$/);
  assert.equal(c.certNumber("cs_live_1", 0), c.certNumber("cs_live_1", 0));
  assert.notEqual(c.certNumber("cs_live_1", 0), c.certNumber("cs_live_1", 1));
  assert.notEqual(c.certNumber("cs_live_1", 0), c.certNumber("cs_live_2", 0));
});

test("validUntil: one year after the purchase, dd.mm.yyyy", () => {
  assert.equal(c.validUntil(Date.UTC(2026, 11, 13)), "13.12.2027");
});

test("parseCertificates reads the session metadata and the paid persons", () => {
  const md = { gc_1_id: "gc-50", gc_1_fmt: "printed", gc_1_to: "Maria", gc_1_from: "Anna", gc_1_wish: "Auguri", gc_1_mail: "a@b.it", item_ids: "gc-50" };
  const li = [{ quantity: 3, price: { product: { metadata: { item_id: "gc-50" } } } }];
  assert.deepEqual(c.parseCertificates(md, li), [{ id: "gc-50", format: "printed", recipient: "Maria", from: "Anna", wishes: "Auguri", recipient_email: "a@b.it", persons: 3 }]);
  assert.deepEqual(c.parseCertificates({ item_ids: "v1" }, []), []);
});

test("buildPdf: a real PDF with a Russian name (embedded font), for each template", async () => {
  for (const id of ["gc-50", "gc-150", "gc-200"]) {
    const buf = await c.buildPdf({ id, recipient: "Мария Иванова", from: "Anna", wishes: "С днём рождения! Buon compleanno!", persons: 2, number: "CD-ABC234", validUntil: "13.12.2027" }, "ru");
    assert.equal(buf.subarray(0, 5).toString(), "%PDF-");
    assert.ok(buf.length > 100_000);
  }
  await assert.rejects(() => c.buildPdf({ id: "v1", recipient: "x", number: "CD-ABC234", validUntil: "" }), /unknown_certificate_template/);
});
