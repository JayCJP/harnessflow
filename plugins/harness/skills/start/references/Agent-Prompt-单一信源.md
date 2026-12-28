# Agent Prompt 单一信源

`agentPrompt` 由 `scripts/services/prompt-builder.js` 统一生成，**唯一运行时出口是 `harness.js next <storyId>`**。

- `harness.js advance` 只负责裁定门控与推进状态，**不输出** `agentPrompt`。推进完成后一律回到 Step 1 重新执行 `harness.js next <storyId>` 获取新阶段 Prompt。
- 静态规则与 JSON 输出样例写在各自的 `agents/*.md` 中，`prompt-builder.js` 只注入脚本独有的动态事实（契约路径、前序告警、多仓 `graphify` 状态、`batches`、`fix-loop` 上下文、`scope-amendments`、`kb-profile` 摘要）。
