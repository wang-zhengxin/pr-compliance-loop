# PR Compliance Loop

`pr-compliance-loop` is a deterministic, configuration-driven PR risk gate. It
turns a unified diff, GitHub PR metadata, scanner results, and an independent
review verdict into an auditable risk report. An AI reviewer can enrich the
evidence, but it cannot be the sole authority for a merge decision or reduce a
deterministic risk level.

English | [简体中文](README_zh-CN.md)

## What it does

The loop combines four kinds of evidence into one repeatable merge decision:

1. Diff rules classify changed paths, code patterns, and change size.
2. Evidence rules classify scanner and reviewer findings.
3. An independent reviewer may add evidence, never lower a risk decision.
4. GitHub branch protection, CODEOWNERS, and protected waiver labels enforce
   the human gates selected by the policy.

This repository has no runtime dependencies beyond Node.js. It is a reference
implementation to copy into an adopting repository; it is not an npm package
or a hosted reviewer service.

## Run locally

Requires Node.js 20 or later.

```bash
npm run assess -- \
  --diff examples/sensitive-change.diff \
  --event examples/pull-request-event.json \
  --format markdown
```

The command prints a report and exits with `0` even for a blocking result. The
caller decides how to enforce it. GitHub Actions reads the `blocking` output
and fails the required check at R3/R4 by default.

```bash
npm test
npm run demo
```

## Fast path

For normal use, give each PR run one artifact directory. The first command
writes `report.json`, `review-packet.json`, `ledger.jsonl`, and `comment.md`.
The final command preserves the original packet while updating the other three
artifacts with the verified review result.

```bash
# First pass: deterministic risk assessment and a packet for an independent reviewer.
npm run assess -- --diff /tmp/pr.diff --artifacts-dir .pr-compliance/runs/run-123

# Optional: run the reviewer only when policy or a human requests it.
npm run review -- \
  --packet .pr-compliance/runs/run-123/review-packet.json \
  --verdict .pr-compliance/runs/run-123/review-verdict.json \
  --command node --arg examples/reviewer-adapter.mjs

# Final pass: verify the verdict and refresh report, ledger, and comment artifact.
npm run assess -- \
  --diff /tmp/pr.diff \
  --review-verdict .pr-compliance/runs/run-123/review-verdict.json \
  --verify-review-packet .pr-compliance/runs/run-123/review-packet.json \
  --artifacts-dir .pr-compliance/runs/run-123
```

Add `--event`, `--evidence`, `--evidence-baseline`, or `--config` only when
needed. GitHub Actions already supplies these paths and values through its
workflow.

## Recommended operating sequence

Run this sequence for a real PR. Every command is deterministic except for the
external reviewer adapter, whose result is verified before it is consumed.

```bash
# 1. Classify the change and produce a bounded review packet.
node bin/pr-compliance-loop.mjs \
  --diff /tmp/pr.diff \
  --event /tmp/pull-request-event.json \
  --evidence /tmp/codeql.sarif \
  --evidence /tmp/trivy.json \
  --evidence-baseline /trusted-artifacts/main-codeql.sarif \
  --review-packet /tmp/review-packet.json \
  --report /tmp/initial-report.json

# 2. Run a separate reviewer service or container through the adapter contract.
node bin/pr-compliance-review-executor.mjs \
  --packet /tmp/review-packet.json \
  --verdict /tmp/review-verdict.json \
  --command /path/to/your-reviewer-adapter \
  --reviewer-id independent-security-reviewer \
  --pass-env REVIEWER_API_KEY

# 3. Bind the verdict to the exact packet, then write the audit outputs.
node bin/pr-compliance-loop.mjs \
  --diff /tmp/pr.diff \
  --event /tmp/pull-request-event.json \
  --review-verdict /tmp/review-verdict.json \
  --verify-review-packet /tmp/review-packet.json \
  --ledger /var/lib/pr-compliance/ledger.jsonl \
  --comment /tmp/pr-compliance-comment.md \
  --format markdown
```

## GitHub gate

