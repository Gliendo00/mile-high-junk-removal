// Vercel serverless function — single-booking detail including short-lived
// signed photo URLs (GET), and, as of Phase 3C Stage 2.1, job creation for
// "+ New Job" (POST). See api/_lib/admin-auth.js: requireAdmin() gates this
// entire route before either the `id` query param or the request body is
// ever looked at.
//
// IDOR note (GET): the booking id in the URL identifies *which* record is
// being asked for — it never authorizes the request by itself. Every code
// path below runs only after requireAdmin() has already confirmed the
// caller is an authenticated, allowlisted admin; changing `?id=` to another
// booking's id changes which (authorized) record comes back, never whether
// the request is authorized at all.
const crypto = require("crypto");
const { requireAdmin } = require("../_lib/admin-auth");
const { getServiceClient } = require("../_lib/supabase-admin");
const { serviceLabel, timeWindowLabel, effectiveTimeLabel, statusLabel, normalizedStatus, SERVICE_LABELS } = require("../_lib/booking-format");
const { TIME_WINDOW_DEFS } = require("../_lib/time-windows");
const { HISTORICAL_FLOOR_ISO } = require("../_lib/historical-floor");
const rentalPricing = require("../_lib/rental-pricing");
const { getStripeClient } = require("../_lib/stripe-client");
const { retryUpdate } = require("../_lib/db-retry");
const { fetchReviewStatusMap } = require("../_lib/review-status");
const {
  mirrorStripePaymentToLedger,
  resolveJobPaymentAttribution,
  effectiveRevenue,
  netCollectedFromLedgerRows,
  grossCollectedFromLedgerRows,
  VALID_PAYMENT_METHODS: JOB_PAYMENT_METHODS,
  VALID_PAYMENT_TYPES: JOB_PAYMENT_TYPES,
} = require("../_lib/job-payments-ledger");
const { ALL_COMPLIMENTARY_REASON_KEYS, complimentaryReasonLabel } = require("../_lib/complimentary-reasons");
const {
  INVOICE_SELECT_COLS,
  LINE_ITEM_SELECT_COLS,
  mapInvoice,
  mapLineItem,
  deriveInvoiceStatus,
  SEND_CLAIM_TTL_MS,
  isClaimStale,
  withInvoicePaymentLock,
  computeInvoiceBalanceCents,
} = require("../_lib/invoice-helpers");
const { hashAccessToken, encryptAccessToken, decryptAccessToken, generateRawAccessToken, getLinkSecretKey } = require("../_lib/invoice-crypto");
const { centsToDecimalString, decimalDollarsToPositiveCents } = require("../_lib/money");
const priceEstimate = require("../_lib/price-estimate");
const jobReceipt = require("../_lib/job-receipt");

const RESEND_REQUEST_TIMEOUT_MS = 10000; // >= half of PAYMENT_CLAIM_TTL_MS's own 2x-provider-timeout rule, matched to SEND_CLAIM_TTL_MS (20s) the same way
const SEND_RECOVERY_WINDOW_MS = 23 * 60 * 60 * 1000; // conservative 1h margin under Resend's 24h idempotency-key retention

