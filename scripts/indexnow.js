#!/usr/bin/env node
// IndexNow submitter for www.milehighjunkremoval.net.
//
// Spec: https://www.indexnow.org/documentation
//
// Two ways to pick URLs:
//   --from=<sha> --to=<sha>  Compare two commits. Submits only sitemap URLs
//                            that were added, removed, or whose page content
//                            meaningfully changed between the two commits.
//                            Used by .github/workflows/indexnow.yml after each
//                            successful Vercel Production deployment.
//   --urls-file=<path>       Submit an explicit, reviewed list (one URL per
//                            line, # comments allowed). Used for the one-time
//                            initial submission.
//
// Nothing is sent unless --submit is passed. Without it the run is a dry run:
// it prints the URLs and the request body it would send.
//
// Other flags:
//   --verify-key             Before submitting, fetch the live key file and
//                            check its contents. Skip the submission if it
//                            does not match.
//   --log=<path>             Write a JSON log of the run (URLs, reasons,
//                            HTTP status, response body).
//
// Exit code is 0 for dry runs and for IndexNow API failures, because the
// site deployment has already finished and must not be marked as failed.
// It is non-zero only for usage errors (bad flags, unreadable input).

"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const CONFIG = Object.freeze({
  endpoint: "https://api.indexnow.org/indexnow",
  host: "www.milehighjunkremoval.net",
  origin: "https://www.milehighjunkremoval.net",
  key: "8081c1050321424eb5f0817f796e9385",
  keyLocation: "https://www.milehighjunkremoval.net/8081c1050321424eb5f0817f796e9385.txt",
  maxUrlsPerRequest: 10000,
});

// Never submitted, even if a file under them changes.
const EXCLUDED_PREFIXES = ["admin/", "api/", "invoice/", "agent/", "tests/", "docs/", "scripts/", "sql/", ".github/"];

const RESPONSE_MEANINGS = {
  200: "OK: URLs submitted",
  202: "Accepted: URLs received, key validation pending",
  400: "Bad request: invalid format",
  403: "Forbidden: key not valid (key file not found or key not in file)",
  422: "Unprocessable: URLs do not belong to the host, or key does not match",
  429: "Too many requests: possible spam, wait before retrying",
};

// ---------------------------------------------------------------- helpers

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function collapse(s) {
  return s.replace(/\s+/g, " ").trim();
}

function parseSitemap(xml) {
  const urls = new Set();
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/g;
  let m;
  while ((m = re.exec(xml || ""))) urls.add(decodeEntities(m[1]));
  return urls;
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeEntities(m[2] !== undefined ? m[2] : m[3]) : null;
}

function findTags(html, tagName) {
  return html.match(new RegExp(`<${tagName}\\b[^>]*>`, "gi")) || [];
}

function extractCanonical(html) {
  for (const tag of findTags(html, "link")) {
    const rel = (attr(tag, "rel") || "").toLowerCase().split(/\s+/);
    if (rel.includes("canonical")) return attr(tag, "href");
  }
  return null;
}

function extractMeta(html, name) {
  for (const tag of findTags(html, "meta")) {
    if ((attr(tag, "name") || "").toLowerCase() === name) return attr(tag, "content") || "";
  }
  return "";
}

// What a search engine would care about on the page. Layout, CSS, scripts and
// the shared site header/nav/footer are left out, so a class rename or a
// sitewide menu edit does not count as a change to every page.
function contentFingerprint(html) {
  if (!html) return null;
  const title = (html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [, ""])[1];
  const jsonLd = [];
  const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = ldRe.exec(html))) jsonLd.push(collapse(m[1]));

  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  let body = mainMatch ? mainMatch[1] : (html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i) || [, html])[1];
  if (!mainMatch) {
    body = body
      .replace(/<header\b[\s\S]*?<\/header>/gi, " ")
      .replace(/<footer\b[\s\S]*?<\/footer>/gi, " ");
  }
  // Image alt text is content; keep it before tags are stripped.
  body = body.replace(/<img\b[^>]*>/gi, (tag) => ` ${attr(tag, "alt") || ""} `);
  // Link targets are content (internal linking matters for SEO).
  body = body.replace(/<a\b[^>]*>/gi, (tag) => ` [${attr(tag, "href") || ""}] `);
  const text = collapse(
    decodeEntities(
      body
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
    )
  );

  return JSON.stringify({
    title: collapse(decodeEntities(title)),
    description: collapse(extractMeta(html, "description")),
    robots: collapse(extractMeta(html, "robots")).toLowerCase(),
    canonical: extractCanonical(html),
    jsonLd,
    text,
  });
}

