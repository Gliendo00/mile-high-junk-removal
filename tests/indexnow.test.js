// Tests for IndexNow (scripts/indexnow.js, scripts/indexnow-previous-deploy.js,
// .github/workflows/indexnow.yml and the public key file).
// No real network calls: every HTTP request goes to a fake fetch.
//
// Run with:  node tests/indexnow.test.js

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const lib = require("../scripts/indexnow.js");
const { findPreviousProductionSha } = require("../scripts/indexnow-previous-deploy.js");
const { productionDeployState, waitForProductionDeploy } = require("../scripts/indexnow-wait-deploy.js");
const { findBaseline, markReported } = require("../scripts/indexnow-baseline.js");

let failures = 0;
const queue = [];
function test(name, fn) {
  queue.push(() =>
    Promise.resolve()
      .then(fn)
      .then(
        () => console.log(`  ok  ${name}`),
        (err) => {
          failures++;
          console.log(`  FAIL ${name}\n       ${err && err.stack}`);
        }
      )
  );
}

const ORIGIN = "https://www.milehighjunkremoval.net";
const KEY = "8081c1050321424eb5f0817f796e9385";

function page({ title = "T", desc = "D", canonical, main = "<p>Hello</p>", header = "<nav>Menu</nav>", footer = "Footer", ld = "{}" }) {
  return `<!DOCTYPE html><html><head><title>${title}</title>
<meta name="description" content="${desc}">
${canonical ? `<link rel="canonical" href="${canonical}">` : ""}
<script type="application/ld+json">${ld}</script>
<link rel="stylesheet" href="styles.css?v=1"></head><body>
<header class="nav">${header}</header><main id="main">${main}</main><footer>${footer}</footer>
<script>var x=1;</script></body></html>`;
}

