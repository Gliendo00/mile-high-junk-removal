// Job Receipt (2026-12-18) — POST /api/admin/booking?resource=job-receipt
// body { bookingId, requestId? }.
//
// Emails the client a plain paid receipt for ONE job, built straight from
// the payments already recorded on that job (job_payments). For the common
// cash / Zelle job that was closed out without an invoice: no invoice is
// created, no payment row is written, moved or voided, and nothing here
// touches Revenue. It is a READ of the ledger plus one Resend email.
//
// What the email shows: business header, service + service date + service
// address, each non-voided payment (date, customer-facing method, amount;
// refunds as negatives), Total Paid, and the tip if one was recorded.
// Never shows payment notes or "recorded by" (internal detail), same rule
// as the public /invoice/ page.
//
// Refuses when: the job has no client email, the job is a dumpster pickup
// leg (never billed), or the ledger nets to $0 or less (nothing to receipt).

const crypto = require("crypto");
const { getServiceClient } = require("./supabase-admin");
const { serviceLabel } = require("./booking-format");
const { netCollectedFromLedgerRows, customerPaymentMethodLabel } = require("./job-payments-ledger");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const RESEND_REQUEST_TIMEOUT_MS = 10000; // same as the invoice send's, under Vercel's function timeout
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

function formatDate(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate || "");
  if (!m) return isoDate || "";
  const monthName = MONTHS[Number(m[2]) - 1];
  if (!monthName) return isoDate;
  return monthName + " " + Number(m[3]) + ", " + m[1];
}

