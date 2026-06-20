# PR Compliance Loop

[English](README.md) | 简体中文

`pr-compliance-loop` 是一个确定性、配置驱动的 PR 变更风险门禁。它把 diff、PR
元数据、扫描器结果和独立审查结论汇总成可复现的风险报告。AI 只能增加证据和门禁，
不能降低既有风险、清除硬阻断或代替合并决策。

本工程除 Node.js 外没有运行时依赖。它是可复制到业务仓库的参考实现，不是已发布的
npm 包，也不是托管模型服务。

## 能力边界

系统将四类信息汇总为一次可审计的合并决策：

1. diff 规则识别改动路径、代码模式和改动规模。
2. 证据规则识别 CodeQL、Semgrep、Trivy、内部扫描器和独立审查发现。
3. 独立审查者可补充发现，但不能降级风险。
4. GitHub 分支保护、CODEOWNERS 和受保护的豁免标签执行人工门禁。

## 前置条件

- Node.js 20 或更高版本。
- GitHub Actions 场景需要能读取 PR diff，并允许机器人创建或更新 Issue 评论。
- 生产环境应已有单独的测试、CodeQL/Semgrep、依赖、许可证和密钥扫描检查。

## 本地快速开始

```bash
npm run assess -- \
  --diff examples/sensitive-change.diff \
  --event examples/pull-request-event.json \
  --format markdown

npm test
npm run demo
```

命令即使得到阻断结果也会以退出码 `0` 完成；调用方读取 `blocking` 输出决定是否让
CI 失败。内置 GitHub 工作流在 R3/R4 阻断时让 Required Check 失败。

## 最短使用路径

普通使用时，为每个 PR 运行分配一个产物目录。首次运行自动写入 `report.json`、
`review-packet.json`、`ledger.jsonl` 和 `comment.md`。回填审查结论时会保留原审查包，
仅更新报告、台账和评论。

```bash
# 第一次：确定性判级并生成独立审查包。
npm run assess -- --diff /tmp/pr.diff --artifacts-dir .pr-compliance/runs/run-123

# 可选：仅当策略或人工要求时执行独立审查。
npm run review -- \
  --packet .pr-compliance/runs/run-123/review-packet.json \
  --verdict .pr-compliance/runs/run-123/review-verdict.json \
  --command node --arg examples/reviewer-adapter.mjs

# 第二次：验证审查结论并刷新报告、台账和评论内容。
npm run assess -- \
  --diff /tmp/pr.diff \
  --review-verdict .pr-compliance/runs/run-123/review-verdict.json \
  --verify-review-packet .pr-compliance/runs/run-123/review-packet.json \
  --artifacts-dir .pr-compliance/runs/run-123
```

只有需要时才加 `--event`、`--evidence`、`--evidence-baseline` 或 `--config`。GitHub Actions
工作流已自动提供这些路径和参数。

## 推荐运行流程

真实 PR 建议依次执行。除外部审查适配器外，所有阶段均是确定性的；审查结论在消费前
必须绑定到同一份审查包。

```bash
# 1. 生成初始风险报告和有长度上限的审查包。
node bin/pr-compliance-loop.mjs \
  --diff /tmp/pr.diff \
  --event /tmp/pull-request-event.json \
  --evidence /tmp/codeql.sarif \
  --evidence /tmp/trivy.json \
  --evidence-baseline /trusted-artifacts/main-codeql.sarif \
  --review-packet /tmp/review-packet.json \
  --report /tmp/initial-report.json

# 2. 用隔离的审查服务或容器执行适配器。
node bin/pr-compliance-review-executor.mjs \
  --packet /tmp/review-packet.json \
  --verdict /tmp/review-verdict.json \
  --command /path/to/your-reviewer-adapter \
  --reviewer-id independent-security-reviewer \
  --pass-env REVIEWER_API_KEY

# 3. 验证结论属于同一份审查包，再写入台账和 PR 评论内容。
node bin/pr-compliance-loop.mjs \
  --diff /tmp/pr.diff \
  --event /tmp/pull-request-event.json \
  --review-verdict /tmp/review-verdict.json \
  --verify-review-packet /tmp/review-packet.json \
  --ledger /var/lib/pr-compliance/ledger.jsonl \
  --comment /tmp/pr-compliance-comment.md \
  --format markdown
```

