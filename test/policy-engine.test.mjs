import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyseDiff, evaluatePolicy, globToRegExp, renderMarkdown, validatePolicy } from "../lib/policy-engine.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultPolicy = JSON.parse(fs.readFileSync(path.join(root, "config/default-policy.json"), "utf8"));
const sensitiveDiff = fs.readFileSync(path.join(root, "examples/sensitive-change.diff"), "utf8");
const event = JSON.parse(fs.readFileSync(path.join(root, "examples/pull-request-event.json"), "utf8"));

test("glob matcher supports root paths and recursive directory patterns", () => {
  assert.equal(globToRegExp(".github/workflows/**").test(".github/workflows/pr.yml"), true);
  assert.equal(globToRegExp("**/auth/**").test("src/auth/session.ts"), true);
  assert.equal(globToRegExp("**/*.tf").test("infra/prod/main.tf"), true);
});

test("policy validation rejects duplicate levels and invalid waiver ranges before evaluation", () => {
  const duplicateLevels = {
    levels: [
      { id: "R0", minScore: 0 },
      { id: "R0", minScore: 4 }
    ],
    rules: []
  };
  assert.throws(() => validatePolicy(duplicateLevels), /duplicate id/);

  const impossibleWaiver = {
    levels: [
      { id: "R0", minScore: 0 },
      { id: "R3", minScore: 13 }
    ],
    rules: [],
    waivers: [{ id: "bad", minimumLevel: "R3", allowsUpToLevel: "R0" }]
  };
  assert.throws(() => validatePolicy(impossibleWaiver), /minimumLevel above/);

  const invalidBaselineState = {
    levels: [{ id: "R0", minScore: 0 }],
    rules: [],
    evidenceRules: [{
      id: "invalid-baseline-state",
      score: 1,
      when: { baselineStatesAny: ["ignored"] }
    }]
  };
  assert.throws(() => validatePolicy(invalidBaselineState), /only supports new and known/);
});

test("diff analysis returns stable change facts", () => {
  assert.deepEqual(analyseDiff(sensitiveDiff), {
    files: ["src/auth/session.ts"],
    filesChanged: 1,
    linesAdded: 1,
    linesDeleted: 0,
    linesChanged: 1
  });
});

test("diff analysis includes rename-only paths so control files cannot bypass risk rules", () => {
  const renameOnlyDiff = [
    "diff --git a/.github/workflows/pr-compliance.yml b/.github/workflows/disabled.yml",
    "similarity index 100%",
    "rename from .github/workflows/pr-compliance.yml",
    "rename to .github/workflows/disabled.yml"
  ].join("\n");
  const analysis = analyseDiff(renameOnlyDiff);
  assert.deepEqual(analysis.files, [
    ".github/workflows/disabled.yml",
    ".github/workflows/pr-compliance.yml"
  ]);
  const report = evaluatePolicy({ policy: defaultPolicy, diff: renameOnlyDiff, event: {} });
  assert.equal(report.risk.level, "R3");
  assert.equal(report.triggeredRules.some((rule) => rule.id === "policy-or-gate-change"), true);
});

test("default policy hard-blocks credential-like changes", () => {
  const report = evaluatePolicy({ policy: defaultPolicy, diff: sensitiveDiff, event });
  assert.equal(report.risk.level, "R4");
  assert.equal(report.risk.blocking, true);
  assert.deepEqual(report.risk.requiredGates, [
    "ci",
    "formal-waiver-or-remediation",
    "secret-scan",
    "security-review"
  ]);
  assert.deepEqual(report.triggeredRules.map((rule) => rule.id), [
    "authentication-or-authorization",
    "credential-or-secret-pattern"
  ]);
  assert.match(renderMarkdown(report), /\*\*Risk:\*\* R4/);
});

test("a repository can introduce an arbitrary custom rule without engine changes", () => {
  const policy = {
    name: "Custom policy",
    version: "test",
    levels: [
      { id: "R0", minScore: 0, blocking: false, requiredGates: [] },
      { id: "R9", minScore: 1, blocking: true, requiredGates: ["domain-owner"] }
    ],
    rules: [
      {
        id: "regulated-path",
        score: 1,
        minimumLevel: "R9",
        when: { pathsAny: ["regulated/**"] },
        requiredGates: ["compliance-approval"]
      }
    ]
  };
  const diff = [
    "diff --git a/regulated/report.csv b/regulated/report.csv",
    "--- a/regulated/report.csv",
    "+++ b/regulated/report.csv",
    "+customer_id,retention_date"
  ].join("\n");

  const report = evaluatePolicy({ policy, diff, event: {} });
  assert.equal(report.risk.level, "R9");
  assert.equal(report.risk.blocking, true);
  assert.deepEqual(report.risk.requiredGates, ["compliance-approval", "domain-owner"]);
});

test("an approved R3 exception preserves risk evidence but clears only the merge block", () => {
  const authOnlyDiff = [
    "diff --git a/src/auth/session.ts b/src/auth/session.ts",
    "--- a/src/auth/session.ts",
    "+++ b/src/auth/session.ts",
    "+export function rotateSession() { return true; }"
  ].join("\n");
  const approvedEvent = {
    pull_request: {
      labels: [{ name: "risk-r3-approved" }]
    }
  };

  const report = evaluatePolicy({ policy: defaultPolicy, diff: authOnlyDiff, event: approvedEvent });
  assert.equal(report.risk.level, "R3");
  assert.equal(report.risk.baseBlocking, true);
  assert.equal(report.risk.blocking, false);
  assert.equal(report.risk.waiver.id, "approved-r3-exception");
  assert.equal(report.risk.requiredGates.includes("risk-owner-approval"), true);
});

test("a hard rule prevents a waiver from being applied", () => {
  const policy = {
    name: "Hard block policy",
    version: "test",
    levels: [
      { id: "R0", minScore: 0, blocking: false, requiredGates: [] },
      { id: "R3", minScore: 1, blocking: true, requiredGates: [] }
    ],
    rules: [
      { id: "hard", score: 1, blocking: true, when: { pathsAny: ["restricted/**"] } }
    ],
    waivers: [
      {
        id: "r3-waiver",
        minimumLevel: "R3",
        allowsUpToLevel: "R3",
        when: { pr: { labelsAll: ["risk-r3-approved"] } }
      }
    ]
  };
  const diff = ["+++ b/restricted/critical.txt", "+content"].join("\n");
  const report = evaluatePolicy({
    policy,
    diff,
    event: { pull_request: { labels: [{ name: "risk-r3-approved" }] } }
  });

  assert.equal(report.risk.waiver, null);
  assert.equal(report.risk.blocking, true);
});