function sitemap(urls) {
  return `<?xml version="1.0"?><urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
}

// Fake git: commits are {file: content} maps.
function fakeReader(commits) {
  return {
    show: (sha, file) => (file in commits[sha] ? commits[sha][file] : null),
    diffNameStatus(from, to) {
      const a = commits[from];
      const b = commits[to];
      const out = [];
      for (const f of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (!(f in a)) out.push({ status: "A", file: f });
        else if (!(f in b)) out.push({ status: "D", file: f });
        else if (a[f] !== b[f]) out.push({ status: "M", file: f });
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- key file

test("key file exists at the site root and contains exactly the key", () => {
  const buf = fs.readFileSync(path.join(ROOT, `${KEY}.txt`));
  assert.strictEqual(buf.toString("utf8").trim(), KEY);
  assert.ok(!buf.toString("utf8").startsWith("﻿"), "no BOM");
  assert.ok(/^[a-zA-Z0-9-]{8,128}$/.test(KEY), "key format per IndexNow spec");
});

test("vercel.json has no rewrite/redirect that would capture the key file", () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));
  for (const r of [...(vercel.redirects || []), ...(vercel.rewrites || [])]) {
    assert.ok(!r.source.includes(".txt") && r.source !== "/(.*)", `rule ${r.source} might capture the key file`);
  }
});

test("config matches the requested endpoint, host and key location", () => {
  assert.strictEqual(lib.CONFIG.endpoint, "https://api.indexnow.org/indexnow");
  assert.strictEqual(lib.CONFIG.host, "www.milehighjunkremoval.net");
  assert.strictEqual(lib.CONFIG.key, KEY);
  assert.strictEqual(lib.CONFIG.keyLocation, `${ORIGIN}/${KEY}.txt`);
});

// ---------------------------------------------------------------- parsing

test("canonical, sitemap and page/url mapping", () => {
  assert.strictEqual(lib.extractCanonical(`<link href="${ORIGIN}/x.html" rel="canonical">`), `${ORIGIN}/x.html`);
  assert.deepStrictEqual([...lib.parseSitemap(sitemap([`${ORIGIN}/`, `${ORIGIN}/a.html`]))], [`${ORIGIN}/`, `${ORIGIN}/a.html`]);
  assert.strictEqual(lib.fileToUrl("index.html"), `${ORIGIN}/`);
  assert.strictEqual(lib.fileToUrl("book/index.html"), `${ORIGIN}/book/`);
  assert.ok(lib.isPageFile("aurora-junk-removal.html"));
  for (const f of ["admin/index.html", "invoice/index.html", "api/x.html", "404.html", "agent/test-fixtures/a.html", "styles.css"]) {
    assert.ok(!lib.isPageFile(f), f);
  }
});

test("the real sitemap's URLs all match their page's canonical tag", () => {
  const urls = lib.parseSitemap(fs.readFileSync(path.join(ROOT, "sitemap.xml"), "utf8"));
  assert.ok(urls.size >= 50);
  const canonicals = new Set();
  const walk = (dir, rel = "") => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const r = rel + e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r + "/");
      else if (lib.isPageFile(r)) {
        const c = lib.extractCanonical(fs.readFileSync(path.join(dir, e.name), "utf8"));
        if (c) canonicals.add(c);
      }
    }
  };
  walk(ROOT);
  for (const u of urls) assert.ok(canonicals.has(u), `sitemap URL without a matching canonical page: ${u}`);
});

test("fingerprint ignores layout, scripts, header/footer and whitespace", () => {
  const base = lib.contentFingerprint(page({ canonical: `${ORIGIN}/a.html` }));
  const cosmetic = page({ canonical: `${ORIGIN}/a.html`, header: "<nav>New menu</nav>", footer: "Available 24/7" })
    .replace('<p>Hello</p>', '<p   class="big">\r\n Hello </p>')
    .replace("styles.css?v=1", "styles.css?v=2")
    .replace("var x=1", "var x=2");
  assert.strictEqual(lib.contentFingerprint(cosmetic), base);
});

test("fingerprint sees text, title, description, links, alt text and schema", () => {
  const base = lib.contentFingerprint(page({}));
  assert.notStrictEqual(lib.contentFingerprint(page({ main: "<p>Hello there</p>" })), base);
  assert.notStrictEqual(lib.contentFingerprint(page({ title: "T2" })), base);
  assert.notStrictEqual(lib.contentFingerprint(page({ desc: "D2" })), base);
  assert.notStrictEqual(lib.contentFingerprint(page({ ld: '{"a":1}' })), base);
  assert.notStrictEqual(
    lib.contentFingerprint(page({ main: '<a href="/a.html">x</a>' })),
    lib.contentFingerprint(page({ main: '<a href="/b.html">x</a>' }))
  );
  assert.notStrictEqual(
    lib.contentFingerprint(page({ main: '<img src="a.webp" alt="truck">' })),
    lib.contentFingerprint(page({ main: '<img src="a.webp" alt="crew">' }))
  );
});

// ---------------------------------------------------------------- change detection

const A = `${ORIGIN}/a.html`;
const B = `${ORIGIN}/b.html`;
const C = `${ORIGIN}/c.html`;
const HOME = `${ORIGIN}/`;

function baseCommit() {
  return {
    "sitemap.xml": sitemap([HOME, A, B]),
    "index.html": page({ canonical: HOME }),
    "a.html": page({ canonical: A }),
    "b.html": page({ canonical: B }),
    "admin/index.html": page({ main: "admin" }),
    "styles.css": "body{}",
  };
}

test("unchanged deploy (same commit or non-page changes) submits nothing", () => {
  const c1 = baseCommit();
  const c2 = { ...c1, "styles.css": "body{color:red}", "admin/index.html": page({ main: "admin v2" }), "agent/history/log.ndjson": "{}" };
  const r = fakeReader({ c1, c2 });
  assert.deepStrictEqual(lib.computeChangedUrls(r, "c1", "c1"), []);
  assert.deepStrictEqual(lib.computeChangedUrls(r, "c1", "c2"), []);
});

test("cosmetic-only edit across every page submits nothing", () => {
  const c1 = baseCommit();
  const c2 = { ...c1 };
  for (const f of ["index.html", "a.html", "b.html"]) c2[f] = c1[f].replace("Footer", "Footer 24/7").replace("Menu", "Menu Call");
  assert.deepStrictEqual(lib.computeChangedUrls(fakeReader({ c1, c2 }), "c1", "c2"), []);
});

test("new, modified and deleted pages are submitted with canonical URLs", () => {
  const c1 = baseCommit();
  const c2 = { ...c1 };
  c2["a.html"] = page({ canonical: A, main: "<p>New copy</p>" }); // modified
  delete c2["b.html"]; // deleted
  c2["c.html"] = page({ canonical: C }); // added
  c2["sitemap.xml"] = sitemap([HOME, A, C]);
  const got = lib.computeChangedUrls(fakeReader({ c1, c2 }), "c1", "c2");
  const byUrl = Object.fromEntries(got.map((g) => [g.url, g.reason]));
  assert.deepStrictEqual(Object.keys(byUrl).sort(), [A, B, C].sort());
  assert.strictEqual(byUrl[A], "content changed");
  assert.strictEqual(byUrl[C], "added to sitemap");
  assert.strictEqual(byUrl[B], "removed from sitemap");
});

test("index.html maps to the canonical root URL, not /index.html", () => {
  const c1 = baseCommit();
  const c2 = { ...c1, "index.html": page({ canonical: HOME, main: "<h1>New hero</h1>" }) };
  assert.deepStrictEqual(lib.computeChangedUrls(fakeReader({ c1, c2 }), "c1", "c2").map((x) => x.url), [HOME]);
});

test("pages not in the sitemap (noindex, drafts) are never submitted", () => {
  const c1 = baseCommit();
  const c2 = { ...c1, "draft.html": page({ canonical: `${ORIGIN}/draft.html` }), "404.html": page({ main: "404" }) };
  assert.deepStrictEqual(lib.computeChangedUrls(fakeReader({ c1, c2 }), "c1", "c2"), []);
});

test("other-host URLs are never submitted", () => {
  const c1 = baseCommit();
  const c2 = { ...c1, "sitemap.xml": sitemap([HOME, A, B, "https://example.com/x", "http://www.milehighjunkremoval.net/y"]) };
  assert.deepStrictEqual(lib.computeChangedUrls(fakeReader({ c1, c2 }), "c1", "c2"), []);
});

test("the prepared initial list is valid, unique and all in the sitemap", () => {
  const file = path.join(ROOT, "scripts", "indexnow-initial-urls.txt");
  const urls = lib.readUrlsFile(file).map((u) => u.url);
  const inSitemap = lib.parseSitemap(fs.readFileSync(path.join(ROOT, "sitemap.xml"), "utf8"));
  assert.ok(urls.length > 0 && urls.length <= 100);
  assert.strictEqual(new Set(urls).size, urls.length);
  for (const u of urls) assert.ok(inSitemap.has(u), `${u} not in sitemap`);
});

// ---------------------------------------------------------------- HTTP

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const { status = 200, body = "", headers = {} } = (await handler(url, opts)) || {};
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => body,
      json: async () => JSON.parse(body),
      headers: { get: (h) => headers[h.toLowerCase()] || null },
    };
  };
  fn.calls = calls;
  return fn;
}

test("submit sends the documented POST body and logs the response", async () => {
  const f = fakeFetch(() => ({ status: 200 }));
  const [r] = await lib.submit([A, B], f);
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(f.calls[0].url, "https://api.indexnow.org/indexnow");
  assert.strictEqual(f.calls[0].opts.method, "POST");
  assert.strictEqual(f.calls[0].opts.headers["Content-Type"], "application/json; charset=utf-8");
  assert.deepStrictEqual(JSON.parse(f.calls[0].opts.body), {
    host: "www.milehighjunkremoval.net",
    key: KEY,
    keyLocation: `${ORIGIN}/${KEY}.txt`,
    urlList: [A, B],
  });
  assert.strictEqual(r.status, 200);
  assert.ok(r.ok);
});

test("202 counts as success; 403/422/429/network errors are logged, not thrown", async () => {
  for (const status of [202, 400, 403, 422, 429]) {
    const [r] = await lib.submit([A], fakeFetch(() => ({ status, body: "x", headers: { "retry-after": "600" } })));
    assert.strictEqual(r.status, status);
    assert.strictEqual(r.ok, status === 202);
    assert.strictEqual(r.meaning, lib.RESPONSE_MEANINGS[status]);
  }
  const [net] = await lib.submit([A], fakeFetch(() => { throw new Error("ECONNRESET"); }));
  assert.strictEqual(net.ok, false);
  assert.strictEqual(net.status, null);
});

test("more than 10,000 URLs are split into batches", async () => {
  const urls = Array.from({ length: 10001 }, (_, i) => `${ORIGIN}/p${i}.html`);
  const f = fakeFetch(() => ({ status: 200 }));
  const res = await lib.submit(urls, f);
  assert.deepStrictEqual(res.map((r) => r.urlCount), [10000, 1]);
});

function tmpDirWithList(urls) {
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "indexnow-test-"));
  fs.writeFileSync(path.join(dir, "list.txt"), urls.join("\n"));
  return dir;
}

async function quietly(fn) {
  const orig = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = orig;
  }
}

test("main: dry run (no --submit) never calls the IndexNow endpoint", async () => {
  const dir = tmpDirWithList([A]);
  const f = fakeFetch(() => ({ status: 200, body: KEY }));
  const code = await quietly(() => lib.main(["--urls-file=list.txt", "--verify-key", "--log=log.json"], { fetchImpl: f, cwd: dir }));
  assert.strictEqual(code, 0);
  assert.ok(!f.calls.some((c) => c.url.startsWith("https://api.indexnow.org")));
  const log = JSON.parse(fs.readFileSync(path.join(dir, "log.json"), "utf8"));
  assert.strictEqual(log.dryRun, true);
  assert.deepStrictEqual(log.requests, []);
});

test("main: key file missing -> submission skipped, exit 0", async () => {
  const dir = tmpDirWithList([A]);
  const f = fakeFetch((url) => (url.includes(".txt") ? { status: 404, body: "Not found" } : { status: 200 }));
  const code = await quietly(() => lib.main(["--urls-file=list.txt", "--verify-key", "--submit", "--log=log.json"], { fetchImpl: f, cwd: dir }));
  assert.strictEqual(code, 0);
  assert.ok(!f.calls.some((c) => c.url.startsWith("https://api.indexnow.org")));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, "log.json"), "utf8")).key.ok, false);
});

test("main: --submit with a live key sends once; API failure still exits 0 and is logged", async () => {
  const dir = tmpDirWithList([A, B]);
  const f = fakeFetch((url) => (url.includes(".txt") ? { status: 200, body: KEY } : { status: 429, body: "slow down" }));
  const code = await quietly(() => lib.main(["--urls-file=list.txt", "--verify-key", "--submit", "--log=log.json"], { fetchImpl: f, cwd: dir }));
  assert.strictEqual(code, 0);
  assert.strictEqual(f.calls.filter((c) => c.url.startsWith("https://api.indexnow.org")).length, 1);
  const log = JSON.parse(fs.readFileSync(path.join(dir, "log.json"), "utf8"));
  assert.strictEqual(log.requests[0].status, 429);
  assert.strictEqual(log.requests[0].body, "slow down");
});

test("urls file rejects other hosts", () => {
  const dir = tmpDirWithList(["https://example.com/x"]);
  assert.throws(() => lib.readUrlsFile(path.join(dir, "list.txt")), /Not a https:\/\/www\.milehighjunkremoval\.net URL/);
});

// ---------------------------------------------------------------- previous deployment lookup

test("previous deploy: skips newer, same and failed deployments", async () => {
  const deployments = [
    { id: 5, sha: "s5", created_at: "2026-12-02T10:00:00Z" }, // newer than current
    { id: 4, sha: "s4", created_at: "2026-12-02T09:00:00Z" }, // current
    { id: 3, sha: "s3", created_at: "2026-12-02T08:00:00Z" }, // failed
    { id: 2, sha: "s2", created_at: "2026-12-02T07:00:00Z" }, // success
  ];
  const statuses = { 3: [{ state: "failure" }], 2: [{ state: "success" }], 5: [{ state: "success" }] };
  const f = fakeFetch((url) => {
    const u = new URL(url);
    let m;
    if ((m = u.pathname.match(/deployments\/(\d+)\/statuses$/))) return { body: JSON.stringify(statuses[m[1]] || []) };
    assert.strictEqual(u.searchParams.get("environment"), "Production");
    if (u.searchParams.get("sha")) return { body: JSON.stringify(deployments.filter((d) => d.sha === u.searchParams.get("sha"))) };
    return { body: JSON.stringify(u.searchParams.get("page") === "1" ? deployments : []) };
  });
  assert.strictEqual(await findPreviousProductionSha("o/r", "s4", { token: "t", fetchImpl: f }), "s2");
});

test("previous deploy: redeploy of the same commit returns that commit (empty diff)", async () => {
  const deployments = [
    { id: 2, sha: "s1", created_at: "2026-12-02T08:00:00Z" },
    { id: 1, sha: "s1", created_at: "2026-12-02T07:00:00Z" },
  ];
  const f = fakeFetch((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/statuses")) return { body: JSON.stringify([{ state: "success" }]) };
    if (u.searchParams.get("sha")) return { body: JSON.stringify(deployments.filter((d) => d.sha === u.searchParams.get("sha"))) };
    return { body: JSON.stringify(u.searchParams.get("page") === "1" ? deployments : []) };
  });
  assert.strictEqual(await findPreviousProductionSha("o/r", "s1", { token: "t", fetchImpl: f }), "s1");
});

test("previous deploy: commit with no deployment record, or no earlier one -> null", async () => {
  const none = fakeFetch(() => ({ body: "[]" }));
  assert.strictEqual(await findPreviousProductionSha("o/r", "s9", { token: "t", fetchImpl: none }), null);
  const only = fakeFetch((url) =>
    url.includes("/statuses") ? { body: "[]" } : { body: JSON.stringify([{ id: 1, sha: "s1", created_at: "2026-12-02T07:00:00Z" }]) }
  );
  assert.strictEqual(await findPreviousProductionSha("o/r", "s1", { token: "t", fetchImpl: only }), null);
});

// ---------------------------------------------------------------- wait for production deploy

function deployFetch(deployments, statuses) {
  return fakeFetch((url) => {
    const u = new URL(url);
    let m;
    if ((m = u.pathname.match(/deployments\/(\d+)\/statuses$/))) return { body: JSON.stringify(statuses[m[1]] || []) };
    assert.strictEqual(u.searchParams.get("environment"), "Production");
    return { body: JSON.stringify(deployments.filter((d) => d.sha === u.searchParams.get("sha"))) };
  });
}

test("wait: success, failure, superseded-after-success and pending states", async () => {
  const deps = [
    { id: 1, sha: "ok" },
    { id: 2, sha: "bad" },
    { id: 3, sha: "superseded" },
    { id: 4, sha: "building" },
  ];
  const statuses = {
    1: [{ state: "success" }, { state: "pending" }],
    2: [{ state: "failure" }, { state: "pending" }],
    3: [{ state: "inactive" }, { state: "success" }],
    4: [{ state: "in_progress" }],
  };
  const f = deployFetch(deps, statuses);
  const st = (sha) => productionDeployState("o/r", sha, { token: "t", fetchImpl: f });
  assert.strictEqual(await st("ok"), "success");
  assert.strictEqual(await st("bad"), "failed");
  assert.strictEqual(await st("superseded"), "success");
  assert.strictEqual(await st("building"), "pending");
  assert.strictEqual(await st("no-deploy-yet"), "pending");
});

test("wait: polls until success, and times out if it never finishes", async () => {
  let calls = 0;
  const f = fakeFetch((url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/statuses")) return { body: JSON.stringify(++calls >= 3 ? [{ state: "success" }] : [{ state: "pending" }]) };
    return { body: JSON.stringify([{ id: 9, sha: "x" }]) };
  });
  const sleeps = [];
  const sleep = async (ms) => sleeps.push(ms);
  assert.strictEqual(await waitForProductionDeploy("o/r", "x", { token: "t", fetchImpl: f, intervalMs: 10, timeoutMs: 1000, sleep }), "success");
  assert.strictEqual(sleeps.length, 2);
  const never = fakeFetch(() => ({ body: "[]" }));
  assert.strictEqual(await waitForProductionDeploy("o/r", "x", { token: "t", fetchImpl: never, intervalMs: 5, timeoutMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }), "timeout");
});

// ---------------------------------------------------------------- reported-commit baseline

test("baseline: finds the newest marked commit, ignoring other contexts and non-success", async () => {
  const statuses = {
    c3: [{ context: "vercel", state: "success" }],
    c2: [{ context: "indexnow", state: "failure" }],
    c1: [{ context: "indexnow", state: "success" }],
    c0: [{ context: "indexnow", state: "success" }],
  };
  const f = fakeFetch((url) => ({ body: JSON.stringify(statuses[url.match(/commits\/([^/]+)\/statuses/)[1]] || []) }));
  assert.strictEqual(await findBaseline("o/r", "c3", { token: "t", fetchImpl: f, history: ["c3", "c2", "c1", "c0"] }), "c1");
  assert.strictEqual(await findBaseline("o/r", "c3", { token: "t", fetchImpl: f, history: ["c3", "c2"] }), null);
});

test("baseline: with nothing marked, stops at the fixed bootstrap commit; without it, returns null", async () => {
  const lookups = [];
  const f = fakeFetch((url) => {
    lookups.push(url.match(/commits\/([^/]+)\/statuses/)[1]);
    return { body: "[]" };
  });
  assert.strictEqual(await findBaseline("o/r", "c3", { token: "t", fetchImpl: f, history: ["c3", "c2", "boot", "old"], bootstrap: "boot" }), "boot");
  assert.deepStrictEqual(lookups, ["c3", "c2"], "never looks past the bootstrap commit");
  assert.strictEqual(await findBaseline("o/r", "c3", { token: "t", fetchImpl: f, history: ["c3", "c2"], bootstrap: "boot" }), null);
});

test("baseline: a mark newer than the bootstrap wins; failed/dry runs (no mark) never move it", async () => {
  const marked = { c1: [{ context: "indexnow", state: "success" }] };
  const f = fakeFetch((url) => ({ body: JSON.stringify(marked[url.match(/commits\/([^/]+)\/statuses/)[1]] || []) }));
  // c3 = failed run, c2 = dry run: neither marked -> still compare from c1.
  assert.strictEqual(await findBaseline("o/r", "c3", { token: "t", fetchImpl: f, history: ["c3", "c2", "c1", "boot"], bootstrap: "boot" }), "c1");
});

test("baseline: the real bootstrap commit is a first-parent ancestor of HEAD and is what the initial list was built from", () => {
  const { BOOTSTRAP_SHA } = require("../scripts/indexnow-baseline.js");
  const { execFileSync } = require("child_process");
  const history = execFileSync("git", ["rev-list", "--first-parent", "HEAD"], { cwd: ROOT, encoding: "utf8" }).split("\n");
  assert.ok(history.includes(BOOTSTRAP_SHA), "BOOTSTRAP_SHA must be on main's first-parent history");
  assert.ok(fs.readFileSync(path.join(ROOT, "scripts", "indexnow-initial-urls.txt"), "utf8").includes(BOOTSTRAP_SHA.slice(0, 7)));
});

test("baseline: mark posts a success status with context indexnow", async () => {
  const f = fakeFetch(() => ({ status: 201, body: "{}" }));
  await markReported("o/r", "abc", "IndexNow: submitted, 3 URL(s)", { token: "t", fetchImpl: f });
  assert.strictEqual(f.calls[0].url, "https://api.github.com/repos/o/r/statuses/abc");
  assert.strictEqual(f.calls[0].opts.method, "POST");
  assert.deepStrictEqual(JSON.parse(f.calls[0].opts.body), { state: "success", context: "indexnow", description: "IndexNow: submitted, 3 URL(s)" });
});

test("missed-change scenario: a failed run leaves no mark, so the next diff still contains its pages", () => {
  // c0 reported; c1 changes A (its IndexNow call failed -> not marked);
  // c2 changes C. Next run must diff c0..c2, not c1..c2.
  const c0 = baseCommit();
  const c1 = { ...c0, "a.html": page({ canonical: A, main: "<p>A changed</p>" }) };
  const c2 = { ...c1, "c.html": page({ canonical: C }), "sitemap.xml": sitemap([HOME, A, B, C]) };
  const r = fakeReader({ c0, c1, c2 });
  assert.deepStrictEqual(lib.computeChangedUrls(r, "c1", "c2").map((x) => x.url), [C], "diffing from the deployment would lose A");
  assert.deepStrictEqual(lib.computeChangedUrls(r, "c0", "c2").map((x) => x.url).sort(), [A, C].sort(), "diffing from the last reported commit keeps A");
});

test("outcomes: nothing / dry-run / key-mismatch / submitted / failed", async () => {
  const run = async (urls, args, handler) => {
    const dir = tmpDirWithList(urls);
    await quietly(() => lib.main(["--urls-file=list.txt", "--log=log.json", ...args], { fetchImpl: fakeFetch(handler), cwd: dir }));
    return JSON.parse(fs.readFileSync(path.join(dir, "log.json"), "utf8")).outcome;
  };
  const live = (url) => (url.includes(".txt") ? { status: 200, body: KEY } : { status: 200 });
  assert.strictEqual(await run([], ["--submit"], live), "nothing");
  assert.strictEqual(await run([A], [], live), "dry-run");
  assert.strictEqual(await run([A], ["--verify-key", "--submit"], () => ({ status: 404 })), "key-mismatch");
  assert.strictEqual(await run([A], ["--verify-key", "--submit"], live), "submitted");
  assert.strictEqual(await run([A], ["--verify-key", "--submit"], (u) => (u.includes(".txt") ? { status: 200, body: KEY } : { status: 202 })), "submitted");
  for (const status of [400, 403, 422, 429, 500]) {
    assert.strictEqual(await run([A], ["--verify-key", "--submit"], (u) => (u.includes(".txt") ? { status: 200, body: KEY } : { status })), "failed");
  }
});

// ---------------------------------------------------------------- workflow guards

test("workflow only runs automatically on successful Production deployments", () => {
  // Normalize CRLF: Windows checkouts (core.autocrlf=true) store this file
  // with \r\n, which the line-based patterns below would otherwise miss.
  const yml = fs.readFileSync(path.join(ROOT, ".github", "workflows", "indexnow.yml"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(/^\s*push:\s*\n\s*branches: \[main\]\s*$/m.test(yml), "push trigger limited to main");
  assert.ok(/^\s*schedule:\s*\n(\s*#.*\n)*\s*- cron: "40 14 \* \* \*"/m.test(yml), "daily safety-net run");
  assert.ok(/08:40 during daylight time/.test(yml), "Denver DST shift documented");
  assert.ok(!/^\s*(pull_request|pull_request_target|deployment_status|repository_dispatch):/m.test(yml), "no preview/PR/Vercel-event triggers");
  assert.ok(yml.includes("if: (github.event_name == 'push' || github.event_name == 'schedule') && github.ref == 'refs/heads/main'"));
  assert.ok(yml.includes('node scripts/indexnow-wait-deploy.js "${{ github.repository }}" "$SHA" 600'), "waits for the Production deploy of this commit");
  assert.ok(/if \[ "\$STATE" = "success" \]; then\s*\n\s*echo "ok=true"/.test(yml), "continues only on success");
  assert.ok(/name: Submit changed URLs\s*\n\s*if: steps\.guard\.outputs\.ok == 'true'/.test(yml), "submit step gated on the wait result");
  assert.ok(yml.includes("vars.INDEXNOW_SUBMIT == 'true'"), "live sending gated by repo variable");
  assert.ok((yml.match(/continue-on-error: true/g) || []).length >= 2);
  assert.ok(/permissions:\s*\n\s*contents: read\s*\n\s*deployments: read\s*\n\s*statuses: write/.test(yml), "token can only read code/deployments and write commit statuses");
  assert.ok(!/contents: write/.test(yml), "never writes to the repository");
  // Baseline = last reported commit, else the fixed bootstrap commit; never a deployment.
  assert.ok(yml.includes('node scripts/indexnow-baseline.js find "${{ github.repository }}" "$SHA"'));
  assert.ok(!yml.includes("indexnow-previous-deploy.js"), "baseline never falls back to a moving deployment");
  // Marking happens only in live mode and only for submitted/nothing outcomes.
  const mark = yml.slice(yml.indexOf("name: Mark this commit as reported"));
  assert.ok(/if: steps\.guard\.outputs\.ok == 'true' && steps\.prev\.outputs\.sha != '' && vars\.INDEXNOW_SUBMIT == 'true'/.test(mark));
  assert.ok(mark.includes(`if [ "$OUTCOME" = "submitted" ] || [ "$OUTCOME" = "nothing" ]; then`));
  assert.ok(yml.indexOf("name: Submit changed URLs") < yml.indexOf("name: Mark this commit as reported"));
  assert.ok(/submit:[\s\S]*?default: false/.test(yml), "manual run defaults to dry run");
});

(async () => {
  for (const run of queue) await run(); // sequential: some tests swap console.log
  console.log(failures ? `\n${failures} failing` : "\nall passing");
  process.exitCode = failures ? 1 : 0;
})();
