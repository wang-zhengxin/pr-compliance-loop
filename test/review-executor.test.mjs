import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluatePolicy } from "../lib/policy-engine.mjs";
import { buildReviewPacket } from "../lib/review-packet.mjs";
import { validateReviewPacket, validateReviewVerdict } from "../lib/review-contract.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const mainCli = path.join(root, "bin/pr-compliance-loop.mjs");
const executor = path.join(root, "bin/pr-compliance-review-executor.mjs");
const adapter = path.join(root, "examples/reviewer-adapter.mjs");
const policy = JSON.parse(fs.readFileSync(path.join(root, "config/default-policy.json"), "utf8"));
const diff = fs.readFileSync(path.join(root, "examples/ordinary-change.diff"), "utf8");

function createPacket(directory) {
  const report = evaluatePolicy({ policy, diff });
  const packet = buildReviewPacket({ report, diff });
  const packetPath = path.join(directory, "packet.json");
  fs.writeFileSync(packetPath, `${JSON.stringify(packet, null, 2)}\n`);
  return { packet, packetPath };
}

test("isolated executor binds a reviewer verdict to its exact packet", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-review-"));
  const { packet, packetPath } = createPacket(directory);
  const verdictPath = path.join(directory, "verdict.json");

  const result = spawnSync(node, [
    executor,
    "--packet", packetPath,
    "--verdict", verdictPath,
    "--command", node,
    "--arg", adapter,
    "--reviewer-id", "example-isolated-reviewer"
  ], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const verdict = JSON.parse(fs.readFileSync(verdictPath, "utf8"));
  assert.equal(verdict.packetDigest, packet.packetDigest);
  assert.equal(verdict.reviewer, "example-isolated-reviewer");
  assert.equal(verdict.findings[0].path, "src/service/feature.js");
  assert.deepEqual(validateReviewVerdict(verdict, packet), verdict);
});

test("a mismatched verdict cannot be attached to another packet", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-review-"));
  const { packet } = createPacket(directory);
  const verdict = {
    schemaVersion: "pr-compliance-review/v1",
    reviewer: "independent-reviewer",
    packetDigest: "f".repeat(64),
    conclusion: "needs-human-review",
    findings: [
      {
        id: "mismatch",
        severity: "high",
        category: "review",
        message: "Example",
        path: "src/service/feature.js",
        line: 1,
        evidence: "Example"
      }
    ]
  };

  assert.throws(() => validateReviewVerdict(verdict, packet), /does not belong/);
});

test("a tampered packet is rejected before an adapter can receive it", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-review-"));
  const { packet } = createPacket(directory);
  const tamperedPacket = {
    ...packet,
    request: {
      ...packet.request,
      diff: "unreviewed replacement diff"
    }
  };

  assert.throws(() => validateReviewPacket(tamperedPacket), /digest does not match/);
});

test("review executor rejects unknown options", () => {
  const result = spawnSync(node, [executor, "--unexpected"], { encoding: "utf8" });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option: --unexpected/);
});

test("verified review, ledger, and PR comment use the same compliance record", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pr-compliance-loop-review-"));
  const { packetPath } = createPacket(directory);
  const verdictPath = path.join(directory, "verdict.json");
  const execution = spawnSync(node, [
    executor,
    "--packet", packetPath,
    "--verdict", verdictPath,
    "--command", node,
    "--arg", adapter
  ], { encoding: "utf8" });
  assert.equal(execution.status, 0, execution.stderr);

  const ledgerPath = path.join(directory, "ledger.jsonl");
  const commentPath = path.join(directory, "comment.md");
  const result = spawnSync(node, [
    mainCli,
    "--diff", path.join(root, "examples/ordinary-change.diff"),
    "--review-verdict", verdictPath,
    "--verify-review-packet", packetPath,
    "--ledger", ledgerPath,
    "--run-id", "test-run-17",
    "--comment", commentPath
  ], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.risk.level, "R3");
  assert.equal(report.reviews[0].verified, true);
  const records = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(records.length, 1);
  assert.equal(records[0].runId, "test-run-17");
  assert.equal(records[0].reviews[0].packetDigest, report.reviews[0].packetDigest);
  const comment = fs.readFileSync(commentPath, "utf8");
  assert.match(comment, /<!-- pr-compliance-loop-state -->/);
  assert.match(comment, /packet verified/);
  assert.match(comment, new RegExp(records[0].recordDigest));
});
