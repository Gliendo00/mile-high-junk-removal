// Website Agent — GitHub Actions unattended runner, Phase 7.
//
// Static/regression tests for .github/workflows/website-agent.yml's
// invariants — deliberately text/regex-based rather than a YAML-parsing
// dependency (this repo adds no new dependencies for this, matching the
// Agent's own existing no-SDK philosophy). Each test targets ONE
// specific requirement from the brief for this initial, manual-only
// phase of the runner, so a future edit that quietly reintroduces a
// schedule, drops a permission, or lets the job commit the whole
// working tree fails a specific, named test rather than just "the YAML
// changed".
//
// Run with:  node tests/github-actions-workflow.test.js

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const WORKFLOW_PATH = path.join(__dirname, "..", ".github", "workflows", "website-agent.yml");

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok - ${name}`))
    .catch((e) => {
      console.error(`FAIL - ${name}`);
      console.error(e);
      process.exitCode = 1;
    });
}

// Strips full-line YAML comments (this file's own explanatory prose,
// which legitimately mentions things like "schedule:" and
// "--apply-safe" IN COMMENTS) so structural checks below only see real
// YAML, never prose that happens to contain the same words.
function stripComments(text) {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

async function main() {
  assert.ok(fs.existsSync(WORKFLOW_PATH), `expected a workflow file at ${WORKFLOW_PATH}`);
  const raw = fs.readFileSync(WORKFLOW_PATH, "utf8");
  // Normalize CRLF -> LF before any regex matching below. git's
  // core.autocrlf (on by default on Windows checkouts, as it is in
  // this environment) checks this file out with CRLF line endings;
  // every regex in this file assumes a bare "\n" between lines (e.g.
  // the concurrency-block matcher below), so on a CRLF checkout the
  // leftover "\r" either breaks a match that should succeed or
  // (combined with "\s{2,}" spanning the blank-line boundary) makes
  // one over-match into unrelated later sections. Normalizing here
  // keeps every downstream regex working identically regardless of
  // the checkout's line-ending setting.
  const code = stripComments(raw.replace(/\r\n/g, "\n"));

  await test("defines workflow_dispatch with a daily/weekly run_type input, defaulted to daily", () => {
    assert.ok(/\bworkflow_dispatch:/.test(code));
    assert.ok(/run_type:/.test(code));
    assert.ok(/-\s*daily/.test(code) && /-\s*weekly/.test(code));
    assert.ok(/default:\s*daily/.test(code));
  });

  await test("Recurring scheduling: defines exactly the two accepted Daily/Weekly cron triggers, alongside (not instead of) workflow_dispatch", () => {
    assert.ok(/^\s*schedule:/m.test(code), "expected a top-level `schedule:` trigger key");
    assert.ok(/\bworkflow_dispatch:/.test(code), "workflow_dispatch must still be present — manual dispatch is preserved, not replaced");
    const crons = [...code.matchAll(/-\s*cron:\s*["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepStrictEqual(crons, ["7 9 * * *", "12 10 * * 0"], "expected exactly the two approved MST-baseline crons, in this order");
  });

  await test("requests id-token: write and contents: write permissions, and nothing broader", () => {
    const permsBlockMatch = code.match(/permissions:\n([\s\S]*?)\n\S/);
    assert.ok(/id-token:\s*write/.test(code));
    assert.ok(/contents:\s*write/.test(code));
    // A non-empty top-level `permissions:` map implicitly sets every
    // OTHER scope to "none" — so just asserting these two keys exist
    // (and that no third permission key was added) is enough to prove
    // least-privilege, without needing a YAML parser.
    const permissionKeys = [...code.matchAll(/^  (\w[\w-]*):\s*(write|read|none)\s*$/gm)].map((m) => m[1]);
    assert.deepStrictEqual(new Set(permissionKeys), new Set(["contents", "id-token"]), "no permission scopes beyond contents/id-token should be requested");
  });

  await test("has a concurrency group covering the whole workflow (daily and weekly serialized against each other), not cancel-in-progress", () => {
    assert.ok(/concurrency:/.test(code));
    assert.ok(/group:\s*website-agent-runner/.test(code));
    assert.ok(/cancel-in-progress:\s*false/.test(code));
  });

  await test("has a job-level timeout-minutes set", () => {
    assert.ok(/timeout-minutes:\s*\d+/.test(code));
  });

  await test("invokes the Agent with --daily/--weekly only — never --apply-safe (mutation stays disabled)", () => {
    const invocationLines = code.split("\n").filter((l) => /agent\/cli\.js/.test(l));
    assert.ok(invocationLines.length >= 1, "expected at least one agent/cli.js invocation");
    for (const line of invocationLines) {
      assert.strictEqual(/apply-safe/.test(line), false, `agent/cli.js invocation must never pass --apply-safe: "${line.trim()}"`);
    }
    assert.ok(invocationLines.some((l) => /RUN_TYPE/.test(l) || /--daily|--weekly/.test(l)));
  });

  await test("fails fast with a clear error if SUPABASE_URL/SUPABASE_SECRET_KEY secrets are missing, before running the Agent", () => {
    assert.ok(/secrets\.SUPABASE_URL/.test(code));
    assert.ok(/secrets\.SUPABASE_SECRET_KEY/.test(code));
    assert.ok(/::error::/.test(code));
    const supabaseCheckIdx = code.indexOf("SUPABASE_URL");
    const agentRunIdx = code.indexOf("agent/cli.js");
    assert.ok(supabaseCheckIdx > -1 && agentRunIdx > -1 && supabaseCheckIdx < agentRunIdx, "the Supabase configuration check must appear before the Agent is run");
  });

  await test("fails fast if the Workload Identity Federation provider / impersonation target aren't configured", () => {
    assert.ok(/vars\.GCP_WORKLOAD_IDENTITY_PROVIDER/.test(code));
    assert.ok(/vars\.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT/.test(code));
  });

  await test("authenticates via google-github-actions/auth using Workload Identity Federation, with no service_account impersonation input (avoids redundant impersonation)", () => {
    assert.ok(/uses:\s*google-github-actions\/auth@v\d/.test(code));
    assert.ok(/workload_identity_provider:/.test(code));
    assert.strictEqual(/service_account:/.test(code), false, "the auth action must not also impersonate a service account — google-auth.js's own impersonation tier (GOOGLE_IMPERSONATE_SERVICE_ACCOUNT) already does this, per-scope");
  });

  await test("never stages the whole working tree — only the dedicated safe-commit script may decide what to commit", () => {
    assert.ok(/safe-commit\.js/.test(code), "expected the workflow to call .github/scripts/safe-commit.js");
    assert.strictEqual(/git add -A/.test(code), false);
    assert.strictEqual(/git add \./.test(code), false);
    assert.strictEqual(/git commit/.test(code), false, "the workflow itself must never run `git commit` directly — only safe-commit.js may, after its allowlist/credential checks");
  });

  await test("never force-pushes and never rewrites history", () => {
    assert.strictEqual(/push.*--force/i.test(code), false);
    assert.strictEqual(/push\s+-f\b/.test(code), false);
    assert.strictEqual(/\brebase\b/.test(code), false);
  });

// Extracts one step's YAML block from a `- name:` line (matched by
// `nameMatcher`) up to (but not including) the next `- name:` line, so
// a test can assert on exactly that step's own `id:`/`if:`/`run:`
// without false-matching some unrelated step.
function extractStepBlock(code, nameMatcher) {
  const lines = code.split("\n");
  const startIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && nameMatcher.test(l));
  assert.ok(startIdx > -1, `expected to find a step matching ${nameMatcher}`);
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^\s*- name:/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

await test("the safe-commit (persist) step has an explicit id and runs even if the Agent step failed (if: always()), so a failed-run record is still persisted", () => {
  const block = extractStepBlock(code, /Persist Agent artifacts/);
  assert.ok(/id:\s*persist\b/.test(block), "the persist step needs a stable id so the Push step can gate on its outcome");
  assert.ok(/if:\s*always\(\)/.test(block), "the persist step should still run with if: always()");
});

await test("Push to main is gated on the persist step's own outcome — NOT merely a bare if: always()", () => {
  const block = extractStepBlock(code, /Push to main/);
  assert.ok(/steps\.persist\.outcome\s*==\s*['"]success['"]/.test(block), 'the Push step must check steps.persist.outcome == "success" before running');
  // always() alone is insufficient (that was the actual bug this test
  // guards against — see tests/github-actions-safe-commit.test.js's
  // identity-regression history): assert the if: condition is NOT
  // *just* always() with nothing else.
  const ifLineMatch = block.match(/if:\s*(.+)/);
  assert.ok(ifLineMatch, "Push to main must have an explicit if: condition");
  assert.notStrictEqual(ifLineMatch[1].trim(), "always()", "Push to main must not run on a bare always() — it must also require persist to have succeeded");
});

await test("Phase 7B: the rotation-evidence refresh step exists, runs ONLY for weekly dispatches, runs BEFORE the main Agent step, and is not itself apply-safe/mutating", () => {
  const lines = code.split("\n");
  const stepIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh weekly rotation evidence/.test(l));
  assert.ok(stepIdx > -1, "expected a step that refreshes weekly rotation evidence");
  const block = extractStepBlock(code, /Refresh weekly rotation evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must be gated to weekly dispatches only — a daily run must never attempt this");
  assert.ok(/--refresh-rotation-evidence/.test(block));
  assert.strictEqual(/apply-safe/.test(block), false);

  const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
  assert.ok(mainRunIdx > stepIdx, "rotation-evidence refresh must run BEFORE the main --daily/--weekly Agent pass, mirroring --refresh-completed-jobs's precedent");
});

await test("Phase 7D: the diagnostic-golden-search-console run_type option exists alongside daily/weekly, which stay unchanged", () => {
  assert.ok(/-\s*diagnostic-golden-search-console/.test(code), "expected a diagnostic-golden-search-console option on the run_type input");
  assert.ok(/-\s*daily/.test(code) && /-\s*weekly/.test(code), "daily/weekly options must still exist, unchanged");
  assert.ok(/default:\s*daily/.test(code), "default must still be daily — the diagnostic is opt-in only, never the default");
});

await test("Phase 7D: the Golden diagnostic step (1) reuses the EXISTING --fetch-firstparty path (the strict variant) against the committed request file — no new Google client/path", () => {
  const block = extractStepBlock(code, /Run Golden Search Console diagnostic/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]diagnostic-golden-search-console['"]/.test(block), "must be gated to the diagnostic run_type only");
  assert.ok(/--fetch-firstparty-strict=agent\/diagnostics\/golden-search-console-request\.json/.test(block), "must invoke the existing --fetch-firstparty-strict path against the committed, reviewable request file");
  assert.strictEqual(/--fetch-firstparty=/.test(block.replace("--fetch-firstparty-strict=", "")), false, "must use the STRICT variant, not the plain orchestrator-facing one (a config/auth/API failure must fail this job)");
  assert.ok(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:\s*\$\{\{\s*vars\.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT\s*\}\}/.test(block), "must use the SAME GOOGLE_IMPERSONATE_SERVICE_ACCOUNT variable production runs use — no separate/local credential path");
  assert.ok(/GSC_SITE_URL:\s*\$\{\{\s*vars\.GSC_SITE_URL\s*\}\}/.test(block));
});

await test("Phase 7D: the Golden diagnostic step (4) is not marked continue-on-error — an auth/API/config failure (strict-mode exit 1) must fail the job visibly, not return green", () => {
  const block = extractStepBlock(code, /Run Golden Search Console diagnostic/);
  assert.strictEqual(/continue-on-error/.test(block), false);
});

await test("Phase 7D: the diagnostic (2) can never reach rotation state — --refresh-rotation-evidence/--weekly are never invoked for it, and the rotation-evidence step stays gated to weekly only", () => {
  const diagnosticBlock = extractStepBlock(code, /Run Golden Search Console diagnostic/);
  assert.strictEqual(/--refresh-rotation-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--weekly/.test(diagnosticBlock), false);
  // The ONLY step that ever calls --refresh-rotation-evidence remains
  // gated to weekly alone (re-asserted here, not just in the Phase 7B
  // test above, because this is exactly the invariant that keeps the
  // diagnostic from ever mutating research-rotation-state.json).
  const rotationBlock = extractStepBlock(code, /Refresh weekly rotation evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(rotationBlock));
});

await test("Phase 7D: the diagnostic (3) can never run the ordinary Agent pipeline, so it can never create/apply a proposal or make a website change — the main Agent step is gated to daily/weekly only", () => {
  const mainAgentBlock = extractStepBlock(code, /Run Website Agent \(\$\{\{ env.RUN_TYPE \}\}\)/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]daily['"]\s*\|\|\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(mainAgentBlock), "the --daily/--weekly Agent pass must be gated OUT for the diagnostic run_type");
  const diagnosticBlock = extractStepBlock(code, /Run Golden Search Console diagnostic/);
  assert.strictEqual(/--daily/.test(diagnosticBlock), false);
  assert.strictEqual(/apply-safe/.test(diagnosticBlock), false);
});

await test("Phase 7D: the diagnostic's own Supabase-config check is skipped (irrelevant — no Agent pipeline, no proposal sync ever runs for it)", () => {
  const block = extractStepBlock(code, /Verify required Supabase configuration/);
  assert.ok(/if:\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-golden-search-console['"]/.test(block));
  assert.ok(/if:\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-golden-search-console['"]\s*&&\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-golden-ga4['"]/.test(block), "the Supabase check must also be skipped for the GA4 diagnostic — same reasoning as the Search Console one");
});

await test("Phase 7E: the diagnostic-golden-ga4 run_type option exists alongside daily/weekly/diagnostic-golden-search-console, which stay unchanged", () => {
  assert.ok(/-\s*diagnostic-golden-ga4/.test(code), "expected a diagnostic-golden-ga4 option on the run_type input");
  assert.ok(/-\s*diagnostic-golden-search-console/.test(code), "the existing Search Console diagnostic option must still exist, unchanged");
  assert.ok(/-\s*daily/.test(code) && /-\s*weekly/.test(code), "daily/weekly options must still exist, unchanged");
  assert.ok(/default:\s*daily/.test(code), "default must still be daily — the GA4 diagnostic is opt-in only, never the default");
});

await test("Phase 7E: the Golden GA4 diagnostic step (1) reuses the EXISTING --fetch-firstparty path (the strict variant) against its own committed request file — no new Google client/path, no second GA4 networking implementation", () => {
  const block = extractStepBlock(code, /Run Golden GA4 diagnostic/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]diagnostic-golden-ga4['"]/.test(block), "must be gated to the GA4 diagnostic run_type only");
  assert.ok(/--fetch-firstparty-strict=agent\/diagnostics\/golden-ga4-request\.json/.test(block), "must invoke the existing --fetch-firstparty-strict path against the committed, reviewable GA4 request file");
  assert.strictEqual(/--fetch-firstparty=/.test(block.replace("--fetch-firstparty-strict=", "")), false, "must use the STRICT variant, not the plain orchestrator-facing one (a config/auth/API failure must fail this job)");
  assert.ok(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:\s*\$\{\{\s*vars\.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT\s*\}\}/.test(block), "must use the SAME GOOGLE_IMPERSONATE_SERVICE_ACCOUNT variable production runs use — no separate/local credential path");
  assert.ok(/GA4_PROPERTY_ID:\s*\$\{\{\s*vars\.GA4_PROPERTY_ID\s*\}\}/.test(block));
  assert.strictEqual(/GSC_SITE_URL/.test(block), false, "the GA4 diagnostic has no business referencing GSC_SITE_URL — that belongs only to the Search Console diagnostic");
});

await test("Phase 7E: the Golden GA4 diagnostic step is not marked continue-on-error — an auth/API/config failure (strict-mode exit 1) must fail the job visibly, not return green", () => {
  const block = extractStepBlock(code, /Run Golden GA4 diagnostic/);
  assert.strictEqual(/continue-on-error/.test(block), false);
});

await test("Phase 7E: the GA4 diagnostic can never reach rotation state — --refresh-rotation-evidence/--weekly are never invoked for it, and the rotation-evidence step stays gated to weekly only", () => {
  const diagnosticBlock = extractStepBlock(code, /Run Golden GA4 diagnostic/);
  assert.strictEqual(/--refresh-rotation-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--weekly/.test(diagnosticBlock), false);
  const rotationBlock = extractStepBlock(code, /Refresh weekly rotation evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(rotationBlock));
});

await test("Phase 7E: the GA4 diagnostic can never run the ordinary Agent pipeline, so it can never create/apply a proposal or make a website change — the main Agent step stays gated to daily/weekly only", () => {
  const mainAgentBlock = extractStepBlock(code, /Run Website Agent \(\$\{\{ env.RUN_TYPE \}\}\)/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]daily['"]\s*\|\|\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(mainAgentBlock), "the --daily/--weekly Agent pass must be gated OUT for every diagnostic run_type, including the new GA4 one");
  const diagnosticBlock = extractStepBlock(code, /Run Golden GA4 diagnostic/);
  assert.strictEqual(/--daily/.test(diagnosticBlock), false);
  assert.strictEqual(/apply-safe/.test(diagnosticBlock), false);
});

await test("Phase 7E: the GA4 diagnostic step runs AFTER the Search Console diagnostic step and does not alter its gating — the two diagnostics are independent, mutually exclusive run_type values, never both active in one dispatch", () => {
  const lines = code.split("\n");
  const gscIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Golden Search Console diagnostic/.test(l));
  const ga4Idx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Golden GA4 diagnostic/.test(l));
  assert.ok(gscIdx > -1 && ga4Idx > -1);
  assert.ok(ga4Idx > gscIdx, "expected the GA4 diagnostic step to be declared after the Search Console diagnostic step");
  const gscBlock = extractStepBlock(code, /Run Golden Search Console diagnostic/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]diagnostic-golden-search-console['"]/.test(gscBlock), "the Search Console diagnostic's own gating must be unaffected by adding the GA4 diagnostic");
});

await test("Phase 10: the diagnostic-denver-leafdrop run_type option exists alongside daily/weekly/the two Golden diagnostics, which stay unchanged", () => {
  assert.ok(/-\s*diagnostic-denver-leafdrop/.test(code), "expected a diagnostic-denver-leafdrop option on the run_type input");
  assert.ok(/-\s*diagnostic-golden-search-console/.test(code) && /-\s*diagnostic-golden-ga4/.test(code), "both existing Golden diagnostic options must still exist, unchanged");
  assert.ok(/-\s*daily/.test(code) && /-\s*weekly/.test(code), "daily/weekly options must still exist, unchanged");
  assert.ok(/default:\s*daily/.test(code), "default must still be daily — the local-source diagnostic is opt-in only, never the default");
});

await test("Phase 10: the Denver LeafDrop diagnostic step reuses the EXISTING --fetch-local-source-strict= path against the registry's own 'denver-leafdrop' entry id — no raw URL, no new fetch path", () => {
  const block = extractStepBlock(code, /Run Denver LeafDrop local-source diagnostic/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]diagnostic-denver-leafdrop['"]/.test(block), "must be gated to the local-source diagnostic run_type only");
  assert.ok(/--fetch-local-source-strict=denver-leafdrop/.test(block), "must invoke the strict path against the registry entry id, never a literal URL");
});

await test("Phase 10: the Denver LeafDrop diagnostic step is not marked continue-on-error — a robots/network/HTTP failure must fail the job visibly, not return green", () => {
  const block = extractStepBlock(code, /Run Denver LeafDrop local-source diagnostic/);
  assert.strictEqual(/continue-on-error/.test(block), false);
});

await test("Phase 10: the Denver LeafDrop diagnostic needs NO Google Cloud/WIF credentials — the config-check and auth steps both skip for it, and the diagnostic step itself declares no Google env vars", () => {
  const gcpCheckBlock = extractStepBlock(code, /Verify required Google Cloud configuration/);
  assert.ok(/if:\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-denver-leafdrop['"]/.test(gcpCheckBlock), "the Google Cloud config check must skip for this diagnostic");

  const authBlock = extractStepBlock(code, /Authenticate to Google Cloud/);
  assert.ok(/if:\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-denver-leafdrop['"]/.test(authBlock), "the Google Cloud auth step must skip for this diagnostic");

  const diagnosticBlock = extractStepBlock(code, /Run Denver LeafDrop local-source diagnostic/);
  assert.strictEqual(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT/.test(diagnosticBlock), false, "this diagnostic has no Google Cloud dependency at all — it must never reference this variable");
  assert.strictEqual(/GSC_SITE_URL|GA4_PROPERTY_ID/.test(diagnosticBlock), false);
});

await test("Phase 10: the diagnostic's own Supabase-config check is skipped (irrelevant — no Agent pipeline, no proposal sync ever runs for it), alongside the two Golden diagnostics", () => {
  const block = extractStepBlock(code, /Verify required Supabase configuration/);
  assert.ok(/if:\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-golden-search-console['"]\s*&&\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-golden-ga4['"]\s*&&\s*env.RUN_TYPE\s*!=\s*['"]diagnostic-denver-leafdrop['"]/.test(block), "the Supabase check must also skip for the Denver LeafDrop diagnostic, alongside the existing two");
});

await test("Phase 10: the Denver LeafDrop diagnostic can never reach rotation state or the ordinary Agent pipeline — --refresh-rotation-evidence/--refresh-finding-evidence/--daily/--weekly are never invoked for it, and those steps stay gated to their own run_types only", () => {
  const diagnosticBlock = extractStepBlock(code, /Run Denver LeafDrop local-source diagnostic/);
  assert.strictEqual(/--refresh-rotation-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--refresh-finding-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--daily|--weekly/.test(diagnosticBlock), false);
  assert.strictEqual(/apply-safe/.test(diagnosticBlock), false);

  const mainAgentBlock = extractStepBlock(code, /Run Website Agent \(\$\{\{ env.RUN_TYPE \}\}\)/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]daily['"]\s*\|\|\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(mainAgentBlock), "the --daily/--weekly Agent pass must stay gated OUT for every diagnostic run_type, including the new one");

  const rotationBlock = extractStepBlock(code, /Refresh weekly rotation evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(rotationBlock), "the rotation-evidence refresh step's own gating must be unaffected by adding this diagnostic");
  const findingBlock = extractStepBlock(code, /Refresh finding-level query evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(findingBlock), "the finding-evidence refresh step's own gating must be unaffected by adding this diagnostic");
});

await test("Finding-level query evidence refresh step exists, runs ONLY for weekly dispatches, runs AFTER the rotation-evidence refresh step and BEFORE the main Agent step, and is not itself apply-safe/mutating", () => {
  const block = extractStepBlock(code, /Refresh finding-level query evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must be gated to weekly dispatches only — a daily run must never attempt this");
  assert.ok(/--refresh-finding-evidence/.test(block));
  assert.strictEqual(/apply-safe/.test(block), false);
  assert.strictEqual(/continue-on-error/.test(block), false);

  const lines = code.split("\n");
  const rotationIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh weekly rotation evidence/.test(l));
  const findingIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh finding-level query evidence/.test(l));
  const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
  assert.ok(rotationIdx > -1 && findingIdx > -1 && mainRunIdx > -1);
  assert.ok(findingIdx > rotationIdx, "finding evidence refresh must run AFTER rotation evidence refresh");
  assert.ok(mainRunIdx > findingIdx, "finding evidence refresh must run BEFORE the main --daily/--weekly Agent pass");
});

await test("Finding-level query evidence refresh step uses the SAME GOOGLE_IMPERSONATE_SERVICE_ACCOUNT/GSC_SITE_URL variables production runs use — no separate/local credential path", () => {
  const block = extractStepBlock(code, /Refresh finding-level query evidence/);
  assert.ok(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:\s*\$\{\{\s*vars\.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT\s*\}\}/.test(block));
  assert.ok(/GSC_SITE_URL:\s*\$\{\{\s*vars\.GSC_SITE_URL\s*\}\}/.test(block));
});

await test("Daily dispatches remain behaviorally unchanged by the finding-level query evidence refresh — it is gated OUT for every run_type except 'weekly', same exclusivity as the rotation-evidence refresh step", () => {
  const findingBlock = extractStepBlock(code, /Refresh finding-level query evidence/);
  const ifLineMatch = findingBlock.match(/if:\s*(.+)/);
  assert.ok(ifLineMatch, "Finding-level query evidence refresh must have an explicit if: condition");
  assert.strictEqual(ifLineMatch[1].trim(), "env.RUN_TYPE == 'weekly'", "must be gated to exactly weekly — never daily, never a diagnostic run_type, never unconditional");
});

await test("Phase 12: the lead-event evidence refresh step exists, runs ONLY for weekly dispatches, runs AFTER the finding-evidence refresh step and BEFORE the main Agent step, and is not itself apply-safe/mutating", () => {
  const block = extractStepBlock(code, /Refresh lead-event evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must be gated to weekly dispatches only — a daily run must never attempt this");
  assert.ok(/--refresh-lead-event-evidence/.test(block));
  assert.strictEqual(/apply-safe/.test(block), false);
  assert.strictEqual(/continue-on-error/.test(block), false);

  const lines = code.split("\n");
  const findingIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh finding-level query evidence/.test(l));
  const leadEventIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh lead-event evidence/.test(l));
  const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
  assert.ok(findingIdx > -1 && leadEventIdx > -1 && mainRunIdx > -1);
  assert.ok(leadEventIdx > findingIdx, "lead-event evidence refresh must run AFTER finding evidence refresh");
  assert.ok(mainRunIdx > leadEventIdx, "lead-event evidence refresh must run BEFORE the main --daily/--weekly Agent pass");
});

await test("Phase 12: the lead-event evidence refresh step uses GA4 credentials only (GOOGLE_IMPERSONATE_SERVICE_ACCOUNT + GA4_PROPERTY_ID) and never references GSC_SITE_URL — it never calls Search Console", () => {
  const block = extractStepBlock(code, /Refresh lead-event evidence/);
  assert.ok(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:\s*\$\{\{\s*vars\.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT\s*\}\}/.test(block));
  assert.ok(/GA4_PROPERTY_ID:\s*\$\{\{\s*vars\.GA4_PROPERTY_ID\s*\}\}/.test(block));
  assert.strictEqual(/GSC_SITE_URL/.test(block), false);
});

await test("Phase 12: Daily dispatches remain behaviorally unchanged by the lead-event evidence refresh — it is gated to exactly 'weekly', same exclusivity as the other weekly-only refresh steps", () => {
  const block = extractStepBlock(code, /Refresh lead-event evidence/);
  const ifLineMatch = block.match(/if:\s*(.+)/);
  assert.ok(ifLineMatch, "lead-event evidence refresh must have an explicit if: condition");
  assert.strictEqual(ifLineMatch[1].trim(), "env.RUN_TYPE == 'weekly'", "must be gated to exactly weekly — never daily, never a diagnostic run_type, never unconditional");
});

await test("Phase 12: the lead-event evidence refresh step's addition does not disturb any diagnostic's isolation — no diagnostic step invokes --refresh-lead-event-evidence, and the main Agent pass stays gated to daily/weekly only", () => {
  for (const diagName of [/Run Golden Search Console diagnostic/, /Run Golden GA4 diagnostic/, /Run Denver LeafDrop local-source diagnostic/]) {
    const block = extractStepBlock(code, diagName);
    assert.strictEqual(/--refresh-lead-event-evidence/.test(block), false);
  }
  const mainAgentBlock = extractStepBlock(code, /Run Website Agent \(\$\{\{ env.RUN_TYPE \}\}\)/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]daily['"]\s*\|\|\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(mainAgentBlock));
});

await test("Phase 11B: the local-source-evidence refresh step exists, runs ONLY for weekly dispatches, runs AFTER the finding-evidence refresh step and BEFORE the main Agent step, and is not itself apply-safe/mutating", () => {
  const block = extractStepBlock(code, /Refresh local-source evidence/);
  assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must be gated to weekly dispatches only — a daily run must never attempt this");
  assert.ok(/--refresh-local-source-evidence/.test(block));
  assert.strictEqual(/apply-safe/.test(block), false);
  assert.strictEqual(/continue-on-error/.test(block), false);

  const lines = code.split("\n");
  const findingIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh finding-level query evidence/.test(l));
  const localSourceIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh local-source evidence/.test(l));
  const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
  assert.ok(findingIdx > -1 && localSourceIdx > -1 && mainRunIdx > -1);
  assert.ok(localSourceIdx > findingIdx, "local-source evidence refresh must run AFTER finding evidence refresh");
  assert.ok(mainRunIdx > localSourceIdx, "local-source evidence refresh must run BEFORE the main --daily/--weekly Agent pass");
});

await test("Phase 11B: the local-source-evidence refresh step needs NO Google Cloud/WIF credentials — it declares no Google env vars (same plain-HTTP-fetch posture as the Denver LeafDrop diagnostic)", () => {
  const block = extractStepBlock(code, /Refresh local-source evidence/);
  assert.strictEqual(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT|GSC_SITE_URL|GA4_PROPERTY_ID/.test(block), false);
});

await test("Phase 11B: Daily dispatches remain behaviorally unchanged by the local-source-evidence refresh — it is gated to exactly 'weekly', same exclusivity as the other two weekly-only refresh steps", () => {
  const block = extractStepBlock(code, /Refresh local-source evidence/);
  const ifLineMatch = block.match(/if:\s*(.+)/);
  assert.ok(ifLineMatch, "local-source-evidence refresh must have an explicit if: condition");
  assert.strictEqual(ifLineMatch[1].trim(), "env.RUN_TYPE == 'weekly'", "must be gated to exactly weekly — never daily, never a diagnostic run_type, never unconditional");
});

await test("Phase 11B: the local-source-evidence refresh step's addition does not disturb the Denver LeafDrop diagnostic's own isolation — that diagnostic still never invokes --refresh-local-source-evidence, --refresh-rotation-evidence, --refresh-finding-evidence, or --daily/--weekly", () => {
  const diagnosticBlock = extractStepBlock(code, /Run Denver LeafDrop local-source diagnostic/);
  assert.strictEqual(/--refresh-local-source-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--refresh-rotation-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--refresh-finding-evidence/.test(diagnosticBlock), false);
  assert.strictEqual(/--daily|--weekly/.test(diagnosticBlock), false);
});

await test("a generic 'Record workflow start time' step exists, runs unconditionally (no if: gate), right after Checkout, and exports WORKFLOW_STARTED_AT via $GITHUB_ENV so every later step in the job inherits it automatically", () => {
  const lines = code.split("\n");
  const checkoutIdx = lines.findIndex((l) => /^\s*- name:\s*Checkout\b/.test(l));
  const workflowStartIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Record workflow start time/.test(l));
  assert.ok(checkoutIdx > -1 && workflowStartIdx > -1, "expected both a Checkout step and a Record workflow start time step");
  const nextNamedStepAfterCheckout = lines.findIndex((l, i) => i > checkoutIdx && /^\s*- name:/.test(l));
  assert.strictEqual(workflowStartIdx, nextNamedStepAfterCheckout, "the workflow-start-time step must be the step IMMEDIATELY after Checkout (no other named step in between), before any other step reads/needs it");

  const block = extractStepBlock(code, /Record workflow start time/);
  assert.strictEqual(/^\s*if:/m.test(block), false, "must run unconditionally — it is generic, not weekly/run_type-specific, and is simply unused by daily/diagnostic dispatches");
  assert.ok(/WORKFLOW_STARTED_AT=.*>>\s*["']?\$GITHUB_ENV["']?/.test(block), "expected it to append WORKFLOW_STARTED_AT to $GITHUB_ENV (which GitHub Actions then carries into every later step automatically, with no per-step env: entry needed)");

  const rotationIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh weekly rotation evidence/.test(l));
  const findingIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh finding-level query evidence/.test(l));
  const leadEventIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh lead-event evidence/.test(l));
  const localSourceIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh local-source evidence/.test(l));
  const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
  assert.ok(
    workflowStartIdx < rotationIdx && workflowStartIdx < findingIdx && workflowStartIdx < leadEventIdx && workflowStartIdx < localSourceIdx && workflowStartIdx < mainRunIdx,
    "the workflow-start-time step must precede every step whose report-building needs to read WORKFLOW_STARTED_AT"
  );
});

  await test("Pre-acceptance hardening (audit finding #8): a hard guard step fails the job if the workflow is not running against refs/heads/main, declared early (before any Agent/Google Cloud work)", () => {
    const lines = code.split("\n");
    const guardIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Verify running on refs\/heads\/main/.test(l));
    assert.ok(guardIdx > -1, "expected a dedicated step verifying the ref");
    const block = extractStepBlock(code, /Verify running on refs\/heads\/main/);
    assert.ok(/if:\s*github\.ref\s*!=\s*['"]refs\/heads\/main['"]/.test(block), "must fail specifically when NOT on refs/heads/main");
    assert.ok(/::error::/.test(block), "must fail loudly with a clear error, never a silent skip");
    assert.ok(/exit 1/.test(block));

    const checkoutIdx = lines.findIndex((l) => /^\s*- name:\s*Checkout\b/.test(l));
    const supabaseIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Verify required Supabase configuration/.test(l));
    assert.ok(checkoutIdx > -1 && supabaseIdx > -1 && guardIdx > checkoutIdx && guardIdx < supabaseIdx, "the ref guard must run early — after checkout, before any credential verification or Agent/Google Cloud work");
  });

  await test("Pre-acceptance hardening (audit finding #8): the Persist and Push steps ALSO gate on github.ref == refs/heads/main directly (defense in depth, since both are if: always() and would otherwise still run after the guard step fails)", () => {
    const persistBlock = extractStepBlock(code, /Persist Agent artifacts/);
    assert.ok(/if:\s*always\(\)\s*&&\s*github\.ref\s*==\s*['"]refs\/heads\/main['"]/.test(persistBlock), "the persist step's own if: must also require github.ref == refs/heads/main");

    const pushBlock = extractStepBlock(code, /Push to main/);
    assert.ok(/github\.ref\s*==\s*['"]refs\/heads\/main['"]/.test(pushBlock), "the push step's own if: must also require github.ref == refs/heads/main");
    assert.ok(/steps\.persist\.outcome\s*==\s*['"]success['"]/.test(pushBlock), "the existing persist-outcome gate must still be present, unchanged");
  });

  await test("Pre-acceptance hardening (audit finding #1): the completed-job evidence refresh step exists, runs ONLY for weekly dispatches, runs BEFORE the rotation-evidence refresh step (which also reads completed-job evidence via computePriorities()) and BEFORE the main Agent step", () => {
    const block = extractStepBlock(code, /Refresh completed-job evidence/);
    assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must be gated to weekly dispatches only");
    assert.ok(/--refresh-completed-jobs/.test(block));
    assert.strictEqual(/apply-safe/.test(block), false);
    assert.strictEqual(/continue-on-error/.test(block), false);
    assert.ok(/secrets\.SUPABASE_URL/.test(block) && /secrets\.SUPABASE_SECRET_KEY/.test(block), "needs the same Supabase credentials proposal sync already uses — no separate credential path");

    const lines = code.split("\n");
    const completedJobsIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh completed-job evidence/.test(l));
    const rotationIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh weekly rotation evidence/.test(l));
    const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
    assert.ok(completedJobsIdx > -1 && rotationIdx > -1 && mainRunIdx > -1);
    assert.ok(rotationIdx > completedJobsIdx, "completed-job evidence must be refreshed BEFORE rotation-evidence refresh, since research-rotation.js's computePriorities() (called by both the rotation-evidence refresh step and the final --weekly pass) scores using completedJobCitySummary — refreshing it any later would let the two computations see different completed-job evidence within the same dispatch");
    assert.ok(mainRunIdx > completedJobsIdx, "completed-job evidence refresh must run BEFORE the main --daily/--weekly Agent pass");
  });

  await test("CRM cleanup/verification audit (2026-10-21): the integration-health check step exists, runs for BOTH daily and weekly dispatches (not gated to one), runs AFTER Google Cloud auth and BEFORE the main Agent step, and uses the same Google credentials as the Golden diagnostics", () => {
    const block = extractStepBlock(code, /Check GSC\/GA4 integration health/);
    assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]daily['"]\s*\|\|\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must run for both daily and weekly, unlike the weekly-only evidence-refresh steps");
    assert.ok(/--check-integrations/.test(block));
    assert.strictEqual(/apply-safe/.test(block), false);
    assert.strictEqual(/continue-on-error/.test(block), false);
    assert.ok(/vars\.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT/.test(block) && /vars\.GSC_SITE_URL/.test(block) && /vars\.GA4_PROPERTY_ID/.test(block), "needs the same Google credentials the Golden diagnostics already use — no separate credential path");

    const lines = code.split("\n");
    const authIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Authenticate to Google Cloud/.test(l));
    const healthIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Check GSC\/GA4 integration health/.test(l));
    const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
    assert.ok(authIdx > -1 && healthIdx > -1 && mainRunIdx > -1);
    assert.ok(healthIdx > authIdx, "integration-health check must run AFTER Google Cloud auth is established");
    assert.ok(mainRunIdx > healthIdx, "integration-health check must run BEFORE the main --daily/--weekly Agent pass");
  });

  await test("CRM cleanup/verification audit (2026-10-21): the integration-health check step's addition does not disturb any diagnostic's isolation — no diagnostic invokes --check-integrations, and it never runs for a diagnostic dispatch", () => {
    for (const diagName of [/Run Golden Search Console diagnostic/, /Run Golden GA4 diagnostic/, /Run Denver LeafDrop local-source diagnostic/]) {
      const block = extractStepBlock(code, diagName);
      assert.strictEqual(/--check-integrations/.test(block), false);
    }
  });

  await test("Pre-acceptance hardening (audit finding #1): the cross-source synthesis step exists, runs ONLY for weekly dispatches, runs AFTER every other weekly-only refresh step and BEFORE the main Agent step, and needs no credentials", () => {
    const block = extractStepBlock(code, /Run cross-source evidence synthesis/);
    assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(block), "must be gated to weekly dispatches only");
    assert.ok(/--run-synthesis/.test(block));
    assert.strictEqual(/apply-safe/.test(block), false);
    assert.strictEqual(/continue-on-error/.test(block), false);
    assert.strictEqual(/GOOGLE_IMPERSONATE_SERVICE_ACCOUNT|GSC_SITE_URL|GA4_PROPERTY_ID|SUPABASE_URL|SUPABASE_SECRET_KEY/.test(block), false, "run-synthesis is pure/network-free — it must declare no credentials at all");

    const lines = code.split("\n");
    const completedJobsIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh completed-job evidence/.test(l));
    const localSourceIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Refresh local-source evidence/.test(l));
    const synthesisIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run cross-source evidence synthesis/.test(l));
    const mainRunIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Run Website Agent/.test(l));
    assert.ok(completedJobsIdx > -1 && localSourceIdx > -1 && synthesisIdx > -1 && mainRunIdx > -1);
    assert.ok(synthesisIdx > completedJobsIdx && synthesisIdx > localSourceIdx, "synthesis must run AFTER every weekly-only evidence-refresh step, since it combines whatever they just gathered");
    assert.ok(mainRunIdx > synthesisIdx, "synthesis must run BEFORE the main --daily/--weekly Agent pass, so --weekly's own report/proposal sync sees any newly-written synthesis result in the same dispatch");
  });

  await test("Pre-acceptance hardening (audit finding #1): neither the new completed-job-evidence refresh step nor the new synthesis step disturbs any diagnostic's isolation — no diagnostic invokes either new flag, and the main Agent pass stays gated to daily/weekly only", () => {
    for (const diagName of [/Run Golden Search Console diagnostic/, /Run Golden GA4 diagnostic/, /Run Denver LeafDrop local-source diagnostic/]) {
      const block = extractStepBlock(code, diagName);
      assert.strictEqual(/--refresh-completed-jobs/.test(block), false);
      assert.strictEqual(/--run-synthesis/.test(block), false);
    }
    const mainAgentBlock = extractStepBlock(code, /Run Website Agent \(\$\{\{ env.RUN_TYPE \}\}\)/);
    assert.ok(/if:\s*env.RUN_TYPE\s*==\s*['"]daily['"]\s*\|\|\s*env.RUN_TYPE\s*==\s*['"]weekly['"]/.test(mainAgentBlock));
  });

  // --- Recurring scheduling: effective RUN_TYPE resolution -------------

  await test("Recurring scheduling: the 'Resolve effective run type' step exists, runs right after 'Record workflow start time', and sets RUN_TYPE via $GITHUB_ENV (same mechanism as WORKFLOW_STARTED_AT)", () => {
    const lines = code.split("\n");
    const workflowStartIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Record workflow start time/.test(l));
    const resolveIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Resolve effective run type/.test(l));
    assert.ok(workflowStartIdx > -1 && resolveIdx > -1);
    const nextNamedStepAfterWorkflowStart = lines.findIndex((l, i) => i > workflowStartIdx && /^\s*- name:/.test(l));
    assert.strictEqual(resolveIdx, nextNamedStepAfterWorkflowStart, "Resolve effective run type must be the step immediately after Record workflow start time");

    const block = extractStepBlock(code, /Resolve effective run type/);
    assert.ok(/id:\s*resolve_run_type\b/.test(block), "needs a stable id so later steps (including Validate) can gate on its outcome");
    assert.ok(/echo\s+"RUN_TYPE=\$RESOLVED"\s*>>\s*"\$GITHUB_ENV"/.test(block), "must export RUN_TYPE via $GITHUB_ENV, same mechanism as WORKFLOW_STARTED_AT");
  });

  await test("Recurring scheduling: manual workflow_dispatch resolution passes inputs.run_type straight through, unchanged — manual daily/weekly/diagnostic-* all still resolve to themselves", () => {
    const block = extractStepBlock(code, /Resolve effective run type/);
    assert.ok(/workflow_dispatch/.test(block) && /RESOLVED="\$\{\{\s*inputs\.run_type\s*\}\}"/.test(block), "workflow_dispatch must resolve RUN_TYPE from inputs.run_type verbatim, preserving daily/weekly/every diagnostic value exactly as dispatched");
  });

  await test("Recurring scheduling: scheduled Daily cron resolves to RUN_TYPE=daily, scheduled Weekly cron resolves to RUN_TYPE=weekly", () => {
    const block = extractStepBlock(code, /Resolve effective run type/);
    assert.ok(/"7 9 \* \* \*"\)[\s\S]*?RESOLVED="daily"/.test(block), "the Daily cron's case branch must resolve to RUN_TYPE=daily");
    assert.ok(/"12 10 \* \* 0"\)[\s\S]*?RESOLVED="weekly"/.test(block), "the Weekly cron's case branch must resolve to RUN_TYPE=weekly");
  });

  await test("Recurring scheduling: scheduled events can NEVER resolve to a diagnostic RUN_TYPE — the schedule branch's case statement only ever produces daily/weekly, never a diagnostic-* value, and a mismatched cron fails closed rather than falling through to one", () => {
    const block = extractStepBlock(code, /Resolve effective run type/);
    const scheduleBranchMatch = block.match(/elif \[ "\$\{\{ github\.event_name \}\}" = "schedule" \][\s\S]*?\bfi\b/);
    assert.ok(scheduleBranchMatch, "expected an explicit `schedule` branch in the resolver");
    assert.strictEqual(/diagnostic-/.test(scheduleBranchMatch[0]), false, "the schedule branch's case statement must never produce a diagnostic-* value");
  });

  await test("Recurring scheduling: an unrecognized scheduled cron fails closed — loud error, nonzero exit, never a silent default to daily/weekly/manual", () => {
    const block = extractStepBlock(code, /Resolve effective run type/);
    const defaultCaseMatch = block.match(/\*\)\s*\n\s*echo "::error::Unrecognized schedule cron[\s\S]*?exit 1/);
    assert.ok(defaultCaseMatch, "expected the case statement's `*)` default branch to emit ::error:: and exit 1 for an unmatched schedule cron");
    // Also: any trigger event other than workflow_dispatch/schedule must fail closed too, never silently fall through.
    assert.ok(/echo "::error::Unexpected trigger event[\s\S]*?exit 1/.test(block), "an unexpected event_name must also fail closed, never guess a run type");
  });

  await test("Recurring scheduling: the 'Validate effective run type' step exists immediately after Resolve, independently re-checks RUN_TYPE is one of the five known values, and explicitly fails closed if a scheduled trigger ever resolved to a diagnostic value", () => {
    const lines = code.split("\n");
    const resolveIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Resolve effective run type/.test(l));
    const validateIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Validate effective run type/.test(l));
    const guardIdx = lines.findIndex((l) => /^\s*- name:/.test(l) && /Verify running on refs\/heads\/main/.test(l));
    assert.ok(resolveIdx > -1 && validateIdx > -1 && guardIdx > -1);
    const nextNamedStepAfterResolve = lines.findIndex((l, i) => i > resolveIdx && /^\s*- name:/.test(l));
    assert.strictEqual(validateIdx, nextNamedStepAfterResolve, "Validate effective run type must be the step immediately after Resolve effective run type");
    assert.ok(validateIdx < guardIdx, "RUN_TYPE must be resolved AND validated before the branch guard, before any Supabase/Google Cloud work, and before any evidence refresh or Agent execution");

    const block = extractStepBlock(code, /Validate effective run type/);
    assert.ok(/daily\|weekly\|diagnostic-golden-search-console\|diagnostic-golden-ga4\|diagnostic-denver-leafdrop/.test(block), "must enumerate and check against exactly the five known RUN_TYPE values");
    assert.ok(/exit 1/.test(block), "an unrecognized RUN_TYPE must fail closed");
    assert.ok(/github\.event_name.*=.*"schedule"/.test(block) && /diagnostic-\*/.test(block), "must independently re-assert that a scheduled trigger can never carry a diagnostic-* RUN_TYPE");
  });

  await test("Recurring scheduling: the main Agent step's env no longer re-reads inputs.run_type — $RUN_TYPE is inherited from $GITHUB_ENV set by the resolver, avoiding duplicated run-type logic", () => {
    const mainAgentBlock = extractStepBlock(code, /Run Website Agent \(\$\{\{ env.RUN_TYPE \}\}\)/);
    assert.strictEqual(/RUN_TYPE:\s*\$\{\{\s*inputs\.run_type\s*\}\}/.test(mainAgentBlock), false, "no per-step RUN_TYPE env override should remain — it must come from the job-wide $GITHUB_ENV value only");
    assert.ok(/run:\s*node agent\/cli\.js "--\$\{RUN_TYPE\}" --json/.test(mainAgentBlock));
  });

  await test("Recurring scheduling: Daily skips every one of the six Weekly-only evidence/research/synthesis steps — each is gated to exactly env.RUN_TYPE == 'weekly', never daily", () => {
    for (const stepName of [
      /Refresh completed-job evidence/,
      /Refresh weekly rotation evidence/,
      /Refresh finding-level query evidence/,
      /Refresh lead-event evidence/,
      /Refresh local-source evidence/,
      /Run cross-source evidence synthesis/,
    ]) {
      const block = extractStepBlock(code, stepName);
      const ifLineMatch = block.match(/if:\s*(.+)/);
      assert.ok(ifLineMatch, `expected an explicit if: condition on the step matching ${stepName}`);
      assert.strictEqual(ifLineMatch[1].trim(), "env.RUN_TYPE == 'weekly'", `step matching ${stepName} must be gated to exactly weekly`);
    }
  });

  await test("Recurring scheduling: Weekly executes all six accepted pre-run stages in the exact accepted order — completed-jobs -> rotation -> finding -> lead-event -> local-source -> synthesis -> the main Weekly Agent pass", () => {
    const lines = code.split("\n");
    const idx = (nameRe) => lines.findIndex((l) => /^\s*- name:/.test(l) && nameRe.test(l));
    const completedJobsIdx = idx(/Refresh completed-job evidence/);
    const rotationIdx = idx(/Refresh weekly rotation evidence/);
    const findingIdx = idx(/Refresh finding-level query evidence/);
    const leadEventIdx = idx(/Refresh lead-event evidence/);
    const localSourceIdx = idx(/Refresh local-source evidence/);
    const synthesisIdx = idx(/Run cross-source evidence synthesis/);
    const mainRunIdx = idx(/Run Website Agent \(\$\{\{ env\.RUN_TYPE \}\}\)/);
    const order = { completedJobsIdx, rotationIdx, findingIdx, leadEventIdx, localSourceIdx, synthesisIdx, mainRunIdx };
    for (const [k, v] of Object.entries(order)) assert.ok(v > -1, `expected to find a step for ${k}`);
    assert.ok(
      completedJobsIdx < rotationIdx &&
        rotationIdx < findingIdx &&
        findingIdx < leadEventIdx &&
        leadEventIdx < localSourceIdx &&
        localSourceIdx < synthesisIdx &&
        synthesisIdx < mainRunIdx,
      `expected strict ordering completed-jobs < rotation < finding < lead-event < local-source < synthesis < main-run, got ${JSON.stringify(order)}`
    );
  });

  await test("Recurring scheduling: manual diagnostic modes remain reachable only via workflow_dispatch — all three diagnostic run_type choice options still exist and still gate their own dedicated steps", () => {
    assert.ok(/-\s*diagnostic-golden-search-console/.test(code));
    assert.ok(/-\s*diagnostic-golden-ga4/.test(code));
    assert.ok(/-\s*diagnostic-denver-leafdrop/.test(code));
    for (const [stepName, runType] of [
      [/Run Golden Search Console diagnostic/, "diagnostic-golden-search-console"],
      [/Run Golden GA4 diagnostic/, "diagnostic-golden-ga4"],
      [/Run Denver LeafDrop local-source diagnostic/, "diagnostic-denver-leafdrop"],
    ]) {
      const block = extractStepBlock(code, stepName);
      const ifLineMatch = block.match(/if:\s*(.+)/);
      assert.strictEqual(ifLineMatch[1].trim(), `env.RUN_TYPE == '${runType}'`);
    }
  });

  await test("Recurring scheduling: RUN_TYPE resolution and validation happen before the refs/heads/main branch guard, before the Supabase/Google Cloud checks, and before any evidence refresh or Agent execution step", () => {
    const lines = code.split("\n");
    const idx = (nameRe) => lines.findIndex((l) => /^\s*- name:/.test(l) && nameRe.test(l));
    const resolveIdx = idx(/Resolve effective run type/);
    const validateIdx = idx(/Validate effective run type/);
    const guardIdx = idx(/Verify running on refs\/heads\/main/);
    const supabaseIdx = idx(/Verify required Supabase configuration/);
    const gcpIdx = idx(/Verify required Google Cloud configuration/);
    const completedJobsIdx = idx(/Refresh completed-job evidence/);
    const mainRunIdx = idx(/Run Website Agent \(\$\{\{ env\.RUN_TYPE \}\}\)/);
    assert.ok(
      resolveIdx < validateIdx &&
        validateIdx < guardIdx &&
        guardIdx < supabaseIdx &&
        supabaseIdx < gcpIdx &&
        gcpIdx < completedJobsIdx &&
        completedJobsIdx < mainRunIdx
    );
  });

  await test("Recurring scheduling: the concurrency group and cancel-in-progress setting are untouched by the schedule addition", () => {
    const concurrencyBlockMatch = code.match(/concurrency:\n([\s\S]*?)\n\S/);
    assert.ok(concurrencyBlockMatch, "expected a concurrency: block");
    assert.ok(/group:\s*website-agent-runner/.test(concurrencyBlockMatch[1]));
    assert.ok(/cancel-in-progress:\s*false/.test(concurrencyBlockMatch[1]));
  });

  await test("checks out the repo and installs dependencies via npm ci (lockfile-respecting)", () => {
    assert.ok(/uses:\s*actions\/checkout@v\d/.test(code));
    assert.ok(/npm ci\b/.test(code));
  });

  await test("uses Node 24, matching this project's deployed runtime (vercel.json nodeVersion \"24.x\")", () => {
    // .vercel/ is gitignored and only exists in a checkout linked with
    // `vercel link`, so the cross-check runs only where it is present.
    const vercelProjectPath = path.join(__dirname, "..", ".vercel", "project.json");
    if (fs.existsSync(vercelProjectPath)) {
      const vercelConfig = JSON.parse(fs.readFileSync(vercelProjectPath, "utf8"));
      assert.ok(vercelConfig.settings.nodeVersion.startsWith("24"), "sanity-check: .vercel/project.json's own nodeVersion should still be 24.x");
    }
    assert.ok(/node-version:\s*["']?24["']?/.test(code));
  });

  if (process.exitCode) process.exit(process.exitCode);
}

main();
