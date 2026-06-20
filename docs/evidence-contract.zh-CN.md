# 证据契约

[English](evidence-contract.md)

风险引擎使用统一 finding 结构接收扫描器和独立审查结果：

```json
{
  "source": "sarif | trivy | generic | reviewer",
  "tool": "产出工具名称",
  "ruleId": "稳定的规则 ID",
  "severity": "info | low | medium | high | critical",
  "category": "secret | vulnerability | misconfiguration | license | review | other",
  "message": "面向人的发现说明",
  "path": "仓库相对路径",
  "line": 1
}
```

`path` 应为仓库相对路径。系统通过它判断发现是否与本次 PR 有关；没有路径的 finding
可以被一般规则匹配，但永远不会命中 `changedFilesOnly: true` 的规则。

## 通用扫描器格式

没有 SARIF 或 Trivy 输出的内部扫描器可使用如下格式：

```json
{
  "schemaVersion": "pr-compliance-evidence/v1",
  "tool": "internal-policy-scanner",
  "findings": [
    {
      "id": "POLICY-42",
      "severity": "high",
      "category": "compliance",
      "message": "缺少数据保留配置。",
      "path": "regulated/retention.yaml",
      "line": 8
    }
  ]
}
```

## 独立审查结论

独立审查者必须返回 `pr-compliance-review/v1`。结论至少应含有：审查者身份、
`packetDigest`、结论类型和零到多个有证据支撑的 finding。

```json
{
  "schemaVersion": "pr-compliance-review/v1",
  "reviewer": "independent-security-reviewer",
  "packetDigest": "审查包中的 SHA-256 摘要",
  "conclusion": "needs-human-review",
  "findings": [
    {
      "id": "AUTHZ-TEST-1",
      "severity": "high",
      "category": "test-gap",
      "message": "缺少拒绝路径的授权测试。",
      "path": "src/auth/session.ts",
      "line": 42,
      "evidence": "本次 diff 修改了授权判断，但没有相关负向测试。"
    }
  ]
}
```

`packetDigest` 必须与审查包完全一致。使用
`pr-compliance-review-executor` 创建结论，并在回写风险报告时提供
`--verify-review-packet`。系统会验证审查包内容、摘要和 finding 引用的改动路径。

`no-new-risk` 只是审查意见，不是降低风险或移除既有门禁的授权。审查服务不应拥有修改
策略、添加受保护豁免标签或合并 PR 的权限。
