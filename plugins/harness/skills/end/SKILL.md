---
name: end
description: >
  结束 / 暂停当前 Harness 工作流的激活状态。删除 .codebuddy/plans/.active-story 指针并将当前
  running Story 置为 paused，解除 src/ 编辑保护。不移动任何 Story 文件（归档请用 /archive）。
---

# /end — 结束 Harness 工作流激活

> **结束 ≠ 归档**：
> - `end` = 清除 `.codebuddy/plans/.active-story` 并将当前 `running` Story 置为 `paused`，恢复 `src/` 自由编辑。
> - `archive`（`/archive`）= 将 Story 文件移到 `archive/round-N/`。

## 命令

```bash
node ${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js end
```

**幂等**：未激活时直接返回 `ok: true` 提示无需关闭。主流程走到 Phase 5（完成）时 `harness.js advance` 会自动清除 `.active-story`，无需手动执行。