const BUCKET = "booking-photos";
const PHOTO_URL_TTL_SECONDS = 300; // 5 minutes — short-lived by design, minted fresh on every request, never cached or persisted
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = async (req, res) => {
  const session = await requireAdmin(req, res);
  if (!session) return;

  // Phase 3C Stage 2.5-v2: the additional-charge propose/approve/list
  // workflow for a dumpster rental. Dispatched by ?resource=charges — same
  // query-param-branching convention api/admin/bookings.js already
  // established (?view=google-config, ?countsOnly=1) to add a new,
  // clearly-separated concern without a new Vercel function file. Every
  // existing GET/POST/PATCH behavior on this route (booking detail/create/
  // update) below is completely unaffected — this branch is checked first
  // and returns before any of that code is ever reached.
  if (req.query.resource === "charges") {
    if (req.method === "GET") return handleListCharges(req, res);
    if (req.method === "POST") return handleProposeCharge(req, res, session);
    if (req.method === "PATCH") return handleApproveCharge(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Phase 3C Stage 3: job_payments — the cross-service-type payment ledger
  // (every service type, not just dumpster rentals). Same folding
  // reasoning/convention as ?resource=charges above: one more branch on
  // this existing file, not a new Vercel function. GET lists a booking's
  // payments (also already included in the plain booking-detail GET
  // above — this is for refreshing just the Payments panel after an add/
  // void without re-fetching the whole booking). POST records one MANUAL
  // payment (cash/Zelle/Venmo/check/card) — a Stripe-collected row is
  // NEVER created here; those only ever come from mirrorStripePaymentToLedger()
  // in api/book.js/this file's handleApprove()+handleCheckStatus()/
  // api/stripe-webhook.js. PATCH voids a payment — the ONLY write this
  // endpoint allows against an existing row (amount/method/type/booking are
  // immutable once written; see handleVoidJobPayment()'s header for why).
  if (req.query.resource === "job-payments") {
    if (req.method === "GET") return handleListJobPayments(req, res);
    if (req.method === "POST") return handleCreateJobPayment(req, res, session);
    // Phase 5 — PATCH now branches on an optional body.action: "refund"
    // (the new Stripe-backed refund flow, handleRefundJobPayment() below)
    // or anything else/absent (unchanged — void, handleVoidJobPayment()).
    // Kept on this same resource/method rather than a new one, matching
    // this file's own established "one more branch on an existing
    // resource" convention (see ?resource=charges's header).
    if (req.method === "PATCH") {
      const patchBody = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      if (patchBody.action === "refund") return handleRefundJobPayment(req, res, session);
      return handleVoidJobPayment(req, res, session);
    }
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Phase 3D Stage B — the invoice-specific manual payment path (cash/
  // Zelle/Venmo/check/card_venmo/other against a SPECIFIC invoice, never
  // a generic booking payment). Void of an invoice-attributed row still
  // goes through the shared ?resource=job-payments PATCH above — see
  // handleVoidJobPayment()'s own header for why that one handler covers
  // both cases.
  if (req.query.resource === "invoice-payment") {
    if (req.method === "POST") return handleCreateInvoicePayment(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Job Receipt (2026-12-18) — emails the client a paid receipt built from
  // this job's recorded payments. Read-only on the ledger; no invoice is
  // created. See api/_lib/job-receipt.js.
  if (req.query.resource === "job-receipt") {
    if (req.method === "POST") return jobReceipt.handleSendJobReceipt(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Tip-only edit for the Payments section. Deliberately its own tiny
  // branch rather than folded into handleUpdate()'s full-form PATCH below —
  // that endpoint requires the entire booking payload plus its optimistic-
  // concurrency token, which this single-field edit (triggered inline from
  // the Payments section, not the full Edit Job form) has no need for. See
  // handleUpdateTip()'s own header for the rest of the contract.
  if (req.query.resource === "tip") {
    if (req.method === "PATCH") return handleUpdateTip(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Batch 2 — Archive/restore (visibility flag only, no cascading effect —
  // see sql/2026-09-26_phase3c-stage5-archive-review-rental-client.sql's §1
  // header for why this exists instead of a hard delete). Same folding
  // convention as every other ?resource= branch above: one more branch on
  // this existing file, not a new Vercel function.
  if (req.query.resource === "archive") {
    if (req.method === "PATCH") return handleArchiveAction(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Batch 2 — Review-request tracking, completed jobs only.
  if (req.query.resource === "review-request") {
    if (req.method === "PATCH") return handleReviewRequestAction(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Site Improvement Agent, Phase 3 — "How'd it go?" edit-in-place control,
  // completed jobs only (same gating as tip_amount above). The initial
  // capture at the moment of completion goes through ?resource=status
  // instead (see handleStatusAction()'s optional `operationalNote` body
  // field) — this branch is for viewing/editing it afterward. Same
  // folding convention as every other ?resource= branch: one more branch
  // on this existing file, not a new Vercel function.
  if (req.query.resource === "operational-note") {
    if (req.method === "PATCH") return handleUpdateOperationalNote(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Batch 5 (5A) — retired from its own api/admin/booking-status.js file
  // into this ?resource=status branch, to free a Vercel function slot
  // (Hobby plan's 12-function cap) for api/admin/intake.js. Pre-approved in
  // principle in docs/phase-3/stage2-decisions.md §2; see
  // docs/phase-3/batch5-screenshot-intake-proposal.md §3 for why this stage
  // is what finally used that approval. Same folding convention as every
  // other ?resource= branch above: one more branch on this existing file,
  // not a new Vercel function.
  if (req.query.resource === "status") {
    if (req.method === "PATCH") return handleStatusAction(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Estimate workflow — an Estimate is its OWN table (public.estimates, see
  // sql/2026-10-12_estimate-workflow.sql), never a bookings row and never
  // read by any revenue/booked counter (admin/schedule-financials.js,
  // admin/home.js) — that is the actual financial-isolation guarantee, by
  // construction, not a status filter an estimate could slip through. GET
  // returns one estimate's detail; POST creates one (independent "+ New
  // Estimate", or from a Lead's "Schedule Estimate"); PATCH moves it
  // through its own small lifecycle (scheduled -> completed -> lost, or
  // scheduled -> cancelled). Convert to Job is deliberately NOT a verb
  // here — see handleCreate()'s sourceEstimateId handling below, which
  // reuses the existing job-creation path instead of a second, parallel
  // "create a job" implementation.
  if (req.query.resource === "estimate") {
    if (req.method === "GET") return handleGetEstimate(req, res);
    if (req.method === "POST") return handleCreateEstimate(req, res, session);
    if (req.method === "PATCH") return handlePatchEstimate(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Interactive Pricing Calculator — "Save to Job". Saves an itemized,
  // server-recomputed price breakdown to public.job_price_estimates and,
  // only when explicitly asked, the job's existing Quoted Amount. Never
  // creates an invoice, payment, or charge — see api/_lib/price-estimate.js.
  if (req.query.resource === "price-estimate") {
    if (req.method === "GET") return priceEstimate.handleGetPriceEstimate(req, res);
    if (req.method === "POST") return priceEstimate.handleSavePriceEstimate(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  // Phase 2 — Core Invoicing. An Invoice is its OWN table (public.invoices,
  // see sql/2026-10-19_invoice-workflow.sql), tied to exactly one booking,
  // same "financial isolation by construction" rationale as estimates. GET
  // returns one invoice's detail (line items + payment history, read from
  // the existing job_payments ledger — this never creates a second
  // payment-ledger table); POST creates a draft invoice from a booking
  // (idempotent — insert-or-fetch-existing, same pattern as Convert-to-Job);
  // PATCH both edits a draft's line items and moves the invoice through its
  // small stored lifecycle (draft -> finalized -> void). Same folding
  // convention as every other ?resource= branch above: one more branch on
  // this existing file, not a new Vercel function.
  if (req.query.resource === "invoice") {
    if (req.method === "GET") return handleGetInvoice(req, res);
    if (req.method === "POST") return handleCreateInvoice(req, res, session);
    if (req.method === "PATCH") return handlePatchInvoice(req, res, session);
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (req.method === "POST") return handleCreate(req, res, session);
  if (req.method === "PATCH") return handleUpdate(req, res);

  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
  if (!id) {
    res.status(400).json({ error: "Booking id is required." });
    return;
  }
  if (!UUID_RE.test(id)) {
    // A malformed id can never match a real row. Treated identically to
    // "not found" rather than a distinct 400, so the response never
    // confirms anything about id format/validation to the caller.
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin booking detail failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  try {
    const bookingRes = await supabase
      .from("bookings")
      .select(
        "id, service_type, appointment_date, time_window, exact_time, status, description, estimated_price, estimated_price_max, final_price, tip_amount, internal_notes, operational_note, is_complimentary, complimentary_value, complimentary_reason, complimentary_note, created_at, updated_at, customer_id, service_address, service_city, service_state, service_zip, archived_at, archived_reason, archived_note, archived_by, review_request_sent_at, review_request_sent_by, source_rental_booking_id"
      )
      .eq("id", id)
      .maybeSingle();
    if (bookingRes.error) throw bookingRes.error;

    const booking = bookingRes.data;
    if (!booking) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    // Phase 3C Stage 2.5-v2: rental_payments is queried alongside the other
    // per-booking side tables — a plain read, no new write surface, so it
    // doesn't touch the write-audit tests. Only ever present for a
    // dumpster_rental booking that was booked and paid online; NULL/absent
    // for every other booking, including an admin-created dumpster rental
    // (New Job never inserts a rental_payments row).
    const [customerRes, dumpsterRes, photosRes, paymentRes, jobPaymentsRes] = await Promise.all([
      supabase
        .from("customers")
        .select("first_name, last_name, phone, email, address, city, state, zip")
        .eq("id", booking.customer_id)
        .maybeSingle(),
      supabase
        .from("dumpster_rentals")
        .select("delivery_date, pickup_date, pickup_date_is_manual, material_type, placement_notes, actual_weight_lbs, pickup_booking_id")
        .eq("booking_id", id)
        .maybeSingle(),
      supabase.from("booking_photos").select("id, storage_path, created_at").eq("booking_id", id).order("created_at", { ascending: true }),
      supabase
        .from("rental_payments")
        // included_tons/overage_ton_rate added for the 2026-09-18-v2
        // pricing update — the admin UI needs THIS booking's own locked-in
        // rate/included weight to show/use it correctly when proposing an
        // overweight charge (see handleProposeCharge() below), rather than
        // silently assuming the current global rate applies.
        .select(
          "payment_status, amount_charged, payment_method_summary, stripe_payment_intent_id, agreement_version, agreement_accepted_at, dispute_status, failure_reason, included_tons, overage_ton_rate, included_days, overage_day_rate"
        )
        .eq("booking_id", id)
        .maybeSingle(),
      // Phase 3C Stage 3 — every job_payments row for this booking, newest
      // first. Includes voided rows (the UI needs to show the full
      // financial-audit trail, not just what currently counts), but
      // effectiveRevenue below only sums the non-voided ones.
      supabase.from("job_payments").select("id, invoice_id, amount, payment_method, payment_type, payment_date, notes, stripe_payment_intent_id, reverses_payment_id, voided_at, voided_reason, recorded_by, created_at").eq("booking_id", id).order("payment_date", { ascending: false }).order("created_at", { ascending: false }),
    ]);
    if (customerRes.error) throw customerRes.error;
    if (dumpsterRes.error) throw dumpsterRes.error;
    if (photosRes.error) throw photosRes.error;
    if (paymentRes.error) throw paymentRes.error;
    if (jobPaymentsRes.error) throw jobPaymentsRes.error;

    const customer = customerRes.data || null;
    // Client review star (api/_lib/review-status.js) — fails open, never throws.
    const reviewStatusByCustomer = booking.customer_id ? await fetchReviewStatusMap(supabase, [booking.customer_id]) : {};
    const dumpster = dumpsterRes.data || null;
    const photoRows = photosRes.data || [];
    const payment = paymentRes.data || null;
    const jobPaymentRows = jobPaymentsRes.data || [];
    const jobPayments = jobPaymentRows.map(serializeJobPayment);
    const nonVoided = jobPaymentRows.filter((r) => !r.voided_at).map((r) => ({ amount: r.amount, payment_type: r.payment_type }));
    const revenue = effectiveRevenue(nonVoided, booking.final_price);

    // Signed URLs are minted here, after authorization has already
    // succeeded above, scoped to one storage object each, and short-lived —
    // never a permanent public URL, never reused across requests. A single
    // failed signing call degrades to a missing url for that one photo
    // rather than failing the whole page.
    const photos = await Promise.all(
      photoRows.map(async (p) => {
        try {
          const signed = await supabase.storage.from(BUCKET).createSignedUrl(p.storage_path, PHOTO_URL_TTL_SECONDS);
          if (signed.error || !signed.data) {
            console.error("Admin booking detail: failed to sign photo URL for " + p.storage_path, signed.error);
            return { id: p.id, url: null, createdAt: p.created_at };
          }
          return { id: p.id, url: signed.data.signedUrl, createdAt: p.created_at };
        } catch (err) {
          console.error("Admin booking detail: failed to sign photo URL for " + p.storage_path, err);
          return { id: p.id, url: null, createdAt: p.created_at };
        }
      })
    );

    res.status(200).json({
      ok: true,
      booking: {
        id: booking.id,
        // Exposed only so the admin UI can link to this booking's client
        // profile (/admin/client/?id=) — never used by this route itself
        // to authorize anything; requireAdmin() above already did that.
        customerId: booking.customer_id,
        serviceType: booking.service_type,
        serviceLabel: serviceLabel(booking.service_type),
        appointmentDate: booking.appointment_date,
        timeWindow: booking.time_window,
        timeWindowLabel: timeWindowLabel(booking.time_window),
        exactTime: booking.exact_time,
        // The one label Edit Job/Booking Detail should actually render —
        // exact_time when set, else the time_window label, else "—". See
        // api/_lib/booking-format.js's effectiveTimeLabel().
        timeLabel: effectiveTimeLabel(booking.time_window, booking.exact_time),
        description: booking.description,
        estimatedPrice: booking.estimated_price,
        estimatedPriceMax: booking.estimated_price_max,
        finalPrice: booking.final_price,
        tipAmount: booking.tip_amount,
        internalNotes: booking.internal_notes,
        // Site Improvement Agent, Phase 3 — "How'd it go?" (see
        // handleUpdateOperationalNote() below, and
        // sql/2026-10-12_phase3-agent-howd-it-go.sql). Internal-only,
        // never shown to the customer, never auto-published.
        operationalNote: booking.operational_note,
        isComplimentary: booking.is_complimentary,
        complimentaryValue: booking.complimentary_value,
        complimentaryReason: booking.complimentary_reason,
        complimentaryReasonLabel: booking.complimentary_reason ? complimentaryReasonLabel(booking.complimentary_reason) : null,
        complimentaryNote: booking.complimentary_note,
        status: normalizedStatus(booking.status),
        statusLabel: statusLabel(booking.status),
        createdAt: booking.created_at,
        // Exposed only as an opaque optimistic-concurrency token for
        // PATCH /api/admin/booking (Edit Job) — see handleUpdate() below.
        // Never interpreted or displayed as a meaningful date/time by this
        // route itself.
        updatedAt: booking.updated_at,
        // Batch 2 — archive/restore state.
        archivedAt: booking.archived_at,
        archivedReason: booking.archived_reason,
        archivedNote: booking.archived_note,
        archivedBy: booking.archived_by,
        // Batch 2 — review-request tracking (completed jobs only; the UI
        // decides whether to show this based on status, same as tip).
        reviewRequestSentAt: booking.review_request_sent_at,
        reviewRequestSentBy: booking.review_request_sent_by,
        // Phase 4 Stage 1 — only ever non-null on an auto-generated pickup
        // booking (service_type: "dumpster_pickup"); points back at the
        // dumpster rental it belongs to, so its own detail page can link
        // to it.
        sourceRentalBookingId: booking.source_rental_booking_id,
      },
      // Client identity/contact only — never the address. Job location is
      // reported separately below as `serviceAddress`, sourced from the
      // booking's own historical snapshot, not this (mutable) customer row.
      customer: customer
        ? {
            firstName: customer.first_name,
            lastName: customer.last_name,
            phone: customer.phone,
            email: customer.email,
            reviewStatus: reviewStatusByCustomer[booking.customer_id] || "none",
          }
        : null,
      // The booking's own snapshot is primary; a legacy booking created
      // before this snapshot existed (service_address is NULL) falls back to
      // the customer's current address so the page still shows something
      // useful rather than a blank field.
      serviceAddress: {
        address: booking.service_address || (customer && customer.address) || null,
        city: booking.service_city || (customer && customer.city) || null,
        state: booking.service_state || (customer && customer.state) || null,
        zip: booking.service_zip || (customer && customer.zip) || null,
      },
      dumpster: dumpster
        ? {
            deliveryDate: dumpster.delivery_date,
            pickupDate: dumpster.pickup_date,
            pickupDateIsManual: !!dumpster.pickup_date_is_manual,
            materialType: dumpster.material_type,
            placementNotes: dumpster.placement_notes,
            // 2026-09-18-v2 pricing update — the real post-disposal scale
            // weight, once known; null until an admin records it (see
            // handleProposeCharge() below). Independent of whether it ever
            // results in an overage charge.
            actualWeightLbs: dumpster.actual_weight_lbs,
            // Phase 4 Stage 1 — this rental's auto-generated pickup
            // booking, once created/linked (see ensurePickupBooking() in
            // handleCreate()/handleUpdate() below). Null only for a
            // dumpster rental created before this feature whose pickup
            // hasn't been backfilled yet (self-heals on the next edit).
            pickupBookingId: dumpster.pickup_booking_id,
          }
        : null,
      // Never card data — only what Stripe itself already returns as
      // display-safe (a "Visa ending in 4242"-style summary, its own
      // PaymentIntent id). See sql/2026-09-18_...stripe-rental-payments.sql.
      payment: payment
        ? {
            status: payment.payment_status,
            amountCharged: payment.amount_charged,
            methodSummary: payment.payment_method_summary,
            transactionId: payment.stripe_payment_intent_id,
            agreementVersion: payment.agreement_version,
            agreementAcceptedAt: payment.agreement_accepted_at,
            disputeStatus: payment.dispute_status,
            failureReason: payment.failure_reason,
            // This booking's own locked-in rate schedule — see
            // handleProposeCharge() below for why the admin UI must use
            // these, never the current global rentalPricing constants,
            // when this booking has its own rental_payments row.
            includedTons: payment.included_tons,
            overageTonRate: payment.overage_ton_rate,
          }
        : null,
      // 2026-09-18-v2 pricing update — the exact rate schedule an overweight
      // charge on THIS booking would use, computed with the identical
      // fallback rule handleProposeCharge() itself applies (this booking's
      // own rental_payments snapshot when it has one, else the current
      // global rentalPricing constants). Lets the admin UI show/preview the
      // real applicable rate — e.g. an older $90/ton booking vs. a current
      // $125/ton one — without a second network call, and without ever
      // guessing at a rate the server itself wouldn't actually use.
      // isBookingSpecific makes that fallback explicit rather than letting
      // the UI (or an admin) assume every rate shown is booking-specific.
      rentalPricingContext: {
        includedTons: payment && payment.included_tons != null ? payment.included_tons : rentalPricing.INCLUDED_TONS,
        overageTonRate: payment && payment.overage_ton_rate != null ? payment.overage_ton_rate : rentalPricing.OVERAGE_TON_RATE,
        isBookingSpecific: !!(payment && payment.overage_ton_rate != null),
        // Phase 5 — same booking-specific-first/global-fallback rule as
        // the two fields above, for additional_days' own live preview
        // (see admin/booking-detail.js's updateDaysContext()).
        includedDays: payment && payment.included_days != null ? payment.included_days : rentalPricing.INCLUDED_DAYS,
        overageDayRate: payment && payment.overage_day_rate != null ? payment.overage_day_rate : rentalPricing.OVERAGE_DAY_RATE,
        isDaysRateBookingSpecific: !!(payment && payment.overage_day_rate != null),
      },
      // Phase 3C Stage 3 — the cross-service-type payment ledger. jobPayments
      // is every row (voided included, oldest financial-audit trail first
      // when sorted by the UI); collectedRevenue is the single number the
      // UI should actually display/use, computed per the documented
      // final_price compatibility rule (see job-payments-ledger.js's
      // effectiveRevenue()): the ledger total when this booking has any
      // non-voided ledger rows, else bookings.final_price unchanged — so no
      // historical job's revenue silently becomes $0 just because it
      // predates this stage. tip_amount is untouched by any of this.
      jobPayments: jobPayments,
      collectedRevenue: revenue.amount,
      collectedRevenueSource: revenue.source,
      photos: photos,
    });
  } catch (err) {
    console.error("Admin booking detail failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not load booking." });
  }
};

// Returning-client address fix — a client created from the CRM's
// "+ Create Client" sheet never has an address on file (that sheet only
// asks for name/phone/email), and a job's service address was only ever
// written onto the job itself, so the client record stayed blank forever
// and every later job for them had to be retyped. After a NEW job or
// estimate is created, copy its service address onto the client — but
// ONLY when the client has no address on file yet (`.is("address", null)`
// is part of the UPDATE's own filter, so an existing address is never
// overwritten, even under a race). The booking's own service_* snapshot is
// untouched. Best-effort: a failure here is logged and never fails or
// rolls back the job/estimate that was already created.
async function backfillCustomerAddressIfMissing(supabase, customerId, row) {
  if (!customerId || !row || !row.service_address) return;
  try {
    const { error } = await supabase
      .from("customers")
      .update({
        address: row.service_address,
        city: row.service_city || null,
        state: row.service_state || null,
        zip: row.service_zip || null,
      })
      .eq("id", customerId)
      .is("address", null);
    if (error) console.error("Admin create: could not backfill client address:", error);
  } catch (err) {
    console.error("Admin create: could not backfill client address:", err && err.stack ? err.stack : err);
  }
}

// ---------------------------------------------------------------------
// Create a job — POST /api/admin/booking. Creates one bookings row for an
// already-identified client (see api/admin/client.js for finding/creating
// that client — this endpoint never does that itself). Covers two explicit,
// allowlisted modes:
//   - "new" (default, Phase 3C Stage 2.1) — "+ New Job": status="booked",
//     appointment date must be today or later (America/Denver), an
//     appointment time is required (either a time_window or an exact_time —
//     see "Appointment time" below).
//   - "past" (Phase 3C Stage 2.2) — "+ Past Job": status="completed",
//     appointment date must be on/after the historical migration floor
//     (api/_lib/historical-floor.js) and no later than today, appointment
//     time optional (a real NULL when unknown, never an invented
//     placeholder).
//
// Financial fields (Phase 3C Stage 2.5, broadened in its "independent
// financial fields" addendum) — Quoted Amount (estimated_price +
// estimated_price_max, see "Quoted amount" below) and Actual Job Amount
// Collected (final_price) are both optional and independently settable in
// EITHER mode: a New Job can already record what was actually collected
// (e.g. collected on the spot before the job is ever marked completed) and
// a Past Job can record what was originally quoted alongside what was
// actually collected — the three concepts (quote, actual, tip) are always
// separate columns and this endpoint never copies a value from one into
// another. tipAmount is the one exception that stays mode-scoped: only ever
// read in "past" mode. New Job has no tip field in its request shape at
// all — see the "Tip stays completed-only" finding in this stage's
// addendum for why this wasn't broadened too (never asked for, and a tip
// implies money already changed hands, which fits "past" — a historical
// record — far more naturally than a still-upcoming "new" job).
//
// Appointment time (Phase 3C Stage 2.5) — a job carries at most one of
// time_window/exact_time, enforced at the database level by the
// bookings_time_mode_exclusive CHECK constraint. body.exactTime ("HH:MM",
// what a bare `<input type="time">` submits) and body.timeWindow are
// mutually exclusive at the request level too: sending both non-empty is
// rejected outright, before either is validated against its own allowlist.
// Whichever mode isn't chosen is written as a literal NULL, never left
// unset/undefined, so a later read can never see a stale value from a
// previous edit.
//
// Quoted amount (Phase 3C Stage 2.5) — estimated_price_max is optional and,
// when present, requires estimated_price to also be present and strictly
// greater than it (also enforced at the database level by the
// bookings_quote_max_requires_min/bookings_quote_max_greater_than_min CHECK
// constraints) — an exact quote is estimated_price alone with
// estimated_price_max left NULL, never a duplicated value. New-mode only,
// same scope as estimated_price itself.
// `mode` is read once, validated against an explicit allowlist, and never
// inferred from any other field — so the two very different rule sets below
// can never be crossed by a crafted request. `status` itself is never read
// from the request body at all in either mode: there is no field named
// "status" anywhere in the validation below, so there is no value a caller
// could send that would change it. Every other field is read individually
// as a named primitive and validated/sanitized before being placed into the
// insert payload — the request body is never spread into it, mirroring the
// discipline api/admin/booking-status.js already established for the one
// write path that existed before Stage 2.1.
async function handleCreate(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin job create failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  let mode = "new";
  if (body.mode !== undefined) {
    const modeRaw = typeof body.mode === "string" ? body.mode.trim() : "";
    if (modeRaw !== "new" && modeRaw !== "past") {
      res.status(400).json({ error: "Invalid job mode." });
      return;
    }
    mode = modeRaw;
  }
  const isPast = mode === "past";

  const customerId = typeof body.customerId === "string" ? body.customerId.trim() : "";
  if (!customerId) {
    res.status(400).json({ error: "A client is required." });
    return;
  }
  if (!UUID_RE.test(customerId)) {
    // Mirrors the rest of this file: a malformed id can never match a real
    // row, so it's treated identically to "not found."
    res.status(404).json({ error: "Client not found." });
    return;
  }

  // Phase 3C Stage 5D (failure-mode audit follow-up) — optional idempotency
  // key for Confirm Booking's multi-request sequence (admin's browser:
  // POST /api/admin/client -> POST /api/admin/booking (here) -> PATCH
  // /api/admin/intake?action=confirm-booking). Every OTHER caller of this
  // endpoint ("+ New Job", "+ Past Job") never sends this field, so it's
  // always null for them — zero behavior change. See the insert below and
  // bookings_source_intake_id_uniq
  // (sql/2026-10-07_phase3c-stage5d-booking-source-intake.sql) for the
  // actual guarantee: at most one booking can ever exist per intake,
  // enforced by Postgres, not by any client-side state surviving a reload/
  // network failure/race.
  const intakeSessionId = typeof body.intakeSessionId === "string" ? body.intakeSessionId.trim() : "";
  if (intakeSessionId && !UUID_RE.test(intakeSessionId)) {
    res.status(400).json({ error: "Invalid intake session id." });
    return;
  }

  // Estimate workflow — Convert to Job (sourceEstimateId) and Lead -> Job
  // direct (sourceLeadId). Both optional, both only ever sent by the admin
  // UI's own Convert-to-Job/Book-Job flows (never required) — every other
  // caller ("+ New Job", "+ Past Job", Confirm Booking) never sends either,
  // so this is zero behavior change for them. See the try block below for
  // how sourceEstimateId makes this request retry-safe (never a second
  // job) and for how the originating lead/estimate get their outcome
  // recorded.
  const sourceLeadIdRaw = typeof body.sourceLeadId === "string" ? body.sourceLeadId.trim() : "";
  if (sourceLeadIdRaw && !UUID_RE.test(sourceLeadIdRaw)) {
    res.status(400).json({ error: "Invalid lead id." });
    return;
  }
  const sourceEstimateIdRaw = typeof body.sourceEstimateId === "string" ? body.sourceEstimateId.trim() : "";
  if (sourceEstimateIdRaw && !UUID_RE.test(sourceEstimateIdRaw)) {
    res.status(400).json({ error: "Invalid estimate id." });
    return;
  }

  const serviceType = typeof body.serviceType === "string" ? body.serviceType.trim() : "";
  if (!SERVICE_TYPES.includes(serviceType)) {
    res.status(400).json({ error: "Please choose a valid service type." });
    return;
  }

  const appointmentDate = typeof body.appointmentDate === "string" ? body.appointmentDate.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(appointmentDate) || Number.isNaN(new Date(appointmentDate + "T00:00:00").getTime())) {
    res.status(400).json({ error: "A valid appointment date is required." });
    return;
  }
  const todayIso = denverTodayIso();
  if (isPast) {
    // Past Job is bounded to the exact window the owner is manually
    // migrating: the historical floor (see api/_lib/historical-floor.js)
    // through today (America/Denver) — never earlier than the migration's
    // start, never a job that hasn't happened yet.
    if (appointmentDate < HISTORICAL_FLOOR_ISO) {
      res.status(400).json({ error: "Past Job dates cannot be before January 1, 2026." });
      return;
    }
    if (appointmentDate > todayIso) {
      res.status(400).json({ error: "Past Job dates cannot be in the future. Use New Job for upcoming jobs." });
      return;
    }
  } else {
    // New Job is for a job being booked now or in the future — a date
    // before today (America/Denver) has no meaning for a status="booked"
    // row. "+ Past Job" is the intended path for a historical date.
    if (appointmentDate < todayIso) {
      res.status(400).json({ error: "Appointment date cannot be in the past. Use Past Job for historical jobs." });
      return;
    }
  }

  const timeWindowRaw = typeof body.timeWindow === "string" ? body.timeWindow.trim() : "";
  const exactTimeRaw = typeof body.exactTime === "string" ? body.exactTime.trim() : "";
  if (timeWindowRaw && exactTimeRaw) {
    res.status(400).json({ error: "Choose either an exact time or a time window, not both." });
    return;
  }
  let timeWindow = null;
  let exactTime = null;
  if (exactTimeRaw) {
    if (!EXACT_TIME_RE.test(exactTimeRaw)) {
      res.status(400).json({ error: "Please enter a valid time." });
      return;
    }
    exactTime = exactTimeRaw;
  } else if (timeWindowRaw) {
    if (!VALID_TIME_WINDOWS.includes(timeWindowRaw)) {
      res.status(400).json({ error: "Please choose a valid time window, or leave it unknown." });
      return;
    }
    timeWindow = timeWindowRaw;
  }
  if (isPast) {
    // Past Job's time is optional — a real NULL, never an invented
    // placeholder, when the owner doesn't remember it (confirmed nullable
    // at the database level; see docs/phase-3/stage2-preflight.md). Neither
    // field being present is fine; only checked above when one was actually
    // submitted.
  } else if (!timeWindow && !exactTime) {
    res.status(400).json({ error: "A valid appointment time is required." });
    return;
  }

  const addrIn = body.serviceAddress && typeof body.serviceAddress === "object" && !Array.isArray(body.serviceAddress) ? body.serviceAddress : {};
  const serviceAddress = sanitizeText(addrIn.address, MAX.address);
  const serviceCity = sanitizeText(addrIn.city, MAX.city);
  // Validated BEFORE truncating to MAX.state (2 chars) — truncating first
  // would silently turn "Colorado" into "CO" and accept it as if it were
  // already a valid 2-letter code, rather than rejecting the real input.
  const serviceStateRaw = sanitizeText(addrIn.state, 40).toUpperCase();
  const serviceZip = sanitizeText(addrIn.zip, MAX.zip);
  if (!serviceAddress || !serviceCity) {
    res.status(400).json({ error: "A complete service address is required." });
    return;
  }
  if (!/^[A-Z]{2}$/.test(serviceStateRaw)) {
    res.status(400).json({ error: "Please enter a valid 2-letter state." });
    return;
  }
  const serviceState = serviceStateRaw;
  if (!/^\d{5}(-\d{4})?$/.test(serviceZip)) {
    res.status(400).json({ error: "Please enter a valid ZIP code." });
    return;
  }

  const description = sanitizeText(body.description, MAX.long) || null;
  const internalNotes = sanitizeText(body.internalNotes, MAX.long) || null;

  // Quoted Amount — independent of mode as of this stage's addendum: a New
  // Job can be quoted just like before, and a Past Job being backfilled can
  // now also record what was originally quoted, not just what was
  // collected. Optional either way.
  let estimatedPrice = null;
  let estimatedPriceMax = null;
  if (body.estimatedPrice !== undefined && body.estimatedPrice !== null && body.estimatedPrice !== "") {
    const n = Number(body.estimatedPrice);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
      res.status(400).json({ error: "Please enter a valid estimated price." });
      return;
    }
    // Matches the confirmed live column type, numeric(10,2) — see
    // docs/phase-3/stage2-preflight.md.
    estimatedPrice = Math.round(n * 100) / 100;
  }
  // Quote range max — optional, and only meaningful alongside a minimum.
  // Mirrors the database's own bookings_quote_max_requires_min /
  // bookings_quote_max_greater_than_min CHECK constraints at the
  // application layer, so a bad request is rejected with a clear message
  // rather than surfacing as an opaque constraint-violation 500 from
  // Supabase.
  if (body.estimatedPriceMax !== undefined && body.estimatedPriceMax !== null && body.estimatedPriceMax !== "") {
    if (estimatedPrice === null) {
      res.status(400).json({ error: "A quote range needs a minimum amount." });
      return;
    }
    const n = Number(body.estimatedPriceMax);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
      res.status(400).json({ error: "Please enter a valid maximum quote amount." });
      return;
    }
    const rounded = Math.round(n * 100) / 100;
    if (rounded <= estimatedPrice) {
      res.status(400).json({ error: "The maximum quote amount must be greater than the minimum." });
      return;
    }
    estimatedPriceMax = rounded;
  }

  // Actual Job Amount Collected — also independent of mode: a New Job can
  // record an amount already collected up front (e.g. before the job is
  // ever marked completed), and a Past Job records it exactly as before.
  // Never derived from or compared against estimatedPrice — a separate
  // column, a separate concept.
  let finalPrice = null;
  if (body.finalPrice !== undefined && body.finalPrice !== null && body.finalPrice !== "") {
    const n = Number(body.finalPrice);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
      res.status(400).json({ error: "Please enter a valid actual job amount." });
      return;
    }
    finalPrice = Math.round(n * 100) / 100;
  }

  // Tip stays completed-only (deliberately not broadened by this stage's
  // addendum — never asked for, and a tip implies money already changed
  // hands, which only "past" jobs represent). Zero is a valid tip
  // ("!== undefined/null/\"\"" lets 0 through) and is stored as a real 0,
  // not treated as absent.
  let tipAmount = null;
  if (isPast) {
    if (body.tipAmount !== undefined && body.tipAmount !== null && body.tipAmount !== "") {
      const n = Number(body.tipAmount);
      if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid tip amount." });
        return;
      }
      tipAmount = Math.round(n * 100) / 100;
    }
  }

  // Complimentary/free job tracking (Batch 3 addendum) — Past Job only,
  // since a complimentary job must already BE a completed job (New Job
  // creates status="booked"; there's no completed job yet to mark free).
  // Forcing finalPrice to 0 here — unconditionally overriding whatever was
  // submitted — is what makes Job Revenue correctly read $0 for this job
  // everywhere in the codebase without any complimentary-aware logic
  // needed in admin/schedule-financials.js's completedRevenueAmount() or
  // api/_lib/job-payments-ledger.js's effectiveRevenue(): both already
  // treat a real, intentional $0 final_price as $0, never falling back to
  // estimatedPrice (see the regression tests for that exact rule).
  let complimentary = { isComplimentary: false, complimentaryValue: null, complimentaryReason: null, complimentaryNote: null };
  if (body.isComplimentary === true && !isPast) {
    res.status(400).json({ error: "Only a completed job can be marked complimentary. Use Past Job, or mark it complimentary after completing it." });
    return;
  }
  if (isPast) {
    const parsed = parseComplimentary(body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    complimentary = parsed;
    if (complimentary.isComplimentary) finalPrice = 0;
  }

  const status = isPast ? "completed" : "booked";

  // Batch 2C — dumpster rental fields, admin-created jobs only (the public
  // /book flow is untouched and keeps collecting these directly from the
  // customer). Delivery date is simply this booking's own appointmentDate
  // — same convention api/book.js already established ("for
  // dumpster_rental this IS the delivery date, not a generic preferred
  // date" — see docs/phase-1/database-schema.md) — never a second,
  // separate field here. Validated up front, before any insert, so a bad
  // dumpster field can never leave behind a bookings row with no matching
  // dumpster_rentals row.
  let dumpsterFields = null;
  if (serviceType === "dumpster_rental") {
    const materialType = sanitizeText(body.materialType, MAX.short) || null;
    const placementNotes = sanitizeText(body.placementNotes, MAX.short) || null;

    const pickupDateInput = typeof body.pickupDate === "string" ? body.pickupDate.trim() : "";
    let pickupDate;
    let pickupDateIsManual;
    if (pickupDateInput) {
      if (!isValidIsoDate(pickupDateInput)) {
        res.status(400).json({ error: "Please enter a valid pickup date." });
        return;
      }
      // Audit fix — this used to be `<` (before delivery only), which let a
      // manual pickupDate equal to the delivery date through silently: a
      // dumpster can't be delivered and picked back up the same day, so
      // same-day is never a real override, only an accidental one (a
      // date-picker opened pre-highlighted on "today," a copy/paste, a
      // stale form value). `<=` rejects that same-day case the same way
      // "before delivery" already was, instead of silently skipping the
      // correct addDaysIso(appointmentDate, DEFAULT_RENTAL_DAYS) default
      // below and storing a sticky, wrong, never-self-correcting override.
      if (pickupDateInput <= appointmentDate) {
        res.status(400).json({ error: "Pickup date must be after the delivery date (the rental's " + DEFAULT_RENTAL_DAYS + " included days run from delivery)." });
        return;
      }
      pickupDate = pickupDateInput;
      pickupDateIsManual = true;
    } else {
      pickupDate = addDaysIso(appointmentDate, DEFAULT_RENTAL_DAYS);
      pickupDateIsManual = false;
    }

    dumpsterFields = { materialType: materialType, placementNotes: placementNotes, pickupDate: pickupDate, pickupDateIsManual: pickupDateIsManual };
  }

  try {
    // Convert to Job — resolve and validate the originating estimate
    // BEFORE trusting any client-sent customerId. A cancelled estimate
    // (the appointment itself never happened) can never be converted;
    // every other status (scheduled/completed/lost) can, including "lost"
    // — the owner may still convert a completed-but-not-booked estimate
    // later if the client calls back (see estimates.status's own header
    // comment in the migration).
    let sourceEstimate = null;
    if (sourceEstimateIdRaw) {
      const estimateRes = await supabase
        .from("estimates")
        .select("id, status, customer_id, source_lead_id, converted_booking_id")
        .eq("id", sourceEstimateIdRaw)
        .maybeSingle();
      if (estimateRes.error) throw estimateRes.error;
      if (!estimateRes.data) {
        res.status(404).json({ error: "Estimate not found." });
        return;
      }
      sourceEstimate = estimateRes.data;
      if (sourceEstimate.status === "cancelled") {
        res.status(400).json({ error: "This estimate was cancelled and cannot be converted to a job." });
        return;
      }
    } else if (sourceLeadIdRaw) {
      // Lead -> Job direct (no estimate at all). Validated here, same as
      // customerId below, so a malformed/nonexistent lead id never silently
      // produces a job with a dangling source_lead_id.
      const leadRes = await supabase.from("leads").select("id").eq("id", sourceLeadIdRaw).maybeSingle();
      if (leadRes.error) throw leadRes.error;
      if (!leadRes.data) {
        res.status(404).json({ error: "Lead not found." });
        return;
      }
    }

    // Security hardening — Convert to Job's client is ALWAYS the
    // estimate's own customer_id, fetched server-side just above, NEVER
    // the client-sent `customerId` field. A browser request that sends a
    // different customerId (a bug, a stale page, or a deliberately
    // crafted request) has no effect on who the resulting job belongs to
    // — this is what actually makes "Convert to Job preserves the same
    // client relationship" a server-enforced guarantee rather than a UI
    // convenience a crafted request could bypass. Every other mode
    // ("+ New Job", "+ Past Job", Lead -> Job direct) is completely
    // unaffected: effectiveCustomerId falls back to the ordinary
    // body-supplied customerId whenever there is no sourceEstimate.
    const effectiveCustomerId = sourceEstimate ? sourceEstimate.customer_id : customerId;

    const customerRes = await supabase.from("customers").select("id").eq("id", effectiveCustomerId).maybeSingle();
    if (customerRes.error) throw customerRes.error;
    if (!customerRes.data) {
      res.status(404).json({ error: "Client not found." });
      return;
    }

    const BOOKING_SELECT_COLS =
      "id, service_type, appointment_date, time_window, exact_time, status, description, estimated_price, estimated_price_max, final_price, tip_amount, internal_notes, is_complimentary, complimentary_value, complimentary_reason, complimentary_note, customer_id, service_address, service_city, service_state, service_zip, created_at";

    // isReplay: true whenever `created` below is NOT a row this exact call
    // just inserted — either Convert to Job was already completed earlier
    // (estimate.converted_booking_id already set, checked first, no insert
    // even attempted) or this call lost a race with another retry/tab that
    // got there first (the partial unique index on bookings.source_estimate_id
    // / bookings.source_intake_id / bookings.source_lead_id_direct fired,
    // caught below). Never true for "+ New Job"/"+ Past Job" (they send
    // neither id, so none of these branches can ever be reached for them).
    let created;
    let isReplay = false;

    if (sourceEstimate && sourceEstimate.converted_booking_id) {
      const existingRes = await supabase.from("bookings").select(BOOKING_SELECT_COLS).eq("id", sourceEstimate.converted_booking_id).maybeSingle();
      if (existingRes.error) throw existingRes.error;
      if (existingRes.data) {
        created = existingRes.data;
        isReplay = true;
      }
    }

    if (!created) {
      const insertRes = await supabase
        .from("bookings")
        .insert({
          customer_id: effectiveCustomerId,
          service_type: serviceType,
          appointment_date: appointmentDate,
          time_window: timeWindow,
          exact_time: exactTime,
          status: status,
          description: description,
          estimated_price: estimatedPrice,
          estimated_price_max: estimatedPriceMax,
          final_price: finalPrice,
          tip_amount: tipAmount,
          internal_notes: internalNotes,
          is_complimentary: complimentary.isComplimentary,
          complimentary_value: complimentary.complimentaryValue,
          complimentary_reason: complimentary.complimentaryReason,
          complimentary_note: complimentary.complimentaryNote,
          // Frozen job-location snapshot — written once, here, and never
          // re-derived from the customer's profile address later, matching
          // every existing booking everywhere else in this codebase.
          service_address: serviceAddress,
          service_city: serviceCity,
          service_state: serviceState,
          service_zip: serviceZip,
          source_intake_id: intakeSessionId || null,
          // Estimate workflow: source_lead_id is derived from the estimate
          // itself (never the client-sent value) whenever this is a
          // Convert, so a job's recorded lead lineage always matches the
          // estimate it actually came from; for a direct Lead -> Job booking
          // (no estimate at all) the client-sent sourceLeadId is used as-is.
          source_lead_id: sourceEstimate ? sourceEstimate.source_lead_id || null : sourceLeadIdRaw || null,
          source_estimate_id: sourceEstimateIdRaw || null,
        })
        .select(BOOKING_SELECT_COLS)
        .single();

      if (insertRes.error) {
        if (intakeSessionId && insertRes.error.code === POSTGRES_UNIQUE_VIOLATION) {
          const existingRes = await supabase.from("bookings").select(BOOKING_SELECT_COLS).eq("source_intake_id", intakeSessionId).maybeSingle();
          if (existingRes.error || !existingRes.data) throw insertRes.error;
          created = existingRes.data;
          isReplay = true;
        } else if (sourceEstimateIdRaw && insertRes.error.code === POSTGRES_UNIQUE_VIOLATION) {
          const existingRes = await supabase.from("bookings").select(BOOKING_SELECT_COLS).eq("source_estimate_id", sourceEstimateIdRaw).maybeSingle();
          if (existingRes.error || !existingRes.data) throw insertRes.error;
          created = existingRes.data;
          isReplay = true;
        } else if (sourceLeadIdRaw && !sourceEstimateIdRaw && insertRes.error.code === POSTGRES_UNIQUE_VIOLATION) {
          // Direct Lead -> Job double-click/retry/revisit (no estimate
          // involved — see bookings_source_lead_id_direct_uniq,
          // sql/2026-10-17_...sql). Same "fetch and return the row that
          // already exists" idempotency as the two branches above; the
          // admin lands on the one real job either way, never a duplicate.
          const existingRes = await supabase
            .from("bookings")
            .select(BOOKING_SELECT_COLS)
            .eq("source_lead_id", sourceLeadIdRaw)
            .is("source_estimate_id", null)
            .maybeSingle();
          if (existingRes.error || !existingRes.data) throw insertRes.error;
          created = existingRes.data;
          isReplay = true;
        } else {
          throw insertRes.error;
        }
      } else if (!insertRes.data) {
        throw new Error("Insert returned no row.");
      } else {
        created = insertRes.data;
      }
    }

    // Carry the booked outcome back onto the estimate/lead this job came
    // from — but only on the call that actually created the job, never
    // again on a replay (it already happened the first time). Best-effort:
    // either write failing is reported back but never rolls back the job
    // itself — the same "the primary write already succeeded, a secondary
    // one failing doesn't undo it" posture admin/job-closeout.js already
    // uses for a payment/tip failure after a successful status change.
    let estimateUpdateError = null;
    let leadUpdateError = null;
    if (!isReplay) {
      if (sourceEstimateIdRaw) {
        const { error: estErr } = await supabase
          .from("estimates")
          .update({ status: "converted", converted_booking_id: created.id, updated_by: session.email, updated_at: new Date().toISOString() })
          .eq("id", sourceEstimateIdRaw);
        if (estErr) {
          console.error("Admin job create: could not mark estimate converted:", estErr);
          estimateUpdateError = "The job was created, but this estimate's status could not be updated.";
        }
      }
      const effectiveLeadId = sourceEstimate ? sourceEstimate.source_lead_id || null : sourceLeadIdRaw || null;
      if (effectiveLeadId) {
        const { error: leadErr } = await supabase
          .from("leads")
          .update({ status: "booked", resulting_booking_id: created.id, updated_by: session.email, updated_at: new Date().toISOString() })
          .eq("id", effectiveLeadId);
        if (leadErr) {
          console.error("Admin job create: could not update originating lead:", leadErr);
          leadUpdateError = "The job was created, but the originating lead could not be updated.";
        }
      }
      await backfillCustomerAddressIfMissing(supabase, effectiveCustomerId, created);
    }

    let dumpsterResponse = null;
    // Phase 4 Stage 1 — { pickup_date, pickup_booking_id } for whichever
    // branch below actually ran, used just after to create/link this
    // rental's pickup job. Stays null for any non-dumpster_rental booking.
    let dumpsterRowForPickup = null;
    if (isReplay) {
      // A second dumpster_rentals INSERT against an already-existing
      // booking would either duplicate it or violate whatever constraint
      // (if any) ties one to the other — never attempted on replay.
      // Reads back whatever the ORIGINAL attempt created (or didn't, if
      // that original attempt's own dumpster step is what failed) instead
      // — checked against the EXISTING row's own service_type, not this
      // retry's request body, in case the two ever disagree.
      if (created.service_type === "dumpster_rental") {
        const existingDumpsterRes = await supabase
          .from("dumpster_rentals")
          .select("delivery_date, pickup_date, pickup_date_is_manual, material_type, placement_notes, pickup_booking_id")
          .eq("booking_id", created.id)
          .maybeSingle();
        if (existingDumpsterRes.error) throw existingDumpsterRes.error;
        if (existingDumpsterRes.data) {
          dumpsterResponse = {
            deliveryDate: existingDumpsterRes.data.delivery_date,
            pickupDate: existingDumpsterRes.data.pickup_date,
            pickupDateIsManual: !!existingDumpsterRes.data.pickup_date_is_manual,
            materialType: existingDumpsterRes.data.material_type,
            placementNotes: existingDumpsterRes.data.placement_notes,
          };
          dumpsterRowForPickup = { pickup_date: existingDumpsterRes.data.pickup_date, pickup_booking_id: existingDumpsterRes.data.pickup_booking_id };
        }
      }
    } else if (dumpsterFields) {
      const { data: dumpsterCreated, error: dumpsterError } = await supabase
        .from("dumpster_rentals")
        .insert({
          booking_id: created.id,
          delivery_date: created.appointment_date,
          pickup_date: dumpsterFields.pickupDate,
          pickup_date_is_manual: dumpsterFields.pickupDateIsManual,
          material_type: dumpsterFields.materialType,
          placement_notes: dumpsterFields.placementNotes,
        })
        .select("delivery_date, pickup_date, pickup_date_is_manual, material_type, placement_notes")
        .single();
      if (dumpsterError || !dumpsterCreated) {
        console.error("Admin job create: dumpster_rentals insert failed, rolling back the booking:", dumpsterError);
        await safeDelete(supabase, "bookings", created.id);
        res.status(500).json({ error: "Could not create the dumpster rental details. The job was not created." });
        return;
      }
      dumpsterResponse = {
        deliveryDate: dumpsterCreated.delivery_date,
        pickupDate: dumpsterCreated.pickup_date,
        pickupDateIsManual: !!dumpsterCreated.pickup_date_is_manual,
        materialType: dumpsterCreated.material_type,
        placementNotes: dumpsterCreated.placement_notes,
      };
      // A freshly-inserted dumpster_rentals row can never already have a
      // pickup linked — explicit null rather than re-selecting the column.
      dumpsterRowForPickup = { pickup_date: dumpsterCreated.pickup_date, pickup_booking_id: null };
    }

    // Phase 4 Stage 1 — Dumpster Pickup Auto-Job. The rental booking (the
    // real sale) is already fully committed above by this point — a
    // problem creating/linking its pickup job is reported back in the
    // response, never allowed to undo or fail the rental. See
    // ensurePickupBooking()'s own header for the idempotency this relies
    // on (one pickup per rental, even across a retry/race).
    let pickupError = null;
    if (dumpsterRowForPickup) {
      const pickupRes = await ensurePickupBooking(supabase, created, dumpsterRowForPickup);
      if (pickupRes.ok) {
        if (dumpsterResponse) dumpsterResponse.pickupBookingId = pickupRes.pickupBooking.id;
      } else {
        pickupError = "The job was created, but its linked pickup job could not be created.";
      }
    }

    res.status(200).json({
      ok: true,
      booking: {
        id: created.id,
        customerId: created.customer_id,
        serviceType: created.service_type,
        serviceLabel: serviceLabel(created.service_type),
        appointmentDate: created.appointment_date,
        timeWindow: created.time_window,
        timeWindowLabel: timeWindowLabel(created.time_window),
        exactTime: created.exact_time,
        timeLabel: effectiveTimeLabel(created.time_window, created.exact_time),
        description: created.description,
        estimatedPrice: created.estimated_price,
        estimatedPriceMax: created.estimated_price_max,
        finalPrice: created.final_price,
        tipAmount: created.tip_amount,
        internalNotes: created.internal_notes,
        isComplimentary: created.is_complimentary,
        complimentaryValue: created.complimentary_value,
        complimentaryReason: created.complimentary_reason,
        complimentaryReasonLabel: created.complimentary_reason ? complimentaryReasonLabel(created.complimentary_reason) : null,
        complimentaryNote: created.complimentary_note,
        status: normalizedStatus(created.status),
        statusLabel: statusLabel(created.status),
        createdAt: created.created_at,
      },
      serviceAddress: {
        address: created.service_address,
        city: created.service_city,
        state: created.service_state,
        zip: created.service_zip,
      },
      dumpster: dumpsterResponse,
      estimateUpdateError: estimateUpdateError,
      leadUpdateError: leadUpdateError,
      pickupError: pickupError,
    });
  } catch (err) {
    console.error("Admin job create failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not create job." });
  }
}

// =======================================================================
// Estimate workflow (?resource=estimate) — GET detail, POST create
// ("+ New Estimate" / Lead's "Schedule Estimate"), PATCH complete/cancel/
// lost. See sql/2026-10-12_estimate-workflow.sql for the table. An
// estimate is deliberately never a `bookings` row — see that migration's
// header for why — so nothing here ever writes to `bookings`, and nothing
// in admin/schedule-financials.js or admin/home.js's revenue/booked math
// can ever read an estimate, by construction. Convert to Job lives in
// handleCreate() above instead (reusing the existing job-creation path),
// not here.
// =======================================================================
const ESTIMATE_SELECT_COLS =
  "id, created_at, created_by, updated_at, updated_by, status, customer_id, source_lead_id, source_intake_id, service_type, appointment_date, time_window, exact_time, service_address, service_city, service_state, service_zip, description, estimate_notes, quoted_amount, outcome_note, cancelled_reason, converted_booking_id";

function mapEstimate(e) {
  return {
    id: e.id,
    status: e.status,
    customerId: e.customer_id,
    sourceLeadId: e.source_lead_id,
    sourceIntakeId: e.source_intake_id,
    serviceType: e.service_type,
    serviceLabel: e.service_type ? serviceLabel(e.service_type) : null,
    appointmentDate: e.appointment_date,
    timeWindow: e.time_window,
    timeWindowLabel: timeWindowLabel(e.time_window),
    exactTime: e.exact_time,
    timeLabel: effectiveTimeLabel(e.time_window, e.exact_time),
    serviceAddress: e.service_address,
    serviceCity: e.service_city,
    serviceState: e.service_state,
    serviceZip: e.service_zip,
    description: e.description,
    estimateNotes: e.estimate_notes,
    quotedAmount: e.quoted_amount,
    outcomeNote: e.outcome_note,
    cancelledReason: e.cancelled_reason,
    convertedBookingId: e.converted_booking_id,
    createdAt: e.created_at,
    createdBy: e.created_by,
    updatedAt: e.updated_at,
    updatedBy: e.updated_by,
  };
}

// GET /api/admin/booking?resource=estimate&id=<uuid> — single estimate
// detail, enriched with the client's contact info and (when present) the
// originating lead's name — both read-only lookups, exactly like booking
// detail's own customer enrichment above.
async function handleGetEstimate(req, res) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin estimate detail failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(404).json({ error: "Estimate not found." });
    return;
  }

  try {
    const estimateRes = await supabase.from("estimates").select(ESTIMATE_SELECT_COLS).eq("id", id).maybeSingle();
    if (estimateRes.error) throw estimateRes.error;
    const estimate = estimateRes.data;
    if (!estimate) {
      res.status(404).json({ error: "Estimate not found." });
      return;
    }

    const [customerRes, leadRes] = await Promise.all([
      supabase.from("customers").select("id, first_name, last_name, phone, email").eq("id", estimate.customer_id).maybeSingle(),
      estimate.source_lead_id
        ? supabase.from("leads").select("id, first_name, last_name, status").eq("id", estimate.source_lead_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (customerRes.error) throw customerRes.error;
    if (leadRes.error) throw leadRes.error;

    const customer = customerRes.data || null;
    const lead = leadRes.data || null;

    res.status(200).json({
      ok: true,
      estimate: mapEstimate(estimate),
      customer: customer ? { id: customer.id, firstName: customer.first_name, lastName: customer.last_name, phone: customer.phone, email: customer.email } : null,
      sourceLead: lead ? { id: lead.id, firstName: lead.first_name, lastName: lead.last_name, status: lead.status } : null,
    });
  } catch (err) {
    console.error("Admin estimate detail failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not load this estimate." });
  }
}

// POST /api/admin/booking?resource=estimate — schedule a new estimate.
// Reuses the exact same client-lookup/creation pattern as "+ New Job"
// (the client/address are resolved by the admin UI via the existing
// client-picker BEFORE this request is ever sent — this endpoint, like
// handleCreate() above, never looks up or creates a client itself). No
// idempotency key: same posture as "+ New Job" itself (a plain client-side
// double-submit guard, no natural dedupe key for "schedule an estimate"
// either) — Convert to Job is the one step in this whole workflow that
// genuinely needs server-side double-click protection, because it creates
// a second, different kind of record (a job); scheduling one estimate
// twice by mashing Save just creates two ordinary estimate rows, exactly
// as duplicate-clicking "+ New Job" would create two ordinary jobs today.
async function handleCreateEstimate(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin estimate create failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const customerId = typeof body.customerId === "string" ? body.customerId.trim() : "";
  if (!customerId) {
    res.status(400).json({ error: "A client is required." });
    return;
  }
  if (!UUID_RE.test(customerId)) {
    res.status(404).json({ error: "Client not found." });
    return;
  }

  const sourceLeadId = typeof body.sourceLeadId === "string" ? body.sourceLeadId.trim() : "";
  if (sourceLeadId && !UUID_RE.test(sourceLeadId)) {
    res.status(400).json({ error: "Invalid lead id." });
    return;
  }

  let serviceType = null;
  if (body.serviceType !== undefined && body.serviceType !== null && body.serviceType !== "") {
    const raw = typeof body.serviceType === "string" ? body.serviceType.trim() : "";
    if (!SERVICE_TYPES.includes(raw)) {
      res.status(400).json({ error: "Please choose a valid service type." });
      return;
    }
    serviceType = raw;
  }

  const appointmentDate = typeof body.appointmentDate === "string" ? body.appointmentDate.trim() : "";
  if (!isValidIsoDate(appointmentDate)) {
    res.status(400).json({ error: "A valid estimate date is required." });
    return;
  }
  const todayIso = denverTodayIso();
  if (appointmentDate < todayIso) {
    res.status(400).json({ error: "Estimate date cannot be in the past." });
    return;
  }

  const timeWindowRaw = typeof body.timeWindow === "string" ? body.timeWindow.trim() : "";
  const exactTimeRaw = typeof body.exactTime === "string" ? body.exactTime.trim() : "";
  if (timeWindowRaw && exactTimeRaw) {
    res.status(400).json({ error: "Choose either an exact time or a time window, not both." });
    return;
  }
  let timeWindow = null;
  let exactTime = null;
  if (exactTimeRaw) {
    if (!EXACT_TIME_RE.test(exactTimeRaw)) {
      res.status(400).json({ error: "Please enter a valid time." });
      return;
    }
    exactTime = exactTimeRaw;
  } else if (timeWindowRaw) {
    if (!VALID_TIME_WINDOWS.includes(timeWindowRaw)) {
      res.status(400).json({ error: "Please choose a valid time window, or leave it unknown." });
      return;
    }
    timeWindow = timeWindowRaw;
  }
  if (!timeWindow && !exactTime) {
    res.status(400).json({ error: "A valid estimate time or time window is required." });
    return;
  }

  const addrIn = body.serviceAddress && typeof body.serviceAddress === "object" && !Array.isArray(body.serviceAddress) ? body.serviceAddress : {};
  const serviceAddress = sanitizeText(addrIn.address, MAX.address);
  const serviceCity = sanitizeText(addrIn.city, MAX.city);
  const serviceStateRaw = sanitizeText(addrIn.state, 40).toUpperCase();
  const serviceZip = sanitizeText(addrIn.zip, MAX.zip);
  if (!serviceAddress || !serviceCity) {
    res.status(400).json({ error: "A complete service address is required." });
    return;
  }
  if (!/^[A-Z]{2}$/.test(serviceStateRaw)) {
    res.status(400).json({ error: "Please enter a valid 2-letter state." });
    return;
  }
  const serviceState = serviceStateRaw;
  if (serviceZip && !/^\d{5}(-\d{4})?$/.test(serviceZip)) {
    res.status(400).json({ error: "Please enter a valid ZIP code." });
    return;
  }

  const description = sanitizeText(body.description, MAX.long) || null;
  const estimateNotes = sanitizeText(body.estimateNotes, MAX.long) || null;

  let quotedAmount = null;
  if (body.quotedAmount !== undefined && body.quotedAmount !== null && body.quotedAmount !== "") {
    const n = Number(body.quotedAmount);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
      res.status(400).json({ error: "Please enter a valid quoted amount." });
      return;
    }
    quotedAmount = Math.round(n * 100) / 100;
  }

  try {
    const customerRes = await supabase.from("customers").select("id").eq("id", customerId).maybeSingle();
    if (customerRes.error) throw customerRes.error;
    if (!customerRes.data) {
      res.status(404).json({ error: "Client not found." });
      return;
    }

    if (sourceLeadId) {
      const leadRes = await supabase.from("leads").select("id").eq("id", sourceLeadId).maybeSingle();
      if (leadRes.error) throw leadRes.error;
      if (!leadRes.data) {
        res.status(404).json({ error: "Lead not found." });
        return;
      }
    }

    const insertRes = await supabase
      .from("estimates")
      .insert({
        created_by: session.email,
        status: "scheduled",
        customer_id: customerId,
        source_lead_id: sourceLeadId || null,
        service_type: serviceType,
        appointment_date: appointmentDate,
        time_window: timeWindow,
        exact_time: exactTime,
        service_address: serviceAddress,
        service_city: serviceCity,
        service_state: serviceState,
        service_zip: serviceZip || null,
        description: description,
        estimate_notes: estimateNotes,
        quoted_amount: quotedAmount,
      })
      .select(ESTIMATE_SELECT_COLS)
      .single();
    if (insertRes.error) throw insertRes.error;

    await backfillCustomerAddressIfMissing(supabase, customerId, insertRes.data);

    res.status(200).json({ ok: true, estimate: mapEstimate(insertRes.data) });
  } catch (err) {
    console.error("Admin estimate create failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not schedule this estimate." });
  }
}

// PATCH /api/admin/booking?resource=estimate — body { id, action, ... }.
// action is one of "complete" | "cancel" | "lost". "converted" is NEVER a
// reachable value here — only handleCreate()'s sourceEstimateId path ever
// writes that status, so there is no code path by which this endpoint
// could be used to fake a conversion without actually creating a job.
// Each action is idempotent against itself (re-posting the same action
// once already in that terminal state is a harmless no-op, same
// "double-tap-safe" posture as handleStatusAction's job-status PATCH) but
// refuses any OTHER transition outright — e.g. a cancelled estimate can
// never be marked completed.
async function handlePatchEstimate(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin estimate update failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(404).json({ error: "Estimate not found." });
    return;
  }
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action !== "complete" && action !== "cancel" && action !== "lost") {
    res.status(400).json({ error: "Invalid action." });
    return;
  }

  try {
    const currentRes = await supabase.from("estimates").select("id, status").eq("id", id).maybeSingle();
    if (currentRes.error) throw currentRes.error;
    const current = currentRes.data;
    if (!current) {
      res.status(404).json({ error: "Estimate not found." });
      return;
    }

    const updatePayload = { updated_by: session.email, updated_at: new Date().toISOString() };
    if (action === "complete") {
      if (current.status !== "scheduled" && current.status !== "completed") {
        res.status(400).json({ error: "This estimate cannot be marked completed right now." });
        return;
      }
      updatePayload.status = "completed";
      const outcomeNote = sanitizeText(body.outcomeNote, MAX.long);
      if (outcomeNote) updatePayload.outcome_note = outcomeNote;
    } else if (action === "cancel") {
      if (current.status !== "scheduled" && current.status !== "cancelled") {
        res.status(400).json({ error: "This estimate cannot be cancelled right now." });
        return;
      }
      updatePayload.status = "cancelled";
      const cancelledReason = sanitizeText(body.cancelledReason, MAX.short);
      if (cancelledReason) updatePayload.cancelled_reason = cancelledReason;
    } else {
      // "lost" — Did Not Book. Deliberately available from "completed"
      // only: an estimate that was never even performed has nothing to be
      // "lost" about yet (it should be cancelled instead). Marking an
      // estimate lost never touches the originating Lead's own status —
      // see the migration/proposal's explicit "Estimate Completed is not
      // Lead Lost" requirement; the owner can always convert a "lost"
      // estimate to a job later if the client calls back (handleCreate()'s
      // sourceEstimateId path above allows conversion from "lost" too).
      if (current.status !== "completed" && current.status !== "lost") {
        res.status(400).json({ error: "Only a completed estimate can be marked Did Not Book." });
        return;
      }
      updatePayload.status = "lost";
      const outcomeNote = sanitizeText(body.outcomeNote, MAX.long);
      if (outcomeNote) updatePayload.outcome_note = outcomeNote;
    }

    const { data: updated, error } = await supabase.from("estimates").update(updatePayload).eq("id", id).select(ESTIMATE_SELECT_COLS).maybeSingle();
    if (error) throw error;
    if (!updated) {
      res.status(404).json({ error: "Estimate not found." });
      return;
    }

    res.status(200).json({ ok: true, estimate: mapEstimate(updated) });
  } catch (err) {
    console.error("Admin estimate update failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not update this estimate." });
  }
}

// =======================================================================
// Phase 2 — Core Invoicing (?resource=invoice). See
// sql/2026-10-19_invoice-workflow.sql for the table design and the full
// rationale this comment block only summarizes.
//
// job_payments (api/_lib/job-payments-ledger.js) remains the ONE payment
// ledger — nothing here ever writes to it. An invoice's balance/derived
// status is always computed from that booking's non-voided job_payments
// rows at read time (deriveInvoiceStatus(), api/_lib/invoice-helpers.js),
// never stored. Recording/voiding a payment stays exclusively on the
// existing ?resource=job-payments endpoints above.
//
// Stored status: draft -> finalized -> void (or draft -> void). "Finalize"
// (not "Send") is the deliberate name for the action that assigns the
// permanent invoice number and locks the invoice's line items/total — this
// app has no client-delivery/email capability yet, and "Sent" would wrongly
// imply the client was emailed. That, plus Stripe Pay Now, are later
// phases.
//
// A dumpster_pickup booking can never receive an invoice (same rule
// job_payments already enforces, same reasoning: bill the primary rental,
// never its auto-generated pickup job) — enforced in handleCreateInvoice()
// below, not a DB constraint, same posture as every other
// service_type-dependent rule in this codebase.
// =======================================================================

const INVOICE_LINE_DESCRIPTION_MAX = 500;
const INVOICE_VOID_REASON_MAX = 300;

// GET /api/admin/booking?resource=invoice&id=<uuid> — one invoice's full
// detail: its line items, its booking's complete job_payments history (the
// same rows the booking's own Payments section shows — this is a read-only
// second view onto that one ledger, never a separate one), the client, and
// a small booking summary. invoice.displayStatus/balanceDue/isOverdue are
// computed fresh on every call, never cached or stored.
//
// Also callable as ?resource=invoice&bookingId=<uuid> (bookingId instead of
// id) — a read-only lookup by booking rather than by invoice, used only by
// admin/booking-detail.js's entry-point button to decide its own label
// ("Create Invoice" / "Open Draft Invoice" / "View Invoice") without ever
// needing a mutating POST just to check. Resolves to that booking's one
// active (non-void) invoice, same scope as the Phase 2 "one active invoice
// per booking" rule everywhere else; `{ ok: true, invoice: null }` (200,
// not 404) when none exists yet — "no invoice for this job" is an entirely
// normal state here, not an error.
async function handleGetInvoice(req, res) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin invoice detail failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  let id = typeof req.query.id === "string" ? req.query.id.trim() : "";
  const lookupBookingId = typeof req.query.bookingId === "string" ? req.query.bookingId.trim() : "";

  if (!id && lookupBookingId && !UUID_RE.test(lookupBookingId)) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }
  if (!id && !lookupBookingId) {
    res.status(404).json({ error: "Invoice not found." });
    return;
  }

  try {
    if (!id) {
      const activeRes = await supabase.from("invoices").select("id").eq("booking_id", lookupBookingId).neq("status", "void").maybeSingle();
      if (activeRes.error) throw activeRes.error;
      if (!activeRes.data) {
        res.status(200).json({ ok: true, invoice: null });
        return;
      }
      id = activeRes.data.id;
    } else if (!UUID_RE.test(id)) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }

    const invoiceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("id", id).maybeSingle();
    if (invoiceRes.error) throw invoiceRes.error;
    if (!invoiceRes.data) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }
    const invoice = mapInvoice(invoiceRes.data);

    // Phase 3D Stage B: payments are scoped by invoice_id alone — this
    // invoice's balance/history can never pick up a sibling invoice's
    // (or a generic, un-attributed) payment on the same booking. A
    // standalone invoice (bookingId null) simply skips the booking
    // lookup rather than querying bookings.id = null.
    const [lineItemsRes, paymentsRes, customerRes, bookingRes, deliveryAttemptsRes] = await Promise.all([
      supabase.from("invoice_line_items").select(LINE_ITEM_SELECT_COLS).eq("invoice_id", id).order("sort_order", { ascending: true }),
      supabase
        .from("job_payments")
        .select(
          JOB_PAYMENT_SELECT_COLS
        )
        .eq("invoice_id", id)
        .order("payment_date", { ascending: false })
        .order("created_at", { ascending: false }),
      supabase.from("customers").select("id, first_name, last_name, phone, email, address, city, state, zip").eq("id", invoice.customerId).maybeSingle(),
      invoice.bookingId
        ? supabase
            .from("bookings")
            .select("id, service_type, appointment_date, service_address, service_city, service_state, service_zip")
            .eq("id", invoice.bookingId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      // Phase 3 — Send history for the admin UI. Never exposes the
      // access_token_hash/ciphertext themselves, only the lifecycle
      // metadata an admin actually needs to see.
      supabase
        .from("invoice_delivery_attempts")
        .select("id, generation, status, recipient_email, started_at, accepted_at, resolved_at, provider_email_id")
        .eq("invoice_id", id)
        .order("generation", { ascending: false }),
    ]);
    if (lineItemsRes.error) throw lineItemsRes.error;
    if (paymentsRes.error) throw paymentsRes.error;
    if (customerRes.error) throw customerRes.error;
    if (bookingRes.error) throw bookingRes.error;
    if (deliveryAttemptsRes.error) throw deliveryAttemptsRes.error;

    const paymentRows = paymentsRes.data || [];
    const nonVoidedPaymentRows = paymentRows.filter((p) => !p.voided_at);
    const netCollected = netCollectedFromLedgerRows(nonVoidedPaymentRows);
    const grossCollected = grossCollectedFromLedgerRows(nonVoidedPaymentRows);
    const derived = deriveInvoiceStatus(invoice, netCollected, denverTodayIso(), grossCollected);

    const customer = customerRes.data;
    const booking = bookingRes.data;

    res.status(200).json({
      ok: true,
      invoice: Object.assign({}, invoice, derived, { netCollected: netCollected }),
      lineItems: (lineItemsRes.data || []).map(mapLineItem),
      jobPayments: paymentRows.map(serializeJobPayment),
      deliveryAttempts: (deliveryAttemptsRes.data || []).map(function (a) {
        return {
          id: a.id,
          generation: a.generation,
          status: a.status,
          recipientEmail: a.recipient_email,
          startedAt: a.started_at,
          acceptedAt: a.accepted_at,
          resolvedAt: a.resolved_at,
          providerEmailId: a.provider_email_id,
        };
      }),
      customer: customer
        ? {
            id: customer.id,
            firstName: customer.first_name,
            lastName: customer.last_name,
            phone: customer.phone,
            email: customer.email,
            address: customer.address,
            city: customer.city,
            state: customer.state,
            zip: customer.zip,
          }
        : null,
      booking: booking
        ? {
            id: booking.id,
            serviceType: booking.service_type,
            serviceLabel: serviceLabel(booking.service_type),
            appointmentDate: booking.appointment_date,
            serviceAddress: booking.service_address,
            serviceCity: booking.service_city,
            serviceState: booking.service_state,
            serviceZip: booking.service_zip,
          }
        : null,
    });
  } catch (err) {
    console.error("Admin invoice detail failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not load this invoice." });
  }
}

// POST /api/admin/booking?resource=invoice — body { bookingId } or body
// { customerId } (Phase 3D Stage B: bookingId is now optional — see
// "Create without job" below). Creates a draft invoice. Attached-booking
// behavior is unchanged from Phase 2: re-fetches the booking server-side
// and takes its customer_id from there — never from the client body
// (same IDOR-hardening posture as Convert-to-Job's handleCreate()
// above). Idempotent: a retried/double-clicked "Invoice" button hits
// invoices_booking_id_active_uniq (at most one active — non-void — invoice
// per booking, Phase 2 scope) on unique_violation, re-fetches, and returns
// the existing invoice rather than erroring — same "insert; on
// unique_violation, fetch-and-return" convention as estimates'/intake's own
// idempotent creates.
//
// Create without job (Phase 3D Stage B): bookingId omitted, customerId
// required instead — re-fetched server-side the same way, never trusted
// from the body beyond its id. Always booking_id: null, invoice_kind
// stays its DEFAULT 'original' (never 'supplemental' — a standalone
// SUPPLEMENTAL invoice is not a thing this app builds; the database's own
// invoices_supplemental_requires_booking_chk would reject it anyway).
// invoices_booking_id_active_uniq is scoped to booking_id, which is NULL
// for every standalone invoice — NULLs are never equal to each other in a
// unique index, so there is no idempotency key here and no 23505 branch:
// a double-submit simply creates two separate draft invoices, same as any
// other "no natural dedupe key" create in this app.
async function handleCreateInvoice(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin invoice create failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const bookingId = typeof body.bookingId === "string" ? body.bookingId.trim() : "";

  try {
    if (!bookingId) {
      const customerId = typeof body.customerId === "string" ? body.customerId.trim() : "";
      if (!customerId || !UUID_RE.test(customerId)) {
        res.status(404).json({ error: "Client not found." });
        return;
      }
      const customerRes = await supabase.from("customers").select("id").eq("id", customerId).maybeSingle();
      if (customerRes.error) throw customerRes.error;
      if (!customerRes.data) {
        res.status(404).json({ error: "Client not found." });
        return;
      }

      const standaloneRes = await supabase
        .from("invoices")
        .insert({ created_by: session.email, status: "draft", booking_id: null, customer_id: customerId, total_amount: 0 })
        .select(INVOICE_SELECT_COLS)
        .single();
      if (standaloneRes.error) throw standaloneRes.error;
      res.status(200).json({ ok: true, invoice: mapInvoice(standaloneRes.data), lineItems: [] });
      return;
    }

    if (!UUID_RE.test(bookingId)) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    const bookingRes = await supabase.from("bookings").select("id, customer_id, service_type").eq("id", bookingId).maybeSingle();
    if (bookingRes.error) throw bookingRes.error;
    const booking = bookingRes.data;
    if (!booking) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (booking.service_type === "dumpster_pickup") {
      res.status(400).json({ error: "A pickup job cannot be invoiced. Invoice the dumpster rental instead." });
      return;
    }
    if (!booking.customer_id) {
      res.status(400).json({ error: "This booking has no client on file." });
      return;
    }

    const insertRes = await supabase
      .from("invoices")
      .insert({ created_by: session.email, status: "draft", booking_id: bookingId, customer_id: booking.customer_id, total_amount: 0 })
      .select(INVOICE_SELECT_COLS)
      .single();

    if (insertRes.error) {
      if (insertRes.error.code === "23505") {
        const existingRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("booking_id", bookingId).neq("status", "void").maybeSingle();
        if (existingRes.error) throw existingRes.error;
        if (existingRes.data) {
          const lineItemsRes = await supabase
            .from("invoice_line_items")
            .select(LINE_ITEM_SELECT_COLS)
            .eq("invoice_id", existingRes.data.id)
            .order("sort_order", { ascending: true });
          if (lineItemsRes.error) throw lineItemsRes.error;
          res.status(200).json({ ok: true, invoice: mapInvoice(existingRes.data), lineItems: (lineItemsRes.data || []).map(mapLineItem) });
          return;
        }
      }
      throw insertRes.error;
    }

    res.status(200).json({ ok: true, invoice: mapInvoice(insertRes.data), lineItems: [] });
  } catch (err) {
    console.error("Admin invoice create failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not create this invoice." });
  }
}

// Recomputes and persists invoices.total_amount from the current sum of
// invoice_line_items.amount for one invoice, returning the fresh invoice
// row alongside its (already-fetched-for-the-sum) line items — every
// line-item write below calls this exactly once, so total_amount can never
// drift from the line items that actually produced it.
async function recomputeInvoiceTotal(supabase, invoiceId, session) {
  const lineItemsRes = await supabase.from("invoice_line_items").select(LINE_ITEM_SELECT_COLS).eq("invoice_id", invoiceId).order("sort_order", { ascending: true });
  if (lineItemsRes.error) throw lineItemsRes.error;
  const lineItems = lineItemsRes.data || [];
  const total = Math.round(lineItems.reduce((sum, li) => sum + Number(li.amount || 0), 0) * 100) / 100;

  const updateRes = await supabase
    .from("invoices")
    .update({ total_amount: total, updated_by: (session && session.email) || null, updated_at: new Date().toISOString() })
    .eq("id", invoiceId)
    .select(INVOICE_SELECT_COLS)
    .single();
  if (updateRes.error) throw updateRes.error;

  return { invoice: updateRes.data, lineItems };
}

// Draft -> finalized, shared by PATCH action:"finalize" and (Paid Invoice /
// Receipt, 2026-10-31) handleCreateInvoicePayment()'s "record a payment on
// a draft" path. Same rules either way: at least one line item, a total
// above $0, and a due date. The one difference is opts.defaultDueDate —
// the payment path passes the payment's own date so a cash/Zelle invoice
// that was paid on the spot never needs a due date typed in first; an
// explicit Finalize click still requires one, exactly as before.
// Returns { invoiceRow, lineItems } or { status, error }.
async function finalizeDraftInvoice(supabase, current, session, opts) {
  opts = opts || {};
  if (current.status !== "draft") {
    return { status: 409, error: "This invoice has already been finalized." };
  }

  const lineItemsRes = await supabase.from("invoice_line_items").select(LINE_ITEM_SELECT_COLS).eq("invoice_id", current.id).order("sort_order", { ascending: true });
  if (lineItemsRes.error) throw lineItemsRes.error;
  const lineItems = lineItemsRes.data || [];
  const before = opts.forPayment ? "before recording a payment" : "before finalizing this invoice";
  if (!lineItems.length) {
    return { status: 400, error: "Add at least one line item " + before + "." };
  }
  const dueDate = current.due_date || opts.defaultDueDate || null;
  if (!dueDate) {
    return { status: 400, error: "Set a due date " + before + "." };
  }
  if (!(Number(current.total_amount) > 0)) {
    return { status: 400, error: "This invoice's total must be greater than $0.00 " + (opts.forPayment ? "before recording a payment." : "before finalizing.") };
  }

  // Mints a real, permanent number — see
  // sql/2026-10-19_invoice-workflow.sql §4's header for why a small gap
  // here (this call succeeds but the conditional update just below
  // matches zero rows) is an accepted, documented cost, never
  // worth wrapping in a transaction or a second RPC round trip to avoid.
  const numberRes = await supabase.rpc("next_invoice_number");
  if (numberRes.error) throw numberRes.error;
  const invoiceNumber = numberRes.data;
  if (!invoiceNumber) throw new Error("next_invoice_number() returned no value.");

  const finalizeUpdate = {
    status: "finalized",
    invoice_number: invoiceNumber,
    finalized_at: new Date().toISOString(),
    updated_by: session.email,
    updated_at: new Date().toISOString(),
  };
  if (!current.due_date) finalizeUpdate.due_date = dueDate;

  const finalizeRes = await supabase.from("invoices").update(finalizeUpdate).eq("id", current.id).eq("status", "draft").select(INVOICE_SELECT_COLS).maybeSingle();
  if (finalizeRes.error) throw finalizeRes.error;
  if (!finalizeRes.data) {
    return { status: 409, error: "This invoice has already been finalized." };
  }
  return { invoiceRow: finalizeRes.data, lineItems };
}

// PATCH /api/admin/booking?resource=invoice — body { id, action, ... }.
// action is one of "updateDetails" (due date/notes) | "addLineItem" |
// "updateLineItem" | "removeLineItem" (draft only — a finalized invoice's
// details/line items/total are all locked; a correction after finalizing
// is void + a new invoice, never an edit here) | "finalize" | "void" |
// "attach" (Phase 3D Stage B — attaches a standalone invoice to a job,
// one time only; see its own block below).
// Every action re-fetches the current invoice first, since every one of
// them depends on current state.
async function handlePatchInvoice(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin invoice update failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(404).json({ error: "Invoice not found." });
    return;
  }
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (["updateDetails", "addLineItem", "updateLineItem", "removeLineItem", "finalize", "void", "send", "attach"].indexOf(action) === -1) {
    res.status(400).json({ error: "Invalid action." });
    return;
  }

  // "send" has its own, entirely separate control flow (claim/recover/
  // Resend/RPCs) — dispatched before the shared current-invoice fetch
  // below, which every other action relies on but "send" re-fetches for
  // itself as part of claiming.
  if (action === "send") {
    return handleSendInvoice(req, res, session, id);
  }

  try {
    const currentRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("id", id).maybeSingle();
    if (currentRes.error) throw currentRes.error;
    const current = currentRes.data;
    if (!current) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }

    const isLineItemAction = action === "addLineItem" || action === "updateLineItem" || action === "removeLineItem";
    if (isLineItemAction && current.status !== "draft") {
      res.status(409).json({ error: "Only a draft invoice's line items can be edited." });
      return;
    }

    if (action === "updateDetails") {
      if (current.status !== "draft") {
        res.status(409).json({ error: "Only a draft invoice can be edited." });
        return;
      }

      const updatePayload = { updated_by: session.email, updated_at: new Date().toISOString() };
      if (Object.prototype.hasOwnProperty.call(body, "dueDate")) {
        const dueDateRaw = typeof body.dueDate === "string" ? body.dueDate.trim() : "";
        if (!dueDateRaw) {
          updatePayload.due_date = null;
        } else if (!isValidIsoDate(dueDateRaw)) {
          res.status(400).json({ error: "Please enter a valid due date." });
          return;
        } else {
          updatePayload.due_date = dueDateRaw;
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, "notes")) {
        updatePayload.notes = sanitizeText(body.notes, MAX.long) || null;
      }

      const updateRes = await supabase.from("invoices").update(updatePayload).eq("id", id).eq("status", "draft").select(INVOICE_SELECT_COLS).maybeSingle();
      if (updateRes.error) throw updateRes.error;
      if (!updateRes.data) {
        res.status(409).json({ error: "This invoice is no longer a draft." });
        return;
      }

      const lineItemsRes = await supabase.from("invoice_line_items").select(LINE_ITEM_SELECT_COLS).eq("invoice_id", id).order("sort_order", { ascending: true });
      if (lineItemsRes.error) throw lineItemsRes.error;

      res.status(200).json({ ok: true, invoice: mapInvoice(updateRes.data), lineItems: (lineItemsRes.data || []).map(mapLineItem) });
      return;
    }

    if (action === "addLineItem") {
      const description = sanitizeText(body.description, INVOICE_LINE_DESCRIPTION_MAX);
      if (!description) {
        res.status(400).json({ error: "A description is required." });
        return;
      }
      let quantity = 1;
      if (body.quantity !== undefined && body.quantity !== null && body.quantity !== "") {
        const n = Number(body.quantity);
        if (!Number.isFinite(n) || n <= 0 || n > MAX_QUANTITY) {
          res.status(400).json({ error: "Please enter a valid quantity." });
          return;
        }
        quantity = n;
      }
      if (body.unitPrice === undefined || body.unitPrice === null || body.unitPrice === "") {
        res.status(400).json({ error: "A unit price is required." });
        return;
      }
      const unitPriceNum = Number(body.unitPrice);
      if (!Number.isFinite(unitPriceNum) || unitPriceNum < 0 || unitPriceNum > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid unit price." });
        return;
      }
      const unitPrice = Math.round(unitPriceNum * 100) / 100;
      const amount = Math.round(quantity * unitPrice * 100) / 100;

      const countRes = await supabase.from("invoice_line_items").select("id", { count: "exact", head: true }).eq("invoice_id", id);
      if (countRes.error) throw countRes.error;

      const insertRes = await supabase
        .from("invoice_line_items")
        .insert({ invoice_id: id, sort_order: countRes.count || 0, description: description, quantity: quantity, unit_price: unitPrice, amount: amount })
        .select(LINE_ITEM_SELECT_COLS)
        .single();
      if (insertRes.error) throw insertRes.error;

      const result = await recomputeInvoiceTotal(supabase, id, session);
      res.status(200).json({ ok: true, invoice: mapInvoice(result.invoice), lineItems: result.lineItems.map(mapLineItem) });
      return;
    }

    if (action === "updateLineItem") {
      const lineItemId = typeof body.lineItemId === "string" ? body.lineItemId.trim() : "";
      if (!lineItemId || !UUID_RE.test(lineItemId)) {
        res.status(400).json({ error: "A valid line item id is required." });
        return;
      }
      const existingRes = await supabase.from("invoice_line_items").select("id, invoice_id").eq("id", lineItemId).maybeSingle();
      if (existingRes.error) throw existingRes.error;
      if (!existingRes.data || existingRes.data.invoice_id !== id) {
        res.status(404).json({ error: "Line item not found." });
        return;
      }

      const description = sanitizeText(body.description, INVOICE_LINE_DESCRIPTION_MAX);
      if (!description) {
        res.status(400).json({ error: "A description is required." });
        return;
      }
      const quantity = Number(body.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY) {
        res.status(400).json({ error: "Please enter a valid quantity." });
        return;
      }
      const unitPriceNum = Number(body.unitPrice);
      if (!Number.isFinite(unitPriceNum) || unitPriceNum < 0 || unitPriceNum > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid unit price." });
        return;
      }
      const unitPrice = Math.round(unitPriceNum * 100) / 100;
      const amount = Math.round(quantity * unitPrice * 100) / 100;

      const updateRes = await supabase
        .from("invoice_line_items")
        .update({ description: description, quantity: quantity, unit_price: unitPrice, amount: amount, updated_at: new Date().toISOString() })
        .eq("id", lineItemId)
        .select(LINE_ITEM_SELECT_COLS)
        .single();
      if (updateRes.error) throw updateRes.error;

      const result = await recomputeInvoiceTotal(supabase, id, session);
      res.status(200).json({ ok: true, invoice: mapInvoice(result.invoice), lineItems: result.lineItems.map(mapLineItem) });
      return;
    }

    if (action === "removeLineItem") {
      const lineItemId = typeof body.lineItemId === "string" ? body.lineItemId.trim() : "";
      if (!lineItemId || !UUID_RE.test(lineItemId)) {
        res.status(400).json({ error: "A valid line item id is required." });
        return;
      }
      const existingRes = await supabase.from("invoice_line_items").select("id, invoice_id").eq("id", lineItemId).maybeSingle();
      if (existingRes.error) throw existingRes.error;
      if (!existingRes.data || existingRes.data.invoice_id !== id) {
        res.status(404).json({ error: "Line item not found." });
        return;
      }

      const deleteRes = await supabase.from("invoice_line_items").delete().eq("id", lineItemId);
      if (deleteRes.error) throw deleteRes.error;

      const result = await recomputeInvoiceTotal(supabase, id, session);
      res.status(200).json({ ok: true, invoice: mapInvoice(result.invoice), lineItems: result.lineItems.map(mapLineItem) });
      return;
    }

    if (action === "finalize") {
      const finalized = await finalizeDraftInvoice(supabase, current, session, {});
      if (finalized.error) {
        res.status(finalized.status).json({ error: finalized.error });
        return;
      }
      res.status(200).json({ ok: true, invoice: mapInvoice(finalized.invoiceRow), lineItems: finalized.lineItems.map(mapLineItem) });
      return;
    }

    // action === "void" — allowed from draft or finalized. Never touches
    // invoice_line_items: existing payments on the booking stay exactly as
    // they are; voiding only means this bill no longer counts.
    //
    // Phase 3: a finalized invoice may have a live Pay Now claim or a
    // collectible PaymentIntent — voiding must never leave one behind. Routed
    // through withInvoicePaymentLock(purpose:'invoice_void'), which resolves
    // PI/claim state exactly once (reconciling a succeeded PI, canceling any
    // cancelable one unconditionally, or blocking on processing/unresolved-
    // charge states) and holds a temporary claim around the void write itself
    // so a fresh Pay Now request cannot start mid-void. See
    // api/_lib/invoice-helpers.js's own header for the full design.
    if (action === "void") {
      const reason = sanitizeText(body.reason, INVOICE_VOID_REASON_MAX);
      if (!reason) {
        res.status(400).json({ error: "A reason is required to void an invoice." });
        return;
      }
      if (current.status === "void") {
        res.status(409).json({ error: "This invoice has already been voided." });
        return;
      }

      const stripe = getStripeClient();
      const lockResult = await withInvoicePaymentLock(supabase, stripe, mapInvoice(current), { purpose: "invoice_void", confirmVoidPaidInvoice: !!body.confirmVoidPaidInvoice }, async () => {
        const voidRes = await supabase
          .from("invoices")
          .update({ status: "void", voided_at: new Date().toISOString(), voided_reason: reason, updated_by: session.email, updated_at: new Date().toISOString() })
          .eq("id", id)
          .neq("status", "void")
          .select(INVOICE_SELECT_COLS)
          .maybeSingle();
        if (voidRes.error) throw voidRes.error;
        if (!voidRes.data) {
          return { ok: false, error: "This invoice has already been voided." };
        }
        const lineItemsRes = await supabase.from("invoice_line_items").select(LINE_ITEM_SELECT_COLS).eq("invoice_id", id).order("sort_order", { ascending: true });
        if (lineItemsRes.error) throw lineItemsRes.error;
        return { ok: true, invoice: mapInvoice(voidRes.data), lineItems: (lineItemsRes.data || []).map(mapLineItem) };
      });

      if (!lockResult.ok) {
        if (lockResult.requiresConfirmation) {
          res.status(409).json(Object.assign({ error: lockResult.message }, lockResult));
          return;
        }
        res.status(409).json({ error: lockResult.error });
        return;
      }
      res.status(200).json(lockResult);
      return;
    }

    // action === "attach" — Phase 3D Stage B: attaches a standalone
    // (booking_id-NULL) invoice to a job, one time only. Pre-checks here
    // are just the fast, friendly-message cases; the heavy validation
    // (booking exists, isn't a pickup job, belongs to the same customer,
    // the booking doesn't already have its own active original invoice)
    // all lives in the attach_invoice_to_booking() RPC itself — see
    // sql/2026-10-21_phase3d-stage-b-invoice-attribution-canonical.sql's
    // own header. This never calls that RPC bare: it's wrapped in
    // withInvoicePaymentLock exactly like void/manual-invoice-payment
    // above, so an in-flight Pay Now claim/PaymentIntent is resolved
    // first and the claim token the lock acquires is what the RPC itself
    // re-verifies.
    if (action === "attach") {
      if (current.status === "void") {
        res.status(409).json({ error: "This invoice has been voided and cannot be attached to a job." });
        return;
      }
      if (current.booking_id) {
        res.status(409).json({ error: "This invoice is already attached to a job." });
        return;
      }
      const attachBookingId = typeof body.bookingId === "string" ? body.bookingId.trim() : "";
      if (!attachBookingId || !UUID_RE.test(attachBookingId)) {
        res.status(400).json({ error: "A valid job is required." });
        return;
      }

      const attachStripe = getStripeClient();
      const attachLockResult = await withInvoicePaymentLock(supabase, attachStripe, mapInvoice(current), { purpose: "attach_to_job" }, async ({ lockToken }) => {
        const rpcRes = await supabase.rpc("attach_invoice_to_booking", {
          p_invoice_id: id,
          p_booking_id: attachBookingId,
          p_payment_claim_token: lockToken,
          p_actor_email: session.email,
        });
        if (rpcRes.error) {
          return { ok: false, error: rpcRes.error.message || "Could not attach this invoice to a job." };
        }
        const lineItemsRes = await supabase.from("invoice_line_items").select(LINE_ITEM_SELECT_COLS).eq("invoice_id", id).order("sort_order", { ascending: true });
        if (lineItemsRes.error) throw lineItemsRes.error;
        return { ok: true, invoice: mapInvoice(rpcRes.data), lineItems: (lineItemsRes.data || []).map(mapLineItem) };
      });

      if (!attachLockResult.ok) {
        res.status(409).json({ error: attachLockResult.error });
        return;
      }
      res.status(200).json(attachLockResult);
      return;
    }
  } catch (err) {
    console.error("Admin invoice update failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not update this invoice." });
  }
}

// ---------------------------------------------------------------------
// handlePatchInvoice's action:"send" — emails the client a secure,
// token-gated /invoice/ link. Only valid for a finalized, non-void
// invoice. See sql/2026-10-19_phase3-invoice-delivery-pay-now.sql and
// sql/2026-10-20_phase3-send-failure-resolution-rpc.sql for the schema/
// RPCs this drives, and api/_lib/invoice-crypto.js for token hashing/
// encryption. Full sequence:
//   1. Claim invoices.send_claim_token (fresh-or-stale-takeover, one
//      conditional UPDATE).
//   2. Read the latest invoice_delivery_attempts row for this invoice:
//        none / terminal (accepted|rejected|superseded) -> fresh generation
//        pending, age < 23h       -> recover: decrypt, reuse verbatim
//        pending, age >= 23h,
//        or unrecoverable         -> refuse automatically; body.
//                                     confirmNewAttempt=true overrides
//   3. Call Resend with Idempotency-Key = invoice-send:{invoiceId}:{generation}.
//   4. Definite success (2xx + a usable id)      -> accept_invoice_delivery_attempt
//      Definite rejection (any other HTTP response) -> resolve_invoice_delivery_attempt_failure, 'rejected'
//      Ambiguous (fetch itself throws — timeout/network) -> attempt row
//        left completely untouched; only send_claim_token/send_claimed_at
//        are CAS-released (plain conditional UPDATE, not an RPC) so the
//        very next Send action can recover the same pending generation
//        immediately.
async function handleSendInvoice(req, res, session, invoiceId) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin invoice send failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error("Admin invoice send failed: RESEND_API_KEY not configured");
    res.status(500).json({ error: "Email sending is not configured." });
    return;
  }
  if (!getLinkSecretKey()) {
    console.error("Admin invoice send failed: INVOICE_LINK_SECRET not configured correctly (must be base64 for exactly 32 bytes)");
    res.status(500).json({ error: "Secure invoice links are not configured." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const confirmNewAttempt = !!body.confirmNewAttempt;

  let myToken = null;

  try {
    const invoiceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("id", invoiceId).maybeSingle();
    if (invoiceRes.error) throw invoiceRes.error;
    const invoiceRow = invoiceRes.data;
    if (!invoiceRow) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }
    if (invoiceRow.status !== "finalized") {
      res.status(409).json({ error: "Only a finalized invoice can be sent." });
      return;
    }

    const customerRes = await supabase.from("customers").select("email").eq("id", invoiceRow.customer_id).maybeSingle();
    if (customerRes.error) throw customerRes.error;
    const recipientEmail = customerRes.data && customerRes.data.email;
    if (!recipientEmail) {
      res.status(400).json({ error: "This client has no email on file." });
      return;
    }

    // 1. Claim — fresh-or-stale-takeover, one conditional UPDATE.
    myToken = crypto.randomUUID();
    const staleBeforeIso = new Date(Date.now() - SEND_CLAIM_TTL_MS).toISOString();
    const claimRes = await supabase
      .from("invoices")
      .update({ send_claim_token: myToken, send_claimed_at: new Date().toISOString() })
      .eq("id", invoiceId)
      .or("send_claim_token.is.null,send_claimed_at.lt." + staleBeforeIso)
      .select("id");
    if (claimRes.error) throw claimRes.error;
    if (!Array.isArray(claimRes.data) || claimRes.data.length === 0) {
      myToken = null;
      res.status(409).json({ error: "A send is already in progress for this invoice. Please try again in a moment." });
      return;
    }

    // 2. Latest delivery attempt — decide fresh vs. recover vs. refuse.
    const latestRes = await supabase
      .from("invoice_delivery_attempts")
      .select("id, generation, status, access_token_ciphertext, started_at, recipient_email, balance_due_cents")
      .eq("invoice_id", invoiceId)
      .order("generation", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestRes.error) throw latestRes.error;
    const latest = latestRes.data;

    let attemptId, generation, rawToken, emailRecipient, emailBalanceCents;

    const latestIsTerminal = !latest || latest.status === "accepted" || latest.status === "rejected" || latest.status === "superseded";

    if (!latestIsTerminal && latest.status === "pending") {
      const ageMs = Date.now() - new Date(latest.started_at).getTime();
      if (ageMs >= SEND_RECOVERY_WINDOW_MS && !confirmNewAttempt) {
        await supabase.from("invoices").update({ send_claim_token: null, send_claimed_at: null }).eq("id", invoiceId).eq("send_claim_token", myToken);
        myToken = null;
        res.status(409).json({
          unresolvedSendExpired: true,
          reasonCode: "send_unresolved_expired",
          error: "The prior send's outcome is unresolved and its provider-idempotency safety window has expired. The existing link (if delivered) stays valid. Send again to start a fresh attempt.",
        });
        return;
      }
      // Paid Invoice / Receipt (2026-10-31): a pending attempt is only
      // recovered while its snapshot still matches the invoice's live
      // paid/unpaid state. If an unpaid send was interrupted and the
      // invoice has since been paid in full (or a payment was voided the
      // other way), recovering would re-send the stale wording under the
      // old Idempotency-Key — so a fresh generation is started instead,
      // worded from the live balance. The stale pending row is left for the
      // existing accept RPC to supersede, exactly like the expired-retry
      // path below.
      let snapshotStale = false;
      if (ageMs < SEND_RECOVERY_WINDOW_MS) {
        const liveBalanceCents = await computeInvoiceBalanceCents(supabase, mapInvoice(invoiceRow));
        snapshotStale = (Number(liveBalanceCents) <= 0) !== (Number(latest.balance_due_cents) <= 0);
      }
      if (ageMs < SEND_RECOVERY_WINDOW_MS && !snapshotStale) {
        // Recover: decrypt and reuse the identical generation/token/snapshot.
        rawToken = decryptAccessToken(latest.access_token_ciphertext, invoiceId, latest.id);
        if (rawToken === null) {
          const unrecoverableRes = await supabase.rpc("resolve_invoice_delivery_attempt_failure", {
            p_invoice_id: invoiceId,
            p_attempt_id: latest.id,
            p_generation: latest.generation,
            p_send_claim_token: myToken,
            p_target_status: "unrecoverable",
          });
          myToken = null; // the RPC releases it (or raises, in which case it was never held under a valid token to begin with)
          if (unrecoverableRes.error) throw unrecoverableRes.error;
          res.status(409).json({
            unresolvedSendUnrecoverable: true,
            reasonCode: "send_unresolved_unrecoverable",
            error: "This invoice's pending send could not be automatically recovered (its secure link could not be decrypted) and needs manual review. Send again with confirmNewAttempt to start a fresh attempt — the existing link, if delivered, stays valid.",
          });
          return;
        }
        attemptId = latest.id;
        generation = latest.generation;
        emailRecipient = latest.recipient_email;
        emailBalanceCents = latest.balance_due_cents;
      }
      // else: ageMs >= window AND confirmNewAttempt — fall through to fresh below
    } else if (!latestIsTerminal && latest.status === "unrecoverable") {
      if (!confirmNewAttempt) {
        await supabase.from("invoices").update({ send_claim_token: null, send_claimed_at: null }).eq("id", invoiceId).eq("send_claim_token", myToken);
        myToken = null;
        res.status(409).json({
          unresolvedSendUnrecoverable: true,
          reasonCode: "send_unresolved_unrecoverable",
          error: "This invoice's pending send could not be automatically recovered and needs manual review. The existing link (if delivered) stays valid. Send again with confirmNewAttempt to start a fresh attempt.",
        });
        return;
      }
      // confirmNewAttempt === true — fall through to fresh below
    }

    if (!attemptId) {
      // Fresh generation.
      rawToken = generateRawAccessToken();
      const freshAttemptId = crypto.randomUUID();
      const hash = hashAccessToken(rawToken);
      const ciphertext = encryptAccessToken(rawToken, invoiceId, freshAttemptId);
      emailRecipient = recipientEmail;
      emailBalanceCents = await computeInvoiceBalanceCents(supabase, mapInvoice(invoiceRow));

      const createdRes = await supabase.rpc("create_invoice_delivery_attempt", {
        p_invoice_id: invoiceId,
        p_send_claim_token: myToken,
        p_attempt_id: freshAttemptId,
        p_access_token_hash: hash,
        p_access_token_ciphertext: ciphertext,
        p_recipient_email: emailRecipient,
        p_balance_due_cents: emailBalanceCents,
      });
      if (createdRes.error) throw createdRes.error;
      const createdRow = Array.isArray(createdRes.data) ? createdRes.data[0] : createdRes.data;
      attemptId = createdRow.id;
      generation = createdRow.generation;
    }

    const link = "https://www.milehighjunkremoval.net/invoice/#token=" + rawToken;

    let httpResponse;
    try {
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), RESEND_REQUEST_TIMEOUT_MS);
      try {
        httpResponse = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + apiKey,
            "Content-Type": "application/json",
            "Idempotency-Key": "invoice-send:" + invoiceId + ":" + generation,
          },
          body: JSON.stringify({
            from: process.env.RESEND_FROM_EMAIL || "Mile High Junk Removal <billing@milehighjunkremoval.net>",
            to: [emailRecipient],
            // Paid Invoice / Receipt: keyed off the same balance snapshot the
            // HTML uses, so a recovered retry gets the identical subject.
            subject:
              (Number(emailBalanceCents) <= 0 ? "Paid Invoice / Receipt " : "Invoice ") + (invoiceRow.invoice_number || "") + " from Mile High Junk Removal",
            html: buildInvoiceSendEmailHtml(invoiceRow, emailBalanceCents, link),
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutHandle);
      }
    } catch (fetchErr) {
      // Network/timeout — Resend may or may not have received/processed
      // the request. AMBIGUOUS: the attempt row stays completely
      // untouched; only the claim is released.
      console.error(
        "Admin invoice send: ambiguous Resend outcome (network/timeout) for invoice " + invoiceId + ", attempt " + attemptId + ":",
        fetchErr && fetchErr.stack ? fetchErr.stack : fetchErr
      );
      await supabase.from("invoices").update({ send_claim_token: null, send_claimed_at: null }).eq("id", invoiceId).eq("send_claim_token", myToken);
      myToken = null;
      res.status(502).json({ error: "The send outcome could not be confirmed. It is safe to retry Send; the same delivery attempt will be recovered." });
      return;
    }

    if (httpResponse.ok) {
      const json = await httpResponse.json().catch(() => ({}));
      const providerEmailId = json && json.id ? String(json.id) : null;
      if (!providerEmailId) {
        await supabase.from("invoices").update({ send_claim_token: null, send_claimed_at: null }).eq("id", invoiceId).eq("send_claim_token", myToken);
        myToken = null;
        res.status(502).json({ error: "The send outcome could not be confirmed. It is safe to retry Send; the same delivery attempt will be recovered." });
        return;
      }
      const acceptRes = await supabase.rpc("accept_invoice_delivery_attempt", {
        p_attempt_id: attemptId,
        p_invoice_id: invoiceId,
        p_generation: generation,
        p_send_claim_token: myToken,
        p_provider_email_id: providerEmailId,
      });
      myToken = null; // the RPC releases it atomically on success
      if (acceptRes.error) throw acceptRes.error;
      res.status(200).json({ ok: true, sentTo: emailRecipient, providerEmailId: providerEmailId });
      return;
    }

    // Non-2xx: Resend DID respond — a definite rejection.
    const errText = await httpResponse.text().catch(() => "");
    console.error("Admin invoice send: Resend rejected the request for invoice " + invoiceId + " (status " + httpResponse.status + "): " + errText);
    const rejectRes = await supabase.rpc("resolve_invoice_delivery_attempt_failure", {
      p_invoice_id: invoiceId,
      p_attempt_id: attemptId,
      p_generation: generation,
      p_send_claim_token: myToken,
      p_target_status: "rejected",
    });
    myToken = null; // the RPC releases it atomically either way
    if (rejectRes.error) throw rejectRes.error;
    res.status(502).json({ error: "Could not send the invoice email. Please try again." });
  } catch (err) {
    console.error("Admin invoice send failed:", err && err.stack ? err.stack : err);
    if (myToken) {
      try {
        await supabase.from("invoices").update({ send_claim_token: null, send_claimed_at: null }).eq("id", invoiceId).eq("send_claim_token", myToken);
      } catch (releaseErr) {
        console.error("Admin invoice send: best-effort claim release also failed:", releaseErr);
      }
    }
    res.status(500).json({ error: "Could not send this invoice." });
  }
}

function escapeHtmlForInvoiceEmail(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// Presentation only. Every interpolated value goes through
// escapeHtmlForInvoiceEmail(); the link is a server-built https URL with a
// url-safe base64 token, never raw customer input. Deliberately no
// per-customer greeting name (see the approved Phase 3 design — avoids
// needing to snapshot yet another field for byte-identical recovery
// retries); invoice number/due date/notes are already immutable once
// finalized, so they're safe to read live rather than snapshotted.
// Oct 2026 visual redesign — brand-matched to the redesigned public invoice
// page (site/invoice/) and the real Mile High Junk Removal logo, but this
// is an EMAIL, not a web page: table-based layout, inline styles only, no
// <style> block (stripped by Gmail in several contexts), no webfonts (system
// font stack only — Fredoka/Work Sans are not reliable in Outlook desktop's
// Word rendering engine), no flexbox/grid, and the logo is referenced by its
// absolute production URL (an <img src>, never embedded/base64 — standard
// email practice; this is the same already-tracked site/images/mile-high-
// junk-removal-logo-invoice.png asset the public invoice page uses).
//
// PURITY IS LOAD-BEARING: this function's output must stay a deterministic
// function of exactly (invoiceRow, balanceDueCents, link) — no Date.now(),
// Math.random(), or any other nondeterminism — because handleSendInvoice()
// above calls it fresh on every Send attempt, including a RECOVERED retry
// of an already-pending generation, and relies on the Resend API's
// Idempotency-Key (invoice-send:{invoiceId}:{generation}) to guarantee a
// retried generation never sends a second, different-looking email. Keeping
// this function pure is what makes that guarantee meaningful rather than
// coincidental: the exact same three inputs on a recovered retry produce the
// exact same HTML string, byte for byte, same as before this redesign.
const EMAIL_MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Plain string parsing of a "YYYY-MM-DD" date — deliberately NOT a Date
// object/toLocaleDateString(), which would depend on the server process's
// own timezone (irrelevant here, but worth avoiding on principle) and,
// more importantly, would add a non-deterministic-feeling dependency to a
// function whose purity (see buildInvoiceSendEmailHtml's header) is
// load-bearing for Send retry behavior. Falls back to the raw string for
// anything that doesn't match, same as the field's prior "Not set"
// fallback.
function formatDueDateForEmail(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate || "");
  if (!m) return isoDate || "Not set";
  const monthName = EMAIL_MONTH_NAMES[Number(m[2]) - 1];
  if (!monthName) return isoDate;
  return monthName + " " + Number(m[3]) + ", " + m[1];
}

function buildInvoiceSendEmailHtml(invoiceRow, balanceDueCents, link) {
  const amountDue = escapeHtmlForInvoiceEmail(centsToDecimalString(balanceDueCents));
  const invoiceNumber = escapeHtmlForInvoiceEmail(invoiceRow.invoice_number || "");
  const dueDate = escapeHtmlForInvoiceEmail(formatDueDateForEmail(invoiceRow.due_date));
  const safeLink = escapeHtmlForInvoiceEmail(link);
  // Nov 2026 mobile-header pass: same asset the public invoice page uses,
  // but the @2x (960px) source — displayed at 112px (2x of the previous
  // 56px), so it still renders crisp on a high-DPI phone screen rather
  // than just being a blown-up version of the smaller source. Deliberately
  // NOT behind a @media query: Gmail's mobile apps are inconsistent about
  // honoring <style>-block media queries, and most opens of this email are
  // already on a phone, so a single generous fixed size that looks right
  // everywhere beats a responsive rule that might silently not apply on
  // the one client (Gmail mobile) this was built to be reliable on.
  const logoUrl = "https://www.milehighjunkremoval.net/images/mile-high-junk-removal-logo-invoice@2x.png";
  // balance_due drives the CTA wording — "Pay" language only when there is
  // actually something to pay. A $0 invoice (paid in full, or finalized
  // with no balance) still gets a working link, just without the
  // misleading "Pay" word.
  //
  // Paid Invoice / Receipt (2026-10-31): a $0-balance send IS the
  // customer's receipt — same link, same page, same email, just worded as
  // "Paid in full". Still derived only from balanceDueCents (the
  // attempt's own snapshot on a recovered retry), so purity holds. A
  // finalized invoice's total is always > $0, so balance <= 0 can only
  // mean "the ledger shows it fully paid".
  const isPaidReceipt = Number(balanceDueCents) <= 0;
  const ctaLabel = Number(balanceDueCents) > 0 ? "View &amp; Pay Invoice" : "View Paid Invoice / Receipt";
  const FONT = "Arial, Helvetica, sans-serif";
  const PINE = "#153320";
  const GREEN = "#2f6f13";
  const BTN_GREEN = "#3f8a19";
  const MUTED = "#5b6b5f";
  const DIVIDER = "#e1ebe3";
  return (
    '<div style="margin:0;padding:0;background-color:#eef6f1;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eef6f1;padding:24px 12px;">' +
    "<tr><td align=\"center\">" +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:#ffffff;border-radius:12px;overflow:hidden;font-family:' + FONT + ';">' +

    // Header — logo + business name. The logo is the one element in this
    // email deliberately sized to be the strongest visual anchor on
    // mobile — as large and as crisp as a single centered <img> can
    // reliably be across Gmail/Apple Mail/Outlook mobile without relying
    // on a media query.
    '<tr><td style="padding:30px 28px 20px;" align="center">' +
    '<img src="' + logoUrl + '" width="112" height="112" alt="Mile High Junk Removal" style="display:block;margin:0 auto 16px;border:0;border-radius:50%;-ms-interpolation-mode:bicubic;">' +
    '<div style="font-size:20px;font-weight:bold;color:' + PINE + ';">Mile High Junk Removal</div>' +
    '</td></tr>' +

    // Invoice number + intro line.
    '<tr><td style="padding:0 28px 4px;" align="center">' +
    '<p style="margin:0 0 3px;font-size:14px;color:' + MUTED + ';">' + (isPaidReceipt ? "Paid Invoice / Receipt" : "Invoice") + '</p>' +
    '<p style="margin:0 0 12px;font-size:22px;font-weight:bold;color:' + PINE + ';">' + invoiceNumber + '</p>' +
    "</td></tr>" +

    // Amount due banner — or, for a paid receipt, the PAID banner.
    '<tr><td style="padding:0 28px 18px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:' + (isPaidReceipt ? GREEN : PINE) + ';border-radius:10px;">' +
    '<tr><td style="padding:16px 18px;" align="center">' +
    (isPaidReceipt
      ? '<div style="font-size:26px;font-weight:bold;letter-spacing:0.12em;color:#ffffff;">PAID</div>' +
        '<div style="font-size:14px;font-weight:bold;color:#ffffff;margin-top:4px;">Balance Due: $0.00</div>' +
        '<div style="font-size:12.5px;color:#ffffff;opacity:0.9;margin-top:4px;">Thank you for your payment! Your full payment history is on the receipt.</div>'
      : '<div style="font-size:12px;font-weight:bold;letter-spacing:0.05em;text-transform:uppercase;color:#ffffff;opacity:0.85;">Balance Due</div>' +
        '<div style="font-size:28px;font-weight:bold;color:#ffffff;margin-top:2px;">$' + amountDue + '</div>' +
        '<div style="font-size:12.5px;color:#ffffff;opacity:0.85;margin-top:4px;">Due ' + dueDate + '</div>') +
    "</td></tr></table>" +
    "</td></tr>" +

    // CTA button.
    '<tr><td style="padding:0 28px 22px;" align="center">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-radius:8px;background-color:' + BTN_GREEN + ';" align="center">' +
    '<a href="' + safeLink + '" style="display:inline-block;padding:14px 32px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:8px;">' + ctaLabel + '</a>' +
    "</td></tr></table>" +
    '<p style="margin:14px 0 0;font-size:11.5px;color:' + MUTED + ';">If the button doesn’t work, copy and paste this link:<br><a href="' + safeLink + '" style="color:' + GREEN + ';word-break:break-all;">' + safeLink + '</a></p>' +
    "</td></tr>" +

    // Footer — contact info.
    '<tr><td style="padding:18px 28px 24px;border-top:1px solid ' + DIVIDER + ';" align="center">' +
    '<p style="margin:0;font-size:12.5px;color:' + MUTED + ';">303-990-1812 &middot; milehighjunkremoval.net</p>' +
    '<p style="margin:6px 0 0;font-size:12.5px;font-style:italic;color:' + GREEN + ';">Let Us Haul Your Stress Away!</p>' +
    "</td></tr>" +

    "</table>" +
    "</td></tr>" +
    "</table>" +
    "</div>"
  );
}

// ---------------------------------------------------------------------
// PATCH /api/admin/booking?resource=status — retired here from its own
// api/admin/booking-status.js file in Batch 5 (5A), to free a Vercel
// function slot for api/admin/intake.js. See
// docs/phase-3/batch5-screenshot-intake-proposal.md §3.
//
// This remains the ONE intentional, narrow write capability for
// bookings.status it always was — it does not become a generic "update a
// booking" endpoint, and handleUpdate() below still refuses to touch status
// at all (see its own header/allowlist). The only column this function can
// ever write is bookings.status, to one of exactly seven hardcoded strings
// (plus a service_type check for the one rental-only value — see
// STATUS_RENTAL_ONLY_STATUS below). The request body is never spread into
// the update payload — id and status are read individually as primitives,
// so a caller cannot smuggle extra column names or values through the
// request no matter what the JSON body contains. Byte-for-byte the same
// behavior as the retired file, just relocated.
const STATUS_ALLOWED_STATUSES = ["new", "contacted", "quoted", "booked", "rental_out", "completed", "lost"];
const STATUS_RENTAL_ONLY_STATUS = "rental_out";
const STATUS_RENTAL_SERVICE_TYPE = "dumpster_rental";

async function handleStatusAction(req, res, session) {
  if (req.method !== "PATCH") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  // Only ever read exactly these primitives off the body. Anything else
  // the caller sends is silently ignored — never inspected, never logged as
  // if it were meaningful, and never reaches the database query below.
  // `operationalNote` is the one addition (Phase 3, Site Improvement
  // Agent's "How'd it go?") — see the literal update-payload construction
  // below for why it can still only ever reach bookings.operational_note,
  // and only when the requested status is "completed".
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const requestedStatus = typeof body.status === "string" ? body.status.trim() : "";
  const operationalNote = sanitizeText(body.operationalNote, OPERATIONAL_NOTE_MAX) || null;

  if (!id) {
    res.status(400).json({ error: "Booking id is required." });
    return;
  }
  if (!UUID_RE.test(id)) {
    // A malformed id can never match a real row — treated identically to
    // "not found" rather than a distinct 400, so the response never
    // confirms anything about id format/validation.
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  if (!requestedStatus) {
    res.status(400).json({ error: "Status is required." });
    return;
  }
  // Exact, case-sensitive membership only — no trimming/lowercasing beyond
  // the plain .trim() above, no fuzzy matching.
  if (STATUS_ALLOWED_STATUSES.indexOf(requestedStatus) === -1) {
    res.status(400).json({ error: "Invalid status." });
    return;
  }

  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin booking-status update failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  try {
    // Only fetched for the statuses that need it — every other status write
    // stays exactly the single-query round trip it always was. "lost" also
    // needs the current service_type: a "lost" dumpster_rental (Phase 4
    // Stage 1 treats this as the rental's cancellation — there is no
    // separate "cancelled" status, per the existing 7-value enum) propagates
    // to its still-open pickup job just below, after the write succeeds.
    let currentServiceType = null;
    if (requestedStatus === STATUS_RENTAL_ONLY_STATUS || requestedStatus === "lost") {
      const currentRes = await supabase.from("bookings").select("id, service_type").eq("id", id).maybeSingle();
      if (currentRes.error) throw currentRes.error;
      if (!currentRes.data) {
        res.status(404).json({ error: "Booking not found." });
        return;
      }
      currentServiceType = currentRes.data.service_type;
      if (requestedStatus === STATUS_RENTAL_ONLY_STATUS && currentServiceType !== STATUS_RENTAL_SERVICE_TYPE) {
        res.status(400).json({ error: "Rental Out can only be set on a dumpster rental job." });
        return;
      }
    }

    // The update payload is a literal object, built here — never the
    // request body, never a spread of the request body. operational_note
    // is included only when both (a) the caller actually sent one and (b)
    // the requested status is "completed" — marking any OTHER status
    // leaves operational_note completely untouched, exactly as before
    // this field existed.
    const updatePayload = { status: requestedStatus };
    if (requestedStatus === "completed" && operationalNote) {
      updatePayload.operational_note = operationalNote;
    }
    const { data, error } = await supabase.from("bookings").update(updatePayload).eq("id", id).select("id, status").maybeSingle();
    if (error) throw error;

    if (!data) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    // Phase 4 Stage 1 — a dumpster rental moved to "lost" cancels its still-
    // open pickup job too (never an already-"completed" one). Best-effort,
    // after the rental's own status write has already succeeded — never
    // allowed to change this response or fail the rental's own cancellation.
    if (requestedStatus === "lost" && currentServiceType === STATUS_RENTAL_SERVICE_TYPE) {
      await propagatePickupCancellation(supabase, id, "Rental cancelled; pickup no longer needed.");
    }

    // Response stays exactly { ok, id, status } — the narrow contract this
    // endpoint has always had (see tests/phase3a-admin-status-write.test.js's
    // own guard for this) — never the full booking row, even though this
    // request may have also just written operational_note.
    res.status(200).json({ ok: true, id: data.id, status: normalizedStatus(data.status) });
  } catch (err) {
    console.error("Admin booking-status update failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not update status." });
  }
}

// ---------------------------------------------------------------------
// Edit an existing job — PATCH /api/admin/booking (Phase 3C, "Edit Job").
// requireAdmin() has already run (see module.exports above) before this
// function is ever reached — authentication happens before any booking
// lookup or body processing.
//
// Explicit editable-field allowlist. The request body is never spread into
// the Supabase update payload anywhere below: every field is read
// individually as a named primitive, validated, and only then placed into a
// literal update object built from scratch. This means:
//   - customer_id can never be changed (there is no code path that reads a
//     customerId from the body here at all — the attached client is fixed
//     for this stage).
//   - id can never be changed (the id in the body is only ever used in
//     .eq("id", id) to select which row to update, never written to any
//     column).
//   - created_at can never be changed (there is no code path that reads or
//     writes it).
//   - status can never be changed (mirrors booking.js's create-time
//     guarantee: there is no field named "status" read anywhere below, so
//     no value a caller sends can change it — status stays the exclusive
//     responsibility of api/admin/booking-status.js, untouched by this
//     stage).
//   - an arbitrary/unrecognized field in the body simply has no code path
//     that ever reads it, so it can never become writable no matter what
//     the request body contains.
//
// Financial fields (Phase 3C Stage 2.5, "independent financial fields"
// addendum) — Quoted Amount (estimated_price/estimated_price_max) and
// Actual Job Amount Collected (final_price) are both always editable here,
// regardless of the row's current status: a booked job's quote and a
// completed job's quote are edited by the exact same code path, and same
// for Actual Collected. Each is read/validated/written completely
// independently — editing one never reads, derives from, or nulls the
// other; the request body is never spread into the update payload (see
// above), so a value for one column can only ever end up in that column.
// This is a deliberate change from this stage's original design (which
// gated estimated_price vs final_price+tip_amount by status) — the owner's
// explicit workflow requirement is being able to record what was actually
// collected before a job is ever marked completed, and being able to
// backfill what a historical job was originally quoted for.
//
// tip_amount is the one field that stays status-gated: only readable/
// writable when the CURRENT row's status (read fresh from the database in
// this same request, never anything the client claims) is "completed" —
// still never touched at all for a non-completed job, exactly as before
// this addendum. See handleCreate's header for why this wasn't broadened
// too (never asked for; a tip implies money already changed hands).
//
// Date-editing contract (see docs/phase-3/job-editing-proposal.md for the
// full writeup): reusing New Job's/Past Job's create-time date rules
// verbatim would make some legitimate existing rows impossible to save
// (e.g. a legacy row already dated before the historical floor, or a
// "booked" row whose date has quietly slipped into the past because no one
// has marked it completed yet) merely because of fields the owner isn't
// even touching. So the rule here is keyed off whether the date is actually
// changing:
//   - Submitting the SAME appointment_date the row already has is always
//     accepted, whatever that value is — editing an unrelated field (say,
//     the description) can never be blocked by the row's pre-existing date.
//   - A CHANGED date must be on/after the historical floor (never move a
//     job earlier than the CRM's historical period).
//   - A CHANGED date on a "completed" job must also be on/after the floor
//     and on/before today (America/Denver) — corrected within the
//     historical period, never into the future.
//   - A CHANGED date on any other (non-completed) job must be on/after
//     today (America/Denver) — an upcoming/booked job can move to another
//     valid current/future date, matching New Job's own rule.
// Changing the date never changes status.
//
// Appointment-time contract mirrors booking.js's create-time rules exactly,
// keyed off the same current-status read: optional (neither time_window nor
// exact_time required — a real NULL/NULL, never an invented placeholder)
// for a completed job, one of the two required otherwise. Sending both a
// non-empty timeWindow and a non-empty exactTime is always rejected,
// regardless of status. Whichever mode isn't chosen is written as an
// explicit NULL on every save — so switching an existing job from Time
// Window to Exact Time (or back) always clears the field the new mode isn't
// using, never leaves a stale value from before the edit. No exception was
// needed for legacy time_window values beyond what already existed — every
// existing booking's time_window is either NULL or already one of the
// allowlisted ids, so there is no equivalent "legacy value now out of
// range" case the way dates have; exact_time has no legacy values at all
// (the column is new as of Phase 3C Stage 2.5).
//
// Quote range: estimated_price_max follows estimated_price's scope exactly
// (both always editable, per the addendum above). Same min-required/
// strictly-greater-than validation as handleCreate above.
//
// Concurrency: optimistic, via bookings.updated_at. The client must send
// back the exact `updatedAt` value it read when Edit Job loaded. The update
// itself is conditioned on that value still matching what's in the database
// (.eq("updated_at", ...) / .is("updated_at", null)) so the check and the
// write are atomic — no separate read-then-write race window. Zero matched
// rows after that point (for a booking already confirmed to exist earlier
// in this same request) means someone else changed it in the meantime; the
// caller gets back a 409 and is told to reload rather than the request
// silently overwriting those newer changes. This endpoint always sets a
// fresh updated_at itself (never relies on an assumed database trigger), so
// the next Edit Job load has a reliable token to check against.
async function handleUpdate(req, res) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin job update failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) {
    res.status(400).json({ error: "Booking id is required." });
    return;
  }
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  // The concurrency token. Required on every request (never silently
  // skippable) — undefined (the field simply absent, or of the wrong type)
  // is rejected outright rather than treated as "skip the check."
  let submittedUpdatedAt;
  if (body.updatedAt === null) {
    submittedUpdatedAt = null;
  } else if (typeof body.updatedAt === "string" && body.updatedAt) {
    submittedUpdatedAt = body.updatedAt;
  } else {
    res.status(400).json({ error: "Missing or invalid concurrency token." });
    return;
  }

  const serviceType = typeof body.serviceType === "string" ? body.serviceType.trim() : "";
  if (!SERVICE_TYPES.includes(serviceType)) {
    res.status(400).json({ error: "Please choose a valid service type." });
    return;
  }

  const appointmentDate = typeof body.appointmentDate === "string" ? body.appointmentDate.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(appointmentDate) || Number.isNaN(new Date(appointmentDate + "T00:00:00").getTime())) {
    res.status(400).json({ error: "A valid appointment date is required." });
    return;
  }

  const addrIn = body.serviceAddress && typeof body.serviceAddress === "object" && !Array.isArray(body.serviceAddress) ? body.serviceAddress : {};
  const serviceAddress = sanitizeText(addrIn.address, MAX.address);
  const serviceCity = sanitizeText(addrIn.city, MAX.city);
  const serviceStateRaw = sanitizeText(addrIn.state, 40).toUpperCase();
  const serviceZip = sanitizeText(addrIn.zip, MAX.zip);
  if (!serviceAddress || !serviceCity) {
    res.status(400).json({ error: "A complete service address is required." });
    return;
  }
  if (!/^[A-Z]{2}$/.test(serviceStateRaw)) {
    res.status(400).json({ error: "Please enter a valid 2-letter state." });
    return;
  }
  const serviceState = serviceStateRaw;
  if (!/^\d{5}(-\d{4})?$/.test(serviceZip)) {
    res.status(400).json({ error: "Please enter a valid ZIP code." });
    return;
  }

  const description = sanitizeText(body.description, MAX.long) || null;
  const internalNotes = sanitizeText(body.internalNotes, MAX.long) || null;

  const timeWindowRaw = typeof body.timeWindow === "string" ? body.timeWindow.trim() : "";
  const exactTimeRaw = typeof body.exactTime === "string" ? body.exactTime.trim() : "";
  if (timeWindowRaw && exactTimeRaw) {
    res.status(400).json({ error: "Choose either an exact time or a time window, not both." });
    return;
  }

  // Batch 2C — dumpster rental fields. Delivery date is always this same
  // request's (validated) appointmentDate — see handleCreate's matching
  // comment. pickupDateManual is an explicit, client-computed flag (sticky
  // once true: admin/booking-edit.js sends `existing pickup_date_is_manual
  // OR the admin touched the field this session`), not something this
  // endpoint infers — see that file for the full contract. When it's
  // false, the submitted pickupDate is ignored entirely and this endpoint
  // always (re)computes delivery + DEFAULT_RENTAL_DAYS instead, which is
  // exactly what makes "delivery date changes shift a still-derived
  // pickup date" work; when true, the submitted pickupDate is validated
  // and stored as-is, and never recomputed again by a later delivery-date
  // change.
  let dumpsterFields = null;
  if (serviceType === "dumpster_rental") {
    const materialType = sanitizeText(body.materialType, MAX.short) || null;
    const placementNotes = sanitizeText(body.placementNotes, MAX.short) || null;
    const pickupDateIsManual = body.pickupDateManual === true;

    let pickupDate;
    if (pickupDateIsManual) {
      const pickupDateInput = typeof body.pickupDate === "string" ? body.pickupDate.trim() : "";
      if (!isValidIsoDate(pickupDateInput)) {
        res.status(400).json({ error: "Please enter a valid pickup date." });
        return;
      }
      // Audit fix — same `<=` rejection as handleCreate() above, for the
      // same reason: same-day is never a real override, only ever an
      // accidental one.
      if (pickupDateInput <= appointmentDate) {
        res.status(400).json({ error: "Pickup date must be after the delivery date (the rental's " + DEFAULT_RENTAL_DAYS + " included days run from delivery)." });
        return;
      }
      pickupDate = pickupDateInput;
    } else {
      pickupDate = addDaysIso(appointmentDate, DEFAULT_RENTAL_DAYS);
    }

    dumpsterFields = { materialType: materialType, placementNotes: placementNotes, pickupDate: pickupDate, pickupDateIsManual: pickupDateIsManual };
  }

  try {
    const currentRes = await supabase
      .from("bookings")
      .select("id, status, appointment_date, service_type, archived_at")
      .eq("id", id)
      .maybeSingle();
    if (currentRes.error) throw currentRes.error;
    const current = currentRes.data;
    if (!current) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    // Phase 4 Stage 1 — a dumpster_pickup booking is auto-managed (its date
    // mirrors the parent rental's dumpster_rentals.pickup_date; its status
    // is managed through the normal status-change/closeout flow) and is
    // never reachable through this full-form Edit Job endpoint. Checked
    // against the booking's actual stored service_type, not whatever the
    // request body claims — SERVICE_TYPES itself already excludes
    // "dumpster_pickup" (see that constant's own comment), so a request
    // claiming any valid serviceType against an actual pickup booking
    // would otherwise fail confusingly on a field-level validation error
    // instead of this clear one.
    if (current.service_type === "dumpster_pickup") {
      res.status(400).json({ error: "Pickup jobs are managed automatically from their dumpster rental and can't be edited directly here." });
      return;
    }

    // Phase 4 Stage 1 hardening — a dumpster_rental with an active linked
    // pickup can't be freely switched to another service_type: the pickup
    // booking would be left behind with no rental to belong to (not
    // deleted, not re-attached — just silently stranded on Schedule). The
    // one intentional way out is to cancel ("lost") or archive the rental
    // FIRST — either is a real, deliberate signal the rental (and its
    // pickup, already propagated to match by propagatePickupCancellation()/
    // propagatePickupArchive()) is being retired, not just relabeled.
    // Never touches the pickup itself here — this only blocks the rental's
    // own edit; an already-completed pickup is never at risk either way.
    if (current.service_type === "dumpster_rental" && serviceType !== "dumpster_rental" && current.status !== "lost" && !current.archived_at) {
      const linkedPickupId = await findLinkedPickupId(supabase, id);
      if (linkedPickupId) {
        res.status(400).json({
          error: "This rental has a linked pickup job and can't change service type. Cancel (mark Lost) or archive the rental first.",
        });
        return;
      }
    }

    const isCompleted = current.status === "completed";
    const todayIso = denverTodayIso();

    // Date rules — see this function's header comment for the full
    // reasoning. Only enforced when the date is actually being changed.
    if (appointmentDate !== current.appointment_date) {
      if (appointmentDate < HISTORICAL_FLOOR_ISO) {
        res.status(400).json({ error: "Appointment date cannot be before January 1, 2026." });
        return;
      }
      if (isCompleted) {
        if (appointmentDate > todayIso) {
          res.status(400).json({ error: "A completed job's date cannot be moved into the future." });
          return;
        }
      } else if (appointmentDate < todayIso) {
        res.status(400).json({ error: "Appointment date cannot be in the past. Use Past Job for historical jobs, or leave this job's date unchanged." });
        return;
      }
    }

    // Appointment-time rules — mirrors create-time rules exactly (see
    // header). Whichever mode isn't chosen is set to null explicitly below,
    // never left as whatever the row previously had.
    let timeWindow = null;
    let exactTime = null;
    if (exactTimeRaw) {
      if (!EXACT_TIME_RE.test(exactTimeRaw)) {
        res.status(400).json({ error: "Please enter a valid time." });
        return;
      }
      exactTime = exactTimeRaw;
    } else if (timeWindowRaw) {
      if (!VALID_TIME_WINDOWS.includes(timeWindowRaw)) {
        res.status(400).json({ error: "Please choose a valid time window, or leave it unknown." });
        return;
      }
      timeWindow = timeWindowRaw;
    }
    if (!isCompleted && !timeWindow && !exactTime) {
      res.status(400).json({ error: "A valid appointment time is required." });
      return;
    }

    // Financial fields — see this function's header comment for the full
    // "independent financial fields" contract. Quoted Amount and Actual
    // Collected are always both processed below, whatever the row's
    // status; tip_amount is the one field still gated by isCompleted.
    const pricingUpdate = {};

    let estimatedPriceForMaxCheck = null;
    if (body.estimatedPrice !== undefined && body.estimatedPrice !== null && body.estimatedPrice !== "") {
      const n = Number(body.estimatedPrice);
      if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid estimated price." });
        return;
      }
      estimatedPriceForMaxCheck = Math.round(n * 100) / 100;
      pricingUpdate.estimated_price = estimatedPriceForMaxCheck;
    } else {
      pricingUpdate.estimated_price = null;
    }
    // Quote range max — same rules as handleCreate (see this function's
    // header comment): optional, requires a minimum, must be strictly
    // greater than it.
    if (body.estimatedPriceMax !== undefined && body.estimatedPriceMax !== null && body.estimatedPriceMax !== "") {
      if (estimatedPriceForMaxCheck === null) {
        res.status(400).json({ error: "A quote range needs a minimum amount." });
        return;
      }
      const n = Number(body.estimatedPriceMax);
      if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid maximum quote amount." });
        return;
      }
      const rounded = Math.round(n * 100) / 100;
      if (rounded <= estimatedPriceForMaxCheck) {
        res.status(400).json({ error: "The maximum quote amount must be greater than the minimum." });
        return;
      }
      pricingUpdate.estimated_price_max = rounded;
    } else {
      pricingUpdate.estimated_price_max = null;
    }

    if (body.finalPrice !== undefined && body.finalPrice !== null && body.finalPrice !== "") {
      const n = Number(body.finalPrice);
      if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid actual job amount." });
        return;
      }
      pricingUpdate.final_price = Math.round(n * 100) / 100;
    } else {
      pricingUpdate.final_price = null;
    }

    // Tip stays completed-only — never read/written at all for a
    // non-completed job, so its existing value (normally null, but this
    // stays defensive regardless) can never be touched by editing a booked
    // job's quote or actual amount.
    if (isCompleted) {
      if (body.tipAmount !== undefined && body.tipAmount !== null && body.tipAmount !== "") {
        const n = Number(body.tipAmount);
        if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
          res.status(400).json({ error: "Please enter a valid tip amount." });
          return;
        }
        pricingUpdate.tip_amount = Math.round(n * 100) / 100;
      } else {
        pricingUpdate.tip_amount = null;
      }
    }

    // Complimentary/free job tracking (Batch 3 addendum) — completed-only,
    // same gating as tip_amount above, and for the same underlying reason:
    // a complimentary job must already BE a completed job. Forcing
    // pricingUpdate.final_price to 0 here — AFTER the normal finalPrice
    // handling above, so it unconditionally wins — is what makes Job
    // Revenue correctly read $0 everywhere without any complimentary-aware
    // logic in the actual revenue calculations themselves (see
    // handleCreate's matching comment for the full reasoning). Un-marking
    // a job (isComplimentary omitted/false) clears all four fields back to
    // null/false via parseComplimentary() and leaves final_price exactly
    // as the normal handling above already computed it — no special case
    // needed for "no longer complimentary."
    if (body.isComplimentary === true && !isCompleted) {
      res.status(400).json({ error: "Only a completed job can be marked complimentary." });
      return;
    }
    const complimentary = parseComplimentary(body);
    if (!complimentary.ok) {
      res.status(400).json({ error: complimentary.error });
      return;
    }
    pricingUpdate.is_complimentary = complimentary.isComplimentary;
    pricingUpdate.complimentary_value = complimentary.complimentaryValue;
    pricingUpdate.complimentary_reason = complimentary.complimentaryReason;
    pricingUpdate.complimentary_note = complimentary.complimentaryNote;
    if (complimentary.isComplimentary) pricingUpdate.final_price = 0;

    const updatePayload = Object.assign(
      {
        service_type: serviceType,
        appointment_date: appointmentDate,
        time_window: timeWindow,
        exact_time: exactTime,
        description: description,
        internal_notes: internalNotes,
        service_address: serviceAddress,
        service_city: serviceCity,
        service_state: serviceState,
        service_zip: serviceZip,
        // Self-maintained rather than assumed to come from a database
        // trigger — see this function's header comment. This is also what
        // gives the *next* edit a reliable concurrency token to check.
        updated_at: new Date().toISOString(),
      },
      pricingUpdate
    );

    let updateQuery = supabase.from("bookings").update(updatePayload).eq("id", id);
    updateQuery = submittedUpdatedAt === null ? updateQuery.is("updated_at", null) : updateQuery.eq("updated_at", submittedUpdatedAt);

    const { data: updated, error } = await updateQuery
      .select(
        "id, service_type, appointment_date, time_window, exact_time, status, description, estimated_price, estimated_price_max, final_price, tip_amount, internal_notes, is_complimentary, complimentary_value, complimentary_reason, complimentary_note, customer_id, service_address, service_city, service_state, service_zip, created_at, updated_at"
      )
      .maybeSingle();
    if (error) throw error;

    if (!updated) {
      // The booking was confirmed to exist just above in this same request,
      // so reaching here means the .eq("updated_at", ...) / .is(...) guard
      // didn't match — someone else changed this booking since Edit Job
      // loaded. Nothing was written.
      res.status(409).json({
        error: "This job was changed since you opened it. Please reload and try again.",
        code: "stale_update",
      });
      return;
    }

    // Batch 2C — upsert (never a separate insert-or-update branch) so this
    // single call handles both "already a dumpster rental, editing its
    // fields" and "service type was just changed TO dumpster_rental on
    // this same save, no dumpster_rentals row exists yet" identically —
    // dumpster_rentals.booking_id already has a UNIQUE constraint (Phase
    // 1), which is exactly the onConflict target this needs. A booking
    // that is NOT (or is no longer) a dumpster rental never reaches this
    // block at all — any existing dumpster_rentals row for it is left
    // completely untouched, never deleted, matching "never destroy
    // related records."
    let dumpsterResponse = null;
    let pickupError = null;
    if (dumpsterFields) {
      const { data: dumpsterUpserted, error: dumpsterError } = await supabase
        .from("dumpster_rentals")
        .upsert(
          {
            booking_id: id,
            delivery_date: updated.appointment_date,
            pickup_date: dumpsterFields.pickupDate,
            pickup_date_is_manual: dumpsterFields.pickupDateIsManual,
            material_type: dumpsterFields.materialType,
            placement_notes: dumpsterFields.placementNotes,
          },
          { onConflict: "booking_id" }
        )
        .select("delivery_date, pickup_date, pickup_date_is_manual, material_type, placement_notes, pickup_booking_id")
        .single();
      if (dumpsterError || !dumpsterUpserted) throw dumpsterError || new Error("dumpster_rentals upsert returned no row.");
      dumpsterResponse = {
        deliveryDate: dumpsterUpserted.delivery_date,
        pickupDate: dumpsterUpserted.pickup_date,
        pickupDateIsManual: !!dumpsterUpserted.pickup_date_is_manual,
        materialType: dumpsterUpserted.material_type,
        placementNotes: dumpsterUpserted.placement_notes,
      };

      // Phase 4 Stage 1 — Dumpster Pickup Auto-Job. ensurePickupBooking()
      // creates/links the pickup if this rental predates the feature or a
      // prior attempt only partially succeeded; syncPickupBookingDate()
      // then mirrors the (possibly just-changed) pickup_date onto the
      // pickup booking's own appointment_date — a no-op if they already
      // match, and a no-op if the pickup is already "completed" (a
      // completed pickup is never retroactively altered). Both are
      // best-effort: the rental's own update above has already succeeded
      // and is never undone by a pickup-side problem.
      const ensureRes = await ensurePickupBooking(supabase, updated, {
        pickup_date: dumpsterUpserted.pickup_date,
        pickup_booking_id: dumpsterUpserted.pickup_booking_id,
      });
      if (ensureRes.ok) {
        dumpsterResponse.pickupBookingId = ensureRes.pickupBooking.id;
        const syncRes = await syncPickupBookingDate(supabase, id, dumpsterUpserted.pickup_date);
        if (!syncRes.ok) pickupError = "The job was updated, but its linked pickup job's date could not be updated.";
      } else {
        pickupError = "The job was updated, but its linked pickup job could not be created or linked.";
      }
    }

    res.status(200).json({
      ok: true,
      booking: {
        id: updated.id,
        customerId: updated.customer_id,
        serviceType: updated.service_type,
        serviceLabel: serviceLabel(updated.service_type),
        appointmentDate: updated.appointment_date,
        timeWindow: updated.time_window,
        timeWindowLabel: timeWindowLabel(updated.time_window),
        exactTime: updated.exact_time,
        timeLabel: effectiveTimeLabel(updated.time_window, updated.exact_time),
        description: updated.description,
        estimatedPrice: updated.estimated_price,
        estimatedPriceMax: updated.estimated_price_max,
        finalPrice: updated.final_price,
        tipAmount: updated.tip_amount,
        internalNotes: updated.internal_notes,
        isComplimentary: updated.is_complimentary,
        complimentaryValue: updated.complimentary_value,
        complimentaryReason: updated.complimentary_reason,
        complimentaryReasonLabel: updated.complimentary_reason ? complimentaryReasonLabel(updated.complimentary_reason) : null,
        complimentaryNote: updated.complimentary_note,
        status: normalizedStatus(updated.status),
        statusLabel: statusLabel(updated.status),
        createdAt: updated.created_at,
        updatedAt: updated.updated_at,
      },
      serviceAddress: {
        address: updated.service_address,
        city: updated.service_city,
        state: updated.service_state,
        zip: updated.service_zip,
      },
      dumpster: dumpsterResponse,
      pickupError: pickupError,
    });
  } catch (err) {
    console.error("Admin job update failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not save changes." });
  }
}

