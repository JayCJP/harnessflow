# Phase 4 — 交付收尾（`release-assistant`）

- **职责**：先调用 `kb-update` 增量更新知识库（一并对照 `requirement-analysis.md` 中的「知识库过期」小节修正过时条目；二次进入且已更新则跳过），再结合自动注入的「Git 分支基线预检」（当前分支 / 建流基线 / 生产分支保护 / 与 `origin/dev` 分叉 / worktree 占用）经用户确认后执行 `git add + commit + push` 开发分支并创建 MR 到目标分支，落盘 `git-submit.json`。
- **产出物**：`git-submit.json`（必填 `storyId`、`commitHash`、`branch`、`mrUrl`、`targetBranch`，可选 `kbUpdated`、`kbNote`）。
- **门控**：`git-submit.json` 存在且核心字段非空。推进到 Phase 5 即标记 `status: "completed"` 并自动清除 `.active-story` 解锁 `src/`。
- **云端部署**：不再占工作流 Phase，MR 合并后按需由 `release-assistant` 独立执行 DevOps MCP 构建。