The included [workflow](.github/workflows/pr-compliance.yml) uses
`pull_request_target`, checks out the base revision, and fetches the PR head
only to calculate a diff. Therefore a PR cannot edit the evaluator or policy
that evaluates itself. Mark `PR compliance / change risk` as a required status
check in branch protection.

For an adopting repository, copy the workflow, `bin/`, `lib/`, and a policy
file. The workflow's `--config` path is the trusted base-branch policy. It
also uploads a bounded independent-review packet built from that trusted
evaluator revision.

### Deploy to a repository

1. Copy `bin/`, `lib/`, `config/default-policy.json`, and the PR workflow into
   the target repository. Also copy
   `.github/workflows/policy-validation.yml` and, when using Merge Queue,
   `.github/workflows/merge-queue-compliance.yml`.
2. Adjust the workflow's `--config` path and create a repository-owned policy
   by extending the default policy.
3. Mark `PR compliance / change risk` and `PR compliance / policy validation`
   as required in branch protection.
4. Add CODEOWNERS for R3/R4 paths and restrict the `risk-r3-approved` label to
   a risk-owner team.
5. Keep CodeQL/Semgrep, dependency, secret, and test jobs as separate required
   checks. Their results are evidence, not a replacement for the checks.

Validate a policy before opening its PR:

```bash
npm run validate-policy -- --config .pr-compliance/policy.json
```

### Merge Queue

When GitHub Merge Queue is enabled, keep
[merge-queue-compliance.yml](.github/workflows/merge-queue-compliance.yml)
alongside the PR workflow. It listens to `merge_group`, evaluates the combined
queue commit against its first parent, and reports the same required check
name: `PR compliance / change risk`.

The queue workflow deliberately uses trusted default-branch evaluator code and
does not create a PR comment, consume PR labels, or apply PR waivers. Individual
PR approvals remain the source of human judgment; the queue check catches risks
created only when queued changes are combined.

### Risk levels

| Level | Meaning | Default merge behavior |
| --- | --- | --- |
| R0 | No configured signal | Report only |
| R1 | Low scope or dependency signal | CI required |
| R2 | Reviewable change | CI and code review required |
| R3 | Sensitive, high, or independently flagged change | Blocked until required human gates or an allowed R3 exception |
| R4 | Critical or hard-block finding | Blocked; remediate or use a separate formal process |

## Evidence and independent review

Use `--evidence` repeatedly to ingest scanner output. The built-in adapters
accept SARIF (CodeQL and Semgrep-compatible), Trivy JSON, and the generic
`pr-compliance-evidence/v1` contract.

```bash
node bin/pr-compliance-loop.mjs \
  --diff examples/ordinary-change.diff \
  --evidence examples/codeql.sarif.json \
  --evidence examples/trivy.json \
  --review-packet /tmp/review-packet.json \
  --format markdown
```

The packet is input to an independent AI runtime or human evaluator. Keep that
runtime separate from the code-writing agent and require it to return the
`pr-compliance-review/v1` JSON contract embedded in the packet. Feed the
verdict back on a later loop pass:

```bash
node bin/pr-compliance-loop.mjs \
  --diff examples/ordinary-change.diff \
  --review-verdict /tmp/review-verdict.json \
  --verify-review-packet /tmp/review-packet.json
```

Reviewer findings can only add score, a minimum risk level, or a human gate.
They cannot clear a diff rule, scanner finding, hard block, or waiver policy.
The default policy treats high reviewer findings in changed files as R3.
`--review-verdict` always requires `--verify-review-packet`; an unbound verdict
is rejected before it can enter a report or ledger.

## Run an independent reviewer

`pr-compliance-review-executor` is a provider-neutral, shell-free adapter
runner. It sends exactly one packet through stdin, accepts exactly one verdict
through stdout, binds the verdict to the packet SHA-256 digest, and passes no
GitHub credentials to the reviewer by default.

```bash
node bin/pr-compliance-review-executor.mjs \
  --packet /tmp/review-packet.json \
  --verdict /tmp/review-verdict.json \
  --command node \
  --arg examples/reviewer-adapter.mjs \
  --reviewer-id example-isolated-reviewer

node bin/pr-compliance-loop.mjs \
  --diff examples/ordinary-change.diff \
  --review-verdict /tmp/review-verdict.json \
  --verify-review-packet /tmp/review-packet.json
```

