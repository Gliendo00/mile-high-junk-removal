// Multi-step booking wizard for /book/. Vanilla JS, no build step, matches
// the pattern used by the on-page contact form in index.html.
document.addEventListener('DOMContentLoaded', function () {
  var TOTAL_STEPS = 6;
  var GENERIC_ERROR = 'Something went wrong submitting that — please call or text 303-990-1812.';
  var currentStep = 1;
  // performance.now() is a monotonic clock local to this page load, immune
  // to the system clock being changed — unlike Date.now(), it can't be
  // thrown off by client clock drift, which matters here because we send
  // the browser's own measured duration (not a timestamp) to the server;
  // see the fill-time-elapsed comment on the payload below and
  // isSubmittedTooFast in api/_lib/spam-protection.js.
  function nowMs() {
    return window.performance && typeof performance.now === 'function' ? performance.now() : Date.now();
  }
  var formLoadedAt = nowMs();
  var state = {
    serviceType: null,
    photos: [], // File objects kept in memory until submit; uploaded only after the booking is confirmed.
    // Phase 3C Stage 2.5-v2 — dumpster_rental only, populated lazily the
    // first time the payment panel is shown (see showPaymentPanel below).
    rentalConfig: null, // { stripe: {publishableKey}, pricing: {...} } from GET /api/book
    idempotencyKey: null, // generated once per checkout attempt, reused across any retry
    stripe: null, // Stripe(publishableKey) instance
    stripeElements: null, // this attempt's Elements instance (tied to one PaymentIntent's clientSecret)
    paymentIntentId: null, // set once handleCreatePaymentIntent's response comes back
    // Set true once a finalize attempt comes back with an outcome that is
    // NOT confirmed-dead (retryWithNewPaymentIntent) but WAS already
    // confirmed client-side (isServerMessage) — meaning stripe.confirmPayment()
    // already succeeded once against this exact PaymentIntent, so calling it
    // again could itself throw payment_intent_unexpected_state regardless of
    // what the server-side outcome ultimately was. Once true, the payment
    // panel is permanently locked for the rest of this page load — see the
    // payAndBookBtn catch handler below. The only safe way to try again is a
    // full page reload (a genuinely new attempt: new idempotencyKey, new
    // PaymentIntent, nothing shared with the locked one).
    paymentLocked: false,
  };

  // GA4: booking flow entered. Fires once per page load — not on step
  // navigation — since this runs a single time here, not inside goToStep().
  if (typeof window.gtag === 'function') {
    window.gtag('event', 'booking_started');
  }

  var errorBox = document.getElementById('wizard-error');
  var stepEls = Array.prototype.slice.call(document.querySelectorAll('.wizard-step'));
  var stepIndicatorEls = Array.prototype.slice.call(document.querySelectorAll('#wizard-steps li'));

  function showError(msg, fieldId) {
    errorBox.textContent = msg;
    errorBox.classList.add('is-visible');
    var field = fieldId ? document.getElementById(fieldId) : null;
    if (field && field.type !== 'hidden') {
      field.scrollIntoView({ behavior: 'smooth', block: 'center' });
      field.focus({ preventScroll: true });
    } else {
      errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
  function clearError() {
    errorBox.classList.remove('is-visible');
    errorBox.textContent = '';
  }

  function goToStep(n) {
    currentStep = n;
    stepEls.forEach(function (el) {
      el.hidden = Number(el.getAttribute('data-step')) !== n;
    });
    stepIndicatorEls.forEach(function (li) {
      var s = Number(li.getAttribute('data-step'));
      li.classList.toggle('is-active', s === n);
      li.classList.toggle('is-done', s < n);
    });
    clearError();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    if (n === 2) { showJobDetailsPanel(); dumpsterDeliveryPicker.init(); }
    if (n === 4) prefDateTimePicker.init();
    if (n === 6) renderReview();
    trackStepView(n);
  }

  // GA4: booking_step_view fires the first time each step is shown on this
  // page load (going Back and Next again doesn't recount it), so GA4 can
  // show where people leave the wizard. Tracking only; no effect on the flow.
  var STEP_NAMES = { 1: 'service', 2: 'details', 3: 'photos', 4: 'date_time', 5: 'contact_info', 6: 'review' };
  var stepsTracked = {};
  function trackStepView(n) {
    if (stepsTracked[n]) return;
    stepsTracked[n] = true;
    if (typeof window.gtag === 'function') {
      window.gtag('event', 'booking_step_view', {
        step_number: n,
        step_name: STEP_NAMES[n] || String(n),
        service_type: state.serviceType || 'none'
      });
    }
  }

  // Dumpster rental collects its delivery date + time window together in
  // step 2, so step 4 (the generic Date & Time step) doesn't apply to it.
  function nextStepNumber(n) {
    var next = n + 1;
    if (next === 4 && state.serviceType === 'dumpster_rental') next = 5;
    return next;
  }
  function prevStepNumber(n) {
    var prev = n - 1;
    if (prev === 4 && state.serviceType === 'dumpster_rental') prev = 3;
    return prev;
  }

  // — STEP 1: service selection —
  var serviceRadios = Array.prototype.slice.call(document.querySelectorAll('input[name="serviceType"]'));
  serviceRadios.forEach(function (radio) {
    radio.addEventListener('change', function () {
      state.serviceType = radio.value;
      if (typeof window.gtag === 'function') {
        window.gtag('event', 'booking_service_selected', { service_type: radio.value });
      }
    });
  });

  function showJobDetailsPanel() {
    ['junk_removal', 'dumpster_rental', 'light_demo'].forEach(function (type) {
      var panel = document.getElementById('details-' + type);
      if (panel) panel.hidden = type !== state.serviceType;
    });
  }

  // — STEP 3: photo selection + local previews. Photos are uploaded after the
  // booking itself is confirmed (see the submit handler below) — never before.
  var MAX_PHOTOS = 6;
  var ALLOWED_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  var photoInput = document.getElementById('photo-input');
  var photoGrid = document.getElementById('photo-preview-grid');
  var photoSelectNote = document.getElementById('photo-select-note');
  photoInput.addEventListener('change', function () {
    var incoming = Array.prototype.slice.call(photoInput.files || []);
    photoInput.value = '';

    var accepted = incoming.filter(function (f) {
      return ALLOWED_PHOTO_TYPES.indexOf(f.type) !== -1;
    });
    var rejectedType = incoming.length - accepted.length;

    var room = MAX_PHOTOS - state.photos.length;
    var toAdd = accepted.slice(0, Math.max(0, room));
    var rejectedCap = accepted.length - toAdd.length;

    state.photos = state.photos.concat(toAdd);

    if (rejectedType > 0 || rejectedCap > 0) {
      var msgs = [];
      if (rejectedType > 0) msgs.push(rejectedType + (rejectedType === 1 ? ' file wasn’t a supported photo type (JPG, PNG, WEBP only).' : ' files weren’t a supported photo type (JPG, PNG, WEBP only).'));
      if (rejectedCap > 0) msgs.push('Only ' + MAX_PHOTOS + ' photos allowed — ' + rejectedCap + (rejectedCap === 1 ? ' photo was' : ' photos were') + ' not added.');
      photoSelectNote.textContent = msgs.join(' ');
      photoSelectNote.hidden = false;
    } else {
      photoSelectNote.hidden = true;
    }

    renderPhotoPreviews();
  });
  function renderPhotoPreviews() {
    photoGrid.innerHTML = '';
    state.photos.forEach(function (file, index) {
      var url = URL.createObjectURL(file);
      var wrap = document.createElement('div');
      wrap.className = 'photo-preview';
      var img = document.createElement('img');
      img.src = url;
      img.alt = 'Selected photo ' + (index + 1);
      var removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', 'Remove photo');
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', function () {
        state.photos.splice(index, 1);
        renderPhotoPreviews();
      });
      wrap.appendChild(img);
      wrap.appendChild(removeBtn);
      photoGrid.appendChild(wrap);
    });
    photoInput.disabled = state.photos.length >= MAX_PHOTOS;
  }

  // — client-side compression, purely a convenience so customers never have to
  // manually resize phone photos. The server independently re-enforces the 4MB
  // cap, MIME/magic-byte checks, and photo count regardless of what the client
  // sends — this pipeline is not a security boundary.
  var UPLOAD_MAX_BYTES = 4 * 1024 * 1024; // must match api/upload-photo.js
  var COMPRESS_TRIGGER_BYTES = 3.8 * 1024 * 1024; // only bother compressing if already close to/over the cap
  var COMPRESS_TARGET_BYTES = 3.5 * 1024 * 1024; // aim comfortably under the server's 4MB limit
  var MAX_DIMENSION = 2000; // px, longer side — plenty of detail for evaluating a job, far smaller than a typical phone original
  var JPEG_QUALITY_STEPS = [0.82, 0.7, 0.55, 0.4];

  // Returns a Promise<Blob> ready to upload. Never rejects for "just didn't
  // need compressing" — only rejects on a genuine failure (bad/corrupt image),
  // which the caller treats as "this one photo failed" without touching the
  // booking itself.
  function prepareFileForUpload(file) {
    if (file.size <= COMPRESS_TRIGGER_BYTES) {
      return Promise.resolve(file);
    }
    return compressImage(file).catch(function () {
      // Fall back to the original file — the server will reject it if it's
      // still over the limit, which surfaces as a normal per-photo failure.
      return file;
    });
  }

  function compressImage(file) {
    return loadImageSource(file).then(function (source) {
      var width = source.naturalWidth || source.width;
      var height = source.naturalHeight || source.height;
      if (!width || !height) throw new Error('Could not read image dimensions.');

      var scale = Math.min(1, MAX_DIMENSION / Math.max(width, height)); // never upscale
      var targetWidth = Math.max(1, Math.round(width * scale));
      var targetHeight = Math.max(1, Math.round(height * scale));

      var canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
      if (typeof source.close === 'function') source.close(); // release ImageBitmap memory

      return compressToTargetSize(canvas, 0);
    });
  }

  function compressToTargetSize(canvas, stepIndex) {
    if (stepIndex >= JPEG_QUALITY_STEPS.length) {
      return Promise.reject(new Error('Could not compress photo under the size limit.'));
    }
    return canvasToBlob(canvas, 'image/jpeg', JPEG_QUALITY_STEPS[stepIndex]).then(function (blob) {
      if (!blob) return Promise.reject(new Error('Compression produced no output.'));
      if (blob.size <= COMPRESS_TARGET_BYTES) return blob;
      return compressToTargetSize(canvas, stepIndex + 1);
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      try {
        canvas.toBlob(function (blob) {
          resolve(blob);
        }, type, quality);
      } catch (err) {
        reject(err);
      }
    });
  }

  function loadImageSource(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file).catch(function () {
        return loadImageViaElement(file);
      });
    }
    return loadImageViaElement(file);
  }

  function loadImageViaElement(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('Could not load image.'));
      };
      img.src = url;
    });
  }

  // Uploads one photo, returning a Promise<boolean> that resolves to whether
  // it succeeded — never rejects, so one failure can't stop the others.
  function uploadPhoto(uploadToken, file) {
    return prepareFileForUpload(file)
      .then(function (blobToUpload) {
        var photoType = blobToUpload.type || file.type;
        return fetch('/api/upload-photo', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + uploadToken,
            'Content-Type': 'application/octet-stream',
            'X-Photo-Type': photoType,
          },
          body: blobToUpload,
        });
      })
      .then(function (res) {
        return res.ok;
      })
      .catch(function () {
        return false;
      });
  }

  // Uploads all selected photos sequentially (simpler and avoids any race on
  // the server's per-booking photo-count check). Reports progress via callback
  // and resolves to the number that succeeded — never rejects.
  function uploadAllPhotos(uploadToken, photos, onProgress) {
    var successCount = 0;
    var chain = Promise.resolve();
    photos.forEach(function (file, index) {
      chain = chain.then(function () {
        onProgress(index + 1, photos.length);
        return uploadPhoto(uploadToken, file).then(function (ok) {
          if (ok) successCount++;
        });
      });
    });
    return chain.then(function () {
      return successCount;
    });
  }

  // — min date = today, for the remaining native date input (dumpster pickup) —
  var todayStr = new Date().toISOString().slice(0, 10);
  var drPickupInput = document.getElementById('dr-pickup');
  if (drPickupInput) drPickupInput.min = todayStr;

  // — date & time bubbles (junk removal / light demo step 4, and the dumpster
  // rental delivery date/window in step 2) — replacing native date inputs and
  // the old broad morning/midday/afternoon/evening dropdowns. Same-day
  // availability is evaluated in America/Denver local time regardless of the
  // visitor's own timezone.
  var DENVER_TZ = 'America/Denver';
  var ARRIVAL_WINDOWS = [
    { id: 'w_0400_0600', label: '4:00 AM – 6:00 AM', startHour: 4 },
    { id: 'w_0600_0800', label: '6:00 AM – 8:00 AM', startHour: 6 },
    { id: 'w_0800_1000', label: '8:00 AM – 10:00 AM', startHour: 8 },
    { id: 'w_1000_1200', label: '10:00 AM – 12:00 PM', startHour: 10 },
    { id: 'w_1200_1400', label: '12:00 PM – 2:00 PM', startHour: 12 },
    { id: 'w_1400_1600', label: '2:00 PM – 4:00 PM', startHour: 14 },
    { id: 'w_1600_1800', label: '4:00 PM – 6:00 PM', startHour: 16 },
    { id: 'w_1800_2000', label: '6:00 PM – 8:00 PM', startHour: 18 },
    { id: 'w_2000_2200', label: '8:00 PM – 10:00 PM', startHour: 20 },
  ];
  // Dumpster rental delivery only offers 6am–8pm starts — no 4–6am or
  // 8–10pm — while junk removal / light demo keep the full 4am–10pm range.
  var DUMPSTER_DELIVERY_WINDOWS = ARRIVAL_WINDOWS.filter(function (w) {
    return w.id !== 'w_0400_0600' && w.id !== 'w_2000_2200';
  });
  var MONTH_COUNT = 6; // current month + next 5 months, selectable via the month bubbles

  function getDenverNow() {
    var fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: DENVER_TZ,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
    var parts = {};
    fmt.formatToParts(new Date()).forEach(function (p) { parts[p.type] = p.value; });
    var hour = parseInt(parts.hour, 10);
    if (hour === 24) hour = 0; // some engines report midnight as "24" with hour12:false
    return {
      year: parseInt(parts.year, 10),
      month: parseInt(parts.month, 10),
      day: parseInt(parts.day, 10),
      hour: hour,
      minute: parseInt(parts.minute, 10),
    };
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  // Returns a UTC-midnight Date representing the given Denver-local calendar
  // date (month is 1-12). Using UTC internally keeps calendar-day arithmetic
  // simple and immune to the browser's own timezone — every format/read of a
  // Date built this way below explicitly uses timeZone: 'UTC' so nothing
  // silently reinterprets it.
  function denverDateYMD(year, month, day) {
    return new Date(Date.UTC(year, month - 1, day));
  }
  function isoDate(d) {
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  // Number of days in the given month (1-12) — correctly handles 28/29/30/31
  // and leap-year February, since day 0 of the following month is always the
  // last day of this one and the JS engine's own calendar math resolves it.
  function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }
  // {year, month} (month 1-12) for Denver "this month" plus offsetMonths,
  // with year rollover (e.g. Dec + 1 -> Jan of next year) handled by plain
  // integer division/modulo rather than any special-casing.
  function denverMonthAtOffset(offsetMonths) {
    var now = getDenverNow();
    var totalMonths = (now.month - 1) + offsetMonths;
    return {
      year: now.year + Math.floor(totalMonths / 12),
      month: (totalMonths % 12) + 1,
    };
  }
  // All selectable dates (as UTC-midnight Date objects) in the given Denver
  // month. The current month starts from today and skips earlier days in
  // that month; every other month (always in the future, since
  // denverMonthAtOffset never looks backward) includes every day from the
  // 1st through the end of the month.
  function datesForMonth(year, month) {
    var now = getDenverNow();
    var isCurrentMonth = year === now.year && month === now.month;
    var startDay = isCurrentMonth ? now.day : 1;
    var total = daysInMonth(year, month);
    var dates = [];
    for (var day = startDay; day <= total; day++) dates.push(denverDateYMD(year, month, day));
    return dates;
  }
  // Windows (from the given list) available for the given date. For today, a
  // window disappears once its start time has passed; every other date
  // (always in the future) always shows the full list.
  function windowsForDate(date, windows) {
    var now = getDenverNow();
    var isToday = date.getUTCFullYear() === now.year && date.getUTCMonth() + 1 === now.month && date.getUTCDate() === now.day;
    if (!isToday) return windows.slice();
    var nowDecimalHour = now.hour + now.minute / 60;
    return windows.filter(function (w) { return w.startHour > nowDecimalHour; });
  }
  // First date — walking forward from today, across months up to
  // MONTH_COUNT — that has at least one available window. Used to pick the
  // initial default month/date so a visitor never lands on an empty state
  // (e.g. it's 9pm and today's windows have all passed).
  function firstAvailableDate(windows) {
    for (var m = 0; m < MONTH_COUNT; m++) {
      var ym = denverMonthAtOffset(m);
      var dates = datesForMonth(ym.year, ym.month);
      for (var i = 0; i < dates.length; i++) {
        if (windowsForDate(dates[i], windows).length > 0) return { year: ym.year, month: ym.month, date: dates[i] };
      }
    }
    var now = getDenverNow();
    return { year: now.year, month: now.month, date: denverDateYMD(now.year, now.month, now.day) };
  }

  // Builds one month-bubbles + date-bubbles + time-bubbles picker wired to a
  // given pair of hidden inputs. Used twice below: once for the junk removal
  // / light demo preferred date (step 4), once for the dumpster rental
  // delivery date (step 2) — each keeps its own selection and its own list
  // of windows.
  function createDateTimePicker(opts) {
    var monthRowEl = opts.monthRowEl;
    var dateRowEl = opts.dateRowEl;
    var timeGridEl = opts.timeGridEl;
    var dateInput = document.getElementById(opts.dateInputId);
    var windowInput = document.getElementById(opts.windowInputId);
    var windows = opts.windows;
    var emptyMessage = opts.emptyMessage;
    var selectedYear = null; // null until this picker has been initialized once
    var selectedMonth = null;
    var selectedDate = null; // Date | null — null whenever a month switch has cleared it

    function renderMonthBubbles() {
      if (!monthRowEl) return;
      monthRowEl.innerHTML = '';
      var now = getDenverNow();
      for (var m = 0; m < MONTH_COUNT; m++) {
        var ym = denverMonthAtOffset(m);
        var label = denverDateYMD(ym.year, ym.month, 1).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
        if (ym.year !== now.year) label += ' ' + ym.year; // disambiguate a January that's actually next year
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'month-bubble';
        btn.setAttribute('data-year', ym.year);
        btn.setAttribute('data-month', ym.month);
        if (ym.year === selectedYear && ym.month === selectedMonth) btn.classList.add('is-selected');
        btn.textContent = label;
        btn.addEventListener('click', function () {
          selectMonth(Number(this.getAttribute('data-year')), Number(this.getAttribute('data-month')));
        });
        monthRowEl.appendChild(btn);
      }
    }

    // Switching months always invalidates whatever date was selected (a date
    // from one month is never valid in another), so the date and time
    // window selections are cleared and the customer must pick a new date
    // from the newly shown month.
    function selectMonth(year, month) {
      if (year === selectedYear && month === selectedMonth) return; // already showing this month
      selectedYear = year;
      selectedMonth = month;
      selectedDate = null;
      dateInput.value = '';
      windowInput.value = '';
      renderMonthBubbles();
      renderDateBubbles();
      renderTimeBubbles();
    }

    function renderDateBubbles() {
      if (!dateRowEl) return;
      dateRowEl.innerHTML = '';
      var dates = datesForMonth(selectedYear, selectedMonth);
      var selectedIso = selectedDate ? isoDate(selectedDate) : null;
      dates.forEach(function (d) {
        var iso = isoDate(d);
        var weekday = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
        var month = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'date-bubble';
        btn.setAttribute('data-date', iso);
        if (iso === selectedIso) btn.classList.add('is-selected');
        btn.innerHTML =
          '<span class="db-weekday">' + weekday + '</span>' +
          '<span class="db-month">' + month + '</span>' +
          '<span class="db-day">' + d.getUTCDate() + '</span>';
        btn.addEventListener('click', function () {
          selectDate(d);
        });
        dateRowEl.appendChild(btn);
      });
    }

    function selectDate(date) {
      var iso = isoDate(date);
      var wasChanged = !selectedDate || isoDate(selectedDate) !== iso;
      selectedDate = date;
      dateInput.value = iso;
      Array.prototype.forEach.call(dateRowEl.querySelectorAll('.date-bubble'), function (b) {
        b.classList.toggle('is-selected', b.getAttribute('data-date') === iso);
      });

      // Drop a previously chosen window if it no longer applies to the new
      // date (e.g. it just expired for today, or the date changed entirely).
      var stillAvailable = windowsForDate(date, windows).some(function (w) { return w.id === windowInput.value; });
      if (!stillAvailable) windowInput.value = '';

      renderTimeBubbles();

      if (wasChanged && typeof window.gtag === 'function') {
        window.gtag('event', 'booking_date_selected');
      }
    }

    function renderTimeBubbles() {
      if (!timeGridEl) return;
      timeGridEl.innerHTML = '';
      if (!selectedDate) {
        var prompt = document.createElement('p');
        prompt.className = 'time-bubble-empty';
        prompt.textContent = 'Choose a date above.';
        timeGridEl.appendChild(prompt);
        return;
      }
      var available = windowsForDate(selectedDate, windows);
      var selected = windowInput.value;
      if (!available.length) {
        var empty = document.createElement('p');
        empty.className = 'time-bubble-empty';
        empty.textContent = emptyMessage;
        timeGridEl.appendChild(empty);
        return;
      }
      available.forEach(function (w) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'time-bubble';
        btn.textContent = w.label;
        if (w.id === selected) btn.classList.add('is-selected');
        btn.addEventListener('click', function () {
          windowInput.value = w.id;
          Array.prototype.forEach.call(timeGridEl.querySelectorAll('.time-bubble'), function (b) {
            b.classList.toggle('is-selected', b === btn);
          });
        });
        timeGridEl.appendChild(btn);
      });
    }

    // Called every time this picker's step is shown. The very first time,
    // default to the next month/date/time that actually has an available
    // window (today, unless today's windows have all passed — then the next
    // date with windows, walking into later months if needed) so the
    // visitor never lands on an empty state. After that, re-render around
    // whatever they've already chosen rather than resetting their selection
    // — this is what keeps the month/date/time selection intact across
    // Back/Next navigation through the wizard.
    function init() {
      if (selectedYear === null) {
        var first = firstAvailableDate(windows);
        selectedYear = first.year;
        selectedMonth = first.month;
        selectedDate = first.date;
        dateInput.value = isoDate(selectedDate);
      }
      renderMonthBubbles();
      renderDateBubbles();
      renderTimeBubbles();
    }

    return { init: init };
  }

  var prefDateTimePicker = createDateTimePicker({
    monthRowEl: document.getElementById('month-bubble-row'),
    dateRowEl: document.getElementById('date-bubble-row'),
    timeGridEl: document.getElementById('time-bubble-grid'),
    dateInputId: 'pref-date',
    windowInputId: 'pref-window',
    windows: ARRIVAL_WINDOWS,
    emptyMessage: 'No more arrival windows today — please choose another date above.',
  });
  var dumpsterDeliveryPicker = createDateTimePicker({
    monthRowEl: document.getElementById('dr-delivery-month-bubble-row'),
    dateRowEl: document.getElementById('dr-delivery-date-bubble-row'),
    timeGridEl: document.getElementById('dr-delivery-time-bubble-grid'),
    dateInputId: 'dr-delivery',
    windowInputId: 'dr-window',
    windows: DUMPSTER_DELIVERY_WINDOWS,
    emptyMessage: 'No more delivery windows today — please choose another date above.',
  });

  // — validation per step —
  function validateStep(n) {
    if (n === 1) {
      if (!state.serviceType) return { message: 'Please choose a service to continue.', fieldId: 'service-junk_removal' };
      return null;
    }
    if (n === 2) {
      if (state.serviceType === 'junk_removal') {
        if (!val('jr-items')) return { message: 'Please describe what needs to be removed.', fieldId: 'jr-items' };
        if (!val('jr-location')) return { message: 'Please tell us where the items are located.', fieldId: 'jr-location' };
        if (!val('jr-stairs')) return { message: 'Please select a stairs option.', fieldId: 'jr-stairs' };
      } else if (state.serviceType === 'dumpster_rental') {
        if (!val('dr-material')) return { message: 'Please describe the type of material.', fieldId: 'dr-material' };
        if (!val('dr-delivery')) return { message: 'Please choose a desired delivery date.', fieldId: null };
        if (!val('dr-pickup')) return { message: 'Please choose a desired pickup date.', fieldId: 'dr-pickup' };
        if (val('dr-pickup') < val('dr-delivery')) return { message: 'Pickup date must be on or after the delivery date.', fieldId: 'dr-pickup' };
        if (!val('dr-window')) return { message: 'Please choose a preferred delivery time window.', fieldId: null };
        if (!val('dr-placement')) return { message: 'Please tell us where the dumpster should be placed.', fieldId: 'dr-placement' };
      } else if (state.serviceType === 'light_demo') {
        if (!val('ld-what')) return { message: 'Please describe what needs to be demolished.', fieldId: 'ld-what' };
        if (!val('ld-size')) return { message: 'Please give an approximate size.', fieldId: 'ld-size' };
        if (!val('ld-debris')) return { message: 'Please select whether debris removal is needed.', fieldId: 'ld-debris' };
      }
      return null;
    }
    if (n === 3) return null; // photos optional
    if (n === 4) {
      if (!val('pref-date')) return { message: 'Please choose a preferred date.', fieldId: null };
      if (!val('pref-window')) return { message: 'Please choose a preferred time window.', fieldId: null };
      return null;
    }
    if (n === 5) {
      if (!val('cust-first')) return { message: 'First name is required.', fieldId: 'cust-first' };
      if (!val('cust-last')) return { message: 'Last name is required.', fieldId: 'cust-last' };
      if (!val('cust-phone')) return { message: 'Phone number is required.', fieldId: 'cust-phone' };
      if (!isValidPhone(val('cust-phone'))) return { message: 'Please enter a valid phone number.', fieldId: 'cust-phone' };
      var email = val('cust-email');
      if (email && !isValidEmail(email)) return { message: 'Please enter a valid email address.', fieldId: 'cust-email' };
      if (!val('cust-address')) return { message: 'Street address is required.', fieldId: 'cust-address' };
      if (!val('cust-city')) return { message: 'City is required.', fieldId: 'cust-city' };
      if (!/^[A-Za-z]{2}$/.test(val('cust-state'))) return { message: 'Please enter a valid 2-letter state.', fieldId: 'cust-state' };
      if (!/^\d{5}(-\d{4})?$/.test(val('cust-zip'))) return { message: 'Please enter a valid ZIP code.', fieldId: 'cust-zip' };
      return null;
    }
    return null;
  }

  function val(id) {
    var el = document.getElementById(id);
    return el ? el.value.trim() : '';
  }
  function isValidEmail(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  }
  function isValidPhone(v) {
    var digits = v.replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15;
  }

  // — wire up Next/Back buttons —
  document.querySelectorAll('[data-next]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var err = validateStep(currentStep);
      if (err) {
        showError(err.message, err.fieldId);
        return;
      }
      var next = nextStepNumber(currentStep);
      if (next <= TOTAL_STEPS) goToStep(next);
    });
  });
  document.querySelectorAll('[data-back]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var prev = prevStepNumber(currentStep);
      if (prev >= 1) goToStep(prev);
    });
  });

  // — review step —
  var reviewContent = document.getElementById('review-content');
  var serviceLabels = {
    junk_removal: 'Junk Removal',
    dumpster_rental: '15-Yard Dumpster Rental',
    light_demo: 'Light Demo',
  };
  var stairsLabels = { none: 'No stairs', some: 'Some stairs', multiple_flights: 'Multiple flights' };
  // The legacy morning/midday/afternoon/evening keys are no longer written
  // by any current step, but are kept here in case an older in-progress
  // booking (loaded from a stale cached copy of this page) still submits
  // one. The w_* entries are the current 2-hour arrival/delivery windows,
  // shared by the step-4 preferred date & time and the dumpster rental
  // delivery date & time (dr-window).
  var windowLabels = {
    morning: 'Morning (8am–11am)',
    midday: 'Midday (11am–2pm)',
    afternoon: 'Afternoon (2pm–5pm)',
    evening: 'Evening (5pm–7pm)',
  };
  ARRIVAL_WINDOWS.forEach(function (w) { windowLabels[w.id] = w.label; });

  function renderReview() {
    // Reached fresh every time step 6 is entered via Next from step 5 (the
    // only way in) — always resets to the Review sub-view, never leaves a
    // stale Payment panel showing from an earlier visit.
    var paymentPanelEl = document.getElementById('payment-panel');
    var reviewActionsEl = document.getElementById('review-actions');
    if (paymentPanelEl) paymentPanelEl.hidden = true;
    if (reviewActionsEl) reviewActionsEl.style.display = '';
    submitBtn.textContent = state.serviceType === 'dumpster_rental' ? 'Continue to Payment' : 'Submit Request';

    reviewContent.innerHTML = '';
    reviewContent.appendChild(reviewGroup('Service', 1, [['Service', serviceLabels[state.serviceType] || '—']]));

    var detailRows = [];
    if (state.serviceType === 'junk_removal') {
      detailRows = [
        ['Items', val('jr-items')],
        ['Location', val('jr-location')],
        ['Stairs', stairsLabels[val('jr-stairs')] || '—'],
        ['Notes', val('jr-notes') || '—'],
      ];
    } else if (state.serviceType === 'dumpster_rental') {
      detailRows = [
        ['Material', val('dr-material')],
        ['Desired delivery date', val('dr-delivery')],
        ['Preferred delivery window', windowLabels[val('dr-window')] || '—'],
        ['Pickup date', val('dr-pickup')],
        ['Placement', val('dr-placement')],
        ['Notes', val('dr-notes') || '—'],
      ];
    } else if (state.serviceType === 'light_demo') {
      detailRows = [
        ['What', val('ld-what')],
        ['Approx. size', val('ld-size')],
        ['Debris removal needed', val('ld-debris') === 'yes' ? 'Yes' : 'No'],
        ['Notes', val('ld-notes') || '—'],
      ];
    }
    reviewContent.appendChild(reviewGroup('Job Details', 2, detailRows));

    reviewContent.appendChild(
      reviewGroup('Photos', 3, [
        ['Selected photos', state.photos.length ? state.photos.length + (state.photos.length === 1 ? ' photo, uploaded after you submit' : ' photos, uploaded after you submit') : 'None selected'],
      ])
    );

    // Dumpster rental's delivery date + time window are already shown above
    // under Job Details (step 2) — step 4 doesn't apply to it, so this group
    // is skipped entirely rather than showing an empty/redundant entry.
    if (state.serviceType !== 'dumpster_rental') {
      reviewContent.appendChild(
        reviewGroup('Preferred Date & Time', 4, [
          ['Date', val('pref-date')],
          ['Time window', windowLabels[val('pref-window')] || '—'],
        ])
      );
    }

    reviewContent.appendChild(
      reviewGroup('Your Information', 5, [
        ['Name', val('cust-first') + ' ' + val('cust-last')],
        ['Phone', val('cust-phone')],
        ['Email', val('cust-email') || '—'],
        ['Address', val('cust-address') + ', ' + val('cust-city') + ', ' + val('cust-state').toUpperCase() + ' ' + val('cust-zip')],
      ])
    );
  }

  function reviewGroup(title, stepNum, rows) {
    var group = document.createElement('div');
    group.className = 'review-group';

    var head = document.createElement('div');
    head.className = 'review-group-head';
    var h4 = document.createElement('h4');
    h4.textContent = title;
    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'review-edit-link';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', function () {
      goToStep(stepNum);
    });
    head.appendChild(h4);
    head.appendChild(editBtn);
    group.appendChild(head);

    var dl = document.createElement('dl');
    rows.forEach(function (pair) {
      var dt = document.createElement('dt');
      dt.textContent = pair[0];
      var dd = document.createElement('dd');
      dd.textContent = pair[1];
      dl.appendChild(dt);
      dl.appendChild(dd);
    });
    group.appendChild(dl);
    return group;
  }

  // — submit —
  var submitBtn = document.getElementById('submit-booking');
  var reviewActions = document.getElementById('review-actions');
  var successBox = document.getElementById('wizard-success');
  var successTitleEl = document.getElementById('wizard-success-title');
  var successBodyEl = document.getElementById('wizard-success-body');
  var photoUploadStatus = document.getElementById('photo-upload-status');

  // Shared by the plain (junk_removal/light_demo) submit below and the
  // dumpster_rental pay-and-book handler further down — every field here is
  // common to both request shapes; the payment-specific `payment` object is
  // added by the caller (handlePayAndBook) only for dumpster_rental.
  function buildBookingPayload() {
    // Goal 3 idempotency: lazily generated the first time any submit is
    // built for this page load, then reused across any retry of that same
    // attempt — identical lifecycle to how this same state.idempotencyKey
    // already works for dumpster_rental's payment flow (see
    // showPaymentPanel() below), just generated here instead since
    // junk_removal/light_demo have no payment panel of their own to
    // generate it in. Sent for every service type (harmless/ignored by
    // api/book.js for dumpster_rental, which reads its own key from
    // payment.idempotencyKey instead — see validateBooking() there).
    if (!state.idempotencyKey) state.idempotencyKey = newIdempotencyKey();

    var jobDetails = { additionalDetails: null };
    if (state.serviceType === 'junk_removal') {
      jobDetails = {
        itemsDescription: val('jr-items'),
        location: val('jr-location'),
        stairs: val('jr-stairs'),
        additionalDetails: val('jr-notes'),
      };
    } else if (state.serviceType === 'dumpster_rental') {
      jobDetails = {
        materialType: val('dr-material'),
        deliveryDate: val('dr-delivery'),
        pickupDate: val('dr-pickup'),
        placementLocation: val('dr-placement'),
        additionalDetails: val('dr-notes'),
      };
    } else if (state.serviceType === 'light_demo') {
      jobDetails = {
        demoDescription: val('ld-what'),
        approximateSize: val('ld-size'),
        debrisRemovalNeeded: val('ld-debris'),
        additionalDetails: val('ld-notes'),
      };
    }

    var timeWindow = state.serviceType === 'dumpster_rental' ? val('dr-window') : val('pref-window');
    return {
      serviceType: state.serviceType,
      hp: val('referral-source'),
      // Elapsed milliseconds since this script loaded, not a timestamp —
      // see the nowMs() comment above.
      elapsedMs: Math.round(nowMs() - formLoadedAt),
      idempotencyKey: state.idempotencyKey,
      jobDetails: jobDetails,
      schedule: { date: val('pref-date'), timeWindow: timeWindow },
      customer: {
        firstName: val('cust-first'),
        lastName: val('cust-last'),
        phone: val('cust-phone'),
        email: val('cust-email'),
        streetAddress: val('cust-address'),
        city: val('cust-city'),
        state: val('cust-state').toUpperCase(),
        zip: val('cust-zip'),
      },
    };
  }

  // Shared success handling: hides whichever action row was showing (Review
  // or Payment), shows the success box with the given copy, fires the one
  // GA4 conversion event both paths report under, and runs the existing
  // best-effort photo upload — identical for both service-type groups.
  function finishBookingSuccess(body, successTitle, successBodyText) {
    reviewActions.style.display = 'none';
    var paymentActionsEl = document.getElementById('payment-actions');
    if (paymentActionsEl) paymentActionsEl.style.display = 'none';
    var paymentPanelEl = document.getElementById('payment-panel');
    if (paymentPanelEl) paymentPanelEl.hidden = true;
    reviewContent.style.display = 'none';
    var customersOnlyEl = document.getElementById('wizard-customers-only');
    if (customersOnlyEl) customersOnlyEl.hidden = true;
    successTitleEl.textContent = successTitle;
    successBodyEl.innerHTML = successBodyText; // fixed, developer-authored copy only — never customer input
    // Likely sales pitch (see isLikelySolicitation in
    // api/_lib/spam-protection.js): add the "customers only" notice.
    if (body && body.notice === 'solicitation' && !document.getElementById('wizard-solicitation-notice')) {
      var notice = document.createElement('p');
      notice.id = 'wizard-solicitation-notice';
      notice.style.cssText = 'margin:0;padding:10px 12px;border-left:3px solid #b45309;background:#fff7ed;border-radius:6px;font-size:14px;color:#7c2d12;margin-top:12px';
      notice.textContent = 'Heads up: this form is only for junk removal customers. We don’t reply to sales, marketing, SEO, or partnership offers sent here. If you do need junk hauled away, we got your request and will reach out soon.';
      successBodyEl.parentNode.insertBefore(notice, successBodyEl.nextSibling);
    }
    successBox.classList.add('is-visible');

    // GA4: the most important conversion event. Fires exactly once, only
    // after the backend has confirmed the booking was saved (never on
    // validation failure, a failed request, or mere submit-click).
    if (typeof window.gtag === 'function') {
      window.gtag('event', 'booking_form_completed');
    }

    var uploadToken = body && body.uploadToken;
    var photos = state.photos;

    if (!photos.length) return;

    if (!uploadToken) {
      // Defensive fallback — shouldn't happen once upload is configured,
      // but the booking must never appear to have failed because of this.
      photoUploadStatus.textContent = 'Photos could not be uploaded automatically. Please text them to 303-990-1812.';
      photoUploadStatus.hidden = false;
      return;
    }

    photoUploadStatus.hidden = false;
    photoUploadStatus.textContent = 'Uploading photo 1 of ' + photos.length + '…';

    uploadAllPhotos(uploadToken, photos, function (current, total) {
      photoUploadStatus.textContent = 'Uploading photo ' + current + ' of ' + total + '…';
    }).then(function (successCount) {
      if (successCount === photos.length) {
        photoUploadStatus.textContent = photos.length === 1 ? '1 of 1 photo uploaded.' : successCount + ' of ' + photos.length + ' photos uploaded.';
      } else {
        photoUploadStatus.textContent = successCount + ' of ' + photos.length + ' photos uploaded. The rest didn’t make it — no problem, text them to 303-990-1812 and we’ll add them to your booking.';
      }
    });
  }

  submitBtn.addEventListener('click', function () {
    // Phase 3C Stage 2.5-v2: dumpster_rental never submits directly from
    // here — it's a real, paid booking, so Review's Next action instead
    // reveals the Rental Agreement + Payment panel below. Everything from
    // here down in this handler is unchanged for junk_removal/light_demo.
    if (state.serviceType === 'dumpster_rental') {
      showPaymentPanel();
      return;
    }

    clearError();
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';

    var payload = buildBookingPayload();

    fetch('/api/book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (body) {
            if (!res.ok) {
              var err = new Error(body && body.error ? body.error : GENERIC_ERROR);
              err.isServerMessage = true;
              throw err;
            }
            return body;
          });
      })
      .then(function (body) {
        finishBookingSuccess(
          body,
          'Request received!',
          'Thanks — we’ve got your booking request and will reach out to confirm your appointment. Need something faster? Call or text <a href="tel:3039901812">303-990-1812</a>.'
        );
      })
      .catch(function (err) {
        showError(err && err.isServerMessage && err.message ? err.message : GENERIC_ERROR);
        submitBtn.disabled = false;
        submitBtn.textContent = 'Submit Request';
      });
  });

  // — Phase 3C Stage 2.5-v2: dumpster rental — Rental Agreement + Payment —
  // Reachable only via submitBtn's click handler above, and only when
  // state.serviceType === 'dumpster_rental'. Reuses buildBookingPayload()/
  // finishBookingSuccess() from the plain-submit flow above rather than
  // duplicating that logic.
  var paymentPanel = document.getElementById('payment-panel');
  var paymentActions = document.getElementById('payment-actions');
  var paymentConfigError = document.getElementById('payment-config-error');
  var elementContainer = document.getElementById('stripe-payment-element-container');
  var agreementCheckbox = document.getElementById('agreement-checkbox');
  var agreementSignatureInput = document.getElementById('agreement-signature');
  var payAndBookBtn = document.getElementById('pay-and-book-btn');
  var paymentBackBtn = document.getElementById('payment-back-btn');
  var paymentElement = null; // this attempt's mounted Stripe Payment Element

  function newIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    // Fallback for a browser without crypto.randomUUID (older Safari) —
    // still a UUID-v4-shaped, sufficiently-random string; the server only
    // requires it be unique per checkout attempt, not cryptographically
    // unguessable.
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function renderPriceBreakdown(pricing) {
    var el = document.getElementById('payment-price-breakdown');
    el.innerHTML = '';
    var rows = [
      ['Charged today', '$' + pricing.baseRate.toFixed(2)],
      ['Included', pricing.includedDays + ' days on site, up to ' + pricing.includedTons + ' tons'],
      ['If you go over', '$' + pricing.overageTonRate.toFixed(2) + '/ton or $' + pricing.overageDayRate.toFixed(2) + '/day — always reviewed with you first, never charged automatically'],
    ];
    rows.forEach(function (pair) {
      var p = document.createElement('p');
      p.style.margin = '0 0 8px';
      var strong = document.createElement('strong');
      strong.textContent = pair[0] + ': ';
      p.appendChild(strong);
      p.appendChild(document.createTextNode(pair[1]));
      el.appendChild(p);
    });
  }

  function showPaymentPanel() {
    // Defense in depth: paymentBackBtn is disabled once locked, so there is
    // no normal UI path back into this function afterward — but never
    // re-enter it regardless, since doing so would call initPaymentElement()
    // and reuse the same (already-confirmed, unresolved) idempotencyKey.
    if (state.paymentLocked) return;
    clearError();
    reviewActions.style.display = 'none';
    paymentPanel.hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (!state.idempotencyKey) state.idempotencyKey = newIdempotencyKey();

    if (state.rentalConfig) {
      renderPriceBreakdown(state.rentalConfig.pricing);
      initPaymentElement();
      return;
    }

    elementContainer.textContent = 'Loading payment options…';
    fetch('/api/book', { method: 'GET' })
      .then(function (res) {
        return res.json().catch(function () { return null; });
      })
      .then(function (body) {
        if (!body || !body.ok || !body.stripe || !body.stripe.publishableKey) {
          throw new Error('Rental config unavailable');
        }
        state.rentalConfig = body;
        renderPriceBreakdown(body.pricing);
        initPaymentElement();
      })
      .catch(function () {
        elementContainer.textContent = '';
        paymentConfigError.hidden = false;
        payAndBookBtn.disabled = true;
      });
  }

  // Authorizes (never charges) the card via a manual-capture PaymentIntent
  // created server-side, then mounts Stripe's Payment Element against that
  // PaymentIntent's client_secret. See api/book.js's
  // handleCreatePaymentIntent() for why this has to happen before the
  // Payment Element can render at all — unlike the previous Braintree
  // integration, Stripe's Payment Element requires a real PaymentIntent to
  // exist first.
  function initPaymentElement() {
    if (typeof Stripe === 'undefined') {
      elementContainer.textContent = '';
      paymentConfigError.hidden = false;
      payAndBookBtn.disabled = true;
      return;
    }
    if (!state.stripe) {
      state.stripe = Stripe(state.rentalConfig.stripe.publishableKey);
    }

    elementContainer.textContent = 'Loading payment options…';
    paymentConfigError.hidden = true;
    payAndBookBtn.disabled = true;

    var body = buildBookingPayload();
    // agreementAccepted/paymentIntentId aren't required yet at this stage —
    // see api/book.js's validateBooking() header comment for why.
    body.payment = { idempotencyKey: state.idempotencyKey };

    fetch('/api/book?resource=payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then(function (res) {
        return res.json().catch(function () { return null; });
      })
      .then(function (resBody) {
        if (!resBody || !resBody.ok || !resBody.clientSecret) {
          throw new Error((resBody && resBody.error) || 'Payment unavailable');
        }
        state.paymentIntentId = resBody.paymentIntentId;
        state.stripeElements = state.stripe.elements({ clientSecret: resBody.clientSecret });
        elementContainer.textContent = '';
        paymentElement = state.stripeElements.create('payment');
        paymentElement.mount('#stripe-payment-element-container');
        payAndBookBtn.disabled = false;
      })
      .catch(function (err) {
        console.error('Stripe Payment Element failed to initialize:', err);
        elementContainer.textContent = '';
        paymentConfigError.hidden = false;
        payAndBookBtn.disabled = true;
      });
  }

  paymentBackBtn.addEventListener('click', function () {
    clearError();
    paymentPanel.hidden = true;
    reviewActions.style.display = '';
  });

  payAndBookBtn.addEventListener('click', function () {
    // Defense in depth: the button is disabled once locked, so this should
    // be unreachable in practice — never proceed regardless.
    if (state.paymentLocked) return;
    clearError();

    if (!agreementCheckbox.checked) {
      showError('Please check the box to agree to the Rental Agreement before continuing.');
      agreementCheckbox.focus();
      return;
    }
    var signatureName = agreementSignatureInput.value.trim();
    if (!signatureName) {
      showError('Please type your full legal name as your electronic signature before continuing.');
      agreementSignatureInput.focus();
      return;
    }
    if (!state.stripe || !state.stripeElements) {
      showError('Payment isn’t ready yet — please wait a moment and try again.');
      return;
    }

    payAndBookBtn.disabled = true;
    paymentBackBtn.disabled = true;
    payAndBookBtn.textContent = 'Processing…';

    // redirect: 'if_required' keeps the customer on this page for the
    // overwhelming majority of cards (no redesign, no new return-URL
    // landing page needed) — Stripe only redirects away when a payment
    // method genuinely requires it, which automatic_payment_methods'
    // allow_redirects: 'never' (set server-side when the PaymentIntent was
    // created) already steers away from for this integration.
    state.stripe
      .confirmPayment({
        elements: state.stripeElements,
        redirect: 'if_required',
        confirmParams: { return_url: window.location.href },
      })
      .then(function (result) {
        if (result.error) {
          // Stripe's own inline Payment Element validation covers most
          // cases (e.g. an incomplete card number) already — this is the
          // fallback for whatever it doesn't catch itself, including a
          // genuine decline surfaced back from confirmPayment.
          throw result.error;
        }
        // capture_method: 'manual' means a successful confirmation lands
        // on "requires_capture" (authorized, not yet charged), not
        // "succeeded" — the actual charge only happens once the server has
        // safely claimed the delivery slot (see api/book.js's
        // handleDumpsterRentalBooking()).
        if (!result.paymentIntent || result.paymentIntent.status !== 'requires_capture') {
          throw new Error('Your payment could not be confirmed. Please try again.');
        }

        var body = buildBookingPayload();
        body.payment = {
          paymentIntentId: result.paymentIntent.id,
          idempotencyKey: state.idempotencyKey,
          agreementAccepted: true,
          signatureName: signatureName,
        };

        return fetch('/api/book', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (res) {
            return res
              .json()
              .catch(function () {
                return null;
              })
              .then(function (resBody) {
                if (!res.ok) {
                  var reqErr = new Error(resBody && resBody.error ? resBody.error : GENERIC_ERROR);
                  reqErr.isServerMessage = true;
                  // Explicit, machine-readable — set by api/book.js ONLY on
                  // a response where it has positively confirmed (never
                  // inferred) that THIS PaymentIntent is dead: it just
                  // cancelled it itself, or Stripe's own retrieved status
                  // was already "canceled". Every ambiguous/ unresolved
                  // outcome (an in-flight concurrent duplicate, a timed-out
                  // capture call of unknown result, error_pending_review,
                  // paid_reconciliation_required) omits this flag on
                  // purpose — see the retryWithNewPaymentIntent branch below.
                  reqErr.retryWithNewPaymentIntent = !!(resBody && resBody.retryWithNewPaymentIntent === true);
                  // Explicit, machine-readable — set by api/book.js ONLY on
                  // the small set of TRUE payment-ambiguous/reconciliation
                  // outcomes (a capture call that threw with no definitive
                  // answer, a previous attempt already stuck in that state,
                  // or a still-in-flight concurrent duplicate). Never both
                  // this and retryWithNewPaymentIntent at once.
                  reqErr.paymentStatusPending = !!(resBody && resBody.paymentStatusPending === true);
                  throw reqErr;
                }
                return resBody;
              });
          });
      })
      .then(function (resBody) {
        finishBookingSuccess(
          resBody,
          'Your dumpster rental is booked!',
          'You’re all set — your 15-yard dumpster is booked and your payment has been processed. We’ll see you on your delivery date. Questions? Call or text <a href="tel:3039901812">303-990-1812</a>.'
        );
      })
      .catch(function (err) {
        // A locked-UI outcome always shows this specific, customer-safe
        // message instead of the server's raw text (still logged/available
        // via err.message, just not what's shown) — never invented,
        // wording matches api/book.js's paymentStatusPending contract.
        var pendingMessage =
          'Your payment status is being verified. Please do not submit another payment. If your booking is confirmed, we’ll process it automatically. If you need help, call or text 303-990-1812.';
        showError(err && err.paymentStatusPending ? pendingMessage : err && err.isServerMessage && err.message ? err.message : (err && err.message) || GENERIC_ERROR);
        payAndBookBtn.textContent = 'Pay & Book Now';

        if (err && err.retryWithNewPaymentIntent) {
          // Set ONLY when api/book.js positively confirmed this exact
          // PaymentIntent is dead (it just cancelled it, or Stripe's own
          // retrieved status was already "canceled") — never inferred from
          // "the server said no." Reusing the same idempotencyKey for a
          // retry against a confirmed-dead intent would hit Stripe's own
          // idempotent-response cache on the next paymentIntents.create()
          // call and hand back that exact same dead PaymentIntent, which
          // confirmPayment() can never complete
          // (payment_intent_unexpected_state) — so this specific, confirmed
          // case needs a fresh PaymentIntent under a fresh idempotency key.
          paymentBackBtn.disabled = false;
          state.paymentIntentId = null;
          state.stripeElements = null;
          state.idempotencyKey = newIdempotencyKey();
          if (paymentElement) {
            paymentElement.unmount();
            paymentElement = null;
          }
          initPaymentElement(); // mints a fresh PaymentIntent + Elements; manages payAndBookBtn.disabled itself
        } else if (err && err.isServerMessage) {
          // The finalize POST reached the server and came back with an
          // outcome that is NOT confirmed-dead — a still-in-flight
          // concurrent duplicate, a timed-out capture of unknown result
          // (error_pending_review), or any other non-2xx that didn't
          // positively confirm cancellation. Critically: by definition,
          // stripe.confirmPayment() already succeeded once against THIS
          // PaymentIntent to reach the finalize call at all — its Stripe-side
          // status could now be requires_capture, succeeded, canceled, or
          // something else entirely, and calling confirmPayment() on it a
          // second time can itself throw payment_intent_unexpected_state,
          // independent of whatever the server-side outcome was (this is
          // exactly what was observed during staging). So this is NOT the
          // same as the purely-client-side case below: simply re-enabling
          // Pay & Book Now here would let the customer trigger that same
          // failure again. Nor is it safe to mint a fresh PaymentIntent
          // automatically (see api/book.js's handleDumpsterRentalBooking()
          // per-branch audit — several of these outcomes may still resolve
          // to a real charge on their own). The only correct move is to lock
          // the payment panel for the rest of this page load: disable both
          // buttons and unmount the Payment Element, so neither a fresh
          // PaymentIntent nor a second confirmPayment() call is reachable
          // from here. Starting over requires a full page reload, which is
          // a genuinely new attempt (new idempotencyKey, new PaymentIntent)
          // — never a continuation of this stuck one.
          state.paymentLocked = true;
          payAndBookBtn.disabled = true;
          paymentBackBtn.disabled = true;
          if (paymentElement) {
            paymentElement.unmount();
            paymentElement = null;
          }
        } else {
          // Purely client-side rejection — Stripe.js's own inline
          // validation, or a decline confirmPayment() itself surfaces —
          // before any server call was ever made (isServerMessage unset).
          // confirmPayment() never succeeded for this attempt, so the same
          // PaymentIntent/Elements remain safely retryable: the customer
          // can just correct their card details and click Pay again,
          // without losing any progress or waiting on a fresh round trip.
          paymentBackBtn.disabled = false;
          payAndBookBtn.disabled = false;
        }
      });
  });

  goToStep(1);
});
