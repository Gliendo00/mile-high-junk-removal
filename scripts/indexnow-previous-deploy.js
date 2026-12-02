#!/usr/bin/env node
// Prints the commit SHA of the last successful Vercel Production deployment
// that came before the given deployment, using the GitHub Deployments API
// (Vercel's GitHub integration records every deployment there).
//
// Usage: node scripts/indexnow-previous-deploy.js <repo owner/name> <current deployment id>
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

async function findPreviousProductionSha(repo, currentId, { token, fetchImpl = fetch, environment = "Production" } = {}) {
  const current = await gh(`/repos/${repo}/deployments/${currentId}`, token, fetchImpl);
  const currentTime = Date.parse(current.created_at);
  for (let page = 1; page <= 5; page++) {
    const list = await gh(
      `/repos/${repo}/deployments?environment=${encodeURIComponent(environment)}&per_page=50&page=${page}`,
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
  const [repo, id] = process.argv.slice(2);
  if (!repo || !id || !process.env.GITHUB_TOKEN) {
    console.error("usage: GITHUB_TOKEN=... node scripts/indexnow-previous-deploy.js <owner/repo> <deployment id>");
    process.exit(2);
  }
  findPreviousProductionSha(repo, id, { token: process.env.GITHUB_TOKEN })
    .then((sha) => {
      if (sha) process.stdout.write(sha);
    })
    .catch((err) => {
      console.error(`previous-deploy lookup failed: ${err.message}`);
      process.exit(1);
    });
}
