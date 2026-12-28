# Phase 4 — 交付收尾（`release-assistant`）

- **职责**：先调用 `kb-update` 增量更新知识库（二次进入且已更新则跳过），再经用户确认后执行 `git add + commit + push` 开发分支并创建 MR 到 `dev`，落盘 `git-submit.json`。
- **产出物**：`git-submit.json`（必填 `storyId`、`commitHash`、`branch`、`mrUrl`、`targetBranch`，可选 `kbUpdated`、`kbNote`）。
- **门控**：`git-submit.json` 存在且核心字段非空。推进到 Phase 5 即标记 `status: "completed"` 并自动清除 `.active-story` 解锁 `src/`。
- **云端部署**：不再占工作流 Phase，MR 合并后按需由 `release-assistant` 独立执行 DevOps MCP 构建。
