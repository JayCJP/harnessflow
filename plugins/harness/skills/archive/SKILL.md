---
name: archive
description: 归档 Story 全部文件 / 复档恢复 / 查看归档历史，归档后 root 保留 story-info.json 身份卡与 debug.jsonl
---

# /archive — Story 归档与复档

将 Story 根目录除 `story-info.json`（身份卡）和 `debug.jsonl`（调试日志）外的全部文件移入 `archive/round-{N}/`（同时复制一份 `debug.jsonl` 快照进该轮次目录以支持 `debug-replay.js --round N`）。归档完成后若为当前激活 Story，自动清除 `.active-story`。

## 命令一览

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" archive <storyId> [--dry-run] [--round <N>] [--force]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" restore <storyId> [--round <N>] [--force] [--keep-archive]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" list <storyId>
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" archive-status <storyId>
```

## 说明

- **终态保护**：主流程未到 Phase 5（`status !== 'completed'`）时默认拒绝归档，需 `--force`。
- **身份卡保留**：`story-info.json` 留在 root 不移动（含静态身份、输入源 `sources` 与 `archiveHistory` 轮次台账，不重复记录 `e2e-state.json` 运行态或 `repos.json`）；归档后 `tapd-bug-cron` 可直接用同一 `storyId` 重新发起 `/start fixbugs` 并自动继承 `sources`。
- **复档行为**：默认将归档文件移回 root（加 `--keep-archive` 改为复制），root 已有同名文件时需 `--force`；root 已有 `debug.jsonl` 时保留最新根日志而不覆盖。复档只把 `e2e-state.json` 恢复为 `running`，**不会自动写 `.active-story`**；如需激活锁继续推进，执行 `harness.js resume <storyId>`（或走 `/start`）。
