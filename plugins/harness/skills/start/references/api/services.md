# services/ — 4 个精简核心服务

| 文件 | 职责 |
|---|---|
| `policy.js` | 5 Phase 原生 JS 底线门控、增量 ESLint、可选本地编译（`HARNESS_RUN_BUILD=1`）、Phase 2→3 事后范围审计（`scope-amendments.json`，`bypass` 跳过） |
| `prompt-builder.js` | 动态上下文拼装（契约文件路径、前序 `lastWarnings`、多仓 `graphify` 实测状态、多 batch 串行切片、`fix-loop` 窄上下文、Figma 指令、`kb-profile` 规范摘要、用户裁决按角色注入） |
| `tapd-writeback.js` | `fixbugs` 模式 TAPD 评论模板生成、`in_progress` 状态映射校验、回写凭证登记与去重 |
| `archive.js` | Story 归档 / 复档 / 历史轮次查询（根目录保留 `story-info.json` 与 `debug.jsonl`，`e2e-state.json` 与产出物归入 `archive/round-N/` 并保留 `debug.jsonl` 快照） |
