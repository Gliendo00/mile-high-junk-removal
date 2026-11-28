// Review message generator — shown as the second step of the shared
// "Mark Job Completed" sheet (admin/job-closeout.js), right after the job's
// status has been saved as completed.
//
// It builds a ready-to-send Google review request from the job's own
// details (client first name, service, city), lets the user edit it, and
// hands it off to the user's own phone/email app (Copy, Text, Email).
// Nothing is ever sent automatically: this file never sends a message.
// The only write it makes is the user's explicit "Mark request sent" tap,
// which uses the SAME endpoint as the job page's existing "Review request"
// checkbox (PATCH /api/admin/booking?resource=review-request, action
// 'send'), so the star badges and the job page stay in sync.
//
// Same DOM discipline as every other admin script: textContent only, never
// innerHTML/insertAdjacentHTML/document.write.
window.AdminReviewMessage = (function () {
  // The link customers tap to leave a review: the "Ask for reviews" share
  // link from Google Business Profile (supplied by the owner 2026-11-28).
  // It opens the "write a review" box directly. It stays the same unless
  // the Business Profile itself is deleted/replaced; if Google ever shows a
  // different link under "Ask for reviews", paste the new one here.
  var REVIEW_LINK = 'https://g.page/r/CSpNWaNE29XGEAE/review';
  var BUSINESS_NAME = 'Mile High Junk Removal';

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  // "Junk Removal" -> "junk removal"; empty/unknown -> "".
  function serviceText(label) {
    var s = String(label || '').trim();
    if (!s || /^(other|not sure)/i.test(s)) return '';
    return s.toLowerCase();
  }

  function cleanName(name) {
    var s = String(name || '').trim().split(/\s+/)[0] || '';
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  }

  // The thank-you offer. Terms from the owner (2026-11-28): 10% off the
  // next service, usable by the client OR a friend, no code (they mention
  // the message when booking), no expiration.
  // Google's review policy forbids incentives FOR reviews, so the offer is
  // always worded as a thank-you for the job itself, given whether or not a
  // review is left, and never phrased as a reward for reviewing.
  var OFFER_TEXT =
    'As a thank-you for choosing us (no review needed), you or a friend can get 10% off your next service. ' +
    'Just mention this message when you book.';

  // Each template gets { name, service, city, link, offer } and returns the
  // text; `offer` is '' when the offer is switched off.
  var NL = String.fromCharCode(10);
  var BLANK = NL + NL;
  var TEMPLATES = [
    {
      label: 'Friendly',
      build: function (d) {
        return (
          'Hi' + (d.name ? ' ' + d.name : '') + ', thanks for choosing ' + BUSINESS_NAME +
          (d.service ? ' for your ' + d.service : '') +
          (d.city ? ' in ' + d.city : '') + ' today! ' +
          'If you have a minute, a quick Google review would mean a lot to our small local team: ' +
          d.link + (d.offer ? BLANK + d.offer : '') + BLANK + 'Thanks again!'
        );
      },
    },
    {
      label: 'Short text',
      build: function (d) {
        return (
          'Hi' + (d.name ? ' ' + d.name : '') + ', thanks again for having us out today! ' +
          'Would you mind leaving us a quick Google review? ' + d.link +
          (d.offer ? BLANK + d.offer : '') +
          NL + '- ' + BUSINESS_NAME
        );
      },
    },
    {
      label: 'Detailed',
      build: function (d) {
        return (
          'Hi' + (d.name ? ' ' + d.name : '') + ',' + BLANK +
          'Thank you for trusting ' + BUSINESS_NAME +
          (d.service ? ' with your ' + d.service : '') +
          (d.city ? ' in ' + d.city : '') + '. We hope everything went smoothly. ' +
          'Reviews help other folks around Denver find a crew they can count on, so if you have a moment, ' +
          'we would really appreciate you sharing how it went:' + BLANK + d.link + BLANK +
          (d.offer ? d.offer + BLANK : '') +
          'If anything was not right, just reply here and we will make it right.' + BLANK +
          'Thanks,' + NL + BUSINESS_NAME
        );
      },
    },
  ];

  // Pure: job details in, message text out. Exposed for reuse/testing.
  // options: { includeOffer (default true) }
  function generate(details, templateIndex, options) {
    details = details || {};
    options = options || {};
    var t = TEMPLATES[((templateIndex || 0) % TEMPLATES.length + TEMPLATES.length) % TEMPLATES.length];
    return t.build({
      name: cleanName(details.firstName),
      service: serviceText(details.serviceLabel),
      city: String(details.city || '').trim(),
      link: REVIEW_LINK,
      offer: options.includeOffer === false ? '' : OFFER_TEXT,
    });
  }

  function buildSmsHref(phone, text) {
    var digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return null;
    var to = digits.length === 10 ? '+1' + digits : '+' + digits;
    // "?&body=" is the form both iOS and Android Messages accept.
    return 'sms:' + to + '?&body=' + encodeURIComponent(text);
  }

  function buildMailtoHref(email, text) {
    var addr = String(email || '').trim();
    if (!addr || addr.indexOf('@') === -1) return null;
    return 'mailto:' + encodeURIComponent(addr).replace(/%40/g, '@') +
      '?subject=' + encodeURIComponent('Thanks from ' + BUSINESS_NAME) +
      '&body=' + encodeURIComponent(text);
  }

  function copyText(text, textarea) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        textarea.select();
        var ok = document.execCommand('copy');
        if (ok) resolve(); else reject(new Error('copy failed'));
      } catch (e) { reject(e); }
    });
  }

  function markRequestSent(bookingId) {
    return adminFetch('/api/admin/booking?resource=review-request', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bookingId, action: 'send' }),
    }).then(function (res) {
      if (res.status === 401) {
        window.location.href = '/admin/login/';
        return null;
      }
      return res
        .json()
        .catch(function () { return null; })
        .then(function (body) {
          // 409 = already marked sent (e.g. from the job page): treat as done.
          if (res.status === 409) return { alreadySent: true };
          if (!res.ok) throw new Error((body && body.error) || 'Could not mark the review request as sent.');
          return body;
        });
    });
  }

  // Renders the generator into `container` (the closeout sheet).
  // opts: { bookingId, customer: { firstName, phone, email, reviewStatus },
  //         serviceLabel, city, alreadySentAt, onSent(sentAt), onDone() }
  function render(container, opts) {
    opts = opts || {};
    var customer = opts.customer || {};
    var templateIndex = 0;
    var includeOffer = true;
    function regenerate() {
      textarea.value = generate(details, templateIndex, { includeOffer: includeOffer });
      refreshLinks();
    }

    container.appendChild(el('div', 'admin-sheet-title', 'Ask for a Google Review'));
    container.appendChild(el(
      'p',
      'admin-row-value',
      'Job marked completed. Here is a review request you can edit and send from your phone. Nothing is sent automatically.'
    ));

    if (customer.reviewStatus === 'received') {
      container.appendChild(el('div', 'admin-review-msg-note', 'This client has already left a review.'));
    }

    var statusBox = el('div', 'admin-alert');
    container.appendChild(statusBox);
    function showStatus(msg, isError) {
      statusBox.className = 'admin-alert ' + (isError ? 'admin-alert-error' : 'admin-alert-success') + ' is-visible';
      statusBox.textContent = msg;
    }

    var styleRow = el('div', 'admin-review-msg-styles');
    var styleButtons = [];
    TEMPLATES.forEach(function (t, i) {
      var b = el('button', 'admin-btn admin-btn-outline admin-btn-sm', t.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', i === 0 ? 'true' : 'false');
      b.addEventListener('click', function () {
        templateIndex = i;
        styleButtons.forEach(function (sb, j) { sb.setAttribute('aria-pressed', j === i ? 'true' : 'false'); });
        regenerate();
      });
      styleButtons.push(b);
      styleRow.appendChild(b);
    });
    container.appendChild(styleRow);

    var details = { firstName: customer.firstName, serviceLabel: opts.serviceLabel, city: opts.city };
    var textarea = document.createElement('textarea');
    textarea.rows = 7;
    textarea.className = 'admin-review-msg-text';
    textarea.setAttribute('aria-label', 'Review request message');
    textarea.value = generate(details, templateIndex, { includeOffer: includeOffer });

    // Switching the offer (or the style) rebuilds the message, replacing
    // any manual edits — same as picking a different style.
    var offerLabel = el('label', 'admin-review-msg-offer');
    var offerBox = document.createElement('input');
    offerBox.type = 'checkbox';
    offerBox.checked = true;
    offerBox.addEventListener('change', function () {
      includeOffer = offerBox.checked;
      regenerate();
    });
    offerLabel.appendChild(offerBox);
    offerLabel.appendChild(document.createTextNode(' Include 10% off thank-you (for them or a friend)'));
    container.appendChild(offerLabel);

    var field = el('div', 'admin-field');
    field.appendChild(textarea);
    container.appendChild(field);

    var sendRow = el('div', 'admin-duplicate-card-actions');
    container.appendChild(sendRow);

    var copyBtn = el('button', 'admin-btn admin-btn-primary', 'Copy');
    copyBtn.type = 'button';
    sendRow.appendChild(copyBtn);

    var smsLink = el('a', 'admin-btn admin-btn-outline', 'Text');
    sendRow.appendChild(smsLink);
    var emailLink = el('a', 'admin-btn admin-btn-outline', 'Email');
    sendRow.appendChild(emailLink);

    function setLink(a, href, missingTitle) {
      if (href) {
        a.href = href;
        a.removeAttribute('aria-disabled');
        a.removeAttribute('title');
      } else {
        a.removeAttribute('href');
        a.setAttribute('aria-disabled', 'true');
        a.title = missingTitle;
      }
    }
    function refreshLinks() {
      setLink(smsLink, buildSmsHref(customer.phone, textarea.value), 'No phone number on file');
      setLink(emailLink, buildMailtoHref(customer.email, textarea.value), 'No email on file');
      if (!customer.email) emailLink.style.display = 'none';
    }
    textarea.addEventListener('input', refreshLinks);
    refreshLinks();

    copyBtn.addEventListener('click', function () {
      copyText(textarea.value, textarea).then(
        function () { showStatus('Message copied.', false); },
        function () { showStatus('Could not copy. Select the text and copy it manually.', true); }
      );
    });

    var footer = el('div', 'admin-duplicate-card-actions');
    container.appendChild(footer);

    var markBtn = el('button', 'admin-btn admin-btn-outline', 'Mark request sent');
    markBtn.type = 'button';
    footer.appendChild(markBtn);
    function setMarked(text) {
      markBtn.disabled = true;
      markBtn.textContent = text;
    }
    if (opts.alreadySentAt) setMarked('Request already marked sent');

    markBtn.addEventListener('click', function () {
      markBtn.disabled = true;
      markBtn.textContent = 'Saving…';
      markRequestSent(opts.bookingId)
        .then(function (body) {
          if (!body) return;
          setMarked('Request marked sent');
          showStatus(body.alreadySent ? 'This review request was already marked sent.' : 'Review request marked sent.', false);
          if (opts.onSent) opts.onSent(body.reviewRequestSentAt || null);
        })
        .catch(function (err) {
          markBtn.disabled = false;
          markBtn.textContent = 'Mark request sent';
          showStatus((err && err.message) || 'Could not mark the review request as sent.', true);
        });
    });

    var doneBtn = el('button', 'admin-btn admin-btn-outline', 'Done');
    doneBtn.type = 'button';
    doneBtn.addEventListener('click', function () {
      if (opts.onDone) opts.onDone();
    });
    footer.appendChild(doneBtn);

    return { textarea: textarea };
  }

  return { render: render, generate: generate, REVIEW_LINK: REVIEW_LINK, OFFER_TEXT: OFFER_TEXT };
})();
