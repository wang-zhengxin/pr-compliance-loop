#!/usr/bin/env node
import fs from "node:fs";

const packet = JSON.parse(fs.readFileSync(0, "utf8"));
const changedPath = packet.request.changedFiles[0];
if (!changedPath) {
  throw new Error("The packet has no changed files to review.");
}

process.stdout.write(`${JSON.stringify({
  schemaVersion: "pr-compliance-review/v1",
  reviewer: "example-isolated-reviewer",
  packetDigest: packet.packetDigest,
  conclusion: "needs-human-review",
  findings: [
    {
      id: "example-review-gap",
      severity: "high",
      category: "test-gap",
      message: "Example adapter requires a human to confirm negative-path coverage.",
      path: changedPath,
      line: 1,
      evidence: "The adapter received a changed implementation path but cannot execute the repository test suite."
    }
  ]
})}\n`);
