import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadEvidenceFiles } from "../lib/evidence.mjs";
import { evaluatePolicy } from "../lib/policy-engine.mjs";
import { buildReviewPacket } from "../lib/review-packet.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(fs.readFileSync(path.join(root, "config/default-policy.json"), "utf8"));
const ordinaryDiff = fs.readFileSync(path.join(root, "examples/ordinary-change.diff"), "utf8");
const loadExamples = (...names) => loadEvidenceFiles(
  names.map((name) => path.join(root, "examples", name)),
  (filePath) => fs.readFileSync(filePath, "utf8")
);

test("normalises CodeQL SARIF and Trivy findings into a stable evidence contract", () => {
  const findings = loadExamples("codeql.sarif.json", "trivy.json");
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((finding) => ({
    source: finding.source,
    tool: finding.tool,
    severity: finding.severity,
    category: finding.category,
    path: finding.path
  })), [
    {
      source: "sarif",
      tool: "CodeQL",
      severity: "high",
      category: "vulnerability",
      path: "src/service/feature.js"
    },
    {
      source: "trivy",
      tool: "Trivy",
      severity: "high",
      category: "vulnerability",
      path: "package-lock.json"
    }
  ]);
});

test("normalises generic evidence and removes duplicate findings", () => {
  const findings = loadExamples("generic-evidence.json", "generic-evidence.json");
  assert.equal(findings.length, 1);
  assert.deepEqual(findings[0], {
    source: "generic",
    tool: "internal-data-policy",
    ruleId: "DATA-42",
    severity: "medium",
    category: "compliance",
    message: "A retention owner is not declared.",
    path: "regulated/retention.yaml",
    line: 8,
    fingerprint: "generic|internal-data-policy|DATA-42|regulated/retention.yaml|8|A retention owner is not declared."
  });
});

test("a high-severity scanner finding in the changed file raises the risk to R3", () => {
  const report = evaluatePolicy({
    policy,
    diff: ordinaryDiff,
    evidence: loadExamples("codeql.sarif.json")
  });

  assert.equal(report.risk.level, "R3");
  assert.equal(report.risk.blocking, true);
  assert.equal(report.evidence.changedFileFindings, 1);
  assert.equal(report.triggeredEvidenceRules[0].id, "high-scanner-finding-in-change");
  assert.equal(report.triggeredEvidenceRules[0].matchedFindings[0].ruleId, "js/example-security-query");
});

test("an exact trusted baseline keeps known findings visible without treating them as new", () => {
  const evidence = loadExamples("codeql.sarif.json");
  const report = evaluatePolicy({
    policy,
    diff: ordinaryDiff,
    evidence,
    baselineEvidence: evidence,
    baselineProvided: true
  });

  assert.equal(report.risk.level, "R0");
  assert.equal(report.triggeredEvidenceRules.length, 0);
  assert.deepEqual(report.evidence.baseline, {
    applied: true,
    totalFindings: 1,
    fingerprintDigest: report.evidence.baseline.fingerprintDigest,
    matchedFindings: 1,
    newFindings: 0,
    notReportedFindings: 0
  });
  assert.match(report.evidence.baseline.fingerprintDigest, /^[a-f0-9]{64}$/);
  assert.equal(report.evidence.findings[0].baselineState, "known");
});

test("a critical scanner finding remains a hard block even with an R3 exception label", () => {
  const report = evaluatePolicy({
    policy,
    diff: ordinaryDiff,
    event: { pull_request: { labels: [{ name: "risk-r3-approved" }] } },
    evidence: loadExamples("critical-trivy.json"),
    baselineEvidence: loadExamples("critical-trivy.json"),
    baselineProvided: true
  });

  assert.equal(report.risk.level, "R4");
  assert.equal(report.risk.waiver, null);
  assert.equal(report.risk.blocking, true);
  assert.equal(report.triggeredEvidenceRules[0].id, "critical-scanner-finding");
  assert.equal(report.evidence.findings[0].baselineState, "known");
});

test("an independent reviewer verdict can add risk but cannot lower a deterministic decision", () => {
  const report = evaluatePolicy({
    policy,
    diff: ordinaryDiff,
    evidence: loadExamples("reviewer-verdict.json")
  });

  assert.equal(report.risk.level, "R3");
  assert.equal(report.risk.blocking, true);
  assert.equal(report.triggeredEvidenceRules[0].id, "independent-reviewer-high-finding");
  assert.equal(report.evidence.findings[0].source, "reviewer");
});

test("review packet bounds the diff and requires a machine-readable independent verdict", () => {
  const report = evaluatePolicy({ policy, diff: ordinaryDiff, evidence: loadExamples("codeql.sarif.json") });
  const packet = buildReviewPacket({
    report,
    diff: `${ordinaryDiff}\n${"x".repeat(1200)}`,
    maximumDiffCharacters: 1000
  });

  assert.equal(packet.schemaVersion, "pr-compliance-review-packet/v1");
  assert.match(packet.packetDigest, /^[a-f0-9]{64}$/);
  assert.equal(packet.request.currentRisk.level, "R3");
  assert.equal(packet.request.diffTruncated, true);
  assert.equal(packet.requiredVerdict.schemaVersion, "pr-compliance-review/v1");
  assert.equal(packet.requiredVerdict.packetDigest, packet.packetDigest);
  assert.match(packet.invariants.join(" "), /cannot lower the deterministic risk level/);
});
