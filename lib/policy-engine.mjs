import { applyEvidenceBaseline, findingTouchesChangedFile, summariseEvidence } from "./evidence.mjs";

const SPECIAL_REGEX_CHARACTERS = /[|\\{}()[\]^$+?.]/g;

export function globToRegExp(glob) {
  let expression = "";

  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    const nextCharacter = glob[index + 1];

    if (character === "*" && nextCharacter === "*") {
      if (glob[index + 2] === "/") {
        expression += "(?:.*/)?";
        index += 2;
      } else {
        expression += ".*";
        index += 1;
      }
    } else if (character === "*") {
      expression += "[^/]*";
    } else if (character === "?") {
      expression += "[^/]";
    } else {
      expression += character.replace(SPECIAL_REGEX_CHARACTERS, "\\$&");
    }
  }

  return new RegExp(`^${expression}$`);
}

function matchesGlob(path, glob) {
  return globToRegExp(glob).test(path);
}

function compileRegex(value, label) {
  const defaultFlags = label === "diffRegex" ? "im" : "i";
  if (typeof value === "string") {
    return new RegExp(value, defaultFlags);
  }

  if (value && typeof value.pattern === "string") {
    const requestedFlags = value.flags ?? defaultFlags;
    const flags = label === "diffRegex" && !requestedFlags.includes("m")
      ? `${requestedFlags}m`
      : requestedFlags;
    return new RegExp(value.pattern, flags);
  }

  throw new Error(`${label} must be a regex string or an object with a pattern.`);
}

function normalisePullRequest(event) {
  const pullRequest = event.pull_request ?? event.pr ?? {};
  const labels = pullRequest.labels ?? event.labels ?? [];

  return {
    number: pullRequest.number ?? event.number ?? null,
    title: pullRequest.title ?? event.title ?? "",
    draft: Boolean(pullRequest.draft ?? event.draft),
    authorAssociation: pullRequest.author_association ?? event.authorAssociation ?? "",
    labels: labels.map((label) => typeof label === "string" ? label : label.name).filter(Boolean)
  };
}

export function analyseDiff(diff) {
  const files = new Set();
  let linesAdded = 0;
  let linesDeleted = 0;

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      for (const path of parseGitHeaderPaths(line.slice("diff --git ".length))) {
        addDiffPath(files, path);
      }
    } else if (line.startsWith("rename from ")) {
      addDiffPath(files, line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      addDiffPath(files, line.slice("rename to ".length));
    } else if (line.startsWith("copy from ")) {
      addDiffPath(files, line.slice("copy from ".length));
    } else if (line.startsWith("copy to ")) {
      addDiffPath(files, line.slice("copy to ".length));
    } else if (line.startsWith("+++ b/")) {
      addDiffPath(files, line.slice(6));
    } else if (line.startsWith("--- a/")) {
      addDiffPath(files, line.slice(6));
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      linesAdded += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      linesDeleted += 1;
    }
  }

  const changedFiles = [...files].sort();
  return {
    files: changedFiles,
    filesChanged: changedFiles.length,
    linesAdded,
    linesDeleted,
    linesChanged: linesAdded + linesDeleted
  };
}

function parseGitHeaderPaths(value) {
  const tokens = value.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? [];
  return tokens.slice(0, 2).map((token) => {
    if (!token.startsWith("\"")) {
      return token;
    }
    try {
      return JSON.parse(token);
    } catch {
      return token.slice(1, -1);
    }
  });
}