// PATCH ?resource=tip { id, tipAmount } — the Payments section's own
// edit-in-place control for bookings.tip_amount. Writes ONLY tip_amount
// (+ updated_at) — never final_price/estimated_price or any other bookings
// column, and never a job_payments row: a tip is not a collected-revenue
// ledger entry (see job-payments-ledger.js's header for why tip_amount
// stays completely independent of that ledger — it has never been summed
// with collected revenue anywhere in this codebase, and this endpoint
// doesn't change that).
//
// Tip stays completed-only, matching handleUpdate()'s identical rule above
// for the full Edit Job form (see that function's header) — the CURRENT
// status is read fresh from the database here too, never trusted from the
// client.
//
// No optimistic-concurrency token, unlike handleUpdate()'s full-form PATCH:
// that token exists to stop one admin's save of many fields from silently
// clobbering another admin's concurrent edit to a different field. This
// endpoint only ever writes tip_amount, so there is nothing else it could
// clobber — "last write wins" on tip_amount alone is the whole risk
// surface, exactly like this file's own job-payments POST/PATCH endpoints,
// neither of which use a concurrency token either.
async function handleUpdateTip(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin update tip failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }

  let tipAmount = null;
  if (body.tipAmount !== undefined && body.tipAmount !== null && body.tipAmount !== "") {
    const n = Number(body.tipAmount);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
      res.status(400).json({ error: "Please enter a valid tip amount." });
      return;
    }
    tipAmount = Math.round(n * 100) / 100;
  }

  try {
    const currentRes = await supabase.from("bookings").select("id, status, service_type").eq("id", id).maybeSingle();
    if (currentRes.error) throw currentRes.error;
    if (!currentRes.data) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (currentRes.data.status !== "completed") {
      res.status(400).json({ error: "Tip can only be recorded for a completed job." });
      return;
    }
    // Phase 4 Stage 1 — a dumpster_pickup booking carries no price/revenue/
    // tip fields, by requirement (it's an operational schedule entry, not
    // a second sale). Defense in depth, not just a UI omission: enforced
    // here even though no admin UI currently offers a tip control on a
    // pickup job's own card/detail.
    if (currentRes.data.service_type === "dumpster_pickup") {
      res.status(400).json({ error: "A pickup job cannot carry a tip." });
      return;
    }

    const { data: updated, error } = await supabase
      .from("bookings")
      .update({ tip_amount: tipAmount, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select("id, tip_amount")
      .maybeSingle();
    if (error) throw error;
    if (!updated) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    res.status(200).json({ ok: true, tipAmount: updated.tip_amount });
  } catch (err) {
    console.error("Admin update tip failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not save the tip." });
  }
}

