import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readWorkflow = (name) => fs.readFileSync(path.join(root, ".github/workflows", name), "utf8");

test("PR and merge queue workflows report one stable required check name", () => {
  const pullRequestWorkflow = readWorkflow("pr-compliance.yml");
  const mergeQueueWorkflow = readWorkflow("merge-queue-compliance.yml");

  assert.match(pullRequestWorkflow, /name: PR compliance \/ change risk/);
  assert.match(mergeQueueWorkflow, /merge_group:/);
  assert.match(mergeQueueWorkflow, /types: \[checks_requested\]/);
  assert.match(mergeQueueWorkflow, /name: PR compliance \/ change risk/);
  assert.match(mergeQueueWorkflow, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(mergeQueueWorkflow, /git rev-parse "\$merge_group_sha\^1"/);
  assert.doesNotMatch(mergeQueueWorkflow, /Update PR compliance state/);
});

test("policy validation reads PR policy data with a trusted base validator", () => {
  const policyValidationWorkflow = readWorkflow("policy-validation.yml");

  assert.match(policyValidationWorkflow, /pull_request_target:/);
  assert.match(policyValidationWorkflow, /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(policyValidationWorkflow, /git worktree add --detach/);
  assert.match(policyValidationWorkflow, /--validate-policy/);
  assert.match(policyValidationWorkflow, /config\/default-policy\.json/);
});