function addDiffPath(files, value) {
  let path = String(value ?? "").trim();
  if (path === "/dev/null" || path === "") {
    return;
  }
  if (path.startsWith("\"") && path.endsWith("\"")) {
    try {
      path = JSON.parse(path);
    } catch {
      path = path.slice(1, -1);
    }
  }
  files.add(path.replace(/^[ab]\//, ""));
}

function hasMinimum(value, minimum) {
  return minimum === undefined || value >= minimum;
}

function hasMaximum(value, maximum) {
  return maximum === undefined || value <= maximum;
}

function evaluateWhen(when, context, diff) {
  const matchedFiles = new Set();

  if (!when) {
    return { matched: true, matchedFiles: [] };
  }

  if (when.pathsAny) {
    const pathMatches = context.change.files.filter((path) => when.pathsAny.some((glob) => matchesGlob(path, glob)));
    if (pathMatches.length === 0) {
      return { matched: false, matchedFiles: [] };
    }
    pathMatches.forEach((path) => matchedFiles.add(path));
  }

  if (when.pathsAll) {
    for (const glob of when.pathsAll) {
      const pathMatches = context.change.files.filter((path) => matchesGlob(path, glob));
      if (pathMatches.length === 0) {
        return { matched: false, matchedFiles: [] };
      }
      pathMatches.forEach((path) => matchedFiles.add(path));
    }
  }

  if (when.pathRegex) {
    const regex = compileRegex(when.pathRegex, "pathRegex");
    const pathMatches = context.change.files.filter((path) => {
      regex.lastIndex = 0;
      return regex.test(path);
    });
    if (pathMatches.length === 0) {
      return { matched: false, matchedFiles: [] };
    }
    pathMatches.forEach((path) => matchedFiles.add(path));
  }

  if (when.diffRegex) {
    const regex = compileRegex(when.diffRegex, "diffRegex");
    regex.lastIndex = 0;
    if (!regex.test(diff)) {
      return { matched: false, matchedFiles: [] };
    }
  }

  const thresholds = when.thresholds ?? {};
  const change = context.change;
  if (!hasMinimum(change.filesChanged, thresholds.minFilesChanged) ||
      !hasMinimum(change.linesAdded, thresholds.minLinesAdded) ||
      !hasMinimum(change.linesDeleted, thresholds.minLinesDeleted) ||
      !hasMinimum(change.linesChanged, thresholds.minLinesChanged) ||
      !hasMaximum(change.filesChanged, thresholds.maxFilesChanged) ||
      !hasMaximum(change.linesChanged, thresholds.maxLinesChanged)) {
    return { matched: false, matchedFiles: [] };
  }

  const pr = when.pr ?? {};
  if (pr.draft !== undefined && pr.draft !== context.pr.draft) {
    return { matched: false, matchedFiles: [] };
  }
  if (pr.authorAssociation && pr.authorAssociation !== context.pr.authorAssociation) {
    return { matched: false, matchedFiles: [] };
  }
  if (pr.labelsAny && !pr.labelsAny.some((label) => context.pr.labels.includes(label))) {
    return { matched: false, matchedFiles: [] };
  }
  if (pr.labelsAll && !pr.labelsAll.every((label) => context.pr.labels.includes(label))) {
    return { matched: false, matchedFiles: [] };
  }
  if (pr.titleRegex && !compileRegex(pr.titleRegex, "pr.titleRegex").test(context.pr.title)) {
    return { matched: false, matchedFiles: [] };
  }

  return { matched: true, matchedFiles: [...matchedFiles].sort() };
}

function evaluateEvidenceWhen(when, findings, context) {
  const conditions = when ?? {};
  let matchedFindings = [...findings];

  const filters = [
    ["sourcesAny", "source"],
    ["toolsAny", "tool"],
    ["severitiesAny", "severity"],
    ["categoriesAny", "category"],
    ["ruleIdsAny", "ruleId"],
    ["baselineStatesAny", "baselineState"]
  ];
  for (const [conditionName, findingField] of filters) {
    if (conditions[conditionName]) {
      matchedFindings = matchedFindings.filter((finding) => conditions[conditionName].includes(finding[findingField]));
    }
  }

  if (conditions.pathsAny) {
    matchedFindings = matchedFindings.filter((finding) => finding.path &&
      conditions.pathsAny.some((glob) => matchesGlob(finding.path, glob)));
  }
  if (conditions.changedFilesOnly) {
    matchedFindings = matchedFindings.filter((finding) => findingTouchesChangedFile(finding, context.change.files));
  }

  const minimumFindings = conditions.minFindings ?? 1;
  const maximumFindings = conditions.maxFindings;
  if (!hasMinimum(matchedFindings.length, minimumFindings) ||
      !hasMaximum(matchedFindings.length, maximumFindings)) {
    return { matched: false, matchedFindings: [] };
  }
  return { matched: true, matchedFindings };
}

function assertStringArray(value, label) {
  if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === ""))) {
    throw new Error(`${label} must be an array of non-empty strings.`);
  }
}

function assertNonEmptyStringArray(value, label) {
  assertStringArray(value, label);
  if (value !== undefined && value.length === 0) {
    throw new Error(`${label} must not be empty when supplied.`);
  }
}

