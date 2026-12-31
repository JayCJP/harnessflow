---
name: tapd-bug-cron
description: >
  TAPD 缺陷定时巡检与自动修复 —— 为某个 TAPD 需求创建定时任务，按 cron 周期轮询其关联缺陷。
  两种模式：只查（零副作用，只输出清单）与自动修复（命中后交给 /start fixbugs 走完整
  5 Phase 流水线，含门控、guard 写保护、TAPD 回写）。复用 harness 的 .active-story 单例锁，
  有进行中的工作流时本轮直接跳过。
  用户说「定时查 bug / 定时修 bug / 建个缺陷巡检任务 / 轮询这个需求的缺陷」时使用本 skill。
  单次手动修 bug 请直接用 /start fixbugs，不要走本 skill。
---

# TAPD 缺陷定时巡检

> **本 skill 只负责「定时触发」与任务配置。** 修复、门控、写保护、验收与回写全部交给 `/start fixbugs`，不重复实现、不建 Agent Team。

## 模式判定与对照

| 用户信号 | 模式 | 查 TAPD & 报告 | 调 `/start` & 改代码/TAPD |
|---|---|:---:|:---:|
| 「定时查 / 只查 / 先别动代码 / 观察一下」或未说清（默认先只查并追问确认） | **只查** | ✅ | ❌（零副作用） |
| 「定时修 / 查到就修 / 自动处理缺陷 / 按流程修复」 | **自动修复** | ✅ | ✅（由 harness 执行） |

## 建任务三步

1. **定固定 `storyId`**（仅自动修复）：形如 `STORY-CRON-<TAPD需求id后8位>`，写入 `{{STORY_ID}}` 永远复用，保证 `bug-list.json` 与 `reopened` 历史连续，不另开其他任务修改它。
2. **整段生成提示词**：按模式读取 [query-prompt-template.md](assets/query-prompt-template.md) 或 [fix-prompt-template.md](assets/fix-prompt-template.md)，**只替换 `{{}}` 占位、不改结构**。
3. **建任务铁律**：
   - 首行 `{{STORY_TITLE}}` 照抄需求中文全称、不截断；
   - cron 避开 0/30 分（20 分用 `7,27,47 * * * *`，30 分用 `11,41 * * * *`，60 分用 `13 * * * *`）；开启持久化（建议 30 天）；
   - 同一需求只保留 1 个定时任务；删除旧任务前先展示 id / cron / prompt 前 50 字确认；
   - 建自动修复任务前告知用户会产生改代码与 TAPD 评论/状态副作用，并提醒将 `.codebuddy/` 加入 `.gitignore`；创建后核对返回任务 ID、cron 与首行标题。

## 运行时边界与铁律

1. **锁检查（只读 `.active-story`）**：读 `.codebuddy/plans/.active-story`（或跑 `harness.js status`）。存在活跃 Story 时无论是否同 Story 一律跳过本轮，**不新建 `.lock`、不自动删除陈旧标志**（陈旧残留时提示用户执行 `/end`）。
2. **`reopened` 判定靠 `bug-list.json#writeback` + 实时 `get_comments`**：完整四态分流固化在 [fix-prompt-template.md](assets/fix-prompt-template.md) 第 2 步（不写入 `lastCommentAt` 冗余字段）。
3. **不手写 `bug-list.json`**：定时任务只读对账，写入统一交给 Phase 0 需求分析师。
4. **终态不自动重开**：`harness.js next` 返回 `terminal` 时只输出待办并建议 `/archive` 后再重启，不做自动 `rollback`。

## 按需读取

| 场景 | 读取文件 |
|---|---|
| 生成只查 / 自动修复模式提示词 | `assets/query-prompt-template.md` / `assets/fix-prompt-template.md` |
| 查询口径、状态枚举、评论与回写详规（SSOT） | `references/query-rules.md` |
| 命名规范、cron 错峰与创建后核对清单 | `references/建任务实操.md` |
