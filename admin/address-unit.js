// Unit / Apt number for CRM address forms.
//
// Adds an optional "Unit / Apt" box right under a Street Address input and
// folds it into the single street-address line the CRM already stores
// (bookings.service_address, estimates.service_address, customers.address),
// e.g. "123 Main St, Apt 4B". No new database column: every screen, invoice
// and maps link that already shows the street line shows the unit too.
//
// Usage:
//   var unit = window.AdminAddressUnit.attach(streetInput);
//   unit.set(savedAddress);   // split a saved line back into street + unit
//   payload.address = unit.value();  // street + unit, ready to save
//
// attach() also splits whatever the street input already holds, so a form
// that pre-fills the street before attaching needs no extra call.
(function () {
  'use strict';

  var KEYWORD = '(?:apt|apartment|unit|ste|suite|lot|bldg|building|fl|floor|rm|room|spc|space|trlr|trailer)';
  // Trailing unit at the end of a street line: "..., Apt 4B", "... Unit 12",
  // "... #305", "..., Ste. 200", "... Apt B". The unit itself must contain a
  // digit or be a single letter, so street names like "500 Suite Ave" are
  // never mistaken for a unit.
  var TRAILING_UNIT_RE = new RegExp(
    '^(.+?)(?:\\s*,\\s*|\\s+)((?:' + KEYWORD + '\\.?\\s*#?\\s*|#\\s*)(?:[a-z0-9-]*\\d[a-z0-9-]*|[a-z]))$',
    'i'
  );
  var HAS_PREFIX_RE = new RegExp('^(?:' + KEYWORD + '\\b|#)', 'i');

  function split(full) {
    var text = (full || '').trim();
    var m = text.match(TRAILING_UNIT_RE);
    if (!m) return { street: text, unit: '' };
    return { street: m[1].trim(), unit: m[2].trim() };
  }

  // "4B" -> "Unit 4B"; "Apt 4B" / "#4B" / "Suite 200" stay as typed.
  function formatUnit(unit) {
    var u = (unit || '').trim();
    if (!u) return '';
    return HAS_PREFIX_RE.test(u) ? u : 'Unit ' + u;
  }

  function combine(street, unit) {
    var parts = split(street);
    var u = formatUnit(unit) || parts.unit;
    if (!parts.street) return u;
    return u ? parts.street + ', ' + u : parts.street;
  }

  function attach(streetInput) {
    if (!streetInput) return null;

    var field = document.createElement('div');
    field.className = 'admin-field';
    var input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.maxLength = 30;
    input.placeholder = 'e.g. Apt 4B';
    input.id = (streetInput.id || 'address') + '-unit';
    var label = document.createElement('label');
    label.setAttribute('for', input.id);
    label.textContent = 'Unit / Apt (optional)';
    field.appendChild(label);
    field.appendChild(input);

    // Insert after the street input's own field wrapper (or after the input
    // itself when it has none).
    var anchor = streetInput.closest('.admin-field') || streetInput;
    anchor.parentNode.insertBefore(field, anchor.nextSibling);

    function set(full) {
      var parts = split(full);
      streetInput.value = parts.street;
      input.value = parts.unit;
    }

    if (streetInput.value) set(streetInput.value);

    return {
      input: input,
      set: set,
      value: function () { return combine(streetInput.value, input.value); },
    };
  }

  window.AdminAddressUnit = { attach: attach, split: split, combine: combine };
})();
