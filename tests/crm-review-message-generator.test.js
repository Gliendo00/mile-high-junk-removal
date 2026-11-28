// Review message generator (2026-11-28): after a job is marked completed in
// the shared closeout sheet (admin/job-closeout.js), the sheet turns into a
// "Ask for a Google Review" step built by admin/review-message.js.
//
// Run with:  node tests/crm-review-message-generator.test.js

const fs = require("fs");
const path = require("path");
const assert = require("assert");

function readSrc(relPath) {
  return fs.readFileSync(path.join(__dirname, "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

global.window = global.window || {};
require("../admin/review-message.js");
const RM = global.window.AdminReviewMessage;

const registered = [];
function test(name, fn) {
  registered.push({ name, fn });
}

const details = { firstName: "sarah", serviceLabel: "Junk Removal", city: "Aurora" };

test("every style includes the client's name, the review link, and the business name", () => {
  for (let i = 0; i < 3; i++) {
    const text = RM.generate(details, i);
    assert.ok(text.includes("Sarah"), "name, capitalized");
    assert.ok(text.includes(RM.REVIEW_LINK));
    assert.ok(text.includes("Mile High Junk Removal"));
  }
});

test("the 10% off thank-you is included by default and removed when switched off", () => {
  for (let i = 0; i < 3; i++) {
    assert.ok(RM.generate(details, i).includes(RM.OFFER_TEXT));
    assert.ok(!RM.generate(details, i, { includeOffer: false }).includes("10%"));
  }
});

test("the offer is never tied to leaving a review (Google review policy)", () => {
  assert.ok(/no review needed/.test(RM.OFFER_TEXT));
  assert.ok(/you or a friend/.test(RM.OFFER_TEXT));
  assert.ok(!/(for|in exchange for|when you) (leav|writ|post)/i.test(RM.OFFER_TEXT));
});

test("missing details never produce broken text", () => {
  for (let i = 0; i < 3; i++) {
    const text = RM.generate({}, i);
    assert.ok(!/undefined|null/.test(text));
    assert.ok(!/  /.test(text.replace(/\n/g, "")), "no double spaces");
  }
});

test("review-message.js never sends a message itself and never uses innerHTML", () => {
  const src = readSrc("admin/review-message.js");
  assert.ok(!/\.innerHTML\s*=/.test(src));
  assert.ok(!/\.insertAdjacentHTML\s*\(/.test(src));
  assert.ok(!/document\.write\s*\(/.test(src));
  const fetches = src.match(/adminFetch\(/g) || [];
  assert.strictEqual(fetches.length, 1, "only the explicit Mark request sent call");
  assert.ok(src.includes("'/api/admin/booking?resource=review-request'"));
});

test("job-closeout.js shows the review step only after the status save succeeds, and never for pickup visits", () => {
  const src = readSrc("admin/job-closeout.js");
  const chainEnd = src.indexOf("return chain.then(function () {");
  const renderIdx = src.indexOf("window.AdminReviewMessage.render(sheet", chainEnd);
  assert.ok(chainEnd !== -1 && renderIdx > chainEnd);
  assert.ok(/var showReviewStep = !isPickup && !!window\.AdminReviewMessage;/.test(src));
});

test("Schedule and the job page load review-message.js before job-closeout.js", () => {
  const sched = readSrc("admin/index.html");
  assert.ok(sched.indexOf('<script src="review-message.js">') !== -1);
  assert.ok(sched.indexOf('<script src="review-message.js">') < sched.indexOf('<script src="job-closeout.js">'));
  const job = readSrc("admin/booking/index.html");
  assert.ok(job.indexOf('<script src="../review-message.js">') !== -1);
  assert.ok(job.indexOf('<script src="../review-message.js">') < job.indexOf('<script src="../job-closeout.js">'));
});

let failed = 0;
for (const t of registered) {
  try {
    t.fn();
    console.log("PASS - " + t.name);
  } catch (err) {
    failed++;
    console.log("FAIL - " + t.name + "\n  " + (err && err.message));
  }
}
if (failed) {
  console.log(failed + " failed");
  process.exit(1);
}
console.log("All " + registered.length + " passed.");
