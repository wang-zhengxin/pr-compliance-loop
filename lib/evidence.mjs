import { createHash } from "node:crypto";
import { validateReviewVerdict } from "./review-contract.mjs";

const SEVERITY_ORDER = ["unknown", "info", "low", "medium", "high", "critical"];

function text(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback;
}

function normalisePath(value) {
  const path = text(value).replace(/^file:\/\//, "").replace(/^\.\//, "");
  return decodeURIComponent(path).replaceAll("\\", "/");
}

export function normaliseSeverity(value) {
  const severity = text(value).toLowerCase();
  if (["critical", "high", "medium", "low", "info"].includes(severity)) {
    return severity;
  }
  if (["error", "fatal"].includes(severity)) {
    return "high";
  }
  if (["warning", "warn"].includes(severity)) {
    return "medium";
  }
  if (["note", "none", "unknown", ""].includes(severity)) {
    return severity === "note" ? "info" : "unknown";
  }
  return "unknown";
}

function severityFromSecurityScore(value, fallback) {
  const score = Number.parseFloat(value);
  if (!Number.isFinite(score)) {
    return normaliseSeverity(fallback);
  }
  if (score >= 9) {
    return "critical";
  }
  if (score >= 7) {
    return "high";
  }
  if (score >= 4) {
    return "medium";
  }
  if (score > 0) {
    return "low";
  }
  return normaliseSeverity(fallback);
}

function categoryFromTags(tags, fallback = "sast") {
  const combinedTags = (tags ?? []).map((tag) => text(tag).toLowerCase()).join(" ");
  if (/secret|credential|password|token/.test(combinedTags)) {
    return "secret";
  }
  if (/license/.test(combinedTags)) {
    return "license";
  }
  if (/vulnerab|cve|cwe|security/.test(combinedTags)) {
    return "vulnerability";
  }
  if (/misconfig|iac|terraform|kubernetes|k8s/.test(combinedTags)) {
    return "misconfiguration";
  }
  if (/dependenc|supply-chain/.test(combinedTags)) {
    return "dependency";
  }
  return fallback;
}

function messageText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value.text === "string") {
    return value.text;
  }
  if (value && typeof value.markdown === "string") {
    return value.markdown;
  }
  return "No message supplied.";
}

function fingerprint(finding) {
  return [finding.source, finding.tool, finding.ruleId, finding.path, finding.line, finding.message]
    .map((value) => String(value ?? ""))
    .join("|");
}

function createFinding(values) {
  const finding = {
    source: text(values.source, "generic"),
    tool: text(values.tool, text(values.source, "generic")),
    ruleId: text(values.ruleId, "unknown-rule"),
    severity: normaliseSeverity(values.severity),
    category: text(values.category, "other").toLowerCase(),
    message: messageText(values.message),
    path: normalisePath(values.path),
    line: Number.isInteger(values.line) && values.line > 0 ? values.line : null
  };
  return { ...finding, fingerprint: fingerprint(finding) };
}

function sarifLocation(result) {
  const location = result.locations?.[0]?.physicalLocation ?? {};
  return {
    path: location.artifactLocation?.uri ?? "",
    line: location.region?.startLine ?? null
  };
}

function fromSarif(document) {
  const findings = [];
  for (const run of document.runs ?? []) {
    const tool = text(run.tool?.driver?.name, "SARIF");
    const rules = run.tool?.driver?.rules ?? [];
    for (const result of run.results ?? []) {
      const rule = rules[result.ruleIndex] ?? {};
      const properties = { ...(rule.properties ?? {}), ...(result.properties ?? {}) };
      const location = sarifLocation(result);
      findings.push(createFinding({
        source: "sarif",
        tool,
        ruleId: result.ruleId ?? rule.id,
        severity: severityFromSecurityScore(properties["security-severity"] ?? properties.securitySeverity, result.level),
        category: categoryFromTags([...(rule.properties?.tags ?? []), ...(properties.tags ?? [])]),
        message: result.message,
        path: location.path,
        line: location.line
      }));
    }
  }
  return findings;
}

function fromTrivy(document) {
  const findings = [];
  for (const result of document.Results ?? []) {
    const path = result.Target ?? "";
    const tool = "Trivy";
    for (const vulnerability of result.Vulnerabilities ?? []) {
      findings.push(createFinding({
        source: "trivy",
        tool,
        ruleId: vulnerability.VulnerabilityID,
        severity: vulnerability.Severity,
        category: "vulnerability",
        message: vulnerability.Title ?? vulnerability.PkgName ?? vulnerability.VulnerabilityID,
        path
      }));
    }
    for (const misconfiguration of result.Misconfigurations ?? []) {
      findings.push(createFinding({
        source: "trivy",
        tool,
        ruleId: misconfiguration.ID,
        severity: misconfiguration.Severity,
        category: "misconfiguration",
        message: misconfiguration.Message ?? misconfiguration.Title ?? misconfiguration.ID,
        path,
        line: misconfiguration.CauseMetadata?.StartLine
      }));
    }
    for (const secret of result.Secrets ?? []) {
      findings.push(createFinding({
        source: "trivy",
        tool,
        ruleId: secret.RuleID ?? secret.Title,
        severity: secret.Severity ?? "critical",
        category: "secret",
        message: secret.Title ?? secret.RuleID,
        path,
        line: secret.StartLine
      }));
    }
    for (const license of result.Licenses ?? []) {
      findings.push(createFinding({
        source: "trivy",
        tool,
        ruleId: license.Name ?? license.Category,
        severity: license.Severity ?? "medium",
        category: "license",
        message: license.Category ?? license.Name,
        path
      }));
    }
  }
  return findings;
}