function isPageFile(file) {
  if (!file.endsWith(".html")) return false;
  if (file === "404.html") return false;
  return !EXCLUDED_PREFIXES.some((p) => file.startsWith(p));
}

// The URL a page file is served at (before its canonical tag is considered).
function fileToUrl(file) {
  if (file === "index.html") return `${CONFIG.origin}/`;
  if (file.endsWith("/index.html")) return `${CONFIG.origin}/${file.slice(0, -"index.html".length)}`;
  return `${CONFIG.origin}/${file}`;
}

function isOwnUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.host === CONFIG.host;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- git

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function makeGitReader(cwd) {
  return {
    show(sha, file) {
      try {
        return git(["show", `${sha}:${file}`], cwd);
      } catch {
        return null;
      }
    },
    diffNameStatus(from, to) {
      const out = git(["diff", "--name-status", "--no-renames", from, to], cwd);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [status, file] = line.split("\t");
          return { status: status[0], file };
        });
    },
  };
}

// ---------------------------------------------------------------- change detection

// Returns [{url, reason, file?}] for URLs that should be submitted when the
// site moves from commit `from` to commit `to`.
function computeChangedUrls(reader, from, to) {
  const oldSitemap = parseSitemap(reader.show(from, "sitemap.xml"));
  const newSitemap = parseSitemap(reader.show(to, "sitemap.xml"));
  const out = new Map();
  const add = (url, reason, file) => {
    if (!url || !isOwnUrl(url) || out.has(url)) return;
    out.set(url, file ? { url, reason, file } : { url, reason });
  };

  for (const url of newSitemap) if (!oldSitemap.has(url)) add(url, "added to sitemap");
  for (const url of oldSitemap) if (!newSitemap.has(url)) add(url, "removed from sitemap");

  for (const { status, file } of reader.diffNameStatus(from, to)) {
    if (!isPageFile(file)) continue;
    const oldHtml = status === "A" ? null : reader.show(from, file);
    const newHtml = status === "D" ? null : reader.show(to, file);
    const oldUrl = oldHtml ? extractCanonical(oldHtml) || fileToUrl(file) : null;
    const newUrl = newHtml ? extractCanonical(newHtml) || fileToUrl(file) : null;

    if (!newHtml) {
      // Deleted page: tell engines so they recrawl and see the 404/redirect.
      if (oldUrl && oldSitemap.has(oldUrl)) add(oldUrl, "page deleted", file);
      continue;
    }
    if (!newSitemap.has(newUrl)) continue; // not an indexable page (noindex, alias, etc.)
    if (!oldHtml) {
      add(newUrl, "page added", file);
      continue;
    }
    if (contentFingerprint(oldHtml) !== contentFingerprint(newHtml)) {
      add(newUrl, "content changed", file);
    }
    if (oldUrl !== newUrl && oldSitemap.has(oldUrl)) add(oldUrl, "canonical moved", file);
  }
  return [...out.values()];
}

function readUrlsFile(file) {
  const urls = [];
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (!isOwnUrl(line)) throw new Error(`Not a https://${CONFIG.host} URL: ${line}`);
    if (!urls.some((u) => u.url === line)) urls.push({ url: line, reason: "initial submission list" });
  }
  return urls;
}

// ---------------------------------------------------------------- HTTP

