// Job Receipt (2026-12-18) — POST /api/admin/booking?resource=job-receipt.
// Offline: supabase-admin is replaced at require-time with a tiny fake, and
// Resend's HTTP call is a stubbed global fetch. No network, no real DB.
//
// Run with:  node tests/job-receipt.test.js

const Module = require("module");
const path = require("path");
const assert = require("assert");

const BOOKING_ID = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ID = "22222222-2222-4222-8222-222222222222";

let db;
function resetDb() {
  db = {
    bookings: [
      {
        id: BOOKING_ID,
        customer_id: CUSTOMER_ID,
        service_type: "junk_removal",
        appointment_date: "2026-10-30",
        service_address: "123 Main St",
        service_city: "Denver",
        service_state: "CO",
        service_zip: "80202",
        tip_amount: null,
      },
    ],
    customers: [{ id: CUSTOMER_ID, first_name: "Pat", email: "pat@example.com" }],
    job_payments: [],
  };
}

const writes = [];
function fakeClient() {
  return {
    from(table) {
      let rows = (db[table] || []).slice();
      const q = {
        select() { return q; },
        eq(col, val) { rows = rows.filter((r) => r[col] === val); return q; },
        maybeSingle() { return Promise.resolve({ data: rows[0] || null, error: null }); },
        then(resolve, reject) { return Promise.resolve({ data: rows, error: null }).then(resolve, reject); },
        insert() { writes.push(table); return q; },
        update() { writes.push(table); return q; },
        delete() { writes.push(table); return q; },
      };
      return q;
    },
  };
}

const supabaseAdminPath = path.resolve(__dirname, "../api/_lib/supabase-admin.js");
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const resolved = (() => { try { return Module._resolveFilename(request, parent, isMain); } catch (e) { return null; } })();
  if (resolved === supabaseAdminPath) return { getServiceClient: () => fakeClient() };
  return origLoad.apply(this, arguments);
};

const { handleSendJobReceipt, buildJobReceiptEmailHtml } = require("../api/_lib/job-receipt");

let fetchCalls = [];
let fetchResponse = { ok: true, status: 200, text: async () => "", json: async () => ({ id: "re_1" }) };
global.fetch = async (url, opts) => {
  fetchCalls.push({ url, opts, body: JSON.parse(opts.body) });
  return fetchResponse;
};
process.env.RESEND_API_KEY = "test_key";

function mockRes() {
  return {
    statusCode: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}
async function send(body) {
  const res = mockRes();
  await handleSendJobReceipt({ body: body || { bookingId: BOOKING_ID, requestId: "req-12345678" } }, res, { email: "admin@test" });
  return res;
}
function payment(over) {
  return Object.assign(
    { id: "p" + Math.random(), booking_id: BOOKING_ID, amount: 100, payment_method: "cash", payment_type: "payment", payment_date: "2026-10-30", voided_at: null, created_at: "2026-10-30T20:00:00Z", notes: "INTERNAL NOTE" },
    over
  );
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test("split cash + Zelle job sends one receipt with both payments and the right total", async () => {
  db.job_payments.push(payment({ amount: 150, payment_method: "cash" }), payment({ amount: 125.5, payment_method: "zelle", created_at: "2026-10-30T21:00:00Z" }));
  const res = await send();
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.sentTo, "pat@example.com");
  assert.strictEqual(res.body.totalPaid, 275.5);
  assert.strictEqual(fetchCalls.length, 1);
  const call = fetchCalls[0];
  assert.strictEqual(call.url, "https://api.resend.com/emails");
  assert.deepStrictEqual(call.body.to, ["pat@example.com"]);
  assert.ok(/Payment Receipt/.test(call.body.subject));
  assert.ok(call.body.subject.includes("October 30, 2026"));
  assert.strictEqual(call.opts.headers["Idempotency-Key"], "job-receipt:" + BOOKING_ID + ":req-12345678");
  const html = call.body.html;
  assert.ok(html.includes("Cash") && html.includes("Zelle"));
  assert.ok(html.includes("$150.00") && html.includes("$125.50") && html.includes("$275.50"));
  assert.ok(html.includes("123 Main St Denver, CO 80202"));
  assert.ok(html.includes("Junk Removal"));
  assert.ok(!html.includes("INTERNAL NOTE"), "payment notes must never reach the customer");
  assert.deepStrictEqual(writes, [], "sending a receipt must never write to the database");
});

test("voided payments are left out; refunds subtract", async () => {
  db.job_payments.push(payment({ amount: 200 }), payment({ amount: 999, voided_at: "2026-10-31T00:00:00Z" }), payment({ amount: 50, payment_type: "refund", created_at: "2026-10-31T00:00:00Z" }));
  const res = await send();
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.totalPaid, 150);
  const html = fetchCalls[0].body.html;
  assert.ok(!html.includes("$999.00"));
  assert.ok(html.includes("Refund"));
});

