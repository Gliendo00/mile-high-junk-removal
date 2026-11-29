// Regression test: a city page's own headings, title and meta description
// must not name a DIFFERENT city with a page of its own.
//
// Why this exists: on 2026-11-14 (commit e968032) the Brighton and Commerce
// City pages were built from the Castle Rock page and shipped with the
// heading "Services available in Castle Rock". Deploy checks at the time
// confirmed HTTP 200s, byte-identical files and styled layouts, but nothing
// read the words, so the copied city name went live for two weeks until an
// outside audit spotted it.
//
// Scope: title, meta description and every <h1>-<h6> on each city page.
// Body text, links and the "Other areas we work in" link list are allowed
// to name nearby cities on purpose and are not checked here. Denver is
// allowed everywhere because "Denver metro" is the business's real service
// area wording, not a copy-paste leftover.
//
// Reads local HTML only; no network calls.
// Run with:  node tests/city-page-heading-identity.test.js

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const businessProfile = require("../agent/lib/business-profile.js");

const SITE_DIR = path.join(__dirname, "..");
const ALWAYS_ALLOWED = new Set(["Denver"]);

const cities = businessProfile.getCitiesWithPages();
assert.ok(cities.length >= 17, "expected at least 17 city pages in business-profile.json");

function decode(s) {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function surfaces(html) {
  const out = [];
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title) out.push(["title", decode(title[1])]);
  const desc = html.match(/<meta\s+name="description"\s+content="([^"]*)"/i);
  if (desc) out.push(["meta description", decode(desc[1])]);
  for (const m of html.matchAll(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    out.push([m[1].toLowerCase(), decode(m[2])]);
  }
  return out;
}

const failures = [];
let checked = 0;

for (const city of cities) {
  const file = businessProfile.cityPageFile(city.slug);
  const html = fs.readFileSync(path.join(SITE_DIR, file), "utf8");
  const others = cities
    .map((c) => c.name)
    .filter((name) => name !== city.name && !ALWAYS_ALLOWED.has(name));

  for (const [where, text] of surfaces(html)) {
    for (const other of others) {
      const re = new RegExp("\\b" + other.replace(/ /g, "\\s+") + "\\b", "i");
      if (re.test(text)) failures.push(`${file}: ${where} names "${other}": "${text}"`);
    }
    checked++;
  }
}

assert.ok(checked > cities.length * 5, "expected to check several headings per city page");

if (failures.length) {
  console.error("FAIL - city pages name the wrong city:\n  " + failures.join("\n  "));
  process.exit(1);
}

console.log(`PASS - ${cities.length} city pages, ${checked} titles/descriptions/headings name only their own city.`);