// ---------------------------------------------------------------------
// Site Improvement Agent, Phase 3 — PATCH ?resource=operational-note
// { id, operationalNote } — "How'd it go?", completed jobs only, same
// gating/shape as handleUpdateTip() just above (status re-checked with a
// fresh DB read, update payload writes only this one column, no
// optimistic-concurrency token needed for the same reason tip_amount
// doesn't carry one: "last write wins" on a single column is the entire
// risk surface here). Blank/whitespace-only clears it back to NULL,
// exactly like leaving the tip prompt blank clears tip_amount.
//
// This is the POST-completion edit path; the initial capture at the
// moment of completion goes through handleStatusAction()'s own optional
// `operationalNote` body field instead, so an admin who answers "How'd it
// go?" right when marking the job complete never needs a second request.
// ---------------------------------------------------------------------
async function handleUpdateOperationalNote(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin update operational note failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }

  const operationalNote = sanitizeText(body.operationalNote, OPERATIONAL_NOTE_MAX) || null;

  try {
    const currentRes = await supabase.from("bookings").select("id, status").eq("id", id).maybeSingle();
    if (currentRes.error) throw currentRes.error;
    if (!currentRes.data) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (currentRes.data.status !== "completed") {
      res.status(400).json({ error: "This note can only be recorded for a completed job." });
      return;
    }

    const { data: updated, error } = await supabase
      .from("bookings")
      .update({ operational_note: operationalNote, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select("id, operational_note")
      .maybeSingle();
    if (error) throw error;
    if (!updated) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    res.status(200).json({ ok: true, operationalNote: updated.operational_note });
  } catch (err) {
    console.error("Admin update operational note failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not save this note." });
  }
}

