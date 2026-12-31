# Phase 3 — 代码审查（`code-reviewer`）

- **产出物**：`code-review.json`（含 AC 逐条核对结论）。
- **门控底线**：
  - `issues[]` 每项含非空 `id`、`file`、`title`/`description`、合法 `severity` 与 `status`。
  - 存在 `severity === "BLOCKER" && status === "open"` 时门控阻断，`harness.js next` 输出 `status: "fix_loop"`，执行 `harness.js fix-loop <storyId>` 回退 Phase 2 修复（默认最多 2 轮，超出转人工）。
  - 存在 `fix-request.json` 时同步检查 `fix-verification.json`（`fixes[]`）。
- **Phase 3 授权写操作**：
  - 范围外文件确属必需 → 调用 `harness.js amend-scope <storyId> <file1> [file2...]` 补齐 `task-dag.json` 的 `files[]`。
  - `fixbugs` 验收通过回写 TAPD → 仅处理 `category=frontend` 条目：先 `tapd-writeback.js <storyId> --check-status-map '<JSON>'` 校验 `in_progress` 映射，再用 `--compose fixed|manual` 生成正文通过 TAPD MCP 写评论/置 `in_progress`，最后 `--record <bugId> --kind fixed|manual [--status-changed]` 登记凭证。
- **归档保护**：已归档 Story 禁止 `fix-loop`，需先 `harness.js restore <storyId>`。