test("tip is shown and included in Total Paid", async () => {
  db.bookings[0].tip_amount = 20;
  db.job_payments.push(payment({ amount: 100 }));
  const res = await send();
  assert.strictEqual(res.statusCode, 200);
  const html = fetchCalls[0].body.html;
  assert.ok(html.includes("Tip"));
  assert.ok(html.includes("$120.00"));
});

test("no payments -> refused, no email", async () => {
  const res = await send();
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(fetchCalls.length, 0);
});

test("fully refunded job -> refused", async () => {
  db.job_payments.push(payment({ amount: 100 }), payment({ amount: 100, payment_type: "refund" }));
  const res = await send();
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(fetchCalls.length, 0);
});

test("client without email -> refused", async () => {
  db.customers[0].email = null;
  db.job_payments.push(payment());
  const res = await send();
  assert.strictEqual(res.statusCode, 400);
  assert.ok(/no email/i.test(res.body.error));
  assert.strictEqual(fetchCalls.length, 0);
});

test("dumpster pickup leg -> refused", async () => {
  db.bookings[0].service_type = "dumpster_pickup";
  db.job_payments.push(payment());
  const res = await send();
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(fetchCalls.length, 0);
});

test("bad or unknown booking id -> 404", async () => {
  assert.strictEqual((await send({ bookingId: "nope" })).statusCode, 404);
  assert.strictEqual((await send({ bookingId: "33333333-3333-4333-8333-333333333333" })).statusCode, 404);
  assert.strictEqual(fetchCalls.length, 0);
});

test("Resend rejection -> 502 with a clear error", async () => {
  db.job_payments.push(payment());
  fetchResponse = { ok: false, status: 422, text: async () => "invalid to" };
  const res = await send();
  assert.strictEqual(res.statusCode, 502);
});

test("missing RESEND_API_KEY -> 500, nothing sent", async () => {
  delete process.env.RESEND_API_KEY;
  db.job_payments.push(payment());
  const res = await send();
  assert.strictEqual(res.statusCode, 500);
  assert.strictEqual(fetchCalls.length, 0);
});

test("email HTML escapes customer-controlled values", async () => {
  const html = buildJobReceiptEmailHtml({
    booking: { service_type: "junk_removal", appointment_date: "2026-10-30", service_address: '<script>alert(1)</script>' },
    payments: [payment({ amount: 10 })],
    totalPaid: 10,
    firstName: "<b>x</b>",
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>x</b>"));
});

test("admin route is wired to the receipt handler", async () => {
  const src = require("fs").readFileSync(path.resolve(__dirname, "../api/admin/booking.js"), "utf8");
  assert.ok(src.includes('req.query.resource === "job-receipt"'));
  assert.ok(src.includes("jobReceipt.handleSendJobReceipt"));
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    resetDb();
    writes.length = 0;
    fetchCalls = [];
    fetchResponse = { ok: true, status: 200, text: async () => "", json: async () => ({ id: "re_1" }) };
    process.env.RESEND_API_KEY = "test_key";
    try {
      await t.fn();
      console.log("ok - " + t.name);
    } catch (err) {
      failed++;
      console.log("FAIL - " + t.name + "\n  " + (err && err.stack ? err.stack : err));
    }
  }
  console.log("\n" + (tests.length - failed) + "/" + tests.length + " passed");
  if (failed) process.exit(1);
})();
