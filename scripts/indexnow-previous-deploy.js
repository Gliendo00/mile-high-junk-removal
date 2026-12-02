#!/usr/bin/env node
// Prints the commit SHA of the last successful Vercel Production deployment
// that came before the deployment of the given commit, using the GitHub
// Deployments API (Vercel's GitHub integration records every deployment there).
// A redeploy of the same commit finds that commit, so nothing is resubmitted.
//
// Usage: node scripts/indexnow-previous-deploy.js <repo owner/name> <deployed commit sha>
// Env:   GITHUB_TOKEN (needs deployments: read)
//
// Prints nothing (and exits 0) if no earlier successful deployment is found,
// so the caller can skip the submission instead of guessing.

"use strict";

const API = "https://api.github.com";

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

async function findPreviousProductionSha(repo, sha, { token, fetchImpl = fetch, environment = "Production" } = {}) {
  const env = encodeURIComponent(environment);
  // The GitHub deployment record for this commit (newest one if redeployed).
  const mine = await gh(`/repos/${repo}/deployments?environment=${env}&sha=${sha}&per_page=1`, token, fetchImpl);
  if (!mine.length) return null;
  const current = mine[0];
  const currentTime = Date.parse(current.created_at);
  for (let page = 1; page <= 5; page++) {
    const list = await gh(
      `/repos/${repo}/deployments?environment=${env}&per_page=50&page=${page}`,
      token,
      fetchImpl
    );
    if (!list.length) break;
    for (const d of list) {
      if (d.id === current.id || Date.parse(d.created_at) >= currentTime) continue;
      const statuses = await gh(`/repos/${repo}/deployments/${d.id}/statuses?per_page=20`, token, fetchImpl);
      if (statuses.some((s) => s.state === "success")) return d.sha;
    }
  }
  return null;
}

module.exports = { findPreviousProductionSha };

if (require.main === module) {
  const [repo, sha] = process.argv.slice(2);
  if (!repo || !/^[0-9a-f]{40}$/.test(sha || "") || !process.env.GITHUB_TOKEN) {
    console.error("usage: GITHUB_TOKEN=... node scripts/indexnow-previous-deploy.js <owner/repo> <40-char commit sha>");
    process.exit(2);
  }
  findPreviousProductionSha(repo, sha, { token: process.env.GITHUB_TOKEN })
    .then((sha) => {
      if (sha) process.stdout.write(sha);
    })
    .catch((err) => {
      console.error(`previous-deploy lookup failed: ${err.message}`);
      process.exit(1);
    });
}