function money(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return "$" + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function sortPayments(rows) {
  return rows.slice().sort(function (a, b) {
    const d = String(a.payment_date || "").localeCompare(String(b.payment_date || ""));
    if (d !== 0) return d;
    return String(a.created_at || "").localeCompare(String(b.created_at || ""));
  });
}

// Pure presentation: same inputs, same HTML. Table layout + inline styles
// only (email clients), matching the existing invoice email's look.
function buildJobReceiptEmailHtml(input) {
  const booking = input.booking || {};
  const payments = input.payments || [];
  const totalPaid = Number(input.totalPaid) || 0;
  const tip = Number(input.tipAmount) > 0 ? Number(input.tipAmount) : 0;
  const firstName = input.firstName ? String(input.firstName).trim() : "";

  const FONT = "Arial, Helvetica, sans-serif";
  const PINE = "#153320";
  const GREEN = "#2f6f13";
  const MUTED = "#5b6b5f";
  const DIVIDER = "#e1ebe3";
  const logoUrl = "https://www.milehighjunkremoval.net/images/mile-high-junk-removal-logo-invoice@2x.png";

  const addressParts = [booking.service_address, [booking.service_city, booking.service_state].filter(Boolean).join(", "), booking.service_zip].filter(Boolean);
  const address = addressParts.join(" ").replace(/\s+/g, " ").trim();

  function detailRow(label, value) {
    if (!value) return "";
    return (
      "<tr>" +
      '<td style="padding:4px 0;font-size:13px;color:' + MUTED + ';vertical-align:top;width:40%;">' + escapeHtml(label) + "</td>" +
      '<td style="padding:4px 0;font-size:13px;color:' + PINE + ';vertical-align:top;" align="right">' + escapeHtml(value) + "</td>" +
      "</tr>"
    );
  }

  let paymentRows = "";
  payments.forEach(function (p) {
    const isRefund = p.payment_type === "refund";
    paymentRows +=
      "<tr>" +
      '<td style="padding:8px 0;font-size:13.5px;color:' + PINE + ";border-bottom:1px solid " + DIVIDER + ';">' +
      escapeHtml(formatDate(p.payment_date)) +
      '<br><span style="font-size:12px;color:' + MUTED + ';">' + escapeHtml(isRefund ? "Refund" : customerPaymentMethodLabel(p.payment_method)) + "</span>" +
      "</td>" +
      '<td style="padding:8px 0;font-size:14px;font-weight:bold;color:' + PINE + ";border-bottom:1px solid " + DIVIDER + ';" align="right">' +
      (isRefund ? "&minus; " : "") + escapeHtml(money(p.amount)) +
      "</td>" +
      "</tr>";
  });

  const tipRow = tip
    ? "<tr>" +
      '<td style="padding:8px 0;font-size:13.5px;color:' + PINE + ';">Tip <span style="font-size:12px;color:' + MUTED + ';">(thank you!)</span></td>' +
      '<td style="padding:8px 0;font-size:14px;font-weight:bold;color:' + PINE + ';" align="right">' + escapeHtml(money(tip)) + "</td>" +
      "</tr>"
    : "";

  const grandTotal = totalPaid + tip;

  return (
    '<div style="margin:0;padding:0;background-color:#eef6f1;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eef6f1;padding:24px 12px;">' +
    '<tr><td align="center">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background-color:#ffffff;border-radius:12px;overflow:hidden;font-family:' + FONT + ';">' +

    '<tr><td style="padding:30px 28px 16px;" align="center">' +
    '<img src="' + logoUrl + '" width="112" height="112" alt="Mile High Junk Removal" style="display:block;margin:0 auto 16px;border:0;border-radius:50%;-ms-interpolation-mode:bicubic;">' +
    '<div style="font-size:20px;font-weight:bold;color:' + PINE + ';">Mile High Junk Removal</div>' +
    '<p style="margin:6px 0 0;font-size:14px;color:' + MUTED + ';">Payment Receipt</p>' +
    "</td></tr>" +

    '<tr><td style="padding:0 28px 18px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:' + GREEN + ';border-radius:10px;">' +
    '<tr><td style="padding:16px 18px;" align="center">' +
    '<div style="font-size:26px;font-weight:bold;letter-spacing:0.12em;color:#ffffff;">PAID</div>' +
    '<div style="font-size:14px;font-weight:bold;color:#ffffff;margin-top:4px;">Total Paid: ' + escapeHtml(money(grandTotal)) + "</div>" +
    '<div style="font-size:12.5px;color:#ffffff;opacity:0.9;margin-top:4px;">' + (firstName ? "Thank you, " + escapeHtml(firstName) + "!" : "Thank you for your business!") + "</div>" +
    "</td></tr></table>" +
    "</td></tr>" +

    '<tr><td style="padding:0 28px 14px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
    detailRow("Service", serviceLabel(booking.service_type)) +
    detailRow("Service date", formatDate(booking.appointment_date)) +
    detailRow("Service address", address) +
    "</table>" +
    "</td></tr>" +

    '<tr><td style="padding:0 28px 18px;">' +
    '<p style="margin:0 0 4px;font-size:12px;font-weight:bold;letter-spacing:0.05em;text-transform:uppercase;color:' + MUTED + ';">Payments</p>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' +
    paymentRows +
    tipRow +
    "<tr>" +
    '<td style="padding:10px 0 0;font-size:15px;font-weight:bold;color:' + PINE + ';">Total Paid</td>' +
    '<td style="padding:10px 0 0;font-size:15px;font-weight:bold;color:' + PINE + ';" align="right">' + escapeHtml(money(grandTotal)) + "</td>" +
    "</tr>" +
    "<tr>" +
    '<td style="padding:4px 0 0;font-size:13px;color:' + MUTED + ';">Balance Due</td>' +
    '<td style="padding:4px 0 0;font-size:13px;color:' + MUTED + ';" align="right">$0.00</td>' +
    "</tr>" +
    "</table>" +
    "</td></tr>" +

    '<tr><td style="padding:18px 28px 24px;border-top:1px solid ' + DIVIDER + ';" align="center">' +
    '<p style="margin:0;font-size:12.5px;color:' + MUTED + ';">Questions about this receipt? Call or text 303-990-1812.</p>' +
    '<p style="margin:6px 0 0;font-size:12.5px;color:' + MUTED + ';">303-990-1812 &middot; milehighjunkremoval.net</p>' +
    '<p style="margin:6px 0 0;font-size:12.5px;font-style:italic;color:' + GREEN + ';">Let Us Haul Your Stress Away!</p>' +
    "</td></tr>" +

    "</table>" +
    "</td></tr>" +
    "</table>" +
    "</div>"
  );
}

async function handleSendJobReceipt(req, res, session) {
  const supabase = getServiceClient();
  if (!supabase) {
    console.error("Job receipt send failed: SUPABASE_URL/SUPABASE_SECRET_KEY not configured");
    res.status(500).json({ error: "Admin data is not available right now." });
    return;
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error("Job receipt send failed: RESEND_API_KEY not configured");
    res.status(500).json({ error: "Email sending is not configured." });
    return;
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const bookingId = typeof body.bookingId === "string" ? body.bookingId.trim() : "";
  if (!bookingId || !UUID_RE.test(bookingId)) {
    res.status(404).json({ error: "Job not found." });
    return;
  }
  const requestId = typeof body.requestId === "string" && REQUEST_ID_RE.test(body.requestId) ? body.requestId : crypto.randomUUID();

  try {
    const bookingRes = await supabase
      .from("bookings")
      .select("id, customer_id, service_type, appointment_date, service_address, service_city, service_state, service_zip, tip_amount")
      .eq("id", bookingId)
      .maybeSingle();
    if (bookingRes.error) throw bookingRes.error;
    const booking = bookingRes.data;
    if (!booking) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    if (booking.service_type === "dumpster_pickup") {
      res.status(400).json({ error: "A pickup job has no charge, so there is nothing to receipt." });
      return;
    }
    if (!booking.customer_id) {
      res.status(400).json({ error: "This job has no client on file." });
      return;
    }

    const [customerRes, paymentsRes] = await Promise.all([
      supabase.from("customers").select("id, first_name, email").eq("id", booking.customer_id).maybeSingle(),
      supabase
        .from("job_payments")
        .select("id, amount, payment_method, payment_type, payment_date, voided_at, created_at")
        .eq("booking_id", bookingId),
    ]);
    if (customerRes.error) throw customerRes.error;
    if (paymentsRes.error) throw paymentsRes.error;

    const recipientEmail = customerRes.data && customerRes.data.email ? String(customerRes.data.email).trim() : "";
    if (!recipientEmail) {
      res.status(400).json({ error: "This client has no email on file. Add one on the client record first." });
      return;
    }

    const payments = sortPayments((paymentsRes.data || []).filter(function (p) { return !p.voided_at; }));
    const totalPaid = netCollectedFromLedgerRows(payments);
    if (!(totalPaid > 0)) {
      res.status(400).json({ error: "No payments are recorded on this job yet. Record the payment first." });
      return;
    }

    const html = buildJobReceiptEmailHtml({
      booking: booking,
      payments: payments,
      totalPaid: totalPaid,
      tipAmount: booking.tip_amount,
      firstName: customerRes.data.first_name,
    });
    const dateText = formatDate(booking.appointment_date);

    let httpResponse;
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), RESEND_REQUEST_TIMEOUT_MS);
    try {
      httpResponse = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + apiKey,
          "Content-Type": "application/json",
          "Idempotency-Key": "job-receipt:" + bookingId + ":" + requestId,
        },
        body: JSON.stringify({
          from: process.env.RESEND_FROM_EMAIL || "Mile High Junk Removal <billing@milehighjunkremoval.net>",
          to: [recipientEmail],
          subject: "Payment Receipt from Mile High Junk Removal" + (dateText ? " (" + dateText + ")" : ""),
          html: html,
        }),
        signal: controller.signal,
      });
    } catch (fetchErr) {
      console.error("Job receipt send: network/timeout for booking " + bookingId + ":", fetchErr && fetchErr.stack ? fetchErr.stack : fetchErr);
      res.status(502).json({ error: "Could not reach the email service. It may or may not have sent; wait a minute and check before sending again." });
      return;
    } finally {
      clearTimeout(timeoutHandle);
    }

    if (!httpResponse.ok) {
      const errText = await httpResponse.text().catch(function () { return ""; });
      console.error("Job receipt send: Resend rejected (" + httpResponse.status + ") for booking " + bookingId + ":", errText);
      res.status(502).json({ error: "The email service rejected this receipt. Check the client's email address." });
      return;
    }

    console.log("Job receipt sent for booking " + bookingId + " by " + ((session && session.email) || "unknown"));
    res.status(200).json({ ok: true, sentTo: recipientEmail, totalPaid: totalPaid });
  } catch (err) {
    console.error("Job receipt send failed:", err && err.stack ? err.stack : err);
    res.status(500).json({ error: "Could not send this receipt." });
  }
}

module.exports = { handleSendJobReceipt, buildJobReceiptEmailHtml };
