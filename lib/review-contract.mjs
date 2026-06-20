import { createHash } from "node:crypto";

const ALLOWED_CONCLUSIONS = new Set(["no-new-risk", "needs-human-review", "evidence-gap"]);
const ALLOWED_SEVERITIES = new Set(["info", "low", "medium", "high", "critical"]);

export function digestJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function validateReviewPacket(packet) {
  if (!packet || typeof packet !== "object" ||
      packet.schemaVersion !== "pr-compliance-review-packet/v1" ||
      !Array.isArray(packet.invariants) ||
      !packet.request || typeof packet.request !== "object" ||
      typeof packet.packetDigest !== "string") {
    throw new Error("Expected review packet is invalid.");
  }
  const expectedDigest = digestJson({ invariants: packet.invariants, request: packet.request });
  if (packet.packetDigest !== expectedDigest) {
    throw new Error("Review packet digest does not match its contents.");
  }
  return packet;
}

function normaliseFinding(finding, index, changedFiles) {
  if (!finding || typeof finding !== "object") {
    throw new Error(`Review finding ${index} must be an object.`);
  }
  if (typeof finding.id !== "string" || finding.id.trim() === "") {
    throw new Error(`Review finding ${index} must have a stable id.`);
  }
  const severity = String(finding.severity ?? "").toLowerCase();
  if (!ALLOWED_SEVERITIES.has(severity)) {
    throw new Error(`Review finding ${finding.id} has an unsupported severity.`);
  }
  if (typeof finding.category !== "string" || finding.category.trim() === "") {
    throw new Error(`Review finding ${finding.id} must declare a category.`);
  }
  if (typeof finding.message !== "string" || finding.message.trim() === "") {
    throw new Error(`Review finding ${finding.id} must contain a message.`);
  }
  if (typeof finding.evidence !== "string" || finding.evidence.trim() === "") {
    throw new Error(`Review finding ${finding.id} must cite evidence.`);
  }
  if (typeof finding.path !== "string" || finding.path.trim() === "") {
    throw new Error(`Review finding ${finding.id} must cite a changed path.`);
  }
  const path = finding.path.replace(/^\.\//, "");
  const touchesChangedFile = changedFiles?.some((file) => path === file || path.endsWith(`/${file}`));
  if (changedFiles && !touchesChangedFile) {
    throw new Error(`Review finding ${finding.id} does not cite a changed path.`);
  }
  if (finding.line !== undefined && (!Number.isInteger(finding.line) || finding.line < 1)) {
    throw new Error(`Review finding ${finding.id} has an invalid line.`);
  }

  return {
    id: finding.id.trim(),
    severity,
    category: finding.category.trim(),
    message: finding.message.trim(),
    path,
    line: finding.line ?? null,
    evidence: finding.evidence.trim()
  };
}

export function validateReviewVerdict(verdict, packet = null, options = {}) {
  if (!verdict || typeof verdict !== "object") {
    throw new Error("Review verdict must be a JSON object.");
  }
  if (verdict.schemaVersion !== "pr-compliance-review/v1") {
    throw new Error("Review verdict must use schemaVersion pr-compliance-review/v1.");
  }
  if (typeof verdict.reviewer !== "string" || verdict.reviewer.trim() === "") {
    throw new Error("Review verdict must identify the independent reviewer.");
  }
  if (options.expectedReviewer && verdict.reviewer !== options.expectedReviewer) {
    throw new Error(`Review verdict reviewer must be ${options.expectedReviewer}.`);
  }
  if (!ALLOWED_CONCLUSIONS.has(verdict.conclusion)) {
    throw new Error("Review verdict has an unsupported conclusion.");
  }
  if (typeof verdict.packetDigest !== "string" || !/^[a-f0-9]{64}$/.test(verdict.packetDigest)) {
    throw new Error("Review verdict must contain a SHA-256 packetDigest.");
  }
  if (!Array.isArray(verdict.findings)) {
    throw new Error("Review verdict must contain a findings array.");
  }

  if (packet) {
    const validatedPacket = validateReviewPacket(packet);
    if (verdict.packetDigest !== validatedPacket.packetDigest) {
      throw new Error("Review verdict does not belong to the supplied review packet.");
    }
  }

  const changedFiles = packet ? packet.request?.changedFiles ?? [] : null;
  return {
    schemaVersion: verdict.schemaVersion,
    reviewer: verdict.reviewer.trim(),
    packetDigest: verdict.packetDigest,
    conclusion: verdict.conclusion,
    findings: verdict.findings.map((finding, index) => normaliseFinding(finding, index, changedFiles))
  };
}
