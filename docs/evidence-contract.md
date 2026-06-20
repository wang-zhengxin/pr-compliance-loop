# Evidence Contract

[简体中文](evidence-contract.zh-CN.md)

The risk engine consumes normalized findings with this shape:

```json
{
  "source": "sarif | trivy | generic | reviewer",
  "tool": "Producer name",
  "ruleId": "Stable producer rule id",
  "severity": "info | low | medium | high | critical",
  "category": "secret | vulnerability | misconfiguration | license | review | other",
  "message": "Human-readable finding",
  "path": "repository-relative/path",
  "line": 1
}
```

`path` should be repository-relative. The engine uses it to distinguish a
finding in the PR from pre-existing repository debt. A path-less finding can
still match a rule, but never a rule with `changedFilesOnly: true`.

## Generic evidence

Use this format for scanners without SARIF or Trivy output:

```json
{
  "schemaVersion": "pr-compliance-evidence/v1",
  "tool": "internal-policy-scanner",
  "findings": [
    {
      "id": "POLICY-42",
      "severity": "high",
      "category": "compliance",
      "message": "Retention setting is missing.",
      "path": "regulated/retention.yaml",
      "line": 8
    }
  ]
}
```

## Independent reviewer verdict

The review packet defines the required response contract. The only accepted
reviewer version is `pr-compliance-review/v1`. The evaluator must report a
conclusion and zero or more evidence-backed findings; a `no-new-risk`
conclusion is not a permission to remove any existing risk.

The verdict must contain the exact SHA-256 `packetDigest` from the packet. Use
`pr-compliance-review-executor` to enforce that binding and validate that each
review finding cites a changed file and concrete evidence. Do not attach a
verdict to a risk report with `--verify-review-packet` unless it was generated
from that exact packet.

Store review verdicts alongside the PR evidence record. Use a service identity
that cannot edit the risk policy or apply protected waiver labels.