The example adapter is only a contract demonstration. A production adapter
should run under a distinct service identity, use a different model/runtime
from the code author, expose no repository write token or shell tools, and
receive only explicitly passed secrets through `--pass-env NAME`.

The executor is a process boundary, not an operating-system sandbox. Run a
production adapter in a separate container, worker, or service account with no
repository checkout, no GitHub token, constrained network access, and a narrow
egress policy. The included workflow deliberately creates a packet and stores
it as an artifact; it does not invoke a model with repository credentials.

### Ledger and PR state

Use `--ledger` to append a JSONL compliance record and `--comment` to render a
stable PR state comment. The GitHub workflow uploads the packet, report,
ledger record, and comment as one artifact, then updates the comment marked
`pr-compliance-loop-state`. For durable audit retention, sync the JSONL record
to an append-only store or a dedicated audit repository from a trusted
orchestrator; runner-local files and workflow artifacts are not a long-term
ledger by themselves.

### Evidence trust boundary

Do not make a scanner artifact from untrusted PR code the sole source of a
passing decision. Keep CodeQL/Semgrep/Trivy jobs as separate required checks,
and feed their results into this loop from a trusted orchestrator or immutable
artifact channel. Diff risk is monotonic: omitted or malformed evidence never
reduces the risk found from the diff. Current evidence only adds risk unless a
trusted baseline and an explicit `baselineStatesAny` policy condition classify
it as known. The included `pull_request_target` workflow does not execute PR
code.

### Evidence baselines

Use `--evidence-baseline` for a scan produced from the trusted base revision,
not a file supplied by the PR. Findings are matched by their exact normalized
fingerprint (source, tool, rule, path, line, and message); this deliberately
errs toward calling changed or moved findings `new`. The report, review packet,
PR comment, and ledger record the baseline digest and new/known counts.

The baseline is not a waiver. It only affects rules that explicitly select a
state with `baselineStatesAny`. The default high-severity changed-file rule is
limited to `new` findings to keep legacy debt visible without repeatedly
blocking unrelated work. Critical rules and every diff rule still apply unless
their policy says otherwise. A baseline finding absent from the current scan is
reported as `notReportedFindings`; it is not proof that the issue was fixed.

## Customize risk

The policy is JSON and has three first-class customization points:

- `levels`: score bands, required gates, and whether that band blocks a merge.
- `rules`: positive risk signals based on paths, diff patterns, change size, or
  PR metadata. Every matched rule becomes evidence in the report.
- `evidenceRules`: risk signals over normalized scanner and independent-review
  findings. They use the same score, minimum-level, hard-block, and gate model.

Start from [default-policy.json](config/default-policy.json), or layer a
repository policy over it with `extends`. The
[strict example](examples/strict-policy.json) changes an existing threshold
and adds a new rule for AI-labelled PRs, without changing JavaScript.

```json
{
  "extends": "../config/default-policy.json",
  "levels": [
    {
      "id": "R2",
      "minScore": 6,
      "blocking": true,
      "requiredGates": ["ci", "code-review", "risk-owner-approval"]
    }
  ],
  "rules": [
    {
      "id": "regulated-data",
      "score": 8,
      "minimumLevel": "R3",
      "when": { "pathsAny": ["regulated/**", "**/pii/**"] },
      "requiredGates": ["privacy-review", "data-owner-review"]
    }
  ]
}
```

Use `"enabled": false` on an inherited rule to disable it. Rules with the
same `id` are merged with the default rule; new ids add new controls.

### Evidence rules

An evidence rule applies once when its finding filter reaches `minFindings`.
Use `changedFilesOnly` for findings in the PR's files, and add
`baselineStatesAny: ["new"]` when a trusted baseline should distinguish newly
introduced scanner evidence from known debt. Reserve a rule without that flag
for critical repository-wide findings.