`--review-verdict` 必须同时提供 `--verify-review-packet`。系统会重新计算审查包
摘要，并拒绝篡改的审查包、旧结论、来自其他 PR 的结论和未引用改动文件的发现。

## 接入 GitHub Actions

内置 [工作流](.github/workflows/pr-compliance.yml) 使用 `pull_request_target`：
它从 base revision 读取策略与评估器，只获取 PR head 计算 diff，不执行 PR 代码。
这样 PR 无法在同一次审查中修改自己的门禁逻辑。

接入步骤：

1. 将 `bin/`、`lib/`、`config/default-policy.json` 和 PR 工作流复制进目标仓库；同时复制
   `.github/workflows/policy-validation.yml`；若启用 Merge Queue，再复制
   `.github/workflows/merge-queue-compliance.yml`。
2. 通过 `extends` 创建仓库自己的策略文件，并修改工作流中的 `--config` 路径。
3. 在分支保护中将 `PR compliance / change risk` 和
   `PR compliance / policy validation` 设为 Required Check。
4. 为 R3/R4 目录配置 CODEOWNERS；只有风险负责人可添加 `risk-r3-approved`。
5. 将测试、CodeQL/Semgrep、依赖、许可证和密钥扫描保留为独立 Required Check。

工作流会上传审查包、风险报告、当前台账记录和评论 Markdown，并使用固定标记更新同一
条 PR 评论，避免每次同步都产生新评论。

策略修改 PR 在打开前可直接验证：

```bash
npm run validate-policy -- --config .pr-compliance/policy.json
```

### Merge Queue

启用 GitHub Merge Queue 时，应同时保留
[merge-queue-compliance.yml](.github/workflows/merge-queue-compliance.yml)。它监听
`merge_group`，对队列组合提交与其第一父提交之间的 diff 判级，并报告与 PR 相同的
Required Check 名称：`PR compliance / change risk`。

队列工作流刻意只使用默认分支上受信任的评估器和策略，不创建 PR 评论、不消费 PR 标签、
也不应用 PR 豁免。单个 PR 的审批仍是人工判断来源；队列检查专门发现多个已通过 PR 被
组合后才产生的风险。

## 风险等级

| 等级 | 含义 | 默认合并行为 |
| --- | --- | --- |
| R0 | 没有命中配置风险信号 | 仅报告 |
| R1 | 低范围或依赖信号 | 要求 CI |
| R2 | 可常规审查的变更 | 要求 CI 和代码审查 |
| R3 | 敏感、高危或独立审查发现 | 阻断，直到满足人工门禁或允许的 R3 例外 |
| R4 | 关键风险或硬阻断发现 | 阻断，修复或走独立的正式流程 |

R3 豁免不会把 R3 改为低风险，只会解除等级门禁。命中规则级硬阻断或 R4 时，豁免不会
生效，也不会在报告中显示为已批准。

## 自定义策略

策略文件是 JSON，包含三个主要部分：

- `levels`：分数阈值、默认必需门禁和是否阻断。
- `rules`：基于 diff 路径、正则、规模和 PR 元数据的风险信号。
- `evidenceRules`：基于标准化扫描结果或独立审查发现的风险信号。

建议从 [默认策略](config/default-policy.json) 继承。相同 `id` 的规则会覆盖对应字段，
新 `id` 会增加规则；`"enabled": false` 可禁用继承规则。

