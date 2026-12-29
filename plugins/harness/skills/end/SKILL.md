---
name: end
description: >
  结束 / 暂停当前 Harness 工作流的激活状态，清除 .codebuddy/plans/.active-story 指针并将当前
  running Story 置为 paused，解除 src/ 写保护（不移动 Story 文件，归档请用 /archive）。
  触发：暂停/结束/退出当前工作流、解除 src/ 编辑锁定、切换其他 Story 前解锁、清理陈旧 .active-story 指针，或调用 /end。
---

# /end — 暂停工作流并解除写保护

## 与其他生命周期命令的区别

| 操作 | 触发 | 效果 |
|---|---|---|
| **`/end`**（本 skill） | 暂停当前 Story / 临时改其他代码 / 清理陈旧锁 | 删除 `.codebuddy/plans/.active-story`，将 `running` Story 置为 `paused`，立即解锁 `src/`；**保留全部 Story 文件** |
| **`resume`** | 恢复已暂停的 Story | 执行 `harness.js resume <storyId>`（或直接 `/start`），切回 `running` 并重新开启 `guard.js` 写保护 |
| **`/archive`** | 归档已完结 Story | 将产物移入 `archive/round-N/`，根目录保留 `story-info.json` 与 `debug.jsonl` |

## 执行步骤

1. **执行关闭命令**（幂等，未激活或指针陈旧时均可安全执行）：
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" end
   ```
2. **向用户汇报结果**：
   - 若 `ended: true`：汇报已暂停的 `storyId`、所处 Phase，并附上返回的 `resumeCommand`（提示后续可用 `/start` 或 `harness.js resume <storyId>` 恢复）。
   - 若 `ended: false`：告知当前未处于 Harness 激活态，`src/` 原本即自由可编辑。

**完成标准**：命令返回 `ok: true` 且 `.codebuddy/plans/.active-story` 已不存在。

> 主流程推进到 Phase 5（工作流完成）时，`harness.js advance` 会自动清除 `.active-story`，无需手动调用 `/end`。