// ---------------------------------------------------------------------
// Batch 2 — Archive/restore (?resource=archive) + review-request tracking
// (?resource=review-request). Both are visibility/administrative flags on
// `bookings`, never a hard delete and never touching any other table
// (job_payments, rental_payments, rental_additional_charges, expenses,
// dumpster_rentals, customers) — see
// sql/2026-09-26_phase3c-stage5-archive-review-rental-client.sql for the
// full schema reasoning.
// ---------------------------------------------------------------------

const ARCHIVE_REASONS = ["client_canceled", "duplicate_booking", "test_spam", "no_show", "entered_by_mistake", "other"];

// Best-effort human-readable snapshot for booking_audit_log, captured once
// at write time — NOT re-derived later, so it stays accurate even after
// the booking itself is edited or (via the customers -> bookings cascade)
// hard-deleted. A failure looking up the customer's name here degrades to
// "Unknown client" rather than ever blocking the actual audit write — the
// event being recorded at all matters more than this one cosmetic detail.
async function bookingSummarySnapshot(supabase, booking) {
  let customerName = "Unknown client";
  if (booking.customer_id) {
    try {
      const custRes = await supabase.from("customers").select("first_name, last_name").eq("id", booking.customer_id).maybeSingle();
      if (!custRes.error && custRes.data) {
        customerName = [custRes.data.first_name, custRes.data.last_name].filter(Boolean).join(" ") || "Unknown client";
      }
    } catch (e) {
      // swallow — see comment above
    }
  }
  return serviceLabel(booking.service_type) + " — " + customerName + " — " + (booking.appointment_date || "no date");
}

// Writes one booking_audit_log row. Deliberately application code, not a
// database trigger (contrast expense_audit_log, built specifically for
// financial data that must survive even a hand-run SQL fix — see the
// migration file's §2 header for the full reasoning): this is
// administrative state with exactly one narrow write path per event type,
// the same shape api/admin/booking.js's own resource=charges approve/void
// already uses for approved_by/approved_at.
//
// Runs AFTER the bookings UPDATE that made the event true, not before or
// instead of it: without a real cross-table transaction available through
// supabase-js, this ordering means the worst case on an audit-write
// failure is a state change with a delayed/missing log entry (surfaced to
// the admin as a 500, since this function re-throws) — never a log entry
// for something that didn't actually happen.
async function writeBookingAuditLog(supabase, booking, bookingId, eventType, reason, note, changedBy) {
  const summary = await bookingSummarySnapshot(supabase, booking);
  const { error } = await supabase.from("booking_audit_log").insert({
    booking_id: bookingId,
    booking_id_snapshot: bookingId,
    booking_summary_snapshot: summary,
    event_type: eventType,
    reason: reason || null,
    note: note || null,
    changed_by: changedBy || null,
  });
  if (error) throw error;
}

// PATCH ?resource=archive { id, action: 'archive'|'restore', reason?, note? }
async function handleArchiveAction(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin job archive failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action !== "archive" && action !== "restore") {
    res.status(400).json({ error: "Invalid action." });
    return;
  }

  try {
    const currentRes = await supabase
      .from("bookings")
      .select("id, service_type, appointment_date, customer_id, archived_at")
      .eq("id", id)
      .maybeSingle();
    if (currentRes.error) throw currentRes.error;
    const current = currentRes.data;
    if (!current) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    const nowIso = new Date().toISOString();

    if (action === "archive") {
      if (current.archived_at) {
        res.status(409).json({ error: "This job is already archived." });
        return;
      }

      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (ARCHIVE_REASONS.indexOf(reason) === -1) {
        res.status(400).json({ error: "Please choose a valid archive reason." });
        return;
      }
      const note = sanitizeText(body.note, MAX.long) || null;
      if (reason === "other" && !note) {
        res.status(400).json({ error: "A note is required when the reason is Other." });
        return;
      }

      const { data: updated, error } = await supabase
        .from("bookings")
        .update({ archived_at: nowIso, archived_reason: reason, archived_note: note, archived_by: session.email, updated_at: nowIso })
        .eq("id", id)
        .is("archived_at", null)
        .select("id, archived_at, archived_reason, archived_note, archived_by")
        .maybeSingle();
      if (error) throw error;
      if (!updated) {
        res.status(409).json({ error: "This job was just archived by someone else. Please refresh and try again." });
        return;
      }

      await writeBookingAuditLog(supabase, current, id, "archive", reason, note, session.email);

      // Phase 4 Stage 1 — archiving is a visibility flag only (never
      // alters job data), so this propagates to the rental's pickup job
      // regardless of the pickup's own status, including an already-
      // completed one. Best-effort, after the rental's own archive has
      // already succeeded — never allowed to change this response or fail
      // the rental's own archive action.
      if (current.service_type === "dumpster_rental") {
        await propagatePickupArchive(supabase, id, {
          archived_at: nowIso,
          archived_reason: reason,
          archived_note: "Auto-archived with its dumpster rental.",
          archived_by: session.email,
          updated_at: nowIso,
        });
      }

      res.status(200).json({
        ok: true,
        archivedAt: updated.archived_at,
        archivedReason: updated.archived_reason,
        archivedNote: updated.archived_note,
        archivedBy: updated.archived_by,
      });
      return;
    }

    // action === "restore"
    if (!current.archived_at) {
      res.status(409).json({ error: "This job is not archived." });
      return;
    }

    const { data: restored, error } = await supabase
      .from("bookings")
      .update({ archived_at: null, archived_reason: null, archived_note: null, archived_by: null, updated_at: nowIso })
      .eq("id", id)
      .not("archived_at", "is", null)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!restored) {
      res.status(409).json({ error: "This job was just restored by someone else. Please refresh and try again." });
      return;
    }

    await writeBookingAuditLog(supabase, current, id, "restore", null, null, session.email);

    // Phase 4 Stage 1 — mirror a restore to the pickup job the same way
    // archive is mirrored above.
    if (current.service_type === "dumpster_rental") {
      await propagatePickupArchive(supabase, id, { archived_at: null, archived_reason: null, archived_note: null, archived_by: null, updated_at: nowIso });
    }

    res.status(200).json({ ok: true, archivedAt: null });
  } catch (err) {
    console.error("Admin job archive/restore failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not update this job's archive status." });
  }
}

// PATCH ?resource=review-request { id, action: 'send'|'clear' } — completed
// jobs only, checked fresh against the database (never trusted from the
// client), same discipline as handleUpdateTip()'s status check above.
async function handleReviewRequestAction(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin review-request update failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action !== "send" && action !== "clear") {
    res.status(400).json({ error: "Invalid action." });
    return;
  }

  try {
    const currentRes = await supabase
      .from("bookings")
      .select("id, status, service_type, appointment_date, customer_id, review_request_sent_at")
      .eq("id", id)
      .maybeSingle();
    if (currentRes.error) throw currentRes.error;
    const current = currentRes.data;
    if (!current) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (current.status !== "completed") {
      res.status(400).json({ error: "A review request can only be tracked for a completed job." });
      return;
    }

    const nowIso = new Date().toISOString();

    if (action === "send") {
      if (current.review_request_sent_at) {
        res.status(409).json({ error: "A review request is already marked sent for this job." });
        return;
      }

      const { data: updated, error } = await supabase
        .from("bookings")
        .update({ review_request_sent_at: nowIso, review_request_sent_by: session.email, updated_at: nowIso })
        .eq("id", id)
        .is("review_request_sent_at", null)
        .select("id, review_request_sent_at, review_request_sent_by")
        .maybeSingle();
      if (error) throw error;
      if (!updated) {
        res.status(409).json({ error: "This job was just updated by someone else. Please refresh and try again." });
        return;
      }

      await writeBookingAuditLog(supabase, current, id, "review_request_sent", null, null, session.email);

      res.status(200).json({ ok: true, reviewRequestSentAt: updated.review_request_sent_at, reviewRequestSentBy: updated.review_request_sent_by });
      return;
    }

    // action === "clear" — corrects an accidental check without losing the
    // fact it happened: booking_audit_log keeps the 'review_request_sent'
    // row from before, plus this new 'review_request_cleared' row, even
    // though the live columns go back to NULL.
    if (!current.review_request_sent_at) {
      res.status(409).json({ error: "No review request is marked sent for this job." });
      return;
    }

    const { data: cleared, error } = await supabase
      .from("bookings")
      .update({ review_request_sent_at: null, review_request_sent_by: null, updated_at: nowIso })
      .eq("id", id)
      .not("review_request_sent_at", "is", null)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!cleared) {
      res.status(409).json({ error: "This job was just updated by someone else. Please refresh and try again." });
      return;
    }

    await writeBookingAuditLog(supabase, current, id, "review_request_cleared", null, null, session.email);

    res.status(200).json({ ok: true, reviewRequestSentAt: null });
  } catch (err) {
    console.error("Admin review-request update failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not update the review-request status." });
  }
}

