// Schedule header "+ New Job" / "+ Past Job" follow the selected day instead
// of always opening on today. Runs admin/schedule.js's own setHeaderJobDate()
// block in a vm with stub links, plus source checks for its call sites.
// Run with: node tests/schedule-header-job-date.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const schedule = fs.readFileSync('admin/schedule.js', 'utf8').replace(/\r\n/g, '\n');
const calendar = fs.readFileSync('admin/calendar-views.js', 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync('admin/index.html', 'utf8');

const start = schedule.indexOf('  var headerNewJob');
const end = schedule.indexOf('  window.AdminScheduleJobLinks = { setDate: setHeaderJobDate };');
assert(start > 0 && end > start, 'setHeaderJobDate block present');
const block = schedule.slice(start, end + '  window.AdminScheduleJobLinks = { setDate: setHeaderJobDate };'.length);

const links = {'header-new-job': {href: '/admin/booking-new/'}, 'header-past-job': {href: '/admin/booking-past/'}};
const context = vm.createContext({window: {}, document: {getElementById: id => links[id]}, Intl, Date});
vm.runInContext("var HISTORICAL_FLOOR_ISO = '2026-01-01';\n" + block, context);
const setDate = context.window.AdminScheduleJobLinks.setDate;

const parts = {};
new Intl.DateTimeFormat('en-US', {timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit'})
  .formatToParts(new Date()).forEach(p => { parts[p.type] = p.value; });
const today = `${parts.year}-${parts.month}-${parts.day}`;
function shift(iso, days) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
const future = shift(today, 5), past = shift(today, -3);
const newJob = () => links['header-new-job'].href, pastJob = () => links['header-past-job'].href;

setDate(future);
assert.equal(newJob(), '/admin/booking-new/?date=' + future, 'Future selected day opens New Job on that day');
assert.equal(pastJob(), '/admin/booking-past/', 'Past Job ignores a future day');
setDate(today);
assert.equal(newJob(), '/admin/booking-new/?date=' + today);
assert.equal(pastJob(), '/admin/booking-past/?date=' + today, 'Today is valid for both forms');
if (past >= '2026-01-01') {
  setDate(past);
  assert.equal(newJob(), '/admin/booking-new/', 'New Job ignores a past day');
  assert.equal(pastJob(), '/admin/booking-past/?date=' + past, 'Past selected day opens Past Job on that day');
}
setDate('2025-12-31');
assert.equal(pastJob(), '/admin/booking-past/', 'Before the historical floor stays plain');
setDate(null);
assert.equal(newJob(), '/admin/booking-new/', 'No selected day resets New Job');
assert.equal(pastJob(), '/admin/booking-past/', 'No selected day resets Past Job');
setDate('not-a-date');
assert.equal(newJob(), '/admin/booking-new/', 'Garbage never reaches the URL');

// Wiring: header ids, the day tabs/day-nav, and Week/Month day selection.
assert(html.includes('id="header-new-job"') && html.includes('id="header-past-job"'), 'Header links have ids');
assert(/activeDateIso = body\.startDate;\n\s*setHeaderJobDate\(activeDateIso\);/.test(schedule), 'Day results update the header');
assert(/function showQuickExpenseFor\(iso\) \{[^}]*AdminScheduleJobLinks\.setDate\(iso\)/.test(calendar), 'Week/Month day selection updates the header');
assert(/function hideQuickExpense\(\) \{[^}]*AdminScheduleJobLinks\.setDate\(null\)/.test(calendar), 'No selected day resets the header');
console.log('PASS: header New/Past Job follow the selected day, ranges, resets and wiring.');
