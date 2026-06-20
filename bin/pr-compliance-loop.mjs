#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadEvidenceBundle } from "../lib/evidence.mjs";
import { appendComplianceLedger } from "../lib/ledger.mjs";
import { evaluatePolicy, renderMarkdown, validatePolicy } from "../lib/policy-engine.mjs";
import { renderPrStateComment } from "../lib/pr-comment.mjs";
import { validateReviewVerdict } from "../lib/review-contract.mjs";
import { buildReviewPacket } from "../lib/review-packet.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultPolicyPath = path.join(projectRoot, "config", "default-policy.json");
const knownArgumentNames = new Set([
  "help",
  "event",
  "config",
  "validate-policy",
  "diff",
  "evidence",
  "evidence-baseline",
  "review-verdict",
  "verify-review-packet",
  "review-packet",
  "max-review-diff-chars",
  "ledger",
  "run-id",
  "comment",
  "artifacts-dir",
  "format",
  "report",
  "github-output"
]);

function usage() {
  return `Usage: pr-compliance-loop --diff <file> [options]

Options:
  --event <file>          GitHub pull_request event JSON (optional)
  --config <file>         Policy JSON; supports relative \"extends\"
  --validate-policy       Validate policy only; no diff required
  --diff <file>           Unified diff to assess; use - for stdin
  --evidence <file>       SARIF, Trivy, or pr-compliance evidence JSON (repeatable)
  --evidence-baseline <file>  Trusted base-revision evidence for new/known classification (repeatable)
  --review-verdict <file> Independent reviewer verdict JSON (repeatable)
  --verify-review-packet <file>  Require verdicts to match this review packet
  --review-packet <file>  Write a bounded review packet for an independent evaluator
  --max-review-diff-chars <number>  Diff size included in a review packet (default: 50000)
  --ledger <file>         Append an auditable JSONL compliance record
  --run-id <id>           Optional external run id stored in the ledger
  --comment <file>        Write an updatable PR status comment in Markdown
  --artifacts-dir <dir>   Write standard report, packet, ledger, and comment artifacts
  --format <json|markdown>  Standard output format (default: json)
  --report <file>         Write the complete JSON report to a file
  --github-output <file>  Write GitHub Actions step outputs
  --help                  Show this help
`;
}