// ---------------------------------------------------------------------
// Phase 3C Stage 2.5-v2 — additional-charge propose/approve/check-status
// (?resource=charges). See
// docs/phase-3/stage2.5-stripe-rental-payments-migration.md §2.5/§2.6 for
// the full design. State machine: proposed -> approved -> processing ->
// paid/failed/requires_customer_action. A PROPOSAL NEVER CALLS STRIPE — it
// only computes and records an amount from api/_lib/rental-pricing.js's
// rates (or, for "other", a manually-entered flat amount) and writes
// status: "proposed". Only handleApprove, and only for a row it itself
// just transitioned from "proposed" to "approved" in the same request,
// ever submits a charge — a calculation is never authorization to charge.
// handleCheckStatus is a separate, deliberately non-charging read-only
// reconciliation action — see its own header comment below.
// ---------------------------------------------------------------------

// Phase 5 — relocation/blocked_pickup/rule_violation added alongside the
// original overweight_tonnage/additional_days/other. None of the three has
// a fixed rate anywhere in the current rental agreement (checked
// book/index.html before adding these) — they behave exactly like "other"
// (FLAT_CHARGE_TYPES below): a flat, admin-entered amount with a required
// description, just reported under their own type instead of lumped into
// "other." Only overweight_tonnage/additional_days are server-computed.
const CHARGE_TYPES = ["overweight_tonnage", "additional_days", "relocation", "blocked_pickup", "rule_violation", "other"];
const FLAT_CHARGE_TYPES = ["relocation", "blocked_pickup", "rule_violation", "other"];
// The two charge types rental_additional_charges actually bills on its own
// schedule from rental-pricing.js — one proposed row of EACH per booking at
// a time, enforced by hasActiveChargeOfType() below (Part 10: "no duplicate
// closeout charge creation from double-click/retry"). A booking can freely
// have any number of flat-type (FLAT_CHARGE_TYPES) charges, since those are
// each a distinct, admin-described event with no natural "one per booking"
// limit.
const RATE_BASED_CHARGE_TYPES = ["overweight_tonnage", "additional_days"];
const MAX_QUANTITY = 999999;
// A generous sanity bound on a scale-weight reading (100,000 lbs), not a
// real physical limit — just enough to reject an obvious typo before it
// becomes a charge, the same spirit as MAX_QUANTITY/MAX_PRICE below.
const MAX_WEIGHT_LBS = 100000;

const JOB_PAYMENT_NOTES_MAX = 500;
const JOB_PAYMENT_VOID_REASON_MAX = 300;
const JOB_PAYMENT_MAX_AMOUNT = 999999;

const JOB_PAYMENT_SELECT_COLS =
  "id, booking_id, invoice_id, amount, payment_method, payment_type, payment_date, notes, stripe_payment_intent_id, stripe_refund_id, reverses_payment_id, voided_at, voided_reason, recorded_by, created_at";

function serializeJobPayment(row) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    // Phase 3D Stage B — null for a generic booking payment, the specific
    // invoice's id for an invoice-attributed one (Pay Now or the manual
    // invoice-payment endpoint). Lets the UI tell the two apart.
    invoiceId: row.invoice_id,
    amount: row.amount,
    paymentMethod: row.payment_method,
    paymentType: row.payment_type,
    paymentDate: row.payment_date,
    notes: row.notes,
    stripePaymentIntentId: row.stripe_payment_intent_id,
    // Phase 5 — only ever set on a "refund"-typed row created by
    // handleRefundJobPayment(); the Stripe refund object's own id, for the
    // same display/audit purpose stripePaymentIntentId already serves.
    stripeRefundId: row.stripe_refund_id,
    reversesPaymentId: row.reverses_payment_id,
    voidedAt: row.voided_at,
    voidedReason: row.voided_reason,
    isVoided: !!row.voided_at,
    recordedBy: row.recorded_by,
    createdAt: row.created_at,
  };
}

// GET ?resource=job-payments&bookingId=<uuid> — every payment row for one
// booking, newest first. Read-only.
async function handleListJobPayments(req, res) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin list job payments failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const bookingId = typeof req.query.bookingId === "string" ? req.query.bookingId.trim() : "";
  if (!bookingId || !UUID_RE.test(bookingId)) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }

  try {
    const { data, error } = await supabase
      .from("job_payments")
      .select(JOB_PAYMENT_SELECT_COLS)
      .eq("booking_id", bookingId)
      .order("payment_date", { ascending: false })
      .order("created_at", { ascending: false });
    if (error) throw error;
    res.status(200).json({ ok: true, jobPayments: (data || []).map(serializeJobPayment) });
  } catch (err) {
    console.error("Admin list job payments failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not load payments." });
  }
}

// Shared validation for both manual-entry ledger paths below (the
// generic ?resource=job-payments POST and the invoice-specific
// ?resource=invoice-payment POST) — paymentMethod/paymentType/amount/
// paymentDate/notes/reversesPaymentId mean exactly the same thing either
// way; only WHAT the row gets attributed to differs between the two
// callers. Returns { error } (a ready-to-send message) on the first
// invalid field, else the validated/normalized fields.
//
// `paymentMethod: "card_stripe"` is explicitly rejected here — that value
// is reserved for rows written exclusively by mirrorStripePaymentToLedger()
// (see that function's header), never by an admin picking it from a
// dropdown. This keeps the guarantee absolute: every card_stripe row in
// this table really did come from a confirmed Stripe collection, never a
// manual claim.
//
// Amount/refund semantics (see the migration SQL's job_payments comment
// for the full reasoning): amount is ALWAYS a positive number; paymentType
// ("payment" default, or "refund") is what determines the sign when
// computing collected revenue. There is no in-place "correct this
// payment's amount" path — see handleVoidJobPayment() below for how a
// mistaken entry is fixed (void it, then POST a new corrected row,
// optionally with reversesPaymentId pointing at the voided one).
function validateManualPaymentFields(body) {
  const paymentMethod = typeof body.paymentMethod === "string" ? body.paymentMethod.trim() : "";
  if (paymentMethod === "card_stripe") {
    return { error: "Card/Stripe payments are recorded automatically and cannot be entered manually." };
  }
  if (JOB_PAYMENT_METHODS.indexOf(paymentMethod) === -1) {
    return { error: "Please choose a valid payment method." };
  }

  const paymentType = body.paymentType === undefined || body.paymentType === null || body.paymentType === "" ? "payment" : String(body.paymentType).trim();
  if (JOB_PAYMENT_TYPES.indexOf(paymentType) === -1) {
    return { error: "Invalid payment type." };
  }

  if (body.amount === undefined || body.amount === null || body.amount === "") {
    return { error: "An amount is required." };
  }
  const amountNum = Number(body.amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > JOB_PAYMENT_MAX_AMOUNT) {
    return { error: "Please enter a valid amount." };
  }
  const amount = Math.round(amountNum * 100) / 100;

  const todayIso = denverTodayIso();
  const paymentDateRaw = typeof body.paymentDate === "string" ? body.paymentDate.trim() : "";
  let paymentDate = todayIso;
  if (paymentDateRaw) {
    if (!isValidIsoDate(paymentDateRaw)) {
      return { error: "Invalid payment date." };
    }
    if (paymentDateRaw < HISTORICAL_FLOOR_ISO) {
      return { error: "Payment date cannot be before January 1, 2026." };
    }
    if (paymentDateRaw > todayIso) {
      return { error: "Payment date cannot be in the future." };
    }
    paymentDate = paymentDateRaw;
  }

  const notes = sanitizeText(body.notes, JOB_PAYMENT_NOTES_MAX) || null;
  // "other" is deliberately the one manual method that requires a note —
  // every other method (cash/Zelle/Venmo/check/card_venmo) is already
  // self-describing; "other" alone tells a future reader nothing about
  // what was actually collected without one.
  if (paymentMethod === "other" && !notes) {
    return { error: "Please enter a description for this payment." };
  }

  let reversesPaymentId = null;
  if (body.reversesPaymentId !== undefined && body.reversesPaymentId !== null && body.reversesPaymentId !== "") {
    const rid = typeof body.reversesPaymentId === "string" ? body.reversesPaymentId.trim() : "";
    if (!rid || !UUID_RE.test(rid)) {
      return { error: "Invalid reference to a prior payment." };
    }
    reversesPaymentId = rid;
  }

  // Phase 5 — Part 7's "relationship back to the original payment" is
  // mandatory for a manual refund, not optional the way it is for an
  // ordinary correction entry: a refund with no original payment to point
  // at has nothing to validate its amount against (see
  // computeRefundableBalance() below) and nothing to show as "Refund of
  // the $349 Cash payment on Oct 3" in the ledger UI.
  if (paymentType === "refund" && paymentMethod === "invoice") {
    return { error: "Please choose how the money was returned to the customer." };
  }
  if (paymentType === "refund" && !reversesPaymentId) {
    return { error: "Please choose which payment this refund is for." };
  }

  // Part 6B — every path into this validator is a MANUAL entry
  // (paymentMethod "card_stripe" was already rejected above; a real
  // Stripe refund goes through handleRefundJobPayment()'s own separate
  // Stripe-calling path instead, never through here). This CRM has no way
  // to actually move money for cash/Zelle/Venmo/check/other — a manual
  // "refund" row only RECORDS that a refund happened; the admin must
  // explicitly confirm they already returned the money some other way,
  // enforced server-side (defense in depth), not only as a UI checkbox.
  if (paymentType === "refund" && body.confirmedExternalReturn !== true) {
    return { error: "Please confirm the money was already returned to the customer outside the CRM before recording this refund." };
  }

  return { paymentMethod, paymentType, amount, paymentDate, notes, reversesPaymentId };
}

// Phase 5 — "never refund more than the remaining refundable amount"
// (Part 10), computed once here and reused by both the manual-refund path
// (handleCreateJobPayment/handleCreateInvoicePayment, via
// validateReversedPayment() below) and the Stripe-refund path
// (handleRefundJobPayment()). originalPaymentId must be a "payment"-typed,
// non-voided row; refundable = that row's own amount, minus every
// non-voided "refund"-typed row that already points back at it via
// reverses_payment_id. A voided refund doesn't count against the balance
// it would have reduced — voiding a refund row means "this refund entry
// was a mistake," not "the money was un-refunded."
async function computeRefundableBalance(supabase, originalPaymentId) {
  const originalRes = await supabase
    .from("job_payments")
    .select("id, booking_id, invoice_id, amount, payment_method, payment_type, voided_at, stripe_payment_intent_id")
    .eq("id", originalPaymentId)
    .maybeSingle();
  if (originalRes.error) throw originalRes.error;
  const original = originalRes.data;
  if (!original) return { error: "The original payment could not be found." };
  if (original.voided_at) return { error: "That payment has been voided and cannot be refunded." };
  if (original.payment_type !== "payment") return { error: "Only a payment can be refunded, not another refund." };

  const refundsRes = await supabase.from("job_payments").select("amount").eq("reverses_payment_id", originalPaymentId).eq("payment_type", "refund").is("voided_at", null);
  if (refundsRes.error) throw refundsRes.error;
  const alreadyRefunded = (refundsRes.data || []).reduce((sum, r) => sum + Number(r.amount || 0), 0);
  const refundable = Math.round((Number(original.amount) - alreadyRefunded) * 100) / 100;

  return { original, alreadyRefunded: Math.round(alreadyRefunded * 100) / 100, refundable };
}

// Shared by both manual-payment create endpoints below: once
// validateManualPaymentFields() has confirmed a refund's reversesPaymentId
// is present, this independently re-validates it server-side (never trusts
// the amount the client showed in its own live-computed preview) and
// returns a ready-to-send error, or nothing if the refund is within
// bounds.
async function validateRefundAmount(supabase, reversesPaymentId, amount) {
  const balance = await computeRefundableBalance(supabase, reversesPaymentId);
  if (balance.error) return balance.error;
  if (amount > balance.refundable + 0.001) {
    return "This refund of " + formatMoney(amount) + " exceeds the remaining refundable balance of " + formatMoney(balance.refundable) + ".";
  }
  return null;
}

function formatMoney(n) {
  return "$" + Number(n).toFixed(2);
}

// Which of a job's invoices an "Invoice" payment belongs to. Returns
// { invoiceId } (null when the job has no live invoice) or { status, error }.
async function findInvoiceForJobPayment(supabase, bookingId, amount) {
  const { data, error } = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("booking_id", bookingId).neq("status", "void");
  if (error) throw error;
  const rows = data || [];
  if (!rows.length) return { invoiceId: null };

  const open = [];
  for (const row of rows) {
    const balanceCents = await computeInvoiceBalanceCents(supabase, mapInvoice(row));
    // A draft is never "paid"; finalizeDraftInvoice() reports an empty one.
    if (row.status === "draft" || balanceCents > 0) open.push({ row, balanceCents });
  }
  if (!open.length) {
    return { status: 409, error: "This job's invoice is already paid and already counted. There is nothing to record." };
  }
  if (open.length > 1) {
    return { status: 409, error: "This job has more than one unpaid invoice. Open the invoice that was paid and record the payment there." };
  }
  const { row, balanceCents } = open[0];
  if (balanceCents > 0 && Math.round(amount * 100) > balanceCents) {
    return { status: 400, error: "That is more than the " + formatMoney(balanceCents / 100) + " still due on this job's invoice." };
  }
  return { invoiceId: row.id };
}

// POST ?resource=job-payments — record one generic, booking-level MANUAL
// payment (cash/Zelle/Venmo/check/card_venmo/other, or a card payment
// collected outside Stripe, e.g. in person on a card reader this system
// doesn't integrate with). See validateManualPaymentFields() above for
// the shared field rules. Phase 3D Stage B: this is deliberately never
// an invoice payment — see handleCreateInvoicePayment() below for that.
async function handleCreateJobPayment(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin create job payment failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const bookingId = typeof body.bookingId === "string" ? body.bookingId.trim() : "";
  if (!bookingId || !UUID_RE.test(bookingId)) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  const fields = validateManualPaymentFields(body);
  if (fields.error) {
    res.status(400).json({ error: fields.error });
    return;
  }
  const { paymentMethod, paymentType, amount, paymentDate, notes, reversesPaymentId } = fields;

  try {
    const bookingRes = await supabase.from("bookings").select("id, service_type").eq("id", bookingId).maybeSingle();
    if (bookingRes.error) throw bookingRes.error;
    if (!bookingRes.data) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    // Phase 4 Stage 1 — a dumpster_pickup booking carries no price/revenue
    // fields, by requirement: any overage/settlement money belongs to the
    // rental booking, never the pickup. Defense in depth, not just a UI
    // omission.
    if (bookingRes.data.service_type === "dumpster_pickup") {
      res.status(400).json({ error: "A pickup job cannot carry a payment. Record it against the dumpster rental instead." });
      return;
    }

    // "Invoice" means the client paid this job's invoice, so the money
    // belongs on that invoice: it then shows Paid, and the same payment
    // can't be counted twice. A job with no invoice keeps a plain
    // booking payment labeled Invoice.
    if (paymentMethod === "invoice" && !reversesPaymentId) {
      const target = await findInvoiceForJobPayment(supabase, bookingId, amount);
      if (target.error) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      if (target.invoiceId) {
        req.body = Object.assign({}, body, { invoiceId: target.invoiceId });
        return handleCreateInvoicePayment(req, res, session);
      }
    }

    // Phase 3D Stage B: a generic booking payment can only reverse another
    // generic (invoice_id null) payment — the same same-attribution rule
    // handleCreateInvoicePayment() enforces in the other direction. Without
    // this, a booking-level entry could claim to "reverse" an invoice-
    // attributed row it has no attribution relationship to at all.
    if (reversesPaymentId) {
      const priorRes = await supabase.from("job_payments").select("id, invoice_id").eq("id", reversesPaymentId).maybeSingle();
      if (priorRes.error) throw priorRes.error;
      // Loose null check deliberately: a real SELECT always returns an
      // explicit null for this nullable column, but some fixtures (and any
      // row literal that simply never set the key) come back as
      // undefined — both mean "no invoice attribution" here.
      if (!priorRes.data || priorRes.data.invoice_id != null) {
        res.status(400).json({ error: "The payment being reversed must also be a generic booking payment, not one attributed to an invoice." });
        return;
      }

      // Phase 5 — manual-refund amount bound ("never refund more than the
      // remaining refundable amount," Part 10). Only meaningful for
      // paymentType "refund"; a plain correction entry (reversesPaymentId
      // set on an ordinary "payment" row) is unaffected.
      if (paymentType === "refund") {
        const refundError = await validateRefundAmount(supabase, reversesPaymentId, amount);
        if (refundError) {
          res.status(400).json({ error: refundError });
          return;
        }
      }
    }

    // Phase 3D Stage B: the semantic cutover itself. A generic booking
    // payment is never an invoice payment by implication anymore —
    // invoice_id is always null here, unconditionally, never resolved
    // from the booking's own invoice (that Stage A lookup is gone from
    // resolveJobPaymentAttribution() entirely — see job-payments-
    // ledger.js's header). Recording a payment AGAINST an invoice now
    // requires the invoice-specific path (handleCreateInvoicePayment()
    // below), which is also the only one of the two that locks an
    // invoice — a booking-only payment never touches any invoice's claim
    // or active PaymentIntent, because it can never change any
    // invoice's balance.
    const attribution = await resolveJobPaymentAttribution(supabase, { bookingId: bookingId });
    const { data: created, error } = await supabase
      .from("job_payments")
      .insert({
        booking_id: attribution.bookingId,
        invoice_id: attribution.invoiceId,
        invoice_id_classified: true,
        amount: amount,
        payment_method: paymentMethod,
        payment_type: paymentType,
        payment_date: paymentDate,
        notes: notes,
        reverses_payment_id: reversesPaymentId,
        recorded_by: (session && session.email) || null,
      })
      .select(JOB_PAYMENT_SELECT_COLS)
      .single();
    if (error) throw error;
    if (!created) throw new Error("Insert returned no row.");
    res.status(200).json({ ok: true, jobPayment: serializeJobPayment(created) });
  } catch (err) {
    console.error("Admin create job payment failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not save this payment." });
  }
}

// POST ?resource=invoice-payment — body { invoiceId, ... }. Phase 3D
// Stage B: records one manual payment AGAINST A SPECIFIC INVOICE —
// cash/Zelle/Venmo/check/card_venmo/other, same field rules as
// handleCreateJobPayment() above (validateManualPaymentFields()). The
// invoice must exist and be non-void (a void one is dead). Sending is
// never required. A draft is finalized on the spot first (2026-10-31 —
// see the block inside for why), so "create invoice -> record cash/Zelle
// payment -> send paid receipt" needs no separate Finalize step.
// booking_id mirrors the invoice's own booking_id exactly (NULL for a
// standalone invoice, that job's id when attached) — required by
// job_payments_validate_attribution_trg, never independently chosen.
// Routed through withInvoicePaymentLock(purpose:'balance_mutation') on
// THIS invoice — a live Pay Now claim/PaymentIntent on it must not race
// a fresh manual entry, same Category A posture as every other
// discretionary balance mutation in this file.
//
// Reversal (reversesPaymentId): must reference a payment belonging to
// this SAME invoice — reversing across invoices would misattribute one
// invoice's correction to another's balance.
async function handleCreateInvoicePayment(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin create invoice payment failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const invoiceId = typeof body.invoiceId === "string" ? body.invoiceId.trim() : "";
  if (!invoiceId || !UUID_RE.test(invoiceId)) {
    res.status(404).json({ error: "Invoice not found." });
    return;
  }

  const fields = validateManualPaymentFields(body);
  if (fields.error) {
    res.status(400).json({ error: fields.error });
    return;
  }
  const { paymentMethod, paymentType, amount, paymentDate, notes, reversesPaymentId } = fields;

  try {
    const invoiceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("id", invoiceId).maybeSingle();
    if (invoiceRes.error) throw invoiceRes.error;
    if (!invoiceRes.data) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }
    if (invoiceRes.data.status === "void") {
      res.status(409).json({ error: "This invoice has been voided — no payment can be recorded against it." });
      return;
    }

    // Paid Invoice / Receipt (2026-10-31): recording a payment never
    // requires the invoice to have been SENT (it never did — only
    // finalized), and no longer requires a separate Finalize click either.
    // A payment against a draft finalizes it first (permanent number,
    // line items locked — the same rules as the Finalize button, see
    // finalizeDraftInvoice()), defaulting a missing due date to the
    // payment date. The payment itself still lands in job_payments below
    // exactly like any other — paid/partially-paid is derived from that
    // ledger, never a flag. A refund can never apply to a draft (a draft
    // has no payments to refund).
    let invoiceRow = invoiceRes.data;
    let autoFinalized = false;
    if (invoiceRow.status === "draft") {
      if (paymentType !== "payment") {
        res.status(409).json({ error: "A draft invoice has no payments to refund." });
        return;
      }
      const finalized = await finalizeDraftInvoice(supabase, invoiceRow, session, { defaultDueDate: paymentDate, forPayment: true });
      if (finalized.error) {
        res.status(finalized.status).json({ error: finalized.error });
        return;
      }
      invoiceRow = finalized.invoiceRow;
      autoFinalized = true;
    } else if (invoiceRow.status !== "finalized") {
      res.status(409).json({ error: "Only a finalized invoice can receive a payment." });
      return;
    }
    const invoice = mapInvoice(invoiceRow);

    if (reversesPaymentId) {
      const priorRes = await supabase.from("job_payments").select("id, invoice_id").eq("id", reversesPaymentId).maybeSingle();
      if (priorRes.error) throw priorRes.error;
      if (!priorRes.data || priorRes.data.invoice_id !== invoiceId) {
        res.status(400).json({ error: "The payment being reversed must belong to this same invoice." });
        return;
      }

      // Phase 5 — same manual-refund amount bound as handleCreateJobPayment().
      if (paymentType === "refund") {
        const refundError = await validateRefundAmount(supabase, reversesPaymentId, amount);
        if (refundError) {
          res.status(400).json({ error: refundError });
          return;
        }
      }
    }

    const stripe = getStripeClient();
    const lockResult = await withInvoicePaymentLock(supabase, stripe, invoice, { purpose: "balance_mutation" }, async () => {
      const { data: created, error } = await supabase
        .from("job_payments")
        .insert({
          invoice_id: invoiceId,
          booking_id: invoice.bookingId,
          invoice_id_classified: true,
          amount: amount,
          payment_method: paymentMethod,
          payment_type: paymentType,
          payment_date: paymentDate,
          notes: notes,
          reverses_payment_id: reversesPaymentId,
          recorded_by: (session && session.email) || null,
        })
        .select(JOB_PAYMENT_SELECT_COLS)
        .single();
      if (error) throw error;
      if (!created) throw new Error("Insert returned no row.");
      return { ok: true, jobPayment: serializeJobPayment(created) };
    });

    if (!lockResult.ok) {
      // An auto-finalized invoice stays finalized even if the payment
      // itself was blocked — the admin can simply record it again.
      res.status(409).json({ error: lockResult.error, autoFinalized: autoFinalized });
      return;
    }
    if (autoFinalized) {
      lockResult.autoFinalized = true;
      lockResult.invoiceNumber = invoiceRow.invoice_number;
    }
    res.status(200).json(lockResult);
  } catch (err) {
    console.error("Admin create invoice payment failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not save this payment." });
  }
}

// PATCH ?resource=job-payments { id, reason } — void one payment row,
// generic booking payment OR invoice-attributed one alike (one shared
// void path for the whole ledger — see handleCreateJobPayment()/
// handleCreateInvoicePayment() above for why CREATE is split into two
// instead). Phase 3D Stage B: only an invoice-attributed row's void locks
// anything — that's the only case that can change a specific invoice's
// balance and so must not race that invoice's own Pay Now claim/
// PaymentIntent; a generic booking payment never touches any invoice at
// all. The ONLY write this ledger's PATCH allows: amount/method/type/
// booking are never editable once written (append-only, per the owner's
// explicit financial-audit requirement — see the migration SQL). A wrong
// entry is corrected by voiding it here, then POSTing a new, correct row
// (see handleCreateJobPayment above) — never by mutating this row's numbers.
// service_role's own column-level UPDATE grant enforces this a second way,
// at the database permission level, independent of this handler.
async function handleVoidJobPayment(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin void job payment failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(400).json({ error: "A valid payment id is required." });
    return;
  }

  const reason = sanitizeText(body.reason, JOB_PAYMENT_VOID_REASON_MAX);
  if (!reason) {
    res.status(400).json({ error: "A reason is required to void a payment." });
    return;
  }

  try {
    const existingRes = await supabase.from("job_payments").select("id, booking_id, invoice_id").eq("id", id).maybeSingle();
    if (existingRes.error) throw existingRes.error;
    if (!existingRes.data) {
      res.status(409).json({ error: "This payment was not found, or has already been voided." });
      return;
    }

    const doVoid = async () => {
      const { data: voided, error } = await supabase
        .from("job_payments")
        .update({ voided_at: new Date().toISOString(), voided_reason: reason, updated_at: new Date().toISOString() })
        .eq("id", id)
        .is("voided_at", null)
        .select(JOB_PAYMENT_SELECT_COLS)
        .maybeSingle();
      if (error) throw error;
      if (!voided) {
        return { ok: false, error: "This payment was not found, or has already been voided." };
      }
      return { ok: true, jobPayment: serializeJobPayment(voided) };
    };

    // Phase 3D Stage B: only an invoice-attributed row's void needs to
    // lock anything — it's the only case that can change a specific
    // invoice's balance and so must not race that invoice's own Pay Now
    // claim/PaymentIntent. A generic booking payment (invoice_id null)
    // never touches any invoice at all; voiding one is a plain,
    // unlocked update.
    let result;
    if (existingRes.data.invoice_id) {
      const invoiceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("id", existingRes.data.invoice_id).maybeSingle();
      if (invoiceRes.error) throw invoiceRes.error;
      if (!invoiceRes.data) {
        res.status(409).json({ error: "This payment's invoice could not be found." });
        return;
      }
      const stripe = getStripeClient();
      result = await withInvoicePaymentLock(supabase, stripe, mapInvoice(invoiceRes.data), { purpose: "balance_mutation" }, doVoid);
    } else {
      result = await doVoid();
    }

    if (!result.ok) {
      res.status(409).json({ error: result.error });
      return;
    }
    res.status(200).json(result);
  } catch (err) {
    console.error("Admin void job payment failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not void this payment." });
  }
}

const REFUND_REASON_MAX = 300;

// PATCH ?resource=job-payments { action:"refund", paymentId, amount,
// reason, clientRequestId } — Part 6A, the Stripe-backed refund path. A
// GENUINELY SEPARATE financial event from the original payment (see this
// file's header note on handleVoidJobPayment() above): the original
// job_payments row is NEVER touched — not voided, not edited — a new
// "refund"-typed row is inserted alongside it, linked back via
// reverses_payment_id (see computeRefundableBalance()'s own header for
// why that column now also serves this purpose).
//
// Ordering is the whole safety story here, same discipline this file
// already uses for the direct-charge additional-charges flow
// (handleApprove()): Stripe is called FIRST; the ledger row is written
// ONLY after Stripe confirms success, and the insert is idempotent
// (upsert on the new job_payments_stripe_refund_idx unique index,
// ignoreDuplicates — identical shape to mirrorStripePaymentToLedger()'s
// own upsert) so a crash between a successful Stripe call and this insert
// is safely recoverable by simply retrying the exact same request: Stripe
// itself de-duplicates the SECOND stripe.refunds.create call via the
// idempotency key (built from paymentId + the caller's own
// clientRequestId — a fresh value per refund ATTEMPT the admin UI
// generates once per modal-open/confirm, not per amount, so two genuinely
// different refunds of the same amount never collide), returning the
// SAME already-created Stripe refund object rather than refunding twice;
// the subsequent upsert then either inserts the still-missing row or, if
// it already exists from an earlier successful attempt, is a safe no-op.
// If Stripe's call itself fails/errors, nothing is ever written here —
// "if Stripe rejects/fails the refund, do not record a successful refund
// in our ledger" (Part 10) holds by construction, not by a rollback.
async function handleRefundJobPayment(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin refund job payment failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const paymentId = typeof body.paymentId === "string" ? body.paymentId.trim() : "";
  if (!paymentId || !UUID_RE.test(paymentId)) {
    res.status(400).json({ error: "A valid payment id is required." });
    return;
  }

  const amountNum = Number(body.amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > JOB_PAYMENT_MAX_AMOUNT) {
    res.status(400).json({ error: "Please enter a valid refund amount." });
    return;
  }
  const amount = rentalPricing.round2(amountNum);

  const reason = sanitizeText(body.reason, REFUND_REASON_MAX);
  if (!reason) {
    res.status(400).json({ error: "A reason is required to issue a refund." });
    return;
  }

  // Not displayed, not stored verbatim as given — only ever used to build
  // a deterministic Stripe idempotency key below. A short, plain-token
  // shape is enough (and keeps the idempotency key itself well-formed);
  // the UI generates a fresh one per refund attempt (crypto.randomUUID()
  // or equivalent), never reused across two different intended refunds.
  const clientRequestId = typeof body.clientRequestId === "string" ? body.clientRequestId.trim() : "";
  if (!clientRequestId || !/^[A-Za-z0-9_-]{1,100}$/.test(clientRequestId)) {
    res.status(400).json({ error: "This request is missing a required reference id. Please try again." });
    return;
  }

  try {
    const balance = await computeRefundableBalance(supabase, paymentId);
    if (balance.error) {
      res.status(400).json({ error: balance.error });
      return;
    }
    const original = balance.original;
    if (original.payment_method !== "card_stripe" || !original.stripe_payment_intent_id) {
      res.status(400).json({ error: "Only a card (Stripe) payment can be refunded this way. Use a manual refund entry for cash/Zelle/Venmo/check/other." });
      return;
    }
    if (amount > balance.refundable + 0.001) {
      res.status(400).json({ error: "This refund of " + formatMoney(amount) + " exceeds the remaining refundable balance of " + formatMoney(balance.refundable) + "." });
      return;
    }

    const amountCents = decimalDollarsToPositiveCents(amount);
    if (amountCents === null) {
      res.status(400).json({ error: "Please enter a valid refund amount." });
      return;
    }

    const stripe = getStripeClient();
    if (!stripe) {
      console.error("Admin refund job payment failed: STRIPE_SECRET_KEY not configured");
      res.status(500).json({ error: "Payment processing is not configured." });
      return;
    }

    let refund;
    try {
      refund = await stripe.refunds.create(
        { payment_intent: original.stripe_payment_intent_id, amount: amountCents, reason: "requested_by_customer" },
        { idempotencyKey: "refund:" + paymentId + ":" + clientRequestId }
      );
    } catch (stripeErr) {
      // Nothing is written to job_payments on this path — see this
      // function's own header. A clean, specific message where Stripe
      // gives one; a generic fallback otherwise.
      console.error("Admin refund job payment: Stripe refund failed for payment " + paymentId + ":", stripeErr && stripeErr.stack ? stripeErr.stack : stripeErr);
      const message = (stripeErr && stripeErr.message) || "Stripe could not process this refund.";
      res.status(402).json({ error: message });
      return;
    }

    const insertFields = {
      booking_id: original.booking_id,
      invoice_id: original.invoice_id,
      invoice_id_classified: true,
      amount: amount,
      payment_method: "card_stripe",
      payment_type: "refund",
      payment_date: denverTodayIso(),
      notes: reason,
      reverses_payment_id: paymentId,
      stripe_refund_id: refund.id,
      recorded_by: session.email,
    };

    const doInsert = async () => {
      const { data: created, error } = await supabase
        .from("job_payments")
        .upsert(insertFields, { onConflict: "stripe_refund_id", ignoreDuplicates: true })
        .select(JOB_PAYMENT_SELECT_COLS);
      if (error) throw error;
      // ignoreDuplicates means a retried request (same Stripe refund,
      // already recorded) returns zero rows here rather than the existing
      // one — re-select by the now-guaranteed-unique stripe_refund_id so
      // the response always carries the real row either way.
      if (created && created.length) return { ok: true, jobPayment: serializeJobPayment(created[0]) };
      const existingRes = await supabase.from("job_payments").select(JOB_PAYMENT_SELECT_COLS).eq("stripe_refund_id", refund.id).maybeSingle();
      if (existingRes.error) throw existingRes.error;
      if (!existingRes.data) throw new Error("Refund succeeded at Stripe but could not be recorded or re-read.");
      return { ok: true, jobPayment: serializeJobPayment(existingRes.data) };
    };

    // Everything from here on runs strictly AFTER a confirmed Stripe
    // refund — any failure in this block is a bookkeeping gap, never a
    // reason to imply to the admin that nothing happened. Given its own
    // try/catch (distinct from the outer one below) so that EVERY failure
    // here — not just the `!result.ok` shape doInsert() itself can return —
    // is reported with refund.id and a "do not retry" message, instead of
    // falling through to the generic, financially-misleading "Could not
    // process this refund." This is what actually happened in production
    // on 2026-10-21: doInsert()'s upsert threw (Postgres 42P10, a schema
    // bug — see job_payments_stripe_refund_idx's fix migration), the thrown
    // error skipped the `!result.ok` branch entirely and landed in the
    // outer catch, and the admin was told the refund "could not be
    // processed" when Stripe had already moved the money.
    try {
      let result;
      if (original.invoice_id) {
        const invoiceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("id", original.invoice_id).maybeSingle();
        if (invoiceRes.error) throw invoiceRes.error;
        if (!invoiceRes.data) {
          // Stripe has already refunded the money at this point — recording
          // the ledger row must not be skipped just because the invoice
          // lookup is unexpectedly empty; fall back to an unlocked insert
          // rather than silently losing a confirmed refund.
          result = await doInsert();
        } else {
          const refundStripe = getStripeClient();
          result = await withInvoicePaymentLock(supabase, refundStripe, mapInvoice(invoiceRes.data), { purpose: "balance_mutation" }, doInsert);
        }
      } else {
        result = await doInsert();
      }

      if (!result.ok) {
        res.status(500).json({ error: "The refund succeeded at Stripe (refund " + refund.id + ") but could not be recorded: " + (result.error || "unknown error") + ". Do not retry — this will be reconciled manually." });
        return;
      }
      res.status(200).json(result);
    } catch (postRefundErr) {
      console.error(
        "Admin refund job payment: Stripe refund " + refund.id + " for payment " + paymentId + " succeeded but recording it failed:",
        postRefundErr && postRefundErr.stack ? postRefundErr.stack : postRefundErr
      );
      res.status(500).json({ error: "The refund succeeded at Stripe (refund " + refund.id + ") but could not be recorded locally. Do not retry this refund — contact support to reconcile it manually." });
    }
  } catch (err) {
    console.error("Admin refund job payment failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not process this refund." });
  }
}