function fromGeneric(document, source = "generic", defaults = {}) {
  if (!Array.isArray(document.findings)) {
    throw new Error("Evidence document must contain a findings array.");
  }
  return document.findings.map((finding) => createFinding({
    ...finding,
    source: finding.source ?? source,
    tool: finding.tool ?? document.tool ?? defaults.tool ?? source,
    category: finding.category ?? defaults.category,
    ruleId: finding.ruleId ?? finding.id
  }));
}

export function normaliseEvidenceDocument(document) {
  if (!document || typeof document !== "object") {
    throw new Error("Evidence document must be a JSON object.");
  }
  if (Array.isArray(document.runs) && document.version) {
    return fromSarif(document);
  }
  if (Array.isArray(document.Results)) {
    return fromTrivy(document);
  }
  if (document.schemaVersion === "pr-compliance-evidence/v1") {
    return fromGeneric(document, "generic");
  }
  if (document.schemaVersion === "pr-compliance-review/v1") {
    const verdict = validateReviewVerdict(document);
    return fromGeneric(document, "reviewer", {
      tool: verdict.reviewer,
      category: "review"
    });
  }
  throw new Error("Unsupported evidence format. Expected SARIF, Trivy JSON, pr-compliance-evidence/v1, or pr-compliance-review/v1.");
}

export function deduplicateFindings(findings) {
  const unique = new Map();
  for (const finding of findings) {
    if (!unique.has(finding.fingerprint)) {
      unique.set(finding.fingerprint, finding);
    }
  }
  return [...unique.values()];
}

export function loadEvidenceBundle(filePaths, readFile) {
  const findings = [];
  const reviewVerdicts = [];
  for (const filePath of filePaths) {
    let document;
    try {
      document = JSON.parse(readFile(filePath));
    } catch (error) {
      throw new Error(`Unable to read evidence ${filePath}: ${error.message}`);
    }
    try {
      if (document.schemaVersion === "pr-compliance-review/v1") {
        reviewVerdicts.push(validateReviewVerdict(document));
      }
      findings.push(...normaliseEvidenceDocument(document));
    } catch (error) {
      throw new Error(`Unable to normalise evidence ${filePath}: ${error.message}`);
    }
  }
  return { findings: deduplicateFindings(findings), reviewVerdicts };
}

export function loadEvidenceFiles(filePaths, readFile) {
  return loadEvidenceBundle(filePaths, readFile).findings;
}

export function applyEvidenceBaseline(findings, baselineFindings = []) {
  const baselineFingerprints = new Set(baselineFindings.map((finding) => finding.fingerprint));
  return findings.map((finding) => ({
    ...finding,
    // Exact matching is deliberately conservative: a moved, reworded, or otherwise
    // changed finding remains new until a policy owner chooses to refresh the baseline.
    baselineState: baselineFingerprints.has(finding.fingerprint) ? "known" : "new"
  }));
}

export function findingTouchesChangedFile(finding, changedFiles) {
  if (!finding.path) {
    return false;
  }
  return changedFiles.some((file) => finding.path === file || finding.path.endsWith(`/${file}`));
}

export function summariseEvidence(findings, changedFiles, baselineFindings = [], options = {}) {
  const bySeverity = Object.fromEntries(SEVERITY_ORDER.map((severity) => [severity, 0]));
  const bySource = {};
  const byCategory = {};
  let changedFileFindings = 0;
  let knownFindings = 0;

  for (const finding of findings) {
    bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
    bySource[finding.source] = (bySource[finding.source] ?? 0) + 1;
    byCategory[finding.category] = (byCategory[finding.category] ?? 0) + 1;
    if (findingTouchesChangedFile(finding, changedFiles)) {
      changedFileFindings += 1;
    }
    if (finding.baselineState === "known") {
      knownFindings += 1;
    }
  }

  const uniqueBaseline = deduplicateFindings(baselineFindings);
  const currentFingerprints = new Set(findings.map((finding) => finding.fingerprint));
  const baselineFingerprintDigest = uniqueBaseline.length > 0 || options.baselineProvided
    ? createHash("sha256").update(uniqueBaseline.map((finding) => finding.fingerprint).sort().join("\n")).digest("hex")
    : null;

  return {
    totalFindings: findings.length,
    changedFileFindings,
    bySeverity,
    bySource,
    byCategory,
    baseline: {
      applied: Boolean(options.baselineProvided),
      totalFindings: uniqueBaseline.length,
      fingerprintDigest: baselineFingerprintDigest,
      matchedFindings: knownFindings,
      newFindings: findings.length - knownFindings,
      notReportedFindings: uniqueBaseline.filter((finding) => !currentFingerprints.has(finding.fingerprint)).length
    },
    findings
  };
}
