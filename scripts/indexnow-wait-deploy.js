#!/usr/bin/env node
// Waits for Vercel's Production deployment of a commit to finish, using the
// GitHub Deployments API (Vercel's GitHub integration records every deployment
// and its status there).
//
// Usage: node scripts/indexnow-wait-deploy.js <repo owner/name> <commit sha> [timeout seconds]
// Env:   GITHUB_TOKEN (needs deployments: read)
//
// Prints one word and exits 0:
//   success   the Production deployment of this commit succeeded
//   failed    it failed, errored or was cancelled/superseded
//   timeout   no finished Production deployment within the timeout
// Exits 1 only if the GitHub API itself could not be read.

"use strict";

const API = "https://api.github.com";
const FAILED_STATES = new Set(["failure", "error", "inactive"]);

async function gh(pathname, token, fetchImpl) {
  const res = await fetchImpl(`${API}${pathname}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${pathname} -> HTTP ${res.status}`);
  return res.json();
}

// One check. Returns "success", "failed" or "pending".
async function productionDeployState(repo, sha, { token, fetchImpl = fetch, environment = "Production" } = {}) {
  const list = await gh(`/repos/${repo}/deployments?environment=${encodeURIComponent(environment)}&sha=${sha}&per_page=5`, token, fetchImpl);
  if (!list.length) return "pending";
  // Newest deployment of this commit decides (a redeploy replaces an older one).
  // Statuses come newest first. A deployment that went live and was later
  // superseded shows "inactive" on top of "success": it still went live, so it
  // counts (the next run diffs from it, so skipping it would lose its changes).
  const statuses = await gh(`/repos/${repo}/deployments/${list[0].id}/statuses?per_page=30`, token, fetchImpl);
  if (statuses.some((s) => s.state === "success")) return "success";
  const latest = statuses[0] && statuses[0].state;
  if (FAILED_STATES.has(latest)) return "failed";
  return "pending";
}

async function waitForProductionDeploy(repo, sha, { token, fetchImpl = fetch, timeoutMs = 600000, intervalMs = 15000, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await productionDeployState(repo, sha, { token, fetchImpl });
    if (state !== "pending") return state;
    if (Date.now() + intervalMs > deadline) return "timeout";
    await wait(intervalMs);
  }
}

module.exports = { productionDeployState, waitForProductionDeploy };

if (require.main === module) {
  const [repo, sha, timeoutSec] = process.argv.slice(2);
  if (!repo || !/^[0-9a-f]{40}$/.test(sha || "") || !process.env.GITHUB_TOKEN) {
    console.error("usage: GITHUB_TOKEN=... node scripts/indexnow-wait-deploy.js <owner/repo> <40-char commit sha> [timeout seconds]");
    process.exitCode = 2;
  } else {
    waitForProductionDeploy(repo, sha, {
      token: process.env.GITHUB_TOKEN,
      timeoutMs: (Number(timeoutSec) || 600) * 1000,
    })
      .then((state) => process.stdout.write(state))
      .catch((err) => {
        console.error(`wait-deploy failed: ${err.message}`);
        process.exitCode = 1;
      });
  }
}
