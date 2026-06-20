import fs from "node:fs";
import path from "node:path";
import { digestJson } from "./review-contract.mjs";

export function createLedgerRecord(report, metadata = {}) {
  const record = {
    schemaVersion: "pr-compliance-ledger/v1",
    recordedAt: new Date().toISOString(),
    runId: metadata.runId ?? null,
    policy: report.policy,
    pullRequest: report.pullRequest,
    change: report.change,
    risk: report.risk,
    triggeredRuleIds: report.triggeredRules.map((rule) => rule.id),
    triggeredEvidenceRuleIds: report.triggeredEvidenceRules.map((rule) => rule.id),
    evidence: {
      totalFindings: report.evidence.totalFindings,
      changedFileFindings: report.evidence.changedFileFindings,
      bySeverity: report.evidence.bySeverity,
      bySource: report.evidence.bySource,
      byCategory: report.evidence.byCategory,
      baseline: report.evidence.baseline
    },
    reviews: report.reviews
  };
  return { ...record, recordDigest: digestJson(record) };
}

export function appendComplianceLedger(ledgerPath, report, metadata = {}) {
  const record = createLedgerRecord(report, metadata);
  fs.mkdirSync(path.dirname(path.resolve(ledgerPath)), { recursive: true });
  fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`);
  return record;
}
