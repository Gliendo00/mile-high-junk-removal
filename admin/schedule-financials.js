// Compact Revenue/Booked/Expenses/Net counters for the Schedule's currently
// visible Day/Week/Month range — Phase 3C Stage 4. Revenue/Booked are
// computed client-side from the exact same `jobs` array each view already
// fetched to render its cards (no second booking query); Expenses reuses
// the existing GET ?view=expenses&startDate=&endDate= endpoint for the same
// range (admin/quick-expense.js's own endpoint, just called with a wider
// range than its single-day bar uses). Never shown on Year — that view
// deliberately carries no revenue/expense data at all (see
// api/admin/bookings.js's handleYear()) and this file respects the same
// boundary; see admin/calendar-views.js's hideFinancials().
//
// Amount rules (locked with the owner — see docs/phase-3/ for the full
// stage 4 proposal):
//   Job Revenue = SUM(finalPrice, falling back to estimatedPrice only if
//              finalPrice is null/undefined/'') over 'completed' jobs only.
//              A real finalPrice of 0 stays 0 (see completedRevenueAmount()).
//   Booked   = SUM(estimatedPrice) over 'booked' + 'rental_out' jobs —
//              never estimatedPriceMax, matching what the schedule cards
//              already display as the primary quoted figure.
//   Expenses = the expenses endpoint's own totalAmount for the same range
//              (already excludes voided rows by default).
//   Revenue (the counter/card) = Job Revenue + Other Revenue — see Stage 6
//              addendum below. Net = Revenue - Expenses. Booked is never
//              part of either.
// A booking's status is exclusive at any moment, so its amount can only
// ever land in exactly one of Revenue/Booked — booked -> rental_out keeps
// it in Booked, rental_out -> completed moves it into Revenue — never both,
// never neither, with no separate bookkeeping to keep in sync; this file
// simply recomputes both totals fresh from the current status every time
// a view loads.
//
// Stage 4 drill-down addendum: Revenue/Booked/Expenses are real <button>
// elements (admin/index.html) that open a compact read-only breakdown sheet
// — reusing admin/status-ui.js's/admin/quick-expense.js's exact
// .admin-sheet-overlay/.admin-sheet chrome, not a new modal pattern. The
// breakdown NEVER re-fetches or re-filters anything: it lists the exact
// same `jobs`/expense rows already held from the last show() call, run
// through the SAME amount functions (completedRevenueAmount()/
// bookedJobAmount()) the counters themselves use, so a row's sum can never
// drift from the counter it explains. Opening/closing the sheet touches
// only this file's own overlay element — it never calls fetch(), never
// changes the active range/date, and never touches admin/schedule.js's or
// admin/calendar-views.js's state, so closing it always returns to the
// exact same Schedule view. Net has no button/click handler at all, per
// explicit instruction to leave it non-interactive for now.
//
// Stage 6 (Batch 3) addendum — Other Revenue (Metal Recycling, Resale
// Sales): a third parallel fetch, GET ?view=other-revenue&startDate=&
// endDate=, same shape/endpoint-reuse reasoning as the Expenses fetch
// above. The Revenue CARD/counter deliberately keeps its existing compact
// label ("Revenue") — it already means "every revenue source for this
// range," so no dashboard label changed and no new top-level card was
// added, per the owner's explicit "don't clutter the UI" instruction.
// Disambiguation happens one tap in: opening the Revenue breakdown sheet
// now shows three clearly separated, individually-labeled groups (Job
// Revenue / Metal Recycling / Resale Sales), each only rendered when it has
// at least one row, under a sheet title of "Total Revenue" — so there is
// never any ambiguity about what the number is made of, without adding a
// fifth card. Job Revenue itself (completedRevenueAmount()) is completely
// untouched by this addendum — Other Revenue only ever ADDS to the
// Revenue/Net figures, never blended into or mistaken for a job's own
// amount. Revenue/Booked still render synchronously from `jobs` the instant
// show() is called (Other Revenue defaults to a $0 contribution until its
// own fetch resolves, then the Revenue/Net counters quietly refine upward
// if the range has any — same progressive-fill pattern Expenses/Net already
// use, never a blocking wait).
//
// Every dynamic value is written with textContent, matching every other
// admin script's no-innerHTML discipline.
window.AdminScheduleFinancials = (function () {
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function formatMoney(n) {
    var v = Number(n) || 0;
    var sign = v < 0 ? '-' : '';
    return sign + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatDateShort(iso) {
    var d = new Date(iso + 'T00:00:00');
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }

  // Same date twice (a single day) -> just that one date; otherwise a
  // "Sep 13 – Sep 19" range, matching admin/schedule.js's own dash style.
  function dateRangeLabel(startDate, endDate) {
    if (!startDate) return '';
    if (startDate === endDate) return formatDateShort(startDate);
    return formatDateShort(startDate) + ' – ' + formatDateShort(endDate);
  }

  function jobDisplayName(job) {
    return (job.customer ? [job.customer.firstName, job.customer.lastName].filter(Boolean).join(' ') : '') || 'Unknown client';
  }

  // The exact Completed-Revenue rule, in ONE place — computeFromJobs() (the
  // counter) and buildRevenueRows() (the breakdown) both call this, so the
  // two can never disagree. Checks the RAW finalPrice for missing before
  // ever coercing it with Number() — see the regression tests in
  // tests/phase3c-schedule.test.js for the exact bug this guards against
  // (Number(null) === 0, and 0 is finite).
  //
  // Batch 3 addendum — complimentary/free job tracking: isComplimentary is
  // checked FIRST and short-circuits to 0, unconditionally, before
  // finalPrice/estimatedPrice are ever looked at. This is defense in depth
  // on top of the server-side guarantee (api/admin/booking.js's
  // parseComplimentary() forces final_price to 0 at write time, and the
  // database CHECK constraint bookings_complimentary_final_price_zero_check
  // backs that up) — Job Revenue for a complimentary job is $0 even if some
  // future bug ever let a nonzero finalPrice reach this function. The
  // job's complimentaryValue (what the service would have been worth) is
  // completely separate and is NEVER read here — see buildComplimentaryRows()
  // below for where it's used instead.
  // Dashboard Revenue audit fix — api/admin/bookings.js's fetchScheduleJobs()
  // now computes this server-side via the SAME effectiveRevenue()/
  // job_payments ledger logic the booking-detail/closeout page and
  // Invoices list already trust, instead of the admin-typed finalPrice
  // snapshot (see that function's own comment for why: a completed job
  // with partial payments, a post-completion charge, or a refund recorded
  // through job_payments but never hand-retyped into finalPrice used to
  // silently diverge between this dashboard and the job's own detail
  // page). job.revenueAmount is null for anything that isn't a completed,
  // non-pickup job; the isComplimentary/finalPrice fallback below only
  // ever fires against an older cached response that predates this field.
  function completedRevenueAmount(job) {
    if (job.isComplimentary) return 0;
    if (typeof job.revenueAmount === 'number') return job.revenueAmount;
    var hasFinal = job.finalPrice !== null && job.finalPrice !== undefined && job.finalPrice !== '';
    var amount = Number(hasFinal ? job.finalPrice : job.estimatedPrice);
    return Number.isFinite(amount) ? amount : 0;
  }

  // Same reasoning: the one place Booked's per-job amount is computed,
  // shared by the counter and the breakdown.
  function bookedJobAmount(job) {
    return Number(job.estimatedPrice) || 0;
  }

  // Phase 4 Stage 1: a rental's auto-generated pickup job is the same
  // business job as the rental, never a second one — its price fields are
  // always null server-side already (so its dollar contribution here is
  // already $0), but this excludes it outright anyway so it can never
  // appear as a stray row in the Revenue/Booked/Complimentary breakdown
  // sheets below, and so this stays correct even if that price-is-null
  // guarantee ever changed server-side.
  function isCountableJob(job) {
    return job.serviceType !== 'dumpster_pickup';
  }

  function computeFromJobs(jobs) {
    var revenue = 0;
    var booked = 0;
    (jobs || []).forEach(function (job) {
      if (!isCountableJob(job)) return;
      if (job.status === 'completed') {
        revenue += completedRevenueAmount(job);
      } else if (job.status === 'booked' || job.status === 'rental_out') {
        booked += bookedJobAmount(job);
      }
    });
    return { revenue: revenue, booked: booked };
  }

  function buildRevenueRows(jobs) {
    return (jobs || [])
      .filter(function (job) {
        // Batch 3 addendum: a complimentary job is excluded from the Job
        // Revenue list — it always contributes exactly $0 (see
        // completedRevenueAmount() above), so listing it here would just be
        // a stray "$0.00" row; it's shown instead, with its informational
        // value, in the separate Complimentary Service breakdown (see
        // buildComplimentaryRows()).
        return isCountableJob(job) && job.status === 'completed' && !job.isComplimentary;
      })
      .map(function (job) {
        return { id: job.id, name: jobDisplayName(job), service: job.serviceLabel || job.serviceType || '—', date: job.appointmentDate, amount: completedRevenueAmount(job) };
      });
  }

  // Batch 3 addendum — Complimentary Service rows: completed jobs marked
  // is_complimentary, with their purely-informational complimentaryValue.
  // This value is NEVER summed into Revenue/Booked/Expenses/Net anywhere —
  // it only ever feeds the separate complimentary-summary UI below, which
  // is structurally isolated from the Revenue breakdown sheet (its own
  // button, its own sheet, its own total line) specifically so it can
  // never be mistaken for part of Total Revenue.
  function buildComplimentaryRows(jobs) {
    return (jobs || [])
      .filter(function (job) {
        return isCountableJob(job) && job.status === 'completed' && job.isComplimentary;
      })
      .map(function (job) {
        return {
          id: job.id,
          name: jobDisplayName(job),
          service: job.serviceLabel || job.serviceType || '—',
          date: job.appointmentDate,
          value: Number(job.complimentaryValue) || 0,
          reasonLabel: job.complimentaryReasonLabel || job.complimentaryReason || '—',
          note: job.complimentaryNote || null,
        };
      });
  }

  function buildBookedRows(jobs) {
    return (jobs || [])
      .filter(function (job) {
        return isCountableJob(job) && (job.status === 'booked' || job.status === 'rental_out');
      })
      .map(function (job) {
        return {
          id: job.id,
          name: jobDisplayName(job),
          service: job.serviceLabel || job.serviceType || '—',
          date: job.appointmentDate,
          statusLabel: job.statusLabel || job.status,
          amount: bookedJobAmount(job),
        };
      });
  }

  // Stage 6 (Batch 3): one Other Revenue row per type, built from
  // `lastOtherRevenueRows` (the ledger rows the ?view=other-revenue fetch
  // already returned — never re-filtered server-side, just split by
  // `type` here so each group renders separately in the breakdown sheet).
  // `label` is the row's own typeLabel from the server (e.g. "Metal
  // Recycling"), matching the group header above it.
  function buildOtherRevenueRowsByType(rows, type) {
    return (rows || [])
      .filter(function (r) {
        return r.type === type;
      })
      .map(function (r) {
        return {
          id: r.id,
          label: r.typeLabel || r.type,
          date: r.revenueDate,
          amount: Number(r.amount) || 0,
          note: r.note || null,
          jobLabel: r.job ? r.job.label : null,
        };
      });
  }

  function otherRevenueRowToEl(row) {
    var metaParts = [formatDateShort(row.date)];
    if (row.jobLabel) metaParts.push(row.jobLabel);
    return renderRow(row.label, row.amount, metaParts.join(' · '), row.note);
  }

  // Invoice payments no completed job already counts (the server does that
  // split, see api/admin/bookings.js's handleInvoiceRevenue()).
  function buildInvoiceRevenueRows(rows) {
    return (rows || []).map(function (r) {
      return { id: r.id, name: r.customerName || 'Unknown client', invoiceNumber: r.invoiceNumber, date: r.paymentDate, amount: Number(r.amount) || 0 };
    });
  }

  function buildExpenseRows(expenseRows) {
    return (expenseRows || []).map(function (e) {
      return { id: e.id, category: e.categoryLabel || e.category, date: e.expenseDate, amount: Number(e.amount) || 0, note: e.note || null, vendor: e.vendor || null };
    });
  }

  var container = null;
  var revenueEl, bookedEl, expensesEl, netEl, netCardEl;
  var revenueCardEl, bookedCardEl, expensesCardEl;
  var complimentarySummaryEl, complimentarySummaryTextEl;
  var domReady = false;
  // Guards an in-flight expenses fetch from resolving after a newer
  // show()/hide() call already moved on to a different date range — same
  // request-sequence pattern every other admin script in this project uses.
  var requestSeq = 0;

  // Snapshot of the data behind whatever the counters currently show —
  // exactly what a click needs, never re-fetched. lastExpenseRows/
  // lastExpensesTotal stay null until the expenses request resolves;
  // clicking Expenses before then shows a calm "not loaded yet" state
  // (same posture as admin/quick-expense.js's own load-failure message).
  var lastStartDate = null;
  var lastEndDate = null;
  var lastJobs = [];
  var lastExpenseRows = null;
  var lastExpensesTotal = null;
  // Stage 6 (Batch 3): default to an empty/zero contribution rather than
  // null/"unknown" — unlike Expenses, Revenue has always rendered
  // synchronously the instant show() is called (from `jobs`, already in
  // hand); Other Revenue is additive on top of that, so it defaults to
  // contributing $0 until its own fetch resolves, then the Revenue/Net
  // counters quietly refine upward rather than ever blocking or showing an
  // em dash for Revenue itself.
  var lastOtherRevenueRows = [];
  var lastOtherRevenueTotal = 0;
  // Same $0-until-loaded rule as Other Revenue.
  var lastInvoiceRevenueRows = [];
  var lastInvoiceRevenueTotal = 0;

  function ensureDom() {
    if (domReady) return;
    domReady = true;
    container = document.getElementById('schedule-financials');
    if (!container) return;
    revenueEl = document.getElementById('financial-revenue-value');
    bookedEl = document.getElementById('financial-booked-value');
    expensesEl = document.getElementById('financial-expenses-value');
    netEl = document.getElementById('financial-net-value');
    netCardEl = document.getElementById('financial-net-card');

    revenueCardEl = document.getElementById('financial-revenue-card');
    bookedCardEl = document.getElementById('financial-booked-card');
    expensesCardEl = document.getElementById('financial-expenses-card');
    if (revenueCardEl) revenueCardEl.addEventListener('click', openRevenueBreakdown);
    if (bookedCardEl) bookedCardEl.addEventListener('click', openBookedBreakdown);
    if (expensesCardEl) expensesCardEl.addEventListener('click', openExpensesBreakdown);

    // Batch 3 addendum — Complimentary Service: a separate, non-card,
    // informational summary element (see admin/index.html) — structurally
    // outside the Revenue/Booked/Expenses/Net 4-card row on purpose, so it
    // can never visually or programmatically be mistaken for part of Total
    // Revenue. Optional: a page that hasn't added this markup simply never
    // shows it, same graceful-degradation posture as `container` itself.
    complimentarySummaryEl = document.getElementById('complimentary-summary');
    complimentarySummaryTextEl = document.getElementById('complimentary-summary-text');
    if (complimentarySummaryEl) complimentarySummaryEl.addEventListener('click', openComplimentaryBreakdown);
  }

  // ---------------------------------------------------------------------
  // Breakdown sheet — reuses the exact .admin-sheet-overlay/.admin-sheet
  // chrome admin/status-ui.js and admin/quick-expense.js already
  // established, rather than a new modal pattern. Read-only: no option is
  // selectable, there's just a Close button.
  // ---------------------------------------------------------------------
  var overlay = null;
  var sheet = null;

  function ensureSheetDom() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'admin-sheet-overlay';
    overlay.setAttribute('hidden', '');

    sheet = document.createElement('div');
    sheet.className = 'admin-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    overlay.appendChild(sheet);

    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeSheet();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && overlay && !overlay.hasAttribute('hidden')) closeSheet();
    });

    document.body.appendChild(overlay);
  }

  function closeSheet() {
    if (!overlay) return;
    overlay.setAttribute('hidden', '');
    while (sheet.firstChild) sheet.removeChild(sheet.firstChild);
  }

  function renderRow(mainName, amount, metaText, noteText) {
    var row = el('div', 'admin-financial-breakdown-row');
    var main = el('div', 'admin-financial-breakdown-row-main');
    main.appendChild(el('span', 'admin-financial-breakdown-row-name', mainName));
    main.appendChild(el('span', 'admin-financial-breakdown-row-amount', formatMoney(amount)));
    row.appendChild(main);
    row.appendChild(el('div', 'admin-financial-breakdown-row-meta', metaText));
    if (noteText) row.appendChild(el('div', 'admin-financial-breakdown-row-note', noteText));
    return row;
  }

  // Shared sheet chrome (title/range label/list/total row/close button) —
  // takes an already-built list element rather than rows+rowToEl, so both
  // the simple single-list counters (Booked/Expenses) and Revenue's
  // multi-group breakdown (Stage 6/Batch 3, see below) can share this one
  // shell without Revenue needing a rows/rowToEl shape it doesn't have.
  function renderSheetChrome(title, listEl, total, totalLabel) {
    ensureSheetDom();
    while (sheet.firstChild) sheet.removeChild(sheet.firstChild);

    sheet.appendChild(el('div', 'admin-sheet-title', title));
    var rangeLabel = dateRangeLabel(lastStartDate, lastEndDate);
    if (rangeLabel) sheet.appendChild(el('div', 'admin-financial-breakdown-range', rangeLabel));

    sheet.appendChild(listEl);

    var totalRow = el('div', 'admin-financial-breakdown-total');
    totalRow.appendChild(el('span', null, totalLabel));
    totalRow.appendChild(el('span', null, formatMoney(total)));
    sheet.appendChild(totalRow);

    var closeBtn = el('button', 'admin-sheet-cancel', 'Close');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', closeSheet);
    sheet.appendChild(closeBtn);

    overlay.removeAttribute('hidden');
  }

  // title/emptyText/totalLabel: static per-counter strings. rows/total:
  // this specific range's data. rowToEl(row): builds one row's markup.
  // Unchanged behavior from before Stage 6 — still exactly one flat list.
  function openBreakdownSheet(title, emptyText, rows, total, totalLabel, rowToEl) {
    var list = el('div', 'admin-financial-breakdown-list');
    if (!rows.length) {
      list.appendChild(el('div', 'admin-empty', emptyText));
    } else {
      rows.forEach(function (row) {
        list.appendChild(rowToEl(row));
      });
    }
    renderSheetChrome(title, list, total, totalLabel);
  }

  // Stage 6 (Batch 3): Revenue's breakdown is no longer a single flat list
  // — it's three clearly separated, individually-labeled groups (Job
  // Revenue / Metal Recycling / Resale Sales), so there is never any
  // ambiguity about what the Revenue counter is made of once Other Revenue
  // is in use. A group is only rendered at all when it has at least one
  // row — an empty group (the common case for Metal Recycling/Resale Sales
  // until the owner actually starts using them) shows nothing rather than
  // a redundant "no rows" line for every unused type. The sheet title is
  // "Total Revenue" (distinct from the compact "Revenue" card label, which
  // deliberately stays unchanged on the dashboard itself — see this file's
  // header). grandTotal is always the exact sum of every rendered row
  // (never a separate re-fetch), so it can never drift from what the
  // Revenue/Net counters show.
  function openRevenueBreakdown() {
    var groups = [
      {
        label: 'Job Revenue',
        rows: buildRevenueRows(lastJobs),
        rowToEl: function (row) {
          return renderRow(row.name, row.amount, row.service + ' · ' + formatDateShort(row.date));
        },
      },
      {
        label: 'Paid Invoices',
        rows: buildInvoiceRevenueRows(lastInvoiceRevenueRows),
        rowToEl: function (row) {
          return renderRow(row.name, row.amount, (row.invoiceNumber || 'Invoice') + ' · ' + formatDateShort(row.date));
        },
      },
      { label: 'Metal Recycling', rows: buildOtherRevenueRowsByType(lastOtherRevenueRows, 'metal_recycling'), rowToEl: otherRevenueRowToEl },
      { label: 'Resale Sales', rows: buildOtherRevenueRowsByType(lastOtherRevenueRows, 'resale_sale'), rowToEl: otherRevenueRowToEl },
    ];

    var list = el('div', 'admin-financial-breakdown-list');
    var grandTotal = 0;
    var anyRows = false;
    groups.forEach(function (group) {
      if (!group.rows.length) return;
      anyRows = true;
      list.appendChild(el('div', 'admin-financial-breakdown-group-label', group.label));
      group.rows.forEach(function (row) {
        list.appendChild(group.rowToEl(row));
        grandTotal += row.amount;
      });
    });
    if (!anyRows) list.appendChild(el('div', 'admin-empty', 'No revenue in this range.'));

    renderSheetChrome('Total Revenue', list, grandTotal, 'Total Revenue');
  }

  function openBookedBreakdown() {
    var rows = buildBookedRows(lastJobs);
    var total = rows.reduce(function (sum, r) {
      return sum + r.amount;
    }, 0);
    openBreakdownSheet('Booked', 'No booked or Rental Out jobs in this range.', rows, total, 'Total Booked', function (row) {
      return renderRow(row.name, row.amount, row.service + ' · ' + formatDateShort(row.date) + ' · ' + row.statusLabel);
    });
  }

  function openExpensesBreakdown() {
    // lastExpensesTotal (not a client-side re-sum of the rows) is always
    // what's shown as the total, so it can never drift from the Expenses
    // counter even in the (practically never-hit, for this business's real
    // volume) case where the API's own row limit trims the row list below
    // the true total — see api/admin/bookings.js's EXPENSE_LIST_DEFAULT_LIMIT.
    if (lastExpenseRows === null) {
      openBreakdownSheet('Expenses', 'Could not load expense details right now.', [], 0, 'Total Expenses', function () {
        return el('div');
      });
      return;
    }
    var rows = buildExpenseRows(lastExpenseRows);
    openBreakdownSheet('Expenses', 'No expenses in this range.', rows, lastExpensesTotal || 0, 'Total Expenses', function (row) {
      var metaParts = [formatDateShort(row.date)];
      if (row.vendor) metaParts.push(row.vendor);
      return renderRow(row.category, row.amount, metaParts.join(' · '), row.note);
    });
  }

  // Batch 3 addendum — Complimentary Service breakdown. Entirely separate
  // from openRevenueBreakdown(): its own sheet, its own total line labeled
  // explicitly as informational, never opened from the same button and
  // never sharing a total with Total Revenue. complimentaryValue is a raw
  // sum of exactly the rows shown — nothing is ever added to or compared
  // against Revenue/Net here.
  function openComplimentaryBreakdown() {
    var rows = buildComplimentaryRows(lastJobs);
    var total = rows.reduce(function (sum, r) {
      return sum + r.value;
    }, 0);
    openBreakdownSheet('Complimentary Service', 'No complimentary jobs in this range.', rows, total, 'Total Complimentary Value (informational — not included in Revenue)', function (row) {
      return renderRow(row.name, row.value, row.service + ' · ' + formatDateShort(row.date) + ' · ' + row.reasonLabel, row.note);
    });
  }

  // Updates (or hides) the informational Complimentary Service summary —
  // called from show()/hide() alongside the main counters, computed from
  // the exact same `jobs` array, synchronously, no fetch. Hidden entirely
  // when the range has no complimentary jobs, so it never shows a bare
  // "$0" that could be mistaken for a real counter.
  function updateComplimentarySummary(jobs) {
    if (!complimentarySummaryEl) return;
    var rows = buildComplimentaryRows(jobs);
    if (!rows.length) {
      complimentarySummaryEl.hidden = true;
      return;
    }
    var total = rows.reduce(function (sum, r) {
      return sum + r.value;
    }, 0);
    if (complimentarySummaryTextEl) {
      complimentarySummaryTextEl.textContent =
        rows.length + (rows.length === 1 ? ' complimentary job — ' : ' complimentary jobs — ') + formatMoney(total) + ' value given away (not included in Revenue)';
    }
    complimentarySummaryEl.hidden = false;
  }

  // expenses === null means "not yet known" (still loading, or the fetch
  // failed) — shown as an em dash rather than a misleading $0 that would
  // make Net silently read as if it exactly equaled Revenue.
  function render(revenue, booked, expenses) {
    revenueEl.textContent = formatMoney(revenue);
    bookedEl.textContent = formatMoney(booked);
    if (expenses === null) {
      expensesEl.textContent = '—';
      netEl.textContent = '—';
      netCardEl.classList.remove('is-negative');
      return;
    }
    expensesEl.textContent = formatMoney(expenses);
    var net = revenue - expenses;
    netEl.textContent = formatMoney(net);
    netCardEl.classList.toggle('is-negative', net < 0);
  }

  // startDate/endDate: the exact visible range (the same date twice for a
  // single day). jobs: the same array the caller is about to render as
  // cards — never re-fetched here, so this never doubles the booking query
  // Day/Week/Month already made.
  function show(startDate, endDate, jobs) {
    ensureDom();
    if (!container) return;
    closeSheet(); // never leave a stale breakdown open across a range change
    container.hidden = false;

    lastStartDate = startDate;
    lastEndDate = endDate;
    lastJobs = jobs || [];
    lastExpenseRows = null;
    lastExpensesTotal = null;
    lastOtherRevenueRows = [];
    lastOtherRevenueTotal = 0;
    lastInvoiceRevenueRows = [];
    lastInvoiceRevenueTotal = 0;

    var seq = ++requestSeq;
    var totals = computeFromJobs(lastJobs);
    // Stage 6 (Batch 3): the Revenue counter is Job Revenue + Other Revenue
    // — always read lastOtherRevenueTotal fresh here rather than closing
    // over a value captured before its own fetch resolves, so this same
    // function is correct whether it runs before or after that fetch
    // settles (see the two .then() calls below, each of which re-renders
    // through this same helper).
    function currentRevenue() {
      return totals.revenue + (lastOtherRevenueTotal || 0) + (lastInvoiceRevenueTotal || 0);
    }

    // Revenue/Booked render immediately (everything needed for Job
    // Revenue/Booked is already in hand; Other Revenue defaults to a $0
    // contribution until its own fetch below resolves); Expenses/Net fill
    // in a moment later once that request resolves — never blocked on it.
    render(currentRevenue(), totals.booked, lastExpensesTotal);
    // Synchronous, same as Revenue/Booked — no fetch, computed from the
    // same `jobs` array already in hand.
    updateComplimentarySummary(lastJobs);

    adminFetch('/api/admin/bookings?view=other-revenue&startDate=' + encodeURIComponent(startDate) + '&endDate=' + encodeURIComponent(endDate))
      .then(function (res) {
        // A 401/failure here just means Other Revenue stays at its $0
        // default contribution for this render — Job Revenue/Booked/
        // Expenses/Net are all completely unaffected either way.
        if (!res.ok) return null;
        return res.json().catch(function () { return null; });
      })
      .then(function (body) {
        if (seq !== requestSeq) return; // superseded by a newer range/date
        if (body && typeof body.totalAmount === 'number') {
          lastOtherRevenueTotal = body.totalAmount;
          lastOtherRevenueRows = Array.isArray(body.otherRevenue) ? body.otherRevenue : [];
        }
        render(currentRevenue(), totals.booked, lastExpensesTotal);
      })
      .catch(function () {
        // Non-blocking, same posture as the expenses fetch below.
      });

    adminFetch('/api/admin/bookings?view=invoice-revenue&startDate=' + encodeURIComponent(startDate) + '&endDate=' + encodeURIComponent(endDate))
      .then(function (res) {
        if (!res.ok) return null;
        return res.json().catch(function () { return null; });
      })
      .then(function (body) {
        if (seq !== requestSeq) return; // superseded by a newer range/date
        if (body && typeof body.totalAmount === 'number') {
          lastInvoiceRevenueTotal = body.totalAmount;
          lastInvoiceRevenueRows = Array.isArray(body.invoiceRevenue) ? body.invoiceRevenue : [];
        }
        render(currentRevenue(), totals.booked, lastExpensesTotal);
      })
      .catch(function () {
        // Non-blocking, same posture as the Other Revenue fetch above.
      });

    adminFetch('/api/admin/bookings?view=expenses&startDate=' + encodeURIComponent(startDate) + '&endDate=' + encodeURIComponent(endDate))
      .then(function (res) {
        // A 401 here just means Expenses/Net stay unknown for this render —
        // the page's own primary data fetch already owns redirecting to
        // /admin/login/, so this doesn't duplicate that. adminFetch() (see
        // admin-fetch.js) already absorbs a same-page refresh-token race on
        // its own, so this still resolves most of the time even when it
        // raced admin/schedule.js's own fetch or nav-badge.js's.
        if (!res.ok) return null;
        return res.json().catch(function () { return null; });
      })
      .then(function (body) {
        if (seq !== requestSeq) return; // superseded by a newer range/date
        var expenses = body && typeof body.totalAmount === 'number' ? body.totalAmount : null;
        if (expenses !== null) {
          lastExpensesTotal = expenses;
          lastExpenseRows = Array.isArray(body.expenses) ? body.expenses : [];
        }
        render(currentRevenue(), totals.booked, expenses);
      })
      .catch(function () {
        // Non-blocking, same posture as admin/quick-expense.js: Revenue/
        // Booked stay correct and visible regardless of this failing.
      });
  }

  function hide() {
    ensureDom();
    if (!container) return;
    ++requestSeq; // invalidate any in-flight expenses fetch
    closeSheet();
    container.hidden = true;
    if (complimentarySummaryEl) complimentarySummaryEl.hidden = true;
  }

  return { show: show, hide: hide };
})();