function assertEvidenceWhen(when, label) {
  if (when === undefined) {
    return;
  }
  if (!when || typeof when !== "object" || Array.isArray(when)) {
    throw new Error(`${label} must be an object.`);
  }
  for (const condition of ["sourcesAny", "toolsAny", "severitiesAny", "categoriesAny", "ruleIdsAny", "pathsAny", "baselineStatesAny"]) {
    assertNonEmptyStringArray(when[condition], `${label} ${condition}`);
  }
  if (when.baselineStatesAny && when.baselineStatesAny.some((state) => !["new", "known"].includes(state))) {
    throw new Error(`${label} baselineStatesAny only supports new and known.`);
  }
  for (const condition of ["minFindings", "maxFindings"]) {
    if (when[condition] !== undefined && (!Number.isInteger(when[condition]) || when[condition] < 0)) {
      throw new Error(`${label} ${condition} must be a non-negative integer.`);
    }
  }
}

function assertUniqueIds(items, label) {
  const ids = new Set();
  for (const item of items) {
    if (!item?.id || typeof item.id !== "string") {
      throw new Error(`Every ${label} entry must have an id.`);
    }
    if (ids.has(item.id)) {
      throw new Error(`${label} contains a duplicate id: ${item.id}.`);
    }
    ids.add(item.id);
  }
}

function assertNonNegativeScore(value, label) {
  const score = Number(value ?? 0);
  if (!Number.isFinite(score) || score < 0) {
    throw new Error(`${label} has an invalid score.`);
  }
}

function assertPolicy(policy) {
  if (!policy || !Array.isArray(policy.levels) || policy.levels.length === 0) {
    throw new Error("Policy must define at least one risk level.");
  }
  if (!Array.isArray(policy.rules)) {
    throw new Error("Policy must define a rules array.");
  }
  if (policy.evidenceRules !== undefined && !Array.isArray(policy.evidenceRules)) {
    throw new Error("Policy evidenceRules must be an array.");
  }
  if (policy.waivers !== undefined && !Array.isArray(policy.waivers)) {
    throw new Error("Policy waivers must be an array.");
  }

  assertUniqueIds(policy.levels, "risk level");
  const levelScores = new Set();
  for (const level of policy.levels) {
    const minimumScore = Number(level.minScore);
    if (!Number.isFinite(minimumScore) || minimumScore < 0) {
      throw new Error(`Risk level ${level.id} has an invalid minScore.`);
    }
    if (levelScores.has(minimumScore)) {
      throw new Error(`Risk levels share minScore ${minimumScore}.`);
    }
    levelScores.add(minimumScore);
    assertStringArray(level.requiredGates, `Risk level ${level.id} requiredGates`);
  }
  if (Math.min(...levelScores) !== 0) {
    throw new Error("The lowest risk level minScore must be 0.");
  }

  const knownLevels = new Set(policy.levels.map((level) => level.id));
  assertUniqueIds(policy.rules, "rule");
  for (const rule of policy.rules) {
    assertNonNegativeScore(rule.score, `Rule ${rule.id}`);
    assertStringArray(rule.requiredGates, `Rule ${rule.id} requiredGates`);
    if (rule.minimumLevel && !knownLevels.has(rule.minimumLevel)) {
      throw new Error(`Rule ${rule.id} references unknown level ${rule.minimumLevel}.`);
    }
  }

  assertUniqueIds(policy.waivers ?? [], "waiver");
  for (const waiver of policy.waivers ?? []) {
    if (!waiver.allowsUpToLevel) {
      throw new Error("Every waiver must have an id and allowsUpToLevel.");
    }
    if (!knownLevels.has(waiver.allowsUpToLevel) ||
        (waiver.minimumLevel && !knownLevels.has(waiver.minimumLevel))) {
      throw new Error(`Waiver ${waiver.id} references an unknown level.`);
    }
    const sortedLevels = [...policy.levels].sort((first, second) => first.minScore - second.minScore);
    if (waiver.minimumLevel &&
        levelIndex(sortedLevels, waiver.minimumLevel) > levelIndex(sortedLevels, waiver.allowsUpToLevel)) {
      throw new Error(`Waiver ${waiver.id} has minimumLevel above allowsUpToLevel.`);
    }
    assertStringArray(waiver.requiredGates, `Waiver ${waiver.id} requiredGates`);
  }

  assertUniqueIds(policy.evidenceRules ?? [], "evidence rule");
  for (const rule of policy.evidenceRules ?? []) {
    assertNonNegativeScore(rule.score, `Evidence rule ${rule.id}`);
    assertStringArray(rule.requiredGates, `Evidence rule ${rule.id} requiredGates`);
    assertEvidenceWhen(rule.when, `Evidence rule ${rule.id} when`);
    if (rule.minimumLevel && !knownLevels.has(rule.minimumLevel)) {
      throw new Error(`Evidence rule ${rule.id} references unknown level ${rule.minimumLevel}.`);
    }
  }
}