function serializeCharge(row) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    chargeType: row.charge_type,
    quantity: row.quantity,
    rate: row.rate,
    amount: row.amount,
    description: row.description,
    status: row.status,
    proposedBy: row.proposed_by,
    proposedAt: row.proposed_at,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    stripePaymentIntentId: row.stripe_payment_intent_id,
    failureReason: row.failure_reason,
    disputeStatus: row.dispute_status,
    // Phase 5 — override audit trail. calculatedAmount is only ever
    // non-null when an admin overrode a server-computed amount (see
    // handleProposeCharge()'s overrideAmount handling) — amount above is
    // always the one actually billed; calculatedAmount preserves what the
    // formula originally produced, for history.
    calculatedAmount: row.calculated_amount,
    overrideReason: row.override_reason,
    overriddenBy: row.overridden_by,
    overriddenAt: row.overridden_at,
    // Phase 5 — set once this charge becomes an invoice line item via
    // ?resource=charges PATCH {action:"invoice"} (handleInvoiceCharges()).
    invoiceLineItemId: row.invoice_line_item_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const CHARGE_SELECT_COLS =
  "id, booking_id, charge_type, quantity, rate, amount, description, status, proposed_by, proposed_at, approved_by, approved_at, stripe_payment_intent_id, failure_reason, dispute_status, calculated_amount, override_reason, overridden_by, overridden_at, invoice_line_item_id, created_at, updated_at";

// Part 10 — "no duplicate closeout charge creation from double-click/
// retry," applied to the two rate-based types: a booking can have at most
// one NON-voided overweight_tonnage charge and one NON-voided
// additional_days charge "in flight or settled" at a time ('voided' is the
// only status that frees up a fresh propose — mirrors how a voided
// job_payments row never blocks a corrected re-entry). A 'failed' charge is
// still "in flight" here (it's retried via Approve, not by proposing a new
// one) — this intentionally blocks a second overweight/extra-days propose
// while an earlier one of the same type is proposed/approved/processing/
// failed/paid/invoiced/awaiting review, exactly the race a double-click or
// a resubmitted form would otherwise create.
async function hasActiveChargeOfType(supabase, bookingId, chargeType) {
  const { data, error } = await supabase
    .from("rental_additional_charges")
    .select("id")
    .eq("booking_id", bookingId)
    .eq("charge_type", chargeType)
    .neq("status", "voided")
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return !!data;
}

// GET ?resource=charges&bookingId=<uuid> — list every additional charge for
// one booking, newest first. Read-only.
async function handleListCharges(req, res) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin list charges failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const bookingId = typeof req.query.bookingId === "string" ? req.query.bookingId.trim() : "";
  if (!bookingId || !UUID_RE.test(bookingId)) {
    res.status(400).json({ error: "A valid booking id is required." });
    return;
  }

  try {
    const { data, error } = await supabase.from("rental_additional_charges").select("*").eq("booking_id", bookingId).order("created_at", { ascending: false });
    if (error) throw error;
    res.status(200).json({ ok: true, charges: (data || []).map(serializeCharge) });
  } catch (err) {
    console.error("Admin list charges failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not load charges." });
  }
}

// POST ?resource=charges — propose a new additional charge. Moves no
// money: writes at most one rental_additional_charges row with
// status: "proposed". `chargeType` plus `actualWeightLbs`
// (overweight_tonnage, since the 2026-09-18-v2 pricing update — see
// below), nothing extra (additional_days — Phase 5: always computed from
// this rental's own delivery/pickup dates, never a client-submitted day
// count), or `amount`+`description` (the flat FLAT_CHARGE_TYPES) are the
// only fields ever read from the body for the charge's BASE amount — never
// a client-submitted `amount` for the two rate-based types, and never a
// client-submitted `rate` at all; both are always computed here from
// api/_lib/rental-pricing.js's current rates (or this booking's own
// locked-in ones) and snapshotted onto the row. Phase 5 also accepts an
// optional `overrideAmount` (+ optional `overrideReason`) for the two
// rate-based types only — see the override block below.
async function handleProposeCharge(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin propose charge failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};

  const bookingId = typeof body.bookingId === "string" ? body.bookingId.trim() : "";
  if (!bookingId || !UUID_RE.test(bookingId)) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  const chargeType = typeof body.chargeType === "string" ? body.chargeType.trim() : "";
  if (!CHARGE_TYPES.includes(chargeType)) {
    res.status(400).json({ error: "Please choose a valid charge type." });
    return;
  }

  const description = sanitizeText(body.description, MAX.long) || null;

  try {
    const bookingRes = await supabase.from("bookings").select("id, service_type").eq("id", bookingId).maybeSingle();
    if (bookingRes.error) throw bookingRes.error;
    if (!bookingRes.data) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (bookingRes.data.service_type !== "dumpster_rental") {
      res.status(400).json({ error: "Additional charges are only available for dumpster rentals." });
      return;
    }

    // Part 10 — block a second overweight/extra-days charge while an
    // earlier non-voided one of the SAME type already exists for this
    // booking. See hasActiveChargeOfType()'s own header for exactly what
    // counts as "active." Flat types (FLAT_CHARGE_TYPES) have no such
    // limit — each is its own distinct, admin-described event.
    if (RATE_BASED_CHARGE_TYPES.includes(chargeType)) {
      const alreadyActive = await hasActiveChargeOfType(supabase, bookingId, chargeType);
      if (alreadyActive) {
        res.status(409).json({ error: "A charge of this type already exists for this rental. Void it first if you need to redo it." });
        return;
      }
    }

    // 2026-09-18 hardening audit, §11 — the rate applied is THIS booking's
    // own locked-in schedule (frozen at booking time on rental_payments),
    // never the current global api/_lib/rental-pricing.js constants. A
    // pricing change made after this booking was paid for must never
    // retroactively change what an overage on it costs. Falls back to the
    // current global rate only when this booking has no rental_payments
    // row of its own to read from (e.g. an admin-created dumpster rental
    // that was never paid online, which locked in no rate schedule) —
    // there is nothing else to fall back to in that case. included_tons/
    // included_days are read the same way (included_days added Phase 5,
    // for additional_days' own date-based calc below) — a booking's own
    // included allowance must be used for its own overage math too, not
    // just its own rate.
    let bookingRate = null;
    let bookingIncludedTons = null;
    let bookingIncludedDays = null;
    const bookingPricingRes = await supabase
      .from("rental_payments")
      .select("overage_ton_rate, overage_day_rate, included_tons, included_days")
      .eq("booking_id", bookingId)
      .maybeSingle();
    if (bookingPricingRes.error) throw bookingPricingRes.error;
    if (bookingPricingRes.data) {
      bookingRate = { overweight_tonnage: bookingPricingRes.data.overage_ton_rate, additional_days: bookingPricingRes.data.overage_day_rate };
      bookingIncludedTons = bookingPricingRes.data.included_tons;
      bookingIncludedDays = bookingPricingRes.data.included_days;
    }

    // Phase 5 — optional override of a server-computed amount
    // (overweight_tonnage/additional_days only). Validated once up front;
    // applied after the real calculation below so calculatedAmount always
    // preserves what the formula produced, per Part 2/3's audit
    // requirement. A flat type never has anything to override — its
    // admin-entered `amount` already IS the final amount.
    let overrideAmount = null;
    if (RATE_BASED_CHARGE_TYPES.includes(chargeType) && body.overrideAmount !== undefined && body.overrideAmount !== null && body.overrideAmount !== "") {
      const o = Number(body.overrideAmount);
      if (!Number.isFinite(o) || o <= 0 || o > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid override amount." });
        return;
      }
      overrideAmount = rentalPricing.round2(o);
    }
    const overrideReason = sanitizeText(body.overrideReason, MAX.long) || null;

    let quantity = null;
    let rate = null;
    let amount;
    if (FLAT_CHARGE_TYPES.includes(chargeType)) {
      const n = Number(body.amount);
      if (!Number.isFinite(n) || n <= 0 || n > MAX_PRICE) {
        res.status(400).json({ error: "Please enter a valid amount." });
        return;
      }
      amount = rentalPricing.round2(n);
      if (!description) {
        res.status(400).json({ error: "Please describe this charge." });
        return;
      }
    } else if (chargeType === "overweight_tonnage") {
      // 2026-09-18-v2 pricing update: replaces the old manually-typed
      // "tons over" quantity with the actual scale weight in whole
      // pounds — see api/_lib/rental-pricing.js's overweightCharge() for
      // the proration formula (never rounds the weight up; rounds only
      // the final dollar amount).
      const w = Number(body.actualWeightLbs);
      if (!Number.isInteger(w) || w < 0 || w > MAX_WEIGHT_LBS) {
        res.status(400).json({ error: "Please enter a valid actual scale weight, in whole pounds." });
        return;
      }

      // Persist the scale weight on the rental itself UNCONDITIONALLY —
      // a deliberate data-collection step (see
      // sql/2026-09-18_phase3c-stage2.5-actual-weight-lbs.sql), independent
      // of whether this weight results in an overage charge at all. Never
      // blocked by, and never rolled back alongside, the charge-creation
      // logic below.
      const weightUpdateRes = await supabase.from("dumpster_rentals").update({ actual_weight_lbs: w }).eq("booking_id", bookingId);
      if (weightUpdateRes.error) throw weightUpdateRes.error;

      const includedTons = bookingIncludedTons != null ? Number(bookingIncludedTons) : rentalPricing.INCLUDED_TONS;
      rate = (bookingRate && bookingRate.overweight_tonnage != null ? Number(bookingRate.overweight_tonnage) : null) || rentalPricing.overageRate("overweight_tonnage");
      const computed = rentalPricing.overweightCharge(w, includedTons, rate);
      quantity = computed.quantityTons;
      amount = computed.amount;

      if (amount <= 0 && overrideAmount === null) {
        // At or under the included weight, and no override given —
        // nothing to charge. rental_additional_charges.amount has a
        // CHECK (amount > 0), so a zero-amount row can never be inserted
        // (and shouldn't be — this is a legitimate, common outcome during
        // the data-collection window, not an error). The scale weight is
        // already saved above; tell the admin that plainly rather than
        // proposing a charge.
        res.status(200).json({
          ok: true,
          charge: null,
          weightRecorded: true,
          actualWeightLbs: w,
          includedLbs: computed.includedLbs,
          overweightLbs: 0,
        });
        return;
      }
    } else {
      // additional_days — Phase 5: always computed from this rental's own
      // delivery_date/pickup_date (dumpster_rentals), never a manually
      // typed day count. See api/_lib/rental-pricing.js's
      // additionalDaysCharge() for the plain calendar-day-diff formula.
      const dumpsterRes = await supabase.from("dumpster_rentals").select("delivery_date, pickup_date").eq("booking_id", bookingId).maybeSingle();
      if (dumpsterRes.error) throw dumpsterRes.error;
      if (!dumpsterRes.data || !dumpsterRes.data.delivery_date || !dumpsterRes.data.pickup_date) {
        res.status(400).json({ error: "This rental has no delivery/pickup dates on file to calculate extra days from." });
        return;
      }

      const includedDays = bookingIncludedDays != null ? Number(bookingIncludedDays) : rentalPricing.INCLUDED_DAYS;
      rate = (bookingRate && bookingRate.additional_days != null ? Number(bookingRate.additional_days) : null) || rentalPricing.overageRate("additional_days");
      const computed = rentalPricing.additionalDaysCharge(dumpsterRes.data.delivery_date, dumpsterRes.data.pickup_date, includedDays, rate);
      quantity = computed.extraDays;
      amount = computed.amount;

      if (amount <= 0 && overrideAmount === null) {
        // Within the included rental period, and no override given —
        // nothing to charge. Same non-error "nothing to do yet" shape as
        // the overweight branch above.
        res.status(200).json({
          ok: true,
          charge: null,
          extraDaysRecorded: true,
          totalDays: computed.totalDays,
          includedDays: includedDays,
          extraDays: 0,
        });
        return;
      }
    }

    // Apply the override, if one was given and actually differs from the
    // computed amount — calculatedAmount preserves the original formula
    // result either way (even when the override happens to match it,
    // recording it costs nothing and is simpler than a "did it really
    // change" comparison).
    let calculatedAmount = null;
    let overriddenBy = null;
    let overriddenAt = null;
    let finalOverrideReason = null;
    if (overrideAmount !== null) {
      calculatedAmount = amount;
      amount = overrideAmount;
      overriddenBy = session.email;
      overriddenAt = new Date().toISOString();
      finalOverrideReason = overrideReason;
    }

    const { data: created, error } = await supabase
      .from("rental_additional_charges")
      .insert({
        booking_id: bookingId,
        charge_type: chargeType,
        quantity: quantity,
        rate: rate,
        amount: amount,
        description: description,
        status: "proposed",
        proposed_by: session.email,
        calculated_amount: calculatedAmount,
        override_reason: finalOverrideReason,
        overridden_by: overriddenBy,
        overridden_at: overriddenAt,
      })
      .select(CHARGE_SELECT_COLS)
      .single();
    if (error || !created) throw error || new Error("Insert returned no row.");

    res.status(200).json({ ok: true, charge: serializeCharge(created), weightRecorded: chargeType === "overweight_tonnage" });
  } catch (err) {
    console.error("Admin propose charge failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not propose this charge." });
  }
}

// PATCH ?resource=charges { id, action: "approve" | "check-status" } OR
// { action: "invoice", bookingId }. Dispatches on body.action: "approve"
// (the money-moving direct-off-session-Stripe action — see handleApprove()
// below), "check-status" (a safe, non-charging reconciliation re-fetch —
// see handleCheckStatus() below, only ever useful for a charge stuck at
// "requires_customer_action" or "error_pending_review"), or Phase 5's
// "invoice" (the Rental Closeout "Create Final Charges" action — turns
// every currently-proposed charge for one booking into invoice line
// items; see handleInvoiceCharges() below). "invoice" is keyed by
// bookingId, not a single charge id, since it processes every proposed
// charge for that rental in one shot.
async function handleApproveCharge(req, res, session) {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const action = typeof body.action === "string" ? body.action.trim() : "";

  if (action === "invoice") {
    const bookingId = typeof body.bookingId === "string" ? body.bookingId.trim() : "";
    if (!bookingId || !UUID_RE.test(bookingId)) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    return handleInvoiceCharges(bookingId, res, session);
  }

  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id || !UUID_RE.test(id)) {
    res.status(404).json({ error: "Charge not found." });
    return;
  }
  if (action === "approve") return handleApprove(id, res, session);
  if (action === "check-status") return handleCheckStatus(id, res);
  res.status(400).json({ error: "Invalid action." });
}

// Phase 5 — "Create Final Charges": turns every currently-proposed
// rental_additional_charges row for one dumpster-rental booking into a
// real invoice_line_items row, on that booking's own invoice (found via
// the exact same "one active, non-void invoice per booking" lookup
// handleGetInvoice()'s bookingId path and handleCreateInvoice() both
// already use — created fresh, idempotently, if this booking has none
// yet). Deliberately NOT a new checkout system: no Stripe call happens
// here at all — this only ever writes invoice_line_items + recomputes
// invoices.total_amount, exactly the same write handleGetInvoice's own
// addLineItem action makes for a draft invoice. The difference from that
// generic action: this is allowed to append to an ALREADY-FINALIZED
// invoice too (Part 5's explicit requirement — "if the invoice was
// previously fully paid... should correctly become partially/unpaid for
// the new remaining balance"), because balance/display status are always
// derived live from job_payments (see api/_lib/invoice-helpers.js's
// computeInvoiceBalanceCents()/deriveInvoiceStatus()) — bumping
// total_amount on a finalized invoice already flips its derived status
// from "paid" to "partially_paid" with zero other code involved. This is
// a narrow, separate code path specifically for closeout charges, NOT a
// general loosening of handlePatchInvoice's own "line items are
// draft-only" rule — ordinary invoice editing is completely untouched.
//
// Each charge row is transitioned 'proposed' -> 'invoiced' with the SAME
// optimistic-concurrency guard (`.eq("status", "proposed")`) handleApprove()
// uses for its own 'proposed'/'failed' -> 'approved' transition — a charge
// already invoiced (or approved/paid via the separate direct-charge path,
// or voided) by the time this runs is simply skipped, never double-billed.
// This is also what makes a double-click/retry of "Create Final Charges"
// itself safe: the second call finds zero still-'proposed' rows and
// returns a clean "nothing to invoice" rather than creating a second set
// of line items.
async function handleInvoiceCharges(bookingId, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin invoice charges failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  try {
    const bookingRes = await supabase.from("bookings").select("id, customer_id, service_type").eq("id", bookingId).maybeSingle();
    if (bookingRes.error) throw bookingRes.error;
    const booking = bookingRes.data;
    if (!booking) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }
    if (booking.service_type !== "dumpster_rental") {
      res.status(400).json({ error: "Only a dumpster rental's own charges can be added to an invoice." });
      return;
    }
    if (!booking.customer_id) {
      res.status(400).json({ error: "This booking has no client on file." });
      return;
    }

    const proposedRes = await supabase
      .from("rental_additional_charges")
      .select(CHARGE_SELECT_COLS)
      .eq("booking_id", bookingId)
      .eq("status", "proposed")
      .order("created_at", { ascending: true });
    if (proposedRes.error) throw proposedRes.error;
    const proposedCharges = proposedRes.data || [];
    if (!proposedCharges.length) {
      res.status(400).json({ error: "No proposed charges to add to an invoice." });
      return;
    }

    // Find (or idempotently create) this booking's one active invoice —
    // identical lookup/insert/23505-recovery shape as handleCreateInvoice()
    // above, just inlined here since this call site already knows the
    // booking row exists and isn't a pickup leg.
    let invoiceRow = null;
    let wasNewlyCreated = false;
    const existingInvoiceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("booking_id", bookingId).neq("status", "void").maybeSingle();
    if (existingInvoiceRes.error) throw existingInvoiceRes.error;
    if (existingInvoiceRes.data) {
      invoiceRow = existingInvoiceRes.data;
    } else {
      const insertRes = await supabase
        .from("invoices")
        .insert({ created_by: session.email, status: "draft", booking_id: bookingId, customer_id: booking.customer_id, total_amount: 0 })
        .select(INVOICE_SELECT_COLS)
        .single();
      if (insertRes.error) {
        if (insertRes.error.code === "23505") {
          const raceRes = await supabase.from("invoices").select(INVOICE_SELECT_COLS).eq("booking_id", bookingId).neq("status", "void").maybeSingle();
          if (raceRes.error) throw raceRes.error;
          if (!raceRes.data) throw insertRes.error;
          invoiceRow = raceRes.data;
        } else {
          throw insertRes.error;
        }
      } else {
        invoiceRow = insertRes.data;
        wasNewlyCreated = true;
      }
    }

    if (invoiceRow.status === "void") {
      res.status(409).json({ error: "This booking's invoice has been voided. Create a new one from the booking's Invoice action first." });
      return;
    }

    const countRes = await supabase.from("invoice_line_items").select("id", { count: "exact", head: true }).eq("invoice_id", invoiceRow.id);
    if (countRes.error) throw countRes.error;
    let nextSortOrder = countRes.count || 0;

    const invoicedCharges = [];
    for (const charge of proposedCharges) {
      const flipRes = await supabase
        .from("rental_additional_charges")
        .update({ status: "invoiced", updated_at: new Date().toISOString() })
        .eq("id", charge.id)
        .eq("status", "proposed")
        .select(CHARGE_SELECT_COLS)
        .maybeSingle();
      if (flipRes.error) throw flipRes.error;
      if (!flipRes.data) continue; // already processed/voided elsewhere — skip, never double-bill

      const quantity = charge.quantity != null && Number(charge.quantity) > 0 ? Number(charge.quantity) : 1;
      const unitPrice = rentalPricing.round2(Number(charge.amount) / quantity);
      const lineItemRes = await supabase
        .from("invoice_line_items")
        .insert({
          invoice_id: invoiceRow.id,
          sort_order: nextSortOrder++,
          description: chargeLineItemDescription(charge),
          quantity: quantity,
          unit_price: unitPrice,
          amount: charge.amount,
        })
        .select(LINE_ITEM_SELECT_COLS)
        .single();
      if (lineItemRes.error) throw lineItemRes.error;

      const linkRes = await supabase
        .from("rental_additional_charges")
        .update({ invoice_line_item_id: lineItemRes.data.id, updated_at: new Date().toISOString() })
        .eq("id", charge.id)
        .select(CHARGE_SELECT_COLS)
        .single();
      if (linkRes.error) throw linkRes.error;
      invoicedCharges.push(serializeCharge(linkRes.data));
    }

    if (!invoicedCharges.length) {
      res.status(409).json({ error: "Those charges were already processed elsewhere." });
      return;
    }

    let result = await recomputeInvoiceTotal(supabase, invoiceRow.id, session);

    // Only a BRAND-NEW invoice (created by this very call, never seen by
    // the admin yet) is auto-finalized — an existing draft invoice the
    // admin may already be composing is left exactly as they had it;
    // they finalize it themselves via the ordinary invoice UI when ready,
    // same workflow as any other invoice. An already-finalized invoice
    // needs no further action here at all — its balance/status already
    // recompute live from the bumped total_amount.
    if (wasNewlyCreated) {
      const todayIso = denverTodayIso();
      const numberRes = await supabase.rpc("next_invoice_number");
      if (numberRes.error) throw numberRes.error;
      const invoiceNumber = numberRes.data;
      if (invoiceNumber) {
        const finalizeRes = await supabase
          .from("invoices")
          .update({
            status: "finalized",
            invoice_number: invoiceNumber,
            due_date: todayIso,
            finalized_at: new Date().toISOString(),
            updated_by: session.email,
            updated_at: new Date().toISOString(),
          })
          .eq("id", invoiceRow.id)
          .eq("status", "draft")
          .select(INVOICE_SELECT_COLS)
          .maybeSingle();
        if (finalizeRes.error) throw finalizeRes.error;
        if (finalizeRes.data) result.invoice = finalizeRes.data;
      }
    }

    res.status(200).json({ ok: true, invoice: mapInvoice(result.invoice), lineItems: result.lineItems.map(mapLineItem), charges: invoicedCharges });
  } catch (err) {
    console.error("Admin invoice charges failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not add these charges to an invoice." });
  }
}

// Human-readable invoice_line_items.description for one invoiced charge —
// the only place this project ever turns a rental_additional_charges row
// into customer-facing invoice text. Mirrors
// admin/booking-detail.js's own formatChargeQuantity() display wording so
// the invoice and the Rental Closeout list never disagree about what a
// charge actually was.
function chargeLineItemDescription(charge) {
  if (charge.charge_type === "overweight_tonnage") {
    const lbs = Math.round(Number(charge.quantity) * 2000);
    return "Dumpster rental overweight charge — " + lbs + " lb over included weight (" + charge.quantity + " tons × $" + Number(charge.rate).toFixed(2) + "/ton)";
  }
  if (charge.charge_type === "additional_days") {
    return "Dumpster rental extra days — " + charge.quantity + " day" + (Number(charge.quantity) === 1 ? "" : "s") + " × $" + Number(charge.rate).toFixed(2) + "/day";
  }
  const label = CHARGE_TYPE_LABELS[charge.charge_type] || "Additional charge";
  return charge.description ? label + " — " + charge.description : label;
}

const CHARGE_TYPE_LABELS = {
  relocation: "Dumpster relocation charge",
  blocked_pickup: "Blocked pickup / dry run charge",
  rule_violation: "Rule violation / special handling charge",
  other: "Additional charge",
};

