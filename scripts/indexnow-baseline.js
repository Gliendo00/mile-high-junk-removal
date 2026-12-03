#!/usr/bin/env node
// Keeps track of which commit IndexNow has fully reported, so no change is
// ever skipped for good.
//
// After a live run that either submitted successfully (HTTP 200/202) or had
// nothing to submit, the workflow marks that commit with a GitHub commit
// status: context "indexnow", state "success". The next run compares the
// commit being deployed with the newest marked commit on main. So if a run
// fails (IndexNow error, key check, deploy-wait timeout), is cancelled because
// a newer push queued behind it, or never starts (pushes made by GitHub
// Actions itself, like the Website Agent's, do not start workflows), its
// changes are still in the next comparison.
//
// Starting point: BOOTSTRAP_SHA is the commit the one-time initial submission
// (scripts/indexnow-initial-urls.txt, sent 2026-12-03, HTTP 202) was built
// from. Until the first live run marks a commit, runs compare from it. It
// never moves on its own, so a failed first run, or page changes pushed while
// sending was still in dry-run mode, are not lost.
//
// Usage:
//   node scripts/indexnow-baseline.js find <owner/repo> <sha>
//     Prints the newest marked commit among <sha> and its first-parent
//     ancestors, stopping at BOOTSTRAP_SHA (printed if nothing newer is
//     marked). Prints nothing if BOOTSTRAP_SHA is not in that history, so
//     the caller skips instead of guessing.
//   node scripts/indexnow-baseline.js mark <owner/repo> <sha> <description>
//     Marks <sha>.
// Env: GITHUB_TOKEN (statuses: write for mark, read for find)

"use strict";

const { execFileSync } = require("child_process");

const API = "https://api.github.com";
const CONTEXT = "indexnow";
const MAX_COMMITS = 2000;
const BOOTSTRAP_SHA = "5c56e9daff52a29d2f5ebfb81d10208923cbf4c9";

async function gh(method, pathname, token, fetchImpl, body) {
  const res = await fetchImpl(`${API}${pathname}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`GitHub API ${method} ${pathname} -> HTTP ${res.status}`);
  return res.json();
}

function firstParentHistory(sha, cwd) {
  return execFileSync("git", ["rev-list", "--first-parent", `--max-count=${MAX_COMMITS}`, sha], { cwd, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

async function isMarked(repo, sha, { token, fetchImpl }) {
  const statuses = await gh("GET", `/repos/${repo}/commits/${sha}/statuses?per_page=100`, token, fetchImpl);
  return statuses.some((s) => s.context === CONTEXT && s.state === "success");
}

async function findBaseline(repo, sha, { token, fetchImpl = fetch, history, bootstrap = BOOTSTRAP_SHA } = {}) {
  for (const c of history || firstParentHistory(sha)) {
    if (c === bootstrap) return bootstrap; // nothing newer is marked
    if (await isMarked(repo, c, { token, fetchImpl })) return c;
  }
  return null;
}

async function markReported(repo, sha, description, { token, fetchImpl = fetch } = {}) {
  await gh("POST", `/repos/${repo}/statuses/${sha}`, token, fetchImpl, {
    state: "success",
    context: CONTEXT,
    description: String(description || "Reported to IndexNow").slice(0, 140),
  });
}

module.exports = { CONTEXT, BOOTSTRAP_SHA, findBaseline, markReported, isMarked };

if (require.main === module) {
  const [cmd, repo, sha, description] = process.argv.slice(2);
  const token = process.env.GITHUB_TOKEN;
  if (!["find", "mark"].includes(cmd) || !repo || !/^[0-9a-f]{40}$/.test(sha || "") || !token) {
    console.error("usage: GITHUB_TOKEN=... node scripts/indexnow-baseline.js find|mark <owner/repo> <40-char sha> [description]");
    process.exitCode = 2;
  } else {
    const run = cmd === "find" ? findBaseline(repo, sha, { token }) : markReported(repo, sha, description, { token });
    run
      .then((out) => {
        if (typeof out === "string") process.stdout.write(out);
      })
      .catch((err) => {
        console.error(`indexnow-baseline ${cmd} failed: ${err.message}`);
        process.exitCode = 1;
      });
  }
}
