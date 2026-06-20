import { digestJson } from "./review-contract.mjs";

function truncate(value, maximumLength) {
  if (value.length <= maximumLength) {
    return { value, truncated: false };
  }
  return {
    value: `${value.slice(0, maximumLength)}\n\n[Diff truncated by PR Compliance Loop]`,
    truncated: true
  };
}

export function buildReviewPacket({ report, diff, maximumDiffCharacters = 50000 }) {
  const boundedDiffLength = Number(maximumDiffCharacters);
  if (!Number.isSafeInteger(boundedDiffLength) || boundedDiffLength < 1000) {
    throw new Error("max review diff characters must be an integer of at least 1000.");
  }
  const boundedDiff = truncate(diff, boundedDiffLength);

  const invariants = [
    "You are an independent evaluator, not the PR author.",
    "Do not claim a check passed unless the supplied evidence proves it.",
    "Your verdict can add findings and human gates; it cannot lower the deterministic risk level or remove a hard block.",
    "Every finding must cite a changed path, line when known, and concrete evidence from the packet."
  ];
  const request = {
    pullRequest: report.pullRequest,
    currentRisk: report.risk,
    triggeredRules: report.triggeredRules,
    triggeredEvidenceRules: report.triggeredEvidenceRules,
    changedFiles: report.change.files,
    evidenceSummary: {
      totalFindings: report.evidence.totalFindings,
      changedFileFindings: report.evidence.changedFileFindings,
      bySeverity: report.evidence.bySeverity,
      bySource: report.evidence.bySource,
      byCategory: report.evidence.byCategory,
      baseline: report.evidence.baseline
    },
    evidence: report.evidence.findings,
    diff: boundedDiff.value,
    diffTruncated: boundedDiff.truncated
  };
  const packetDigest = digestJson({ invariants, request });

  return {
    schemaVersion: "pr-compliance-review-packet/v1",
    generatedAt: new Date().toISOString(),
    packetDigest,
    invariants,
    request,
    requiredVerdict: {
      schemaVersion: "pr-compliance-review/v1",
      reviewer: "independent-reviewer-name",
      packetDigest,
      conclusion: "no-new-risk | needs-human-review | evidence-gap",
      findings: [
        {
          "id": "stable-reviewer-finding-id",
          "severity": "low | medium | high | critical",
          "category": "review | security | test-gap | compliance",
          "message": "Concise claim and recommended next action.",
          "path": "changed/file.ext",
          "line": 1,
          "evidence": "Concrete supporting observation from the packet."
        }
      ]
    }
  };
}
