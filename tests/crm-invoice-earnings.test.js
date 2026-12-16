// Paid invoices reach Revenue automatically (?view=invoice-revenue), and
// "Invoice" is a payment method that pays the job's own invoice.
// Run with: node tests/crm-invoice-earnings.test.js

const Module = require("module");
const assert = require("assert");

let nextId = 1;
function makeId() {
  return "cccccccc-cccc-cccc-cccc-" + String(100000000000 + nextId++).padStart(12, "0");
}
function nowIso() {
  return new Date().toISOString();
}

class FakeQueryBuilder {
  constructor(table, db) {
    this.table = table;
    this.db = db;
    this.eqFilters = [];
    this.isFilters = [];
    this.neqFilters = [];
    this.inFilters = [];
    this.rangeFilters = [];
    this.orFilters = [];
    this._orders = [];
    this._limit = null;
    this._insertPayload = null;
    this._updatePayload = null;
    this._upsertPayload = null;
    this._upsertOpts = null;
    this._single = null;
  }
  select() {
    return this;
  }
  eq(col, val) {
    this.eqFilters.push({ col, val });
    return this;
  }
  is(col, val) {
    this.isFilters.push({ col, val });
    return this;
  }
  not(col, op, val) {
    if (op !== "is") throw new Error("fake .not() only supports 'is'");
    this.neqFilters.push({ col, val });
    return this;
  }
  gte(col, val) {
    this.rangeFilters.push((r) => r[col] >= val);
    return this;
  }
  lte(col, val) {
    this.rangeFilters.push((r) => r[col] <= val);
    return this;
  }
  neq(col, val) {
    this.neqFilters.push({ col, val });
    return this;
  }
  in(col, arr) {
    const set = new Set(arr);
    this.inFilters.push({ col, set });
    return this;
  }
  // Phase 3 — minimal PostgREST-style .or(): comma-separated
  // "field.op.value" clauses, OR'd together as one filter group.
  or(expr) {
    const clauses = String(expr)
      .split(",")
      .map((c) => {
        const parts = c.split(".");
        return { col: parts[0], op: parts[1], val: parts.slice(2).join(".") };
      });
    this.orFilters.push(clauses);
    return this;
  }
  order(col, opts) {
    this._orders.push({ col, asc: !opts || opts.ascending !== false });
    return this;
  }
  limit(n) {
    this._limit = n;
    return this;
  }
  insert(payload) {
    this._insertPayload = payload;
    return this;
  }
  update(payload) {
    this._updatePayload = payload;
    return this;
  }
  // Simulates job_payments.stripe_payment_intent_id's real partial UNIQUE
  // index — a same-intent upsert with ignoreDuplicates is a no-op, exactly
  // what makes mirrorStripePaymentToLedger() idempotent across its several
  // call sites (see that function's header comment).
  upsert(payload, opts) {
    this._upsertPayload = payload;
    this._upsertOpts = opts || {};
    return this;
  }
  single() {
    this._single = "single";
    return this._resolve();
  }
  maybeSingle() {
    this._single = "maybeSingle";
    return this._resolve();
  }
  then(resolve, reject) {
    return this._resolve().then(resolve, reject);
  }
  async _resolve() {
    const rows = (this.db[this.table] = this.db[this.table] || []);

    if (this._insertPayload) {
      if (this.db.__fkTables && this.db.__fkTables[this.table]) {
        for (const [col, refTable] of Object.entries(this.db.__fkTables[this.table])) {
          const val = this._insertPayload[col];
          if (val != null && !(this.db[refTable] || []).some((r) => r.id === val)) {
            return { data: null, error: { code: "23503", message: "foreign key violation on " + col } };
          }
        }
      }
      const row = Object.assign({ id: makeId(), created_at: nowIso(), updated_at: nowIso() }, this._insertPayload);
      rows.push(row);
      return this._single ? { data: row, error: null } : { data: [row], error: null };
    }

    if (this._upsertPayload) {
      const conflictCol = this._upsertOpts.onConflict;
      const conflictVal = conflictCol ? this._upsertPayload[conflictCol] : undefined;
      const existing = conflictCol && conflictVal != null ? rows.find((r) => r[conflictCol] === conflictVal) : null;
      if (existing && this._upsertOpts.ignoreDuplicates) {
        return { data: null, error: null };
      }
      const row = Object.assign({ id: makeId(), created_at: nowIso(), updated_at: nowIso() }, this._upsertPayload);
      rows.push(row);
      return { data: [row], error: null };
    }

    let matched = rows.filter(
      (r) =>
        this.eqFilters.every((f) => r[f.col] === f.val) &&
        this.isFilters.every((f) => (r[f.col] === undefined ? null : r[f.col]) === f.val) &&
        this.neqFilters.every((f) => (r[f.col] === undefined ? null : r[f.col]) !== f.val) &&
        this.rangeFilters.every((f) => f(r)) &&
        this.inFilters.every((f) => f.set.has(r[f.col])) &&
        this.orFilters.every((clauses) =>
          clauses.some((c) => {
            const rowVal = r[c.col] === undefined ? null : r[c.col];
            if (c.op === "is") return c.val === "null" ? rowVal === null : rowVal === c.val;
            if (c.op === "lt") return rowVal !== null && rowVal < c.val;
            if (c.op === "eq") return rowVal === c.val;
            return false;
          })
        )
    );

    if (this._updatePayload) {
      matched.forEach((r) => Object.assign(r, this._updatePayload));
      if (this._single === "maybeSingle") return { data: matched[0] || null, error: null };
      if (this._single === "single") return matched.length ? { data: matched[0], error: null } : { data: null, error: { message: "no rows" } };
      return { data: matched, error: null };
    }

    this._orders.forEach((ord) => {
      matched = matched.slice().sort((a, b) => {
        if (a[ord.col] < b[ord.col]) return ord.asc ? -1 : 1;
        if (a[ord.col] > b[ord.col]) return ord.asc ? 1 : -1;
        return 0;
      });
    });
    if (this._limit != null) matched = matched.slice(0, this._limit);

    if (this._single === "maybeSingle") return { data: matched[0] || null, error: null };
    if (this._single === "single") return matched.length ? { data: matched[0], error: null } : { data: null, error: { message: "no rows" } };
    return { data: matched, error: null };
  }
}