export function validatePolicy(policy) {
  assertPolicy(policy);
  return {
    name: policy.name ?? "Unnamed policy",
    version: policy.version ?? "unversioned",
    levels: policy.levels.length,
    rules: policy.rules.length,
    evidenceRules: policy.evidenceRules?.length ?? 0,
    waivers: policy.waivers?.length ?? 0
  };
}

function levelIndex(levels, levelId) {
  const index = levels.findIndex((level) => level.id === levelId);
  if (index < 0) {
    throw new Error(`Unknown risk level ${levelId}.`);
  }
  return index;
}

function resolveLevel(levels, score, minimumLevel) {
  const sortedLevels = [...levels].sort((first, second) => first.minScore - second.minScore);
  let selected = sortedLevels[0];
  for (const level of sortedLevels) {
    if (score >= level.minScore) {
      selected = level;
    }
  }

  if (minimumLevel && levelIndex(sortedLevels, minimumLevel) > levelIndex(sortedLevels, selected.id)) {
    selected = sortedLevels.find((level) => level.id === minimumLevel);
  }
  return { level: selected, levels: sortedLevels };
}

function resolveWaiver(policy, context, diff, actualLevel, levels) {
  const actualIndex = levelIndex(levels, actualLevel.id);
  for (const waiver of policy.waivers ?? []) {
    if (waiver.enabled === false) {
      continue;
    }
    const minimumIndex = waiver.minimumLevel ? levelIndex(levels, waiver.minimumLevel) : 0;
    const maximumIndex = levelIndex(levels, waiver.allowsUpToLevel);
    if (actualIndex < minimumIndex || actualIndex > maximumIndex) {
      continue;
    }

    const evaluation = evaluateWhen(waiver.when, context, diff);
    if (evaluation.matched) {
      return {
        id: waiver.id,
        description: waiver.description ?? waiver.id,
        requiredGates: waiver.requiredGates ?? [],
        matchedFiles: evaluation.matchedFiles
      };
    }
  }
  return null;
}

export function evaluatePolicy({
  policy,
  diff = "",
  event = {},
  evidence = [],
  baselineEvidence = [],
  baselineProvided = baselineEvidence.length > 0,
  reviewVerdicts = []
}) {
  validatePolicy(policy);

  const change = analyseDiff(diff);
  const context = { change, pr: normalisePullRequest(event) };
  const classifiedEvidence = applyEvidenceBaseline(evidence, baselineEvidence);
  const triggeredRules = [];
  const triggeredEvidenceRules = [];
  const levelsByRisk = [...policy.levels].sort((first, second) => first.minScore - second.minScore);
  let score = 0;
  let highestMinimumLevel = null;

  for (const rule of policy.rules) {
    if (rule.enabled === false) {
      continue;
    }

    const evaluation = evaluateWhen(rule.when, context, diff);
    if (!evaluation.matched) {
      continue;
    }

    const ruleScore = Number(rule.score ?? 0);
    if (!Number.isFinite(ruleScore) || ruleScore < 0) {
      throw new Error(`Rule ${rule.id} has an invalid score.`);
    }
    score += ruleScore;

    if (rule.minimumLevel && (!highestMinimumLevel ||
        levelIndex(levelsByRisk, rule.minimumLevel) > levelIndex(levelsByRisk, highestMinimumLevel))) {
      highestMinimumLevel = rule.minimumLevel;
    }

    triggeredRules.push({
      id: rule.id,
      description: rule.description ?? rule.id,
      score: ruleScore,
      minimumLevel: rule.minimumLevel ?? null,
      blocking: Boolean(rule.blocking),
      requiredGates: rule.requiredGates ?? [],
      matchedFiles: evaluation.matchedFiles
    });
  }

  for (const rule of policy.evidenceRules ?? []) {
    if (rule.enabled === false) {
      continue;
    }
    const evaluation = evaluateEvidenceWhen(rule.when, classifiedEvidence, context);
    if (!evaluation.matched) {
      continue;
    }

    const ruleScore = Number(rule.score ?? 0);
    if (!Number.isFinite(ruleScore) || ruleScore < 0) {
      throw new Error(`Evidence rule ${rule.id} has an invalid score.`);
    }
    score += ruleScore;

    if (rule.minimumLevel && (!highestMinimumLevel ||
        levelIndex(levelsByRisk, rule.minimumLevel) > levelIndex(levelsByRisk, highestMinimumLevel))) {
      highestMinimumLevel = rule.minimumLevel;
    }

    triggeredEvidenceRules.push({
      id: rule.id,
      description: rule.description ?? rule.id,
      score: ruleScore,
      minimumLevel: rule.minimumLevel ?? null,
      blocking: Boolean(rule.blocking),
      requiredGates: rule.requiredGates ?? [],
      matchedFindings: evaluation.matchedFindings
    });
  }

  const { level, levels } = resolveLevel(policy.levels, score, highestMinimumLevel);
  const requiredGates = new Set(level.requiredGates ?? []);
  for (const rule of triggeredRules) {
    rule.requiredGates.forEach((gate) => requiredGates.add(gate));
  }
  for (const rule of triggeredEvidenceRules) {
    rule.requiredGates.forEach((gate) => requiredGates.add(gate));
  }
  const hasHardRuleBlock = [...triggeredRules, ...triggeredEvidenceRules].some((rule) => rule.blocking);
  const waiver = hasHardRuleBlock ? null : resolveWaiver(policy, context, diff, level, levels);
  waiver?.requiredGates.forEach((gate) => requiredGates.add(gate));
  const baseBlocking = Boolean(level.blocking) || hasHardRuleBlock;
  const evidenceSummary = summariseEvidence(classifiedEvidence, change.files, baselineEvidence, { baselineProvided });

  return {
    schemaVersion: "1.0",
    generatedAt: new Date().toISOString(),
    policy: {
      name: policy.name ?? "Unnamed policy",
      version: policy.version ?? "unversioned"
    },
    pullRequest: context.pr,
    change,
    risk: {
      level: level.id,
      score,
      baseBlocking,
      // A waiver may clear a level gate, but never a rule explicitly marked as a hard block.
      blocking: hasHardRuleBlock || (!waiver && Boolean(level.blocking)),
      requiredGates: [...requiredGates].sort(),
      waiver
    },
    triggeredRules,
    triggeredEvidenceRules,
    evidence: evidenceSummary,
    reviews: reviewVerdicts.map((verdict) => ({
      reviewer: verdict.reviewer,
      conclusion: verdict.conclusion,
      packetDigest: verdict.packetDigest,
      findings: verdict.findings.length,
      verified: Boolean(verdict.verified)
    }))
  };
}