async function verifyLiveKey(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${CONFIG.keyLocation}?t=${Date.now()}`, { redirect: "manual" });
    const body = (await res.text()).trim();
    return { ok: res.status === 200 && body === CONFIG.key, status: res.status, body: body.slice(0, 200) };
  } catch (err) {
    return { ok: false, status: null, body: String(err && err.message) };
  }
}

function buildPayload(urlList) {
  return { host: CONFIG.host, key: CONFIG.key, keyLocation: CONFIG.keyLocation, urlList };
}

async function submit(urlList, fetchImpl = fetch) {
  const results = [];
  for (let i = 0; i < urlList.length; i += CONFIG.maxUrlsPerRequest) {
    const batch = urlList.slice(i, i + CONFIG.maxUrlsPerRequest);
    const started = new Date().toISOString();
    try {
      const res = await fetchImpl(CONFIG.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(buildPayload(batch)),
      });
      const body = await res.text();
      results.push({
        started,
        urlCount: batch.length,
        status: res.status,
        meaning: RESPONSE_MEANINGS[res.status] || "Unexpected response",
        retryAfter: res.headers && res.headers.get ? res.headers.get("retry-after") : null,
        body: body.slice(0, 2000),
        ok: res.status === 200 || res.status === 202,
      });
    } catch (err) {
      results.push({ started, urlCount: batch.length, status: null, meaning: "Network error", body: String(err && err.message), ok: false });
    }
  }
  return results;
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const args = {};
  for (const a of argv) {
    const m = a.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m) throw new Error(`Unknown argument: ${a}`);
    args[m[1]] = m[2] === undefined ? true : m[2];
  }
  return args;
}

function notice(kind, msg) {
  // GitHub Actions annotations; plain text elsewhere.
  if (process.env.GITHUB_ACTIONS) console.log(`::${kind}::${msg}`);
  else console.log(`[${kind}] ${msg}`);
}

async function main(argv, { fetchImpl = fetch, cwd = process.cwd() } = {}) {
  const args = parseArgs(argv);
  const log = { at: new Date().toISOString(), mode: null, dryRun: !args.submit, urls: [], key: null, requests: [] };

  let urls;
  if (args["urls-file"]) {
    log.mode = "urls-file";
    urls = readUrlsFile(path.resolve(cwd, args["urls-file"]));
  } else if (args.from && args.to) {
    log.mode = "diff";
    log.from = args.from;
    log.to = args.to;
    urls = computeChangedUrls(makeGitReader(cwd), args.from, args.to);
  } else {
    throw new Error("Pass --from=<sha> --to=<sha>, or --urls-file=<path>.");
  }
  log.urls = urls;

  console.log(`IndexNow: ${urls.length} URL(s) selected (${log.mode}${log.mode === "diff" ? ` ${args.from.slice(0, 7)}..${args.to.slice(0, 7)}` : ""})`);
  for (const u of urls) console.log(`  ${u.url}  (${u.reason}${u.file ? `: ${u.file}` : ""})`);

  // log.outcome tells the workflow whether this commit is now fully reported:
  //   nothing | submitted  -> yes (the workflow may mark the commit as done)
  //   dry-run | key-mismatch | failed -> no (the next run includes these URLs again)
  const finish = (code, outcome) => {
    log.outcome = outcome;
    if (args.log) fs.writeFileSync(path.resolve(cwd, args.log), JSON.stringify(log, null, 2));
    return code;
  };

  if (urls.length === 0) {
    console.log("IndexNow: nothing to submit.");
    return finish(0, "nothing");
  }

  if (args["verify-key"]) {
    log.key = await verifyLiveKey(fetchImpl);
    console.log(`IndexNow: live key file ${CONFIG.keyLocation} -> HTTP ${log.key.status}, ${log.key.ok ? "matches" : "DOES NOT match"}`);
    if (!log.key.ok) {
      notice("warning", "IndexNow key file is not live or does not match; submission skipped.");
      return finish(0, "key-mismatch");
    }
  }

  const urlList = urls.map((u) => u.url);
  if (!args.submit) {
    console.log("IndexNow: DRY RUN, nothing sent. Request that would be sent:");
    console.log(`  POST ${CONFIG.endpoint}`);
    console.log(JSON.stringify(buildPayload(urlList), null, 2).replace(/^/gm, "  "));
    return finish(0, "dry-run");
  }

  log.requests = await submit(urlList, fetchImpl);
  for (const r of log.requests) {
    const line = `IndexNow: HTTP ${r.status} (${r.meaning}) for ${r.urlCount} URL(s)${r.body ? `; body: ${r.body}` : ""}`;
    console.log(line);
    if (!r.ok) notice("warning", line);
  }
  return finish(0, log.requests.every((r) => r.ok) ? "submitted" : "failed");
}

module.exports = {
  CONFIG,
  RESPONSE_MEANINGS,
  parseSitemap,
  extractCanonical,
  contentFingerprint,
  isPageFile,
  fileToUrl,
  computeChangedUrls,
  readUrlsFile,
  buildPayload,
  submit,
  verifyLiveKey,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      console.error(`IndexNow: ${err.message}`);
      process.exitCode = 2;
    });
}