function createFakeServiceClient(db) {
  return { from: (table) => new FakeQueryBuilder(table, db), storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: "https://mock/signed" }, error: null }) }) } };
}
function createFakeAnonClient(overrides) {
  overrides = overrides || {};
  return {
    auth: {
      getUser: overrides.getUser || (async () => ({ data: null, error: { message: "not configured in this test" } })),
      refreshSession: overrides.refreshSession || (async () => ({ data: null, error: { message: "not configured in this test" } })),
    },
  };
}

let currentFakeAnon = null;
let currentFakeService = null;

(function interceptSupabaseModule() {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "@supabase/supabase-js") {
      return {
        createClient: function (_url, key) {
          if (key === process.env.SUPABASE_ANON_KEY) return currentFakeAnon;
          if (key === process.env.SUPABASE_SECRET_KEY) return currentFakeService;
          throw new Error("Unexpected Supabase key passed to createClient() in test: " + key);
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
})();

process.env.SUPABASE_URL = "https://mock.supabase.co";
process.env.SUPABASE_ANON_KEY = "mock-anon-key";
process.env.SUPABASE_SECRET_KEY = "mock-secret-key";
process.env.ADMIN_ALLOWED_EMAILS = "owner@milehighjunkremoval.net";

const bookingHandler = require("../api/admin/booking.js");
const bookingsHandler = require("../api/admin/bookings.js");

function makeReq(opts) {
  opts = opts || {};
  const json = opts.body !== undefined ? JSON.stringify(opts.body) : "";
  return {
    method: opts.method || "GET",
    headers: Object.assign({ "content-type": "application/json", "content-length": String(Buffer.byteLength(json)), cookie: opts.cookie || "" }, opts.headers || {}),
    body: opts.body,
    query: opts.query || {},
    socket: { remoteAddress: "127.0.0.1" },
  };
}
function makeRes() {
  const headers = {};
  const res = {
    statusCode: null,
    body: null,
    getHeader: (name) => headers[name.toLowerCase()],
    setHeader: (name, value) => {
      headers[name.toLowerCase()] = value;
    },
    status: function (code) {
      res.statusCode = code;
      return res;
    },
    json: function (obj) {
      res.body = obj;
      return res;
    },
  };
  return res;
}
function run(handler, req) {
  const res = makeRes();
  return Promise.resolve(handler(req, res)).then(() => res);
}

const ADMIN_EMAIL = "owner@milehighjunkremoval.net";
function adminAuthed() {
  currentFakeAnon = createFakeAnonClient({
    getUser: async (token) => (token === "at-good" ? { data: { user: { email: ADMIN_EMAIL } }, error: null } : { data: null, error: { message: "no" } }),
  });
}
const AUTH_COOKIE = "mhjr_admin_at=at-good";

function freshDb(overrides) {
  return Object.assign(
    {
      bookings: [],
      customers: [],
      dumpster_rentals: [],
      booking_photos: [],
      rental_payments: [],
      job_payments: [],
      __fkTables: { job_payments: { booking_id: "bookings" } },
    },
    overrides || {}
  );
}
function req(db, opts) {
  currentFakeService = createFakeServiceClient(db);
  return run(bookingHandler, makeReq(Object.assign({ cookie: AUTH_COOKIE }, opts)));
}
function makeBooking(overrides) {
  return Object.assign({ id: makeId(), service_type: "junk_removal", appointment_date: "2026-09-10", time_window: null, exact_time: null, status: "completed", description: "", estimated_price: null, estimated_price_max: null, final_price: 300, tip_amount: null, internal_notes: null, customer_id: null, service_address: null, service_city: null, service_state: null, service_zip: null, created_at: nowIso(), updated_at: nowIso() }, overrides || {});
}

const registered = [];
function test(name, fn) {
  registered.push({ name, fn });
}

// =======================================================================
// Amount/refund sign convention — netCollectedFromLedgerRows()
// =======================================================================

const D = "2026-09-10";
function makeInvoice(o) {
  return Object.assign({ id: makeId(), status: "finalized", booking_id: null, customer_id: null, invoice_number: "INV-1", due_date: D, total_amount: 300, payment_claim_token: null, active_stripe_payment_intent_id: null, payment_generation: 0 }, o || {});
}
function pay(o) {
  return Object.assign({ id: makeId(), invoice_id: null, booking_id: null, amount: 300, payment_type: "payment", payment_method: "card_stripe", payment_date: D, voided_at: null }, o || {});
}
async function revenue(db, query) {
  currentFakeService = createFakeServiceClient(db);
  return run(bookingsHandler, makeReq({ cookie: AUTH_COOKIE, query: Object.assign({ view: "invoice-revenue", startDate: D, endDate: D }, query || {}) }));
}
function record(db, bookingId, extra) {
  return req(db, { method: "POST", query: { resource: "job-payments" }, body: Object.assign({ bookingId, amount: 300, paymentMethod: "invoice", paymentDate: D }, extra || {}) });
}

test("a paid standalone invoice counts, with its number and client", async () => {
  const cust = { id: makeId(), first_name: "Test", last_name: "Client" };
  const inv = makeInvoice({ customer_id: cust.id });
  const res = await revenue(freshDb({ customers: [cust], invoices: [inv], job_payments: [pay({ invoice_id: inv.id })] }));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.totalAmount, 300);
  assert.strictEqual(res.body.invoiceRevenue[0].customerName, "Test Client");
  assert.strictEqual(res.body.invoiceRevenue[0].invoiceNumber, "INV-1");
});
test("an invoice on a booked job counts; on a completed or archived job it does not (no double count)", async () => {
  for (const [over, expected] of [[{ status: "booked" }, 300], [{ status: "completed" }, 0], [{ status: "booked", archived_at: D }, 0]]) {
    const b = makeBooking(over);
    const inv = makeInvoice({ booking_id: b.id });
    const res = await revenue(freshDb({ bookings: [b], invoices: [inv], job_payments: [pay({ invoice_id: inv.id, booking_id: b.id })] }));
    assert.strictEqual(res.body.totalAmount, expected, JSON.stringify(over));
  }
});
test("refunds subtract; voided, generic and out-of-range payments are ignored", async () => {
  const b = makeBooking({ status: "booked" });
  const inv = makeInvoice();
  const res = await revenue(freshDb({ bookings: [b], invoices: [inv], job_payments: [
    pay({ invoice_id: inv.id }), pay({ invoice_id: inv.id, amount: 50, payment_type: "refund" }),
    pay({ invoice_id: inv.id, voided_at: D }), pay({ booking_id: b.id }), pay({ invoice_id: inv.id, payment_date: "2026-09-11" }),
  ] }));
  assert.strictEqual(res.body.totalAmount, 250);
  assert.strictEqual(res.body.invoiceRevenue.reduce((s, r) => s + r.amount, 0), 250);
});
test("a bad or missing date range is rejected", async () => {
  assert.strictEqual((await revenue(freshDb(), { startDate: "" })).statusCode, 400);
  assert.strictEqual((await revenue(freshDb(), { endDate: "2026-09-01" })).statusCode, 400);
});
test("recording 'Invoice' on a job pays that job's invoice", async () => {
  const b = makeBooking();
  const inv = makeInvoice({ booking_id: b.id });
  const db = freshDb({ bookings: [b], invoices: [inv] });
  const res = await record(db, b.id);
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  assert.strictEqual(db.job_payments.length, 1);
  assert.strictEqual(db.job_payments[0].invoice_id, inv.id);
  assert.strictEqual(db.job_payments[0].booking_id, b.id);
  assert.strictEqual(db.job_payments[0].payment_method, "invoice");
});
test("an already-paid invoice can't be recorded twice", async () => {
  const b = makeBooking();
  const inv = makeInvoice({ booking_id: b.id });
  const db = freshDb({ bookings: [b], invoices: [inv], job_payments: [pay({ invoice_id: inv.id, booking_id: b.id })] });
  const res = await record(db, b.id);
  assert.strictEqual(res.statusCode, 409);
  assert.match(res.body.error, /already paid/);
  assert.strictEqual(db.job_payments.length, 1);
});
test("more than the balance, or two unpaid invoices, is refused", async () => {
  const b = makeBooking();
  const db = freshDb({ bookings: [b], invoices: [makeInvoice({ booking_id: b.id })] });
  assert.strictEqual((await record(db, b.id, { amount: 301 })).statusCode, 400);
  db.invoices.push(makeInvoice({ booking_id: b.id }));
  assert.strictEqual((await record(db, b.id)).statusCode, 409);
  assert.strictEqual(db.job_payments.length, 0);
});
test("no live invoice: saved as a plain booking payment labeled invoice", async () => {
  const b = makeBooking();
  const db = freshDb({ bookings: [b], invoices: [makeInvoice({ booking_id: b.id, status: "void" })] });
  assert.strictEqual((await record(db, b.id)).statusCode, 200);
  assert.strictEqual(db.job_payments[0].invoice_id, null);
  assert.strictEqual(db.job_payments[0].payment_method, "invoice");
});
test("a refund can't use 'invoice', and expenses don't accept it", async () => {
  const b = makeBooking();
  const p = pay({ booking_id: b.id });
  const res = await record(freshDb({ bookings: [b], invoices: [], job_payments: [p] }), b.id, { paymentType: "refund", reversesPaymentId: p.id, confirmedExternalReturn: true });
  assert.strictEqual(res.statusCode, 400);
  const src = require("fs").readFileSync(require("path").join(__dirname, "../api/admin/bookings.js"), "utf8");
  assert.match(src, /VALID_PAYMENT_METHODS\.filter\(\(m\) => m !== "invoice"\)/);
});

(async () => {
  adminAuthed();
  let failed = 0;
  for (const t of registered) {
    try { await t.fn(); console.log("  ok - " + t.name); }
    catch (err) { failed++; console.error("  FAIL - " + t.name + "\n" + (err && err.stack)); }
  }
  console.log(registered.length - failed + "/" + registered.length + " passed");
  if (failed) process.exit(1);
})();