// Approve AND process an additional charge in one atomic admin action —
// the money-moving path. The UPDATE that transitions to "approved" is
// conditioned on the row's CURRENT status still being "proposed" OR
// "failed" (`.in("status", [...])`, the same optimistic-concurrency-style
// guard handleUpdate() above uses for `updated_at`) — a second concurrent
// "Approve" click on the same charge matches zero rows here and gets a
// clean "already processed" response, never a second Stripe confirmation.
// Only a row THIS request just approved is ever charged.
//
// "failed" is deliberately retryable — a clean decline (insufficient
// funds, expired card, etc.) is exactly the kind of thing an admin should
// be able to try again after talking to the client. "error_pending_review"
// and "requires_customer_action" are deliberately NOT in this list:
// - "error_pending_review" means a PRIOR Stripe call for this charge had
//   an ambiguous outcome — retrying it here could double-charge if the
//   ambiguous attempt actually succeeded.
// - "requires_customer_action" (Stripe-specific) means the off-session
//   confirmation attempt needs Strong Customer Authentication the
//   customer isn't present to complete — clicking Approve again would
//   just re-attempt the same off-session confirmation and most likely
//   fail identically. Both can only be resolved via handleCheckStatus()
//   above, never by re-approving.
async function handleApprove(id, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin approve charge failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  try {
    const { data: approvedRow, error: approveErr } = await supabase
      .from("rental_additional_charges")
      .update({
        status: "approved",
        approved_by: session.email,
        approved_at: new Date().toISOString(),
        failure_reason: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .in("status", ["proposed", "failed"])
      .select("id, booking_id, amount")
      .maybeSingle();
    if (approveErr) throw approveErr;
    if (!approvedRow) {
      res.status(409).json({ error: "This charge was already processed, is pending manual review, or no longer exists." });
      return;
    }

    const paymentRes = await supabase
      .from("rental_payments")
      .select("stripe_customer_id, stripe_payment_method_id")
      .eq("booking_id", approvedRow.booking_id)
      .maybeSingle();
    if (paymentRes.error) throw paymentRes.error;
    const stripeCustomerId = paymentRes.data && paymentRes.data.stripe_customer_id;
    const paymentMethodId = paymentRes.data && paymentRes.data.stripe_payment_method_id;

    if (!stripeCustomerId || !paymentMethodId) {
      const failed = await markChargeFailed(supabase, id, "No payment method on file for this booking.");
      res.status(200).json({ ok: true, charge: serializeCharge(failed) });
      return;
    }

    const stripe = getStripeClient();
    if (!stripe) {
      console.error("Admin approve charge failed: STRIPE_SECRET_KEY not configured");
      const failed = await markChargeFailed(supabase, id, "Payment processing is not configured.");
      res.status(200).json({ ok: true, charge: serializeCharge(failed) });
      return;
    }

    // Phase 3D Stage B: this off-session charge is a generic, booking-
    // level payment — never an invoice payment (see job-payments-
    // ledger.js's header) — so there is no invoice to lock here anymore.
    // The earlier Category A rationale (racing a Pay Now claim on this
    // booking's invoice) no longer applies: a generic charge can never
    // touch any invoice's balance now, attached or standalone.
    const result = await handleApproveChargeStripeCall(supabase, stripe, id, approvedRow, stripeCustomerId, paymentMethodId);

    if (result && result.status) {
      res.status(result.status).json(result.body);
      return;
    }
    res.status(409).json({ error: (result && result.error) || "Could not process this charge right now." });
  } catch (err) {
    console.error("Admin approve charge failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not process this charge." });
  }
}

// The actual off-session Stripe call + every outcome branch, extracted
// out of handleApprove() above purely for readability. Returns {status,
// body} for res.status(status).json(body) — never calls res directly.
async function handleApproveChargeStripeCall(supabase, stripe, id, approvedRow, stripeCustomerId, paymentMethodId) {
  await supabase.from("rental_additional_charges").update({ status: "processing", updated_at: new Date().toISOString() }).eq("id", id);

  // The load-bearing distinction below mirrors api/book.js's own
  // capture() call:
  //   - err.type === "StripeCardError" with err.code ===
  //     "authentication_required": Stripe's documented behavior for an
  //     off-session confirmation the card issuer won't allow without
  //     Strong Customer Authentication — the customer isn't present to
  //     complete it. Modeled as its own explicit state
  //     ("requires_customer_action"), never falsely marked paid and
  //     never blindly retried (see handleApprove()'s own header comment).
  //   - Any other StripeCardError is a DEFINITIVE decline — Stripe
  //     confirms no money moved, so "failed" (safely retryable via
  //     Approve again) is correct.
  //   - Any other thrown error (network/timeout/API error) is AMBIGUOUS —
  //     no definitive answer, the charge may have actually gone through
  //     — marked "error_pending_review" for a human to check the Stripe
  //     Dashboard, never auto-retried.
  // metadata.bookingId/chargeId (standard, Dashboard-searchable Stripe
  // fields) link this PaymentIntent back to both the charge and its
  // booking, set as part of the SAME request that creates it — durable
  // on Stripe's side regardless of whether any write below succeeds.
  // Only internal ids, never customer data.
  //
  // An unresolved outcome (SCA pending, or a human needing to check the
  // dashboard) is covered by rental_additional_charges' own durable
  // status written below (requires_customer_action / error_pending_
  // review) — Check Status re-reads that status independently, rather
  // than this function holding anything open longer than this one
  // synchronous call.
  // Phase 3 money audit: integer cents from the shared decimal-string
  // helper, never a float multiplication (Math.round(amount * 100) can be
  // off by a cent for values like 1.005 under IEEE-754) — this is the
  // actual amount Stripe will charge the customer's card.
  const amountCents = decimalDollarsToPositiveCents(approvedRow.amount);
  if (amountCents === null) {
    console.error("Admin approve charge failed: invalid charge amount on rental_additional_charges row " + id + ": " + approvedRow.amount);
    const failed = await markChargeFailed(supabase, id, "This charge has an invalid amount and cannot be processed.");
    return { status: 200, body: { ok: true, charge: serializeCharge(failed) } };
  }

  let intent;
  try {
    intent = await stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: "usd",
        customer: stripeCustomerId,
        payment_method: paymentMethodId,
        off_session: true,
        confirm: true,
        metadata: { bookingId: approvedRow.booking_id, chargeId: id },
      },
      { idempotencyKey: "charge:" + id }
    );
  } catch (err) {
    if (err && err.type === "StripeCardError" && err.code === "authentication_required") {
      const piId = err.raw && err.raw.payment_intent && err.raw.payment_intent.id;
      const pending = await markChargeRequiresCustomerAction(
        supabase,
        id,
        piId,
        "This card's issuer requires the customer to authenticate this charge before it can be completed off-session. Use \"Check Status\" after the customer has authenticated, or contact them to run a fresh, on-session payment."
      );
      return { status: 200, body: { ok: true, charge: serializeCharge(pending) } };
    }
    if (err && err.type === "StripeCardError") {
      // A definitive decline — Stripe confirms no money moved, so
      // "failed" (safely retryable via Approve again) is correct here.
      const failed = await markChargeFailed(supabase, id, err.message || "Payment declined.");
      return { status: 200, body: { ok: true, charge: serializeCharge(failed) } };
    }
    console.error(
      "AMBIGUOUS CHARGE OUTCOME — Stripe call threw, actual result unknown. Check the Stripe Dashboard for a PaymentIntent matching chargeId=" +
        id +
        " bookingId=" +
        approvedRow.booking_id +
        " amount=" +
        approvedRow.amount.toFixed(2) +
        " before any manual action:",
      err && err.stack ? err.stack : err
    );
    const pending = await markChargeErrorPendingReview(
      supabase,
      id,
      "Stripe request failed/timed out before a definitive response was received. Outcome unknown — check the Stripe Dashboard for a matching PaymentIntent before taking any action."
    );
    return { status: 200, body: { ok: true, charge: serializeCharge(pending) } };
  }

  if (!intent || intent.status !== "succeeded") {
    // Defensive: confirm:true resolving without throwing but not
    // reaching "succeeded" shouldn't normally happen for an off-session
    // card confirmation, but is treated as requiring review rather than
    // assumed safe.
    const pending = await markChargeRequiresCustomerAction(
      supabase,
      id,
      intent && intent.id,
      "Stripe returned an unexpected status (" + (intent && intent.status) + ") for this off-session charge. Use \"Check Status\" to re-check, or contact the customer for a fresh payment."
    );
    return { status: 200, body: { ok: true, charge: serializeCharge(pending) } };
  }

  // The charge has already happened; everything below is best-effort
  // persistence of that fact, never a condition for the response — same
  // bounded retry-then-minimal-fallback saga step as api/book.js's own
  // post-capture write.

  // Phase 3C Stage 3: mirror this collected charge (overweight tonnage,
  // extra rental days, or another approved additional charge) into
  // job_payments — best-effort, unconditional once Stripe has actually
  // confirmed "succeeded" above, independent of whether the
  // rental_additional_charges row below can be fully persisted. See
  // job-payments-ledger.js's header.
  await mirrorStripePaymentToLedger(supabase, {
    bookingId: approvedRow.booking_id,
    stripePaymentIntentId: intent.id,
    amount: approvedRow.amount,
    paymentDate: denverTodayIso(),
    notes: "Approved additional charge (auto-recorded from Stripe).",
  });

  const { data: paidRow, error: paidErr } = await supabase
    .from("rental_additional_charges")
    .update({ status: "paid", stripe_payment_intent_id: intent.id, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  if (!paidErr && paidRow) {
    return { status: 200, body: { ok: true, charge: serializeCharge(paidRow) } };
  }

  // The single-attempt update above failed (or returned no row) —
  // retry it a couple more times before falling back to a minimal write.
  const fullConfirmed = await retryUpdate(
    () => supabase.from("rental_additional_charges").update({ status: "paid", stripe_payment_intent_id: intent.id, updated_at: new Date().toISOString() }).eq("id", id),
    [400]
  );
  if (fullConfirmed) {
    return {
      status: 200,
      body: { ok: true, charge: Object.assign({}, serializeCharge(approvedRow), { status: "paid", stripePaymentIntentId: intent.id }) },
    };
  }

  // Every attempt at the full update failed. Minimal fallback write —
  // just status + PaymentIntent id — distinct from "failed" (which the
  // Approve button would let an admin retry and risk a double charge):
  // 'paid_reconciliation_required' means Stripe DEFINITELY
  // succeeded, only the full record couldn't be persisted.
  const minimalConfirmed = await retryUpdate(
    () => supabase.from("rental_additional_charges").update({ status: "paid_reconciliation_required", stripe_payment_intent_id: intent.id, updated_at: new Date().toISOString() }).eq("id", id),
    [150]
  );
  console.error(
    "CRITICAL: Stripe charge succeeded but rental_additional_charges could not be fully confirmed after retries. " +
      (minimalConfirmed ? "Minimal fallback write (status + PaymentIntent id only) DID succeed — see status='paid_reconciliation_required'. " : "Even the minimal fallback write failed — this charge's record does not reflect it at all. ") +
      "Search the Stripe Dashboard for PaymentIntent '" +
      intent.id +
      "' or metadata.chargeId='" +
      id +
      "' to find this transaction. chargeId=" +
      id +
      " bookingId=" +
      approvedRow.booking_id +
      " stripePaymentIntentId=" +
      intent.id,
    paidErr
  );
  // Reports 'paid_reconciliation_required' here regardless of whether
  // even the minimal write itself succeeded — that's the true state the
  // admin needs to act on either way (Stripe charged the customer; our
  // own record of it is incomplete-to-nonexistent). Telling the admin
  // "paid" outright here would risk them believing the database already
  // reflects a state it may not.
  return {
    status: 200,
    body: {
      ok: true,
      charge: Object.assign({}, serializeCharge(approvedRow), {
        status: "paid_reconciliation_required",
        stripePaymentIntentId: intent.id,
      }),
      warning: minimalConfirmed
        ? "Charged successfully, but the full record couldn't be saved — marked for reconciliation. Refresh to verify."
        : "Charged successfully, but this charge's record could not be updated at all — search the Stripe Dashboard for this PaymentIntent to reconcile manually.",
    },
  };
}

// A safe, non-charging reconciliation action: re-fetches the charge's
// stored PaymentIntent from Stripe and advances the local row to match
// reality. Never calls confirm/capture/create — this is a READ against
// Stripe, the only write is to our own database, and it never risks a
// double charge no matter how many times it's called. Only meaningful for
// a charge currently "requires_customer_action" or "error_pending_review"
// (both mean "we don't know/can't act until the customer or a human
// resolves this out-of-band") — any other status is left untouched, since
// there's nothing to reconcile.
async function handleCheckStatus(id, res) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Admin check charge status failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }

  try {
    const { data: row, error } = await supabase.from("rental_additional_charges").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!row) {
      res.status(404).json({ error: "Charge not found." });
      return;
    }
    if (row.status !== "requires_customer_action" && row.status !== "error_pending_review") {
      // Nothing to reconcile — return the row as-is rather than erroring,
      // so a stale UI click just shows the current (already-resolved)
      // state instead of a confusing failure.
      res.status(200).json({ ok: true, charge: serializeCharge(row) });
      return;
    }
    if (!row.stripe_payment_intent_id) {
      res.status(200).json({ ok: true, charge: serializeCharge(row) });
      return;
    }

    const stripe = getStripeClient();
    if (!stripe) {
      console.error("Admin check charge status failed: STRIPE_SECRET_KEY not configured");
      res.status(500).json({ error: "Payment processing is not configured." });
      return;
    }

    const intent = await stripe.paymentIntents.retrieve(row.stripe_payment_intent_id);
    let updated = row;
    if (intent.status === "succeeded") {
      // Phase 3C Stage 3: this is a genuine, independent success-
      // confirmation point (the customer completed off-session
      // authentication out-of-band, and this read-only re-fetch just
      // learned about it) — mirror it into job_payments the same as the
      // other two synchronous success paths. Idempotent via the unique
      // index, so this is safe even though handleApprove() may already
      // have attempted (and failed to confirm) the same PaymentIntent id.
      await mirrorStripePaymentToLedger(supabase, {
        bookingId: row.booking_id,
        stripePaymentIntentId: row.stripe_payment_intent_id,
        amount: row.amount,
        paymentDate: denverTodayIso(),
        notes: "Approved additional charge, confirmed via Check Status (auto-recorded from Stripe).",
      });
      const { data } = await supabase.from("rental_additional_charges").update({ status: "paid", failure_reason: null, updated_at: new Date().toISOString() }).eq("id", id).select("*").maybeSingle();
      updated = data || updated;
    } else if (intent.status === "canceled" || intent.status === "requires_payment_method") {
      // The customer's authentication attempt failed, expired, or was
      // never completed — no charge occurred, so this is safely retryable
      // via a fresh Approve.
      const { data } = await supabase.from("rental_additional_charges").update({ status: "failed", failure_reason: "Customer did not complete the required authentication.", updated_at: new Date().toISOString() }).eq("id", id).select("*").maybeSingle();
      updated = data || updated;
    }
    // Any other status (still "requires_action") — no change, still pending.

    res.status(200).json({ ok: true, charge: serializeCharge(updated) });
  } catch (err) {
    console.error("Admin check charge status failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not check this charge's status." });
  }
}

// Shared failure path for handleApprove — always re-reads the full row
// back (via .select().maybeSingle()) so the response reflects exactly what
//'s now in the database, never an assembled-in-memory guess. Only ever
// used for a DEFINITIVE decline — see markChargeErrorPendingReview and
// markChargeRequiresCustomerAction below for the two non-definitive cases.
async function markChargeFailed(supabase, id, reason) {
  const { data } = await supabase
    .from("rental_additional_charges")
    .update({ status: "failed", failure_reason: reason, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  return data;
}

// Called only when the Stripe call itself threw with no definitive
// response. Never reachable again via this endpoint's Approve action
// (excluded from the retry-eligible status list above) — a human must
// resolve it by checking the Stripe Dashboard directly, or via
// handleCheckStatus() above.
async function markChargeErrorPendingReview(supabase, id, reason) {
  const { data } = await supabase
    .from("rental_additional_charges")
    .update({ status: "error_pending_review", failure_reason: reason, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  return data;
}

// Stripe-specific (no Braintree equivalent existed): called when an
// off-session confirmation came back with Stripe's documented
// authentication_required error — the card issuer requires the customer to
// complete Strong Customer Authentication before this charge can succeed,
// which cannot happen automatically off-session. Never reachable again via
// this endpoint's Approve action (excluded from the retry-eligible status
// list above, for the same double-charge-safety reason as
// error_pending_review) — recovery is handleCheckStatus() above.
async function markChargeRequiresCustomerAction(supabase, id, paymentIntentId, reason) {
  const { data } = await supabase
    .from("rental_additional_charges")
    .update({ status: "requires_customer_action", stripe_payment_intent_id: paymentIntentId || null, failure_reason: reason, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  return data;
}

// Derived from booking-format.js's SERVICE_LABELS keys rather than a third
// hardcoded copy of the three service-type strings (api/book.js has the
// live one; booking-format.js already has the admin-shared one this file
// already imports from). Phase 4 Stage 1: SERVICE_LABELS also carries the
// internal-only "dumpster_pickup" display label, which must be excluded
// here — this constant is what handleCreate()/handleUpdate() actually
// validate a submitted serviceType against, so excluding it is what makes
// "the public (and even the admin-facing) API must never accept
// dumpster_pickup" a real guarantee rather than a UI convention. Only
// ensurePickupBooking()'s own internal insert (never reachable from a
// request body) ever writes that value.
const SERVICE_TYPES = Object.keys(SERVICE_LABELS).filter(function (t) {
  return t !== "dumpster_pickup";
});
// Derived from the shared api/_lib/time-windows.js module — same source
// used to sort the Schedule chronologically — rather than a separate copy.
const VALID_TIME_WINDOWS = Object.keys(TIME_WINDOW_DEFS);

const MAX = { address: 200, city: 80, zip: 10, long: 2000, short: 200 };
const MAX_PRICE = 999999;
// Site Improvement Agent, Phase 3 — "How'd it go?" is meant to be a quick
// factual note (see sql/2026-10-12_phase3-agent-howd-it-go.sql's header
// and the UI prompt's own placeholder text), so this is deliberately
// shorter than internal_notes'/complimentary_note's MAX.long (2000) —
// plenty for 2-3 sentences, not an invitation to write a full report.
const OPERATIONAL_NOTE_MAX = 1000;
// Phase 3C Stage 5D — the Postgres error code handleCreate() checks for
// against bookings_source_intake_id_uniq (see that migration + the
// intakeSessionId handling above) to detect a Confirm Booking retry/race
// instead of erroring or duplicating.
const POSTGRES_UNIQUE_VIOLATION = "23505";
// Batch 2C — the business's own "5 days included" rental policy (confirmed
// against dumpster-rental.html's copy: "$349 flat rate includes...
// up to 5 days"/"extra days are $15 each"): the default pickup date is
// exactly 5 calendar days after delivery — e.g. a Sep 25 delivery defaults
// to a Sep 30 pickup. Only ever applied when an admin hasn't manually
// overridden the pickup date (dumpster_rentals.pickup_date_is_manual).
// Audit fix — this used to be its own separate hardcoded `5`, independent
// of api/_lib/rental-pricing.js's own INCLUDED_DAYS (the pricing engine's
// "single source of truth" for the same policy number, per that file's own
// comment); nothing enforced the two ever agreeing. Now derived from that
// same constant so there is exactly one "5" for this policy, not two that
// happen to match today. tests/phase4-stage1-dumpster-pickup-auto-job.test.js's
// "rental-pricing.js constants are byte-for-byte unchanged" assertion is
// about rental-pricing.js's own file, not this reference to it, so it is
// unaffected by this change.
const DEFAULT_RENTAL_DAYS = rentalPricing.INCLUDED_DAYS;
// What a bare `<input type="time">.value` submits (24-hour "HH:MM", no
// seconds) — the only shape this endpoint ever accepts from a client for
// exact_time; Postgres accepts it directly, no ":00" suffix needed.
const EXACT_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Same sanitize helper as api/book.js's own: strip control characters and
// any "<...>"-shaped text, trim, bound length.
function sanitizeText(value, maxLen) {
  if (typeof value !== "string") return "";
  var stripped = "";
  for (var i = 0; i < value.length; i++) {
    var code = value.charCodeAt(i);
    var isControl = code <= 31 && code !== 9 && code !== 10 && code !== 13;
    if (!isControl) stripped += value[i];
  }
  return stripped.replace(/<[^>]*>/g, "").trim().slice(0, maxLen);
}

// Batch 3 addendum — complimentary/free job tracking. Shared by
// handleCreate() (Past Job, isPast only) and handleUpdate() (Edit Job, an
// already-completed job only) — see each call site's own comment for why
// it's gated that way. Returns { ok: true, isComplimentary, complimentaryValue,
// complimentaryReason, complimentaryNote } or { ok: false, error }, never
// throws. When isComplimentary is false (the default — body.isComplimentary
// is anything other than the literal boolean true), every complimentary_*
// field resolves to null: un-marking a job (or never marking it in the
// first place) always clears stale complimentary metadata rather than
// leaving a previous reason/value/note stranded on a now-normal job.
function parseComplimentary(body) {
  const isComplimentary = body.isComplimentary === true;
  if (!isComplimentary) {
    return { ok: true, isComplimentary: false, complimentaryValue: null, complimentaryReason: null, complimentaryNote: null };
  }

  const reason = typeof body.complimentaryReason === "string" ? body.complimentaryReason.trim() : "";
  if (!ALL_COMPLIMENTARY_REASON_KEYS.includes(reason)) {
    return { ok: false, error: "Please choose a valid reason for the complimentary job." };
  }

  const note = sanitizeText(body.complimentaryNote, MAX.long) || null;
  // "other" is the one reason that tells a future reader nothing on its
  // own — every other reason is already self-describing. Same requirement
  // shape as job_payments' "other" payment method requiring a description.
  if (reason === "other" && !note) {
    return { ok: false, error: "Please enter a note explaining this complimentary job." };
  }

  let complimentaryValue = null;
  if (body.complimentaryValue !== undefined && body.complimentaryValue !== null && body.complimentaryValue !== "") {
    const n = Number(body.complimentaryValue);
    if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) {
      return { ok: false, error: "Please enter a valid complimentary service value." };
    }
    complimentaryValue = Math.round(n * 100) / 100;
  }

  return { ok: true, isComplimentary: true, complimentaryValue: complimentaryValue, complimentaryReason: reason, complimentaryNote: note };
}

// True only for a real calendar date in YYYY-MM-DD form — same small,
// deliberate local copy as api/admin/bookings.js's own isValidIsoDate()
// (rejects both a malformed string and a syntactically-shaped but
// impossible date like "2026-02-30", by round-tripping through Date rather
// than trusting new Date(...) to reject an out-of-range day on its own —
// it silently rolls over instead).
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function isValidIsoDate(s) {
  if (typeof s !== "string" || !ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

// Same small, deliberate local copy as api/admin/bookings.js's own
// addDaysIso() (UTC-noon-based so a day boundary can never shift under a
// DST transition).
function addDaysIso(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + days);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return yy + "-" + mm + "-" + dd;
}

// Best-effort rollback, mirroring api/book.js's own safeDelete() — used
// when a bookings row was just created but its required dumpster_rentals
// row then fails to insert, so a job is never left half-created.
async function safeDelete(supabase, table, id) {
  try {
    await supabase.from(table).delete().eq("id", id);
  } catch (err) {
    console.error("Rollback failed for " + table + " id " + id + ":", err);
  }
}

// =======================================================================
// Phase 4 Stage 1 — Dumpster Pickup Auto-Job.
//
// The pickup is a second `bookings` row (service_type: "dumpster_pickup")
// that exists purely so the pickup visit can appear on Schedule, carry its
// own appointment date, and be marked complete operationally. It is NEVER
// a second sale: estimated_price/estimated_price_max/final_price/
// tip_amount are always null (enforced here, not just by UI convention),
// it starts directly at status "booked" (never "new", so it can never
// surface as a lead), and it carries no source_lead_id/source_estimate_id/
// source_intake_id of its own — only source_rental_booking_id, pointing
// back at the rental it belongs to. See
// sql/2026-10-18_phase4-stage1-dumpster-pickup-auto-job.sql for the two
// columns (bookings.source_rental_booking_id, dumpster_rentals.
// pickup_booking_id) this relies on, including the partial UNIQUE index
// that is the actual "retries can't create duplicate pickups" guarantee.
// =======================================================================
const PICKUP_BOOKING_SELECT_COLS =
  "id, service_type, appointment_date, status, archived_at, customer_id, service_address, service_city, service_state, service_zip, source_rental_booking_id";

// Idempotent "find or create" for a rental's pickup booking. Safe to call
// on a freshly-inserted rental, a replayed/retried create, or an existing
// rental whose dumpster_rentals row predates this feature — every path
// converges on exactly one pickup booking, never a duplicate:
//   1. dumpsterRow.pickup_booking_id already set -> trust it, return that
//      booking, no write at all.
//   2. Else, look for an existing pickup by source_rental_booking_id (the
//      case where a prior attempt created the pickup but crashed/raced
//      before the link below ever got backfilled) and reuse it instead of
//      inserting a second one.
//   3. Else, insert a new pickup booking. If that insert loses a race with
//      another concurrent call (unique_violation on
//      bookings_source_rental_booking_id_uniq), re-fetch by
//      source_rental_booking_id instead of erroring or duplicating — the
//      same "insert; on unique_violation, fetch the row that already
//      exists" idempotency this file already uses for source_intake_id/
//      source_estimate_id/source_lead_id above.
//   4. Backfill dumpster_rentals.pickup_booking_id with whichever booking
//      step 2 or 3 landed on — re-reading the row fresh immediately before
//      writing, so a concurrent caller that already backfilled it is
//      respected rather than clobbered.
//
// Never throws for an ordinary failure — returns { ok: false, error } so a
// pickup-job problem is reported back without ever rolling back or failing
// the rental booking itself (the rental is the real sale; the pickup is a
// best-effort operational convenience, same posture as job-closeout.js's
// non-fatal payment/tip failures after a successful status change).
async function ensurePickupBooking(supabase, rentalBooking, dumpsterRow) {
  try {
    if (dumpsterRow.pickup_booking_id) {
      const existingRes = await supabase
        .from("bookings")
        .select(PICKUP_BOOKING_SELECT_COLS)
        .eq("id", dumpsterRow.pickup_booking_id)
        .maybeSingle();
      if (existingRes.error) throw existingRes.error;
      if (existingRes.data) return { ok: true, pickupBooking: existingRes.data };
      // The link pointed at a row that no longer exists — should never
      // happen (bookings are archived, never hard-deleted) but stays
      // defensive and falls through to re-create/re-link rather than
      // returning a dangling reference.
    }

    const byLineageRes = await supabase
      .from("bookings")
      .select(PICKUP_BOOKING_SELECT_COLS)
      .eq("source_rental_booking_id", rentalBooking.id)
      .maybeSingle();
    if (byLineageRes.error) throw byLineageRes.error;

    let pickupBooking = byLineageRes.data || null;

    if (!pickupBooking) {
      const insertRes = await supabase
        .from("bookings")
        .insert({
          customer_id: rentalBooking.customer_id,
          service_type: "dumpster_pickup",
          appointment_date: dumpsterRow.pickup_date,
          // Audit fix — preserve the rental's own delivery time/window on
          // the generated pickup at creation time, instead of always
          // null/null, so the pickup's Schedule card shows a real time
          // rather than "—" by default. This is a one-time copy made only
          // here, at creation: once the pickup row exists, nothing in this
          // file ever rewrites its time_window/exact_time again (unlike
          // pickup_date, which syncPickupBookingDate() does keep mirroring
          // while non-manual) — so a later, intentional time change made
          // directly on the pickup job itself is never clobbered.
          time_window: rentalBooking.time_window || null,
          exact_time: rentalBooking.exact_time || null,
          status: "booked",
          description: "Dumpster pickup for the rental delivered " + rentalBooking.appointment_date + ".",
          estimated_price: null,
          estimated_price_max: null,
          final_price: null,
          tip_amount: null,
          internal_notes: null,
          service_address: rentalBooking.service_address,
          service_city: rentalBooking.service_city,
          service_state: rentalBooking.service_state,
          service_zip: rentalBooking.service_zip,
          source_rental_booking_id: rentalBooking.id,
        })
        .select(PICKUP_BOOKING_SELECT_COLS)
        .single();

      if (insertRes.error) {
        if (insertRes.error.code === POSTGRES_UNIQUE_VIOLATION) {
          const racedRes = await supabase
            .from("bookings")
            .select(PICKUP_BOOKING_SELECT_COLS)
            .eq("source_rental_booking_id", rentalBooking.id)
            .maybeSingle();
          if (racedRes.error || !racedRes.data) throw insertRes.error;
          pickupBooking = racedRes.data;
        } else {
          throw insertRes.error;
        }
      } else if (!insertRes.data) {
        throw new Error("Pickup booking insert returned no row.");
      } else {
        pickupBooking = insertRes.data;
      }
    }

    const freshDumpsterRes = await supabase
      .from("dumpster_rentals")
      .select("pickup_booking_id")
      .eq("booking_id", rentalBooking.id)
      .maybeSingle();
    if (freshDumpsterRes.error) throw freshDumpsterRes.error;
    if (!freshDumpsterRes.data || !freshDumpsterRes.data.pickup_booking_id) {
      const linkRes = await supabase.from("dumpster_rentals").update({ pickup_booking_id: pickupBooking.id }).eq("booking_id", rentalBooking.id);
      if (linkRes.error) throw linkRes.error;
    }

    return { ok: true, pickupBooking: pickupBooking };
  } catch (err) {
    console.error("ensurePickupBooking failed for rental " + rentalBooking.id + ":", err && err.stack ? err.stack : err);
    return { ok: false, error: err };
  }
}

// Mirrors a rental's pickup_date onto its pickup booking's appointment_date
// whenever the rental's delivery date (or pickup date) changes and the
// pickup is still auto-managed. Never touches an already-"completed"
// pickup (completed pickups are never retroactively altered). Self-heals
// a missing dumpster_rentals.pickup_booking_id link the same way
// ensurePickupBooking() does, via the source_rental_booking_id fallback —
// so this also works for a rental whose pickup predates a successful link
// backfill. Best-effort/non-fatal: reported back, never allowed to fail
// the rental's own already-successful update.
// Phase 4 Stage 1 hardening — the one shared "does this rental have a
// linked pickup" lookup, used both by handleUpdate()'s service-type-
// orphan guard and by the three propagation helpers below (each of which
// used to duplicate this exact two-step lookup inline). Checks
// dumpster_rentals.pickup_booking_id first; falls back to the reverse
// source_rental_booking_id lineage lookup for a rental whose link was
// never backfilled (same self-heal story as ensurePickupBooking() above).
// Returns the pickup's id, or null if this rental has no pickup at all.
async function findLinkedPickupId(supabase, rentalBookingId) {
  const dumpsterRes = await supabase.from("dumpster_rentals").select("pickup_booking_id").eq("booking_id", rentalBookingId).maybeSingle();
  if (dumpsterRes.error) throw dumpsterRes.error;
  let pickupBookingId = dumpsterRes.data ? dumpsterRes.data.pickup_booking_id : null;
  if (!pickupBookingId) {
    const byLineageRes = await supabase.from("bookings").select("id").eq("source_rental_booking_id", rentalBookingId).maybeSingle();
    if (byLineageRes.error) throw byLineageRes.error;
    pickupBookingId = byLineageRes.data ? byLineageRes.data.id : null;
  }
  return pickupBookingId || null;
}

async function syncPickupBookingDate(supabase, rentalBookingId, newPickupDate) {
  try {
    const pickupBookingId = await findLinkedPickupId(supabase, rentalBookingId);
    if (!pickupBookingId) return { ok: true, skipped: "no_pickup" };

    const pickupRes = await supabase.from("bookings").select("id, status, appointment_date").eq("id", pickupBookingId).maybeSingle();
    if (pickupRes.error) throw pickupRes.error;
    if (!pickupRes.data) return { ok: true, skipped: "pickup_not_found" };
    if (pickupRes.data.status === "completed") return { ok: true, skipped: "pickup_already_completed" };
    if (pickupRes.data.appointment_date === newPickupDate) return { ok: true, skipped: "unchanged" };

    const updateRes = await supabase.from("bookings").update({ appointment_date: newPickupDate, updated_at: new Date().toISOString() }).eq("id", pickupBookingId);
    if (updateRes.error) throw updateRes.error;
    return { ok: true, pickupBookingId: pickupBookingId };
  } catch (err) {
    console.error("syncPickupBookingDate failed for rental " + rentalBookingId + ":", err && err.stack ? err.stack : err);
    return { ok: false, error: err };
  }
}

// Propagates a rental's cancellation to its still-open pickup — reuses the
// existing "lost" status (no new status added) and only ever moves the
// pickup there when it isn't already "completed" or "lost". Best-effort/
// non-fatal, same posture as syncPickupBookingDate() above.
async function propagatePickupCancellation(supabase, rentalBookingId, note) {
  try {
    const pickupBookingId = await findLinkedPickupId(supabase, rentalBookingId);
    if (!pickupBookingId) return { ok: true, skipped: "no_pickup" };

    const pickupRes = await supabase.from("bookings").select("id, status").eq("id", pickupBookingId).maybeSingle();
    if (pickupRes.error) throw pickupRes.error;
    if (!pickupRes.data) return { ok: true, skipped: "pickup_not_found" };
    if (pickupRes.data.status === "completed" || pickupRes.data.status === "lost") {
      return { ok: true, skipped: "pickup_already_" + pickupRes.data.status };
    }

    const updateRes = await supabase
      .from("bookings")
      .update({ status: "lost", operational_note: note, updated_at: new Date().toISOString() })
      .eq("id", pickupBookingId);
    if (updateRes.error) throw updateRes.error;
    return { ok: true, pickupBookingId: pickupBookingId };
  } catch (err) {
    console.error("propagatePickupCancellation failed for rental " + rentalBookingId + ":", err && err.stack ? err.stack : err);
    return { ok: false, error: err };
  }
}

// Propagates an archive/restore action on a rental to its pickup booking.
// Archiving is a visibility flag only and never alters job data (see
// handleArchiveAction()'s own header), so — unlike status cancellation —
// this is safe regardless of the pickup's own status, including an
// already-completed one. Best-effort/non-fatal, same posture as the two
// functions above.
async function propagatePickupArchive(supabase, rentalBookingId, archiveFields) {
  try {
    const pickupBookingId = await findLinkedPickupId(supabase, rentalBookingId);
    if (!pickupBookingId) return { ok: true, skipped: "no_pickup" };

    const updateRes = await supabase.from("bookings").update(archiveFields).eq("id", pickupBookingId);
    if (updateRes.error) throw updateRes.error;
    return { ok: true, pickupBookingId: pickupBookingId };
  } catch (err) {
    console.error("propagatePickupArchive failed for rental " + rentalBookingId + ":", err && err.stack ? err.stack : err);
    return { ok: false, error: err };
  }
}

// Current date in America/Denver as YYYY-MM-DD — same small, deliberate
// local copy as api/admin/bookings.js's own denverTodayIso() (see that
// file's comment for why this isn't a shared import).
function denverTodayIso() {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = {};
  fmt.formatToParts(new Date()).forEach(function (p) {
    parts[p.type] = p.value;
  });
  return parts.year + "-" + parts.month + "-" + parts.day;
}