export function renderMarkdown(report) {
  const lines = [
    "## PR Compliance Loop",
    "",
    `**Risk:** ${report.risk.level} (${report.risk.score})`,
    `**Merge gate:** ${report.risk.blocking ? "blocked" : report.risk.waiver ? "approved exception" : "report only"}`,
    `**Change:** ${report.change.filesChanged} files, +${report.change.linesAdded} / -${report.change.linesDeleted}`
  ];

  if (report.risk.requiredGates.length > 0) {
    lines.push(`**Required gates:** ${report.risk.requiredGates.join(", ")}`);
  }
  if (report.risk.waiver) {
    lines.push(`**Waiver:** ${report.risk.waiver.id} (${report.risk.waiver.description})`);
  }
  if (report.evidence.totalFindings > 0) {
    const baseline = report.evidence.baseline;
    const baselineSummary = baseline.applied
      ? `; ${baseline.newFindings} new / ${baseline.matchedFindings} known against baseline`
      : "";
    lines.push(`**Evidence:** ${report.evidence.totalFindings} findings; ${report.evidence.changedFileFindings} touch changed files${baselineSummary}`);
  }
  for (const review of report.reviews) {
    lines.push(`**Independent review:** ${review.reviewer}; ${review.conclusion}; ${review.findings} findings${review.verified ? "; packet verified" : ""}`);
  }

  lines.push("", "### Matched rules");
  if (report.triggeredRules.length === 0) {
    lines.push("- None");
  } else {
    for (const rule of report.triggeredRules) {
      const files = rule.matchedFiles.length > 0 ? ` (${rule.matchedFiles.join(", ")})` : "";
      lines.push(`- \`${rule.id}\`: +${rule.score}${rule.minimumLevel ? `, minimum ${rule.minimumLevel}` : ""}${files}`);
    }
  }

  if (report.triggeredEvidenceRules.length > 0) {
    lines.push("", "### Matched evidence rules");
    for (const rule of report.triggeredEvidenceRules) {
      lines.push(`- \`${rule.id}\`: +${rule.score}${rule.minimumLevel ? `, minimum ${rule.minimumLevel}` : ""}; ${rule.matchedFindings.length} findings`);
    }
  }

  return `${lines.join("\n")}\n`;
}
