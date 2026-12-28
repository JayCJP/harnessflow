# Phase 2 — 代码开发（`frontend-developer`）

- **写保护**：`.active-story` 激活期间仅在 Phase 2 允许编辑 `src/`（由 `guard.js` 覆盖文件工具与 Bash 通道）；推进到 Phase 3 后 `src/` 自动重新锁定。
- **范围审计**：Phase 2 改动不设事前文件白名单拦截，推进 2→3 时以 `git status` 比对 `task-dag.json` 的 `files[]`，范围外改动写入 `scope-amendments.json` 交 Phase 3 审查核对（`--bypass` 模式跳过）。
- **门控底线**：
  - 增量 ESLint（只检查本次变更文件）；可选自动修复：`harness.js advance <storyId> 3 --lint-fix`。
  - 可选本地编译：`HARNESS_RUN_BUILD=1 node $HARNESS advance <storyId> 3`。
- **修复模式**：来自 Phase 3 `fix-loop` 的返工需产出 `fix-report-round{N}.md` 与 `fix-verification.json`（顶层键为 `fixes`）。
