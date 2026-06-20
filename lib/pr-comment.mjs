export const PR_COMMENT_MARKER = "<!-- pr-compliance-loop-state -->";

function list(items) {
  return items.length === 0 ? "None" : items.map((item) => `\`${item}\``).join(", ");
}

export function renderPrStateComment(report, ledgerRecord = null) {
  const mergeState = report.risk.blocking
    ? "blocked"
    : report.risk.waiver
      ? "approved exception"
      : "report only";
  const lines = [
    PR_COMMENT_MARKER,
    "## PR Compliance Loop",
    "",
    `**Risk:** ${report.risk.level} (${report.risk.score})`,
    `**Merge gate:** ${mergeState}`,
    `**Change:** ${report.change.filesChanged} files, +${report.change.linesAdded} / -${report.change.linesDeleted}`,
    `**Evidence:** ${report.evidence.totalFindings} findings; ${report.evidence.changedFileFindings} touch changed files; ${report.evidence.baseline.newFindings} new / ${report.evidence.baseline.matchedFindings} known${report.evidence.baseline.applied ? " against baseline" : ""}`,
    `**Required gates:** ${list(report.risk.requiredGates)}`,
    `**Diff rules:** ${list(report.triggeredRules.map((rule) => rule.id))}`,
    `**Evidence rules:** ${list(report.triggeredEvidenceRules.map((rule) => rule.id))}`
  ];

  if (report.risk.waiver) {
    lines.push(`**Waiver:** ${report.risk.waiver.id}`);
  }
  for (const review of report.reviews) {
    lines.push(`**Independent review:** ${review.reviewer}; ${review.conclusion}; ${review.findings} findings${review.verified ? "; packet verified" : ""}`);
  }
  if (ledgerRecord) {
    lines.push(`**Ledger digest:** \`${ledgerRecord.recordDigest}\``);
  }

  return `${lines.join("\n")}\n`;
}