function parseArguments(argv) {
  const argumentsByName = {};
  const repeatableNames = new Set(["evidence", "evidence-baseline", "review-verdict"]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const name = argument.slice(2);
    if (!knownArgumentNames.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }
    if (name === "help" || name === "validate-policy") {
      argumentsByName[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for --${name}`);
    }
    if (repeatableNames.has(name)) {
      argumentsByName[name] = [...(argumentsByName[name] ?? []), value];
    } else {
      argumentsByName[name] = value;
    }
    index += 1;
  }
  return argumentsByName;
}

function mergeById(parentItems = [], childItems = []) {
  const childById = new Map(childItems.map((item) => [item.id, item]));
  const result = parentItems.map((parent) => childById.has(parent.id)
    ? { ...parent, ...childById.get(parent.id) }
    : parent);
  for (const child of childItems) {
    if (!parentItems.some((parent) => parent.id === child.id)) {
      result.push(child);
    }
  }
  return result;
}

function mergePolicies(parent, child) {
  return {
    ...parent,
    ...child,
    levels: mergeById(parent.levels, child.levels),
    rules: mergeById(parent.rules, child.rules),
    evidenceRules: mergeById(parent.evidenceRules, child.evidenceRules),
    waivers: mergeById(parent.waivers, child.waivers)
  };
}

function loadPolicy(policyPath, visited = new Set()) {
  const resolvedPath = path.resolve(policyPath);
  if (visited.has(resolvedPath)) {
    throw new Error(`Circular policy extends chain: ${resolvedPath}`);
  }
  visited.add(resolvedPath);

  const policy = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  if (!policy.extends) {
    return policy;
  }

  const basePolicy = loadPolicy(path.resolve(path.dirname(resolvedPath), policy.extends), visited);
  const { extends: ignored, ...childPolicy } = policy;
  return mergePolicies(basePolicy, childPolicy);
}

function readInput(filePath) {
  return filePath === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(filePath, "utf8");
}

function resolveArtifactPaths(args, reviewVerdictPaths) {
  if (!args["artifacts-dir"]) {
    return {
      report: args.report ?? null,
      reviewPacket: args["review-packet"] ?? null,
      ledger: args.ledger ?? null,
      comment: args.comment ?? null
    };
  }

  const artifactsDirectory = path.resolve(args["artifacts-dir"]);
  return {
    report: args.report ?? path.join(artifactsDirectory, "report.json"),
    // Preserve the source packet when a later pass attaches its verdict.
    reviewPacket: args["review-packet"] ?? (reviewVerdictPaths.length === 0
      ? path.join(artifactsDirectory, "review-packet.json")
      : null),
    ledger: args.ledger ?? path.join(artifactsDirectory, "ledger.jsonl"),
    comment: args.comment ?? path.join(artifactsDirectory, "comment.md")
  };
}

function writeGitHubOutputs(outputPath, report) {
  const output = [
    `risk_level=${report.risk.level}`,
    `risk_score=${report.risk.score}`,
    `evidence_findings=${report.evidence.totalFindings}`,
    `changed_file_evidence_findings=${report.evidence.changedFileFindings}`,
    `new_evidence_findings=${report.evidence.baseline.newFindings}`,
    `known_evidence_findings=${report.evidence.baseline.matchedFindings}`,
    `evidence_baseline_applied=${report.evidence.baseline.applied}`,
    `evidence_baseline_digest=${report.evidence.baseline.fingerprintDigest ?? ""}`,
    `independent_reviews=${report.reviews.length}`,
    `verified_independent_reviews=${report.reviews.filter((review) => review.verified).length}`,
    `base_blocking=${report.risk.baseBlocking}`,
    `blocking=${report.risk.blocking}`,
    `waiver_id=${report.risk.waiver?.id ?? ""}`,
    "required_gates<<PR_COMPLIANCE_LOOP_EOF",
    JSON.stringify(report.risk.requiredGates),
    "PR_COMPLIANCE_LOOP_EOF"
  ].join("\n");
  fs.appendFileSync(outputPath, `${output}\n`);
}

try {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (args.format && !["json", "markdown"].includes(args.format)) {
    throw new Error("--format must be json or markdown.");
  }

  const policy = loadPolicy(args.config ?? defaultPolicyPath);
  const policySummary = validatePolicy(policy);
  if (args["validate-policy"]) {
    process.stdout.write(`${JSON.stringify({ valid: true, policy: policySummary }, null, 2)}\n`);
    process.exit(0);
  }
  if (!args.diff) {
    throw new Error("--diff is required.\n\n" + usage());
  }
  const diff = readInput(args.diff);
  const event = args.event ? JSON.parse(fs.readFileSync(args.event, "utf8")) : {};
  const reviewVerdictPaths = args["review-verdict"] ?? [];
  if (reviewVerdictPaths.length > 0 && !args["verify-review-packet"]) {
    throw new Error("--review-verdict requires --verify-review-packet so the verdict is bound to an exact packet.");
  }
  const evidencePaths = [...(args.evidence ?? []), ...reviewVerdictPaths];
  const evidenceBundle = loadEvidenceBundle(evidencePaths, (filePath) => fs.readFileSync(filePath, "utf8"));
  const baselinePaths = args["evidence-baseline"] ?? [];
  const baselineEvidence = loadEvidenceBundle(baselinePaths, (filePath) => fs.readFileSync(filePath, "utf8")).findings;
  let reviewVerdicts = evidenceBundle.reviewVerdicts.map((verdict) => ({ ...verdict, verified: false }));
  if (args["verify-review-packet"]) {
    if (reviewVerdictPaths.length === 0 || reviewVerdicts.length === 0) {
      throw new Error("--verify-review-packet requires at least one --review-verdict.");
    }
    const packet = JSON.parse(fs.readFileSync(args["verify-review-packet"], "utf8"));
    reviewVerdicts = reviewVerdicts.map((verdict) => ({
      ...validateReviewVerdict(verdict, packet),
      verified: true
    }));
  }
  const artifactPaths = resolveArtifactPaths(args, reviewVerdictPaths);
  const report = evaluatePolicy({
    policy,
    diff,
    event,
    evidence: evidenceBundle.findings,
    baselineEvidence,
    baselineProvided: baselinePaths.length > 0,
    reviewVerdicts
  });

  if (artifactPaths.report) {
    fs.mkdirSync(path.dirname(path.resolve(artifactPaths.report)), { recursive: true });
    fs.writeFileSync(artifactPaths.report, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (args["github-output"]) {
    writeGitHubOutputs(args["github-output"], report);
  }
  if (artifactPaths.reviewPacket) {
    const maximumDiffCharacters = args["max-review-diff-chars"] === undefined
      ? 50000
      : Number(args["max-review-diff-chars"]);
    const packet = buildReviewPacket({ report, diff, maximumDiffCharacters });
    fs.mkdirSync(path.dirname(path.resolve(artifactPaths.reviewPacket)), { recursive: true });
    fs.writeFileSync(artifactPaths.reviewPacket, `${JSON.stringify(packet, null, 2)}\n`);
  }
  const ledgerRecord = artifactPaths.ledger
    ? appendComplianceLedger(artifactPaths.ledger, report, { runId: args["run-id"] })
    : null;
  if (artifactPaths.comment) {
    fs.mkdirSync(path.dirname(path.resolve(artifactPaths.comment)), { recursive: true });
    fs.writeFileSync(artifactPaths.comment, renderPrStateComment(report, ledgerRecord));
  }

  process.stdout.write(args.format === "markdown"
    ? renderMarkdown(report)
    : `${JSON.stringify(report, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`pr-compliance-loop: ${error.message}\n`);
  process.exit(2);
}