```json
{
  "extends": "../config/default-policy.json",
  "rules": [
    {
      "id": "regulated-data",
      "score": 8,
      "minimumLevel": "R3",
      "when": { "pathsAny": ["regulated/**", "**/pii/**"] },
      "requiredGates": ["privacy-review", "data-owner-review"]
    }
  ],
  "evidenceRules": [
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

常用条件：

- diff 规则：`pathsAny`、`pathsAll`、`pathRegex`、`diffRegex`、`thresholds`、`pr`。
- 证据规则：`sourcesAny`、`toolsAny`、`severitiesAny`、`categoriesAny`、`ruleIdsAny`、
  `pathsAny`、`changedFilesOnly`、`minFindings`、`maxFindings`、`baselineStatesAny`。

系统也会识别纯重命名、复制和二进制 diff 的路径。因此，重命名工作流或策略文件同样会
命中对应风险规则，不能通过没有文本 hunk 的 diff 绕过门禁。

## 扫描证据和独立审查

`--evidence` 可重复传入以下格式：

- SARIF：兼容 CodeQL 和 Semgrep 的输出。
- Trivy JSON：漏洞、错误配置、密钥和许可证发现。
- `pr-compliance-evidence/v1`：内部扫描器使用的通用格式。

详细字段定义见 [证据契约](docs/evidence-contract.zh-CN.md)。扫描结果必须来自受信任的
编排环境或不可变制品通道；不要把 PR 自己生成的“无发现”文件当作通过依据。diff 风险判级是
单调的：缺失或无效证据不会降低 diff 已判定的风险。当前证据只会增加风险，除非受信任基线和
显式的 `baselineStatesAny` 策略条件将其标记为已知。

### 证据基线

`--evidence-baseline` 应传入受信任 base revision 的扫描产物，不能使用 PR 提供的文件。
系统按精确标准化指纹（来源、工具、规则、路径、行号、消息）匹配，因此位置或消息变化会
保守地被视为 `new`。报告、审查包、PR 评论和台账均会记录基线摘要、新/已知数量和指纹摘要。

基线不是豁免。它只影响策略中显式声明 `baselineStatesAny` 的证据规则。默认的高危改动文件
规则只匹配 `new`，从而让历史债务保持可见但不反复阻断无关改动；关键风险规则和所有 diff
规则仍按原样执行。基线中存在而当前扫描未报告的发现仅计为 `notReportedFindings`，不表示问题
已经修复。

审查执行器不绑定任何模型供应商。它通过 stdin 传递一份审查包，并要求适配器只在 stdout
返回一份 `pr-compliance-review/v1` JSON。示例适配器只演示契约，不能用于生产。

执行器是进程边界，不是操作系统沙箱。生产适配器应在单独容器、Worker 或服务身份下运行：

- 不挂载业务仓库，不提供 GitHub token 或写权限。
- 只显式传入必要密钥，例如 `--pass-env REVIEWER_API_KEY`。
- 限制网络出口、日志保留和模型工具权限。
- 使用与代码生成代理不同的模型或运行时。

## 台账、评论与留存

`--ledger` 追加 JSONL 记录，包含策略版本、风险、命中规则、证据摘要、独立审查摘要和
记录摘要。`--comment` 生成可被工作流覆盖更新的 PR 状态评论。

GitHub Actions 临时目录和 artifact 不是长期不可篡改台账。生产环境应将 JSONL 记录同步
到受信任的 append-only 存储或独立审计仓库，并控制其写入身份。

## 常见问题

**为什么 R3 仍然无法合并？**

检查 Required Check、CODEOWNERS、策略声明的 `requiredGates` 和是否有真实的风险负责人
审批。R3 豁免标签仅应由受控团队添加，且不能覆盖硬阻断。

**为什么独立审查结论被拒绝？**

确认 `packetDigest` 与审查包一致，结论引用了当前 diff 中的文件，并使用
`pr-compliance-review/v1` 格式。应通过执行器生成结论，不要手工修改。

**为什么扫描结果没有提高风险？**

检查策略中的来源、工具名、严重度、类别、路径以及 `changedFilesOnly`；报告中的
`triggeredEvidenceRules` 会显示已命中的证据规则。

## 生产推广与加固

建议先以仅报告模式运行一到两周，将系统结论与人工审查结果对比，再根据真实误报和漏报
调整分数、路径与负责人。先启用 R4 阻断；待负责人和豁免流程被验证有效后，再启用 R3
阻断。

- 生产环境应将 GitHub Actions 固定到组织批准的 commit SHA。
- 使用独立 GitHub App 或服务身份写 PR 评论和审计存储，不使用权限宽泛的个人 token。
- 将台账同步到 workflow artifact 之外的 append-only 存储，并定义保留期、访问控制和
  事件响应流程。
- 在没有仓库 checkout、没有 GitHub token、网络出口受限的容器或 Worker 中运行审查适配器。
- 监控误报率、豁免率、各风险等级的阻断时间和合并后的逃逸问题，并按固定节奏复核策略。

该循环提供的是证据和合并控制，不证明代码行为一定正确。契约测试、集成测试、灰度发布、
回滚预案和可观测性仍是必要控制。

## 验证

```bash
npm test
npm run check
```

当前测试覆盖策略继承、硬阻断、重命名 diff、SARIF/Trivy/通用证据、审查包与结论绑定、
篡改拒绝、台账、评论和 CLI 输出。
