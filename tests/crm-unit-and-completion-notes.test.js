// CRM: Unit / Apt box on address forms, completion notes in client job
// history + their own job-page section, and Home card order.
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log("PASS - " + name);
  } catch (err) {
    failed++;
    console.log("FAIL - " + name);
    console.log(err);
  }
}

global.window = {};
require(path.join(root, "admin/address-unit.js"));
const U = global.window.AdminAddressUnit;

test("split() pulls a trailing unit off the street line", () => {
  assert.deepStrictEqual(U.split("123 Main St, Apt 4B"), { street: "123 Main St", unit: "Apt 4B" });
  assert.deepStrictEqual(U.split("123 Main St #305"), { street: "123 Main St", unit: "#305" });
  assert.deepStrictEqual(U.split("1 Elm St Ste. 200"), { street: "1 Elm St", unit: "Ste. 200" });
  assert.deepStrictEqual(U.split("4 Pine St Apt B"), { street: "4 Pine St", unit: "Apt B" });
});

test("split() leaves street names that only look like unit words alone", () => {
  for (const s of ["500 Suite Ave", "12 Lot Ln", "77 Unit Dr", "9 Space Center Blvd", "123 Main St"]) {
    assert.deepStrictEqual(U.split(s), { street: s, unit: "" });
  }
});

test("combine() adds the unit, labels a bare number, and never doubles it", () => {
  assert.strictEqual(U.combine("123 Main St", "4B"), "123 Main St, Unit 4B");
  assert.strictEqual(U.combine("123 Main St", "Apt 2"), "123 Main St, Apt 2");
  assert.strictEqual(U.combine("123 Main St", "#7"), "123 Main St, #7");
  assert.strictEqual(U.combine("123 Main St", ""), "123 Main St");
  assert.strictEqual(U.combine("123 Main St, Apt 4", ""), "123 Main St, Apt 4");
  assert.strictEqual(U.combine("123 Main St, Apt 4", "Unit 9"), "123 Main St, Unit 9");
});

test("all five address forms load the helper and save through it", () => {
  for (const f of ["booking-new", "booking-past", "booking-edit", "estimate-new"]) {
    assert.ok(read(`admin/${f}/index.html`).includes('<script src="../address-unit.js"></script>'), f);
    const src = read(`admin/${f}.js`);
    assert.ok(/AdminAddressUnit\.attach\(serviceAddressInput\)/.test(src), f);
    assert.ok(/address: serviceUnit \? serviceUnit\.value\(\) : serviceAddressInput\.value\.trim\(\)/.test(src), f);
  }
  assert.ok(read("admin/client/index.html").includes('<script src="../address-unit.js"></script>'));
  assert.ok(/AdminAddressUnit\.attach\(addressInput\)/.test(read("admin/client-detail.js")));
  assert.ok(/serviceUnit\.set\(serviceAddress\.address/.test(read("admin/booking-edit.js")), "Edit Job splits the saved line back out");
});

test("client API returns each job's completion note and the client page shows it", () => {
  const api = read("api/admin/client.js");
  assert.ok(/review_request_sent_at, operational_note"/.test(api));
  assert.ok(/operationalNote: b\.operational_note \|\| null/.test(api));
  const ui = read("admin/client-detail.js");
  assert.ok(/if \(b\.operationalNote\)/.test(ui));
  assert.ok(/createTextNode\(b\.operationalNote\)/.test(ui), "note is inserted as text, never HTML");
});

test("job page shows completion notes in their own section, not inside Payments", () => {
  const html = read("admin/booking/index.html");
  const notes = html.indexOf('<section class="admin-section" id="d-operational-note-row"');
  assert.ok(notes > 0);
  assert.ok(html.indexOf("<h2>Completion Notes</h2>") > notes);
  assert.ok(notes < html.indexOf("<h2>Payments</h2>"));
  assert.strictEqual(html.split('id="d-operational-note-text"').length, 2);
  assert.strictEqual(html.split('id="d-operational-note-edit-btn"').length, 2);
});

test("Home: Today's Schedule card comes before Leads Need Your Attention", () => {
  const html = read("admin/home/index.html");
  const schedule = html.indexOf("admin-home-schedule-card");
  const leads = html.indexOf("admin-home-card-priority");
  assert.ok(schedule > 0 && leads > 0 && schedule < leads);
});

console.log(`\n${7 - failed}/7 passed.`);
if (failed) process.exit(1);
