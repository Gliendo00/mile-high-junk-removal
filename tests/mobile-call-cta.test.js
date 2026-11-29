// Guards the mobile call CTAs and business-info consistency added 2026-11-29
// (Grok audit follow-up): header call button markup, the sticky Call/Text bar
// label, the footer 24/7 line, the GBP hasMap link, and /book/ staying free of
// the sticky bar (it would cover the booking wizard's Next/Submit buttons).
//
// Run with:  node tests/mobile-call-cta.test.js

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const SITE_DIR = path.join(__dirname, "..");
const GBP = "https://www.google.com/maps?cid=14327598877393898794";
const files = fs.readdirSync(SITE_DIR).filter((f) => f.endsWith(".html")).concat(["book/index.html"]);

let stickyPages = 0;
for (const rel of files) {
  const html = fs.readFileSync(path.join(SITE_DIR, rel), "utf8");

  // Header call button: tel link, accessible name, full number + short label.
  assert.match(html, /<a href="tel:3039901812" class="btn btn-primary nav-utility-phone" aria-label="Call 303-990-1812">/, `${rel}: header call button`);
  assert.match(html, /<span class="nav-utility-phone-number">303-990-1812<\/span><span class="nav-utility-phone-short" aria-hidden="true">Call<\/span>/, `${rel}: header call labels`);

  // Footer availability line, same wording as the Contact page Hours card.
  assert.ok(html.includes('<span class="text-muted">Available 24/7 for calls, texts and inquiries</span>'), `${rel}: footer 24/7 line`);

  const bar = html.match(/<div class="sticky-cta-bar">([\s\S]*?)<\/div>/);
  if (rel === "book/index.html") {
    assert.strictEqual(bar, null, "book/index.html must not include the sticky Call/Text bar");
  } else if (bar) {
    stickyPages++;
    assert.match(bar[1], /<a href="tel:3039901812" class="btn btn-primary">[\s\S]*?Call 303-990-1812\s*<\/a>/, `${rel}: sticky call label`);
    assert.match(bar[1], /<a href="sms:3039901812" class="btn btn-secondary">[\s\S]*?Text (a Photo|Photos|Us)\s*<\/a>/, `${rel}: sticky text button`);
    assert.ok(!/Call Now/.test(bar[1]), `${rel}: sticky bar still says Call Now`);
  }

  // Business node: hasMap points at the verified GBP listing; no street address or geo.
  const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .flatMap((m) => { const j = JSON.parse(m[1]); return j["@graph"] || [j]; });
  const biz = ld.find((n) => n["@id"] === "https://www.milehighjunkremoval.net/#business");
  if (biz) {
    assert.strictEqual(biz.hasMap, GBP, `${rel}: business hasMap`);
    assert.ok(!biz.address || !biz.address.streetAddress, `${rel}: no street address (service-area business)`);
    assert.ok(!biz.geo, `${rel}: no geo coordinates`);
  }
}
assert.ok(stickyPages >= 60, `expected the sticky bar on 60 pages, found ${stickyPages}`);
console.log(`PASS mobile-call-cta (${files.length} files, ${stickyPages} sticky bars)`);
