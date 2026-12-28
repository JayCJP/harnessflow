# Phase 1 — 任务规划（`task-planner`）

- **产出物**：`task-dag.md`、`task-dag.json`（`hasFigmaDesign=true` 时另产 `figma-frame-inventory.json`）。
- **门控底线**：
  - `task-dag.json`：`tasks` 非空，每条有唯一 `id`、`title`、非空 `files[]`、非空纯 ID `acceptanceCriteria[]`；`batches[]` 与 `figmaRefs[]` 存在时校验结构完整；跨仓 task 需含 `repoPath`。
  - AC↔Task 交叉引用：无孤立 AC、无悬空引用、无 `"AC-1: 描述"` 格式漂移。
  - `fixbugs` 模式：所有 `category=frontend` 的 `bugId` 必须被至少 1 个 task 承接。
  - `hasFigmaDesign=true`：`figma-frame-inventory.json` 每项含 `id/name/link/type`，且 task 引用的 node 必须存在。
- **推进**：`harness.js advance <storyId> 2` 成功后，Phase 2 自动开放 `src/` 写权限。如需强制开启 Figma 硬门控：`harness.js refresh-input <storyId> --figma`。
