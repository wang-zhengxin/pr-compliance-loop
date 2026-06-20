import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const cli = path.join(root, "bin/pr-compliance-loop.mjs");
const executor = path.join(root, "bin/pr-compliance-review-executor.mjs");
const adapter = path.join(root, "examples/reviewer-adapter.mjs");

test("CLI merges a custom policy overlay and writes GitHub outputs", () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-"));
  const outputPath = path.join(temporaryDirectory, "github-output");
  const result = spawnSync(node, [
    cli,
    "--config", path.join(root, "examples/strict-policy.json"),
    "--diff", path.join(root, "examples/sensitive-change.diff"),
    "--event", path.join(root, "examples/pull-request-event.json"),
    "--github-output", outputPath
  ], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.policy.name, "Example strict policy");
  assert.equal(report.triggeredRules.some((rule) => rule.id === "ai-labelled-change"), true);
  assert.match(fs.readFileSync(outputPath, "utf8"), /risk_level=R4/);
});

test("CLI resolves its bundled default policy from a path with non-ASCII characters", () => {
  const result = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/sensitive-change.diff"),
    "--event", path.join(root, "examples/pull-request-event.json")
  ], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).risk.level, "R4");
});

test("CLI validates a policy without requiring a diff", () => {
  const result = spawnSync(node, [cli, "--validate-policy"], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const validation = JSON.parse(result.stdout);
  assert.equal(validation.valid, true);
  assert.equal(validation.policy.name, "Default PR change-risk policy");
});

test("CLI ingests scanner evidence and emits an independent review packet", () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-"));
  const packetPath = path.join(temporaryDirectory, "review-packet.json");
  const result = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--evidence", path.join(root, "examples/codeql.sarif.json"),
    "--review-packet", packetPath,
    "--max-review-diff-chars", "1000"
  ], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.risk.level, "R3");
  assert.equal(report.evidence.totalFindings, 1);
  const packet = JSON.parse(fs.readFileSync(packetPath, "utf8"));
  assert.equal(packet.request.evidence.length, 1);
  assert.equal(packet.requiredVerdict.schemaVersion, "pr-compliance-review/v1");
});

test("CLI classifies evidence against a trusted baseline and exposes the result", () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-"));
  const outputPath = path.join(temporaryDirectory, "github-output");
  const result = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--evidence", path.join(root, "examples/codeql.sarif.json"),
    "--evidence-baseline", path.join(root, "examples/codeql.sarif.json"),
    "--github-output", outputPath
  ], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.risk.level, "R0");
  assert.equal(report.evidence.baseline.applied, true);
  assert.equal(report.evidence.baseline.matchedFindings, 1);
  assert.equal(report.evidence.baseline.newFindings, 0);
  const output = fs.readFileSync(outputPath, "utf8");
  assert.match(output, /new_evidence_findings=0/);
  assert.match(output, /known_evidence_findings=1/);
});

test("CLI rejects an unbound independent reviewer verdict", () => {
  const result = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--review-verdict", path.join(root, "examples/reviewer-verdict.json")
  ], { encoding: "utf8" });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /requires --verify-review-packet/);
});

test("artifacts directory creates a compact two-pass audit workflow", () => {
  const artifactsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-artifacts-"));
  const firstPass = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--artifacts-dir", artifactsDirectory
  ], { encoding: "utf8" });

  assert.equal(firstPass.status, 0, firstPass.stderr);
  const packetPath = path.join(artifactsDirectory, "review-packet.json");
  const packetBeforeReview = fs.readFileSync(packetPath, "utf8");
  for (const name of ["report.json", "review-packet.json", "ledger.jsonl", "comment.md"]) {
    assert.equal(fs.existsSync(path.join(artifactsDirectory, name)), true, name);
  }

  const verdictPath = path.join(artifactsDirectory, "review-verdict.json");
  const review = spawnSync(node, [
    executor,
    "--packet", packetPath,
    "--verdict", verdictPath,
    "--command", node,
    "--arg", adapter
  ], { encoding: "utf8" });
  assert.equal(review.status, 0, review.stderr);

  const secondPass = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--review-verdict", verdictPath,
    "--verify-review-packet", packetPath,
    "--artifacts-dir", artifactsDirectory
  ], { encoding: "utf8" });

  assert.equal(secondPass.status, 0, secondPass.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(artifactsDirectory, "report.json"), "utf8")).risk.level, "R3");
  assert.equal(fs.readFileSync(packetPath, "utf8"), packetBeforeReview);
  assert.equal(fs.readFileSync(path.join(artifactsDirectory, "ledger.jsonl"), "utf8").trim().split("\n").length, 2);
});

test("CLI rejects unknown options instead of silently ignoring them", () => {
  const result = spawnSync(node, [
    cli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--difff", "typo"
  ], { encoding: "utf8" });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option: --difff/);
});