```json
{
  "evidenceRules": [
    {
      "id": "critical-supply-chain-finding",
      "score": 18,
      "minimumLevel": "R4",
      "blocking": true,
      "when": {
        "sourcesAny": ["trivy"],
        "severitiesAny": ["critical"],
        "categoriesAny": ["vulnerability", "secret"],
        "minFindings": 1
      },
      "requiredGates": ["security-review", "scanner-remediation"]
    },
    {
      "id": "new-high-codeql-finding",
      "score": 9,
      "minimumLevel": "R3",
      "when": {
        "sourcesAny": ["sarif"],
        "toolsAny": ["CodeQL"],
        "severitiesAny": ["high"],
        "baselineStatesAny": ["new"],
        "changedFilesOnly": true
      },
      "requiredGates": ["security-review", "scanner-triage"]
    }
  ]
}
```

Supported evidence filters are `sourcesAny`, `toolsAny`, `severitiesAny`,
`categoriesAny`, `ruleIdsAny`, `pathsAny`, `changedFilesOnly`, `minFindings`,
`maxFindings`, and `baselineStatesAny` (`new` or `known`).

### Explicit waivers

Risk evidence is immutable for a given diff. A waiver does not rewrite an R3
as an R1; it only clears the level-based `blocking` output for an explicitly
permitted band. It never clears a rule marked `"blocking": true`. The default
policy allows `risk-r3-approved` for R3 only, while R4 remains blocked.
Restrict applying that label to a risk-owner team and record the approval in
the PR. The workflow reruns when a label changes.

```json
{
  "waivers": [
    {
      "id": "approved-r3-exception",
      "minimumLevel": "R3",
      "allowsUpToLevel": "R3",
      "when": { "pr": { "labelsAll": ["risk-r3-approved"] } },
      "requiredGates": ["risk-owner-approval"]
    }
  ]
}
```

Treat a waiver label as a controlled approval artifact, not a convenience
label. It must be protected by repository permissions, CODEOWNERS, and your
change-management process.

### Supported conditions

```json
{
  "when": {
    "pathsAny": ["**/auth/**", "infra/**"],
    "pathsAll": ["src/**", "**/*.ts"],
    "pathRegex": "^src/(api|public)/",
    "diffRegex": "grant\\s+all",
    "thresholds": {
      "minFilesChanged": 10,
      "minLinesChanged": 300,
      "maxLinesChanged": 3000
    },
    "pr": {
      "labelsAny": ["ai-generated"],
      "labelsAll": ["production", "approved-scope"],
      "draft": false,
      "authorAssociation": "FIRST_TIME_CONTRIBUTOR",
      "titleRegex": "breaking"
    }
  }
}
```

`diffRegex` uses JavaScript regular expressions, so use flags as an object
when needed: `{ "pattern": "grant\\s+all", "flags": "i" }`.

## Recommended operating model

Keep deterministic controls as the authority: secret scan, CodeQL/Semgrep,
dependency and license scanning, tests, branch protection, and CODEOWNERS.
Use this loop to aggregate those signals into a single, transparent risk tier
and to choose the human gate. Independent review should run in a separate
worktree or service identity, with a different model/runtime from the author,
and should write evidence rather than silently downgrade a risk level.

## Production rollout and hardening

Start in report-only mode for one or two weeks, compare decisions with human
review, then tune scores and path ownership from real false positives and
misses. Enable R4 blocking first; enable R3 blocking after the owner and
waiver process is demonstrably working.

- Pin GitHub Actions to organization-approved commit SHAs before production.
- Use a dedicated GitHub App or service identity for PR comments and audit
  storage instead of a broad personal token.
- Keep a durable, append-only ledger outside workflow artifacts and define its
  retention, access, and incident-response policy.
- Run reviewer adapters in an isolated container or worker with no repository
  checkout, no GitHub token, and restricted outbound network access.
- Measure false-positive rate, waiver rate, time blocked at each risk level,
  and post-merge escapes. Review the policy on a fixed cadence.

The loop provides evidence and merge controls; it does not prove that a change
is behaviorally correct. Contract tests, integration tests, canaries, rollback
plans, and observability remain essential controls.
