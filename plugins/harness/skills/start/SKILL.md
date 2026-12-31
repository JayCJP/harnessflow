---
name: start
description: >
  Start — Harness 5 Phase 工作流编排器（需求分析 → 任务规划 → 代码开发 → 代码审查 → 交付收尾）。
  支持两条入口：新建工作流（判 run/fixbugs 模式、写 story-info.json、启动）与继续/恢复已有 Story（三步循环推进，含 paused 恢复）。
  触发：做个需求、开发功能、修 bug、处理 TAPD 缺陷、继续/恢复某个 Story，或调用 /start。
---

# Start — Harness 工作流编排器

> 所有脚本调用统一走插件入口 `node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" <子命令>`（命令中 `harness.js` 输出的 `advanceCommand` / `recovery.command` 已带绝对路径，直接执行即可）。

## 选定入口

先确认 Story 状态（不确定当前活跃 Story 时先跑 `harness.js status`）：

| 条件 | 入口 |
|---|---|
| `.codebuddy/plans/<storyId>/e2e-state.json` 不存在 | **入口 A：新建工作流** |
| 工作流已存在（`running` / `paused`），或入口 A 刚建流完成 | **入口 B：继续编排** |

复用优先：用户已给 `storyId` 直接沿用；存在同主题 Story 先列出供确认，确认全新才新建。

---

## 入口 A：新建工作流

1. **判模式（`run` vs `fixbugs`）**：
   - 有缺陷载体（TAPD 缺陷链接 / bug 单号 / 线上报错回归）→ `fixbugs`
   - 有新增能力载体（原型 / Figma / PRD / 新增功能）→ `run`
   - 信号混杂时建议拆成两个 Story；拿不准时问一次，兜底选 `run`（避免静默关闭 Figma/功能点门控）。
   - 紧急热修复无需分析/规划时，可走 `--bypass` 直入 Phase 2（详见 `references/启动入口.md`）。
2. **定 `storyId` 并写 `.codebuddy/plans/<storyId>/story-info.json`**（字段与样例见 `references/启动入口.md`）：只搬运原始参数，分析留给 Phase 0。
3. **建流并激活锁**：
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" start <storyId> "<标题>"
   ```
   - 若返回 `rejected: "already_active"`，先告知用户当前活跃 Story，由用户决定继续旧 Story 或先 `/end` 解锁。
   - **完成标准**：返回 `ok: true` 且拿到 `nextCommand` → 立即进入**入口 B**。

---

## 入口 B：继续编排（三步循环）

```
Step 1: 执行 node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" next <storyId>
        → 读取输出 JSON（status / phase / readyToAdvance / nextAgent / agentPrompt / batches / advanceCommand / recovery）

Step 2: 按 status 四态互斥分支执行

  ┌ ready     → 若 readyToAdvance=true: 直接执行 advanceCommand，回 Step 1
  │             否则: Spawn 时必须指定 `subagent_type` = `nextAgent`（确保加载对应 `agents/*.md` 角色规范）；
  │                  若含非空 batches[]，忽略为 null 的顶层 agentPrompt，逐 batch 串行 Spawn 对应 agentPrompt；
  │                  否则 Spawn nextAgent，原样透传顶层 agentPrompt
  ├ fix_loop  → 执行 recovery.command（harness.js fix-loop <storyId>），
  │              用其返回的 spawnPrompt 原样 Spawn `subagent_type: "frontend-developer"` 修复
  ├ blocked   → 按 recovery.type 处理:
  │             ├ paused: 执行 recovery.command（harness.js resume <storyId>）恢复运行与 guard 写保护，回 Step 1
  │             ├ user_confirmation_required: 一次性列出待确认项给用户，拿到答复后逐条执行
  │             │  node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" confirm <storyId> --qid <Q-N> --answer "<用户原话>"
  │             │  （采纳建议稿用 --accept；用户明确说"全部采纳"用 --accept-all；
  │             │   若用户同时明确答复了 `blocking: false` 条目也一并 `confirm` 落账，未答复的非阻塞项保留建议稿推进，不伪造 `confirmation`）；
  │             │  ⚠️ **先修订再推进（严禁提前 `advance 1`）**：若答复引出需求变更/新问题，必须留在 Phase 0 先 Spawn `subagent_type: "requirement-analyst"` 同步文档/AC 并追加新 Q（可触发多轮询问），然后回 Step 1 由 `next` 统一复检（有新阻塞 Q 时再次进入本分支，全部闭环后再由 `readyToAdvance=true` 推进 Phase 1）
  │             └ 其他阻塞: 按 recovery.description 处理或升级人工
  └ terminal  → 主流程结束（未创建 / 0 条命中缺陷 / 已完成 / 已归档），按 recovery.command 收尾

Step 3: 子 Agent 汇报完成后按 Phase 分流推进
  - Phase 2（常规开发完成全部 batch，或 fix-loop 修复完成）:
      直接执行 advanceCommand（harness.js advance <storyId> 3），无论通过或失败再回 Step 1
      （注意：Phase 2 无契约文件，next 不会自动返回 readyToAdvance=true，必须显式 advance 3）
  - Phase 4（发布助手首次进入汇报待提交清单 / 分支 / MR 信息）:
      向用户展示并拿到确认后，带「用户裁决块」二次 Spawn release-assistant 完成 commit + push + MR 与 git-submit.json，再回 Step 1
  - 其他 Phase（0 / 1 / 3 / 4 二次完成后）:
      直接回 Step 1 重新 next（由 next 统一预检并输出确认清单 / fix_loop / readyToAdvance）
```

**循环完成标准**：`next` 返回 `status: "terminal"`（Phase 5 已自动清除 `.active-story` 解锁 `src/`），向用户汇报交付结果与归档建议。

---

## Spawn 前置注入（唯一允许的 prompt 加工）

1. **必须传 `subagent_type`**：调用 `Agent` 时按 `nextAgent` 传入对应英文注册名（`requirement-analyst` / `task-planner` / `frontend-developer` / `code-reviewer` / `release-assistant`），确保自动加载 `agents/*.md` 规范与契约样例。
2. **`agentPrompt` 正文原样透传**：严禁删改、缩写、总结或重写 `agentPrompt` 正文；仅允许在正文**之前**前置三类短块：
   - **已验证环境事实块**（CLI 路径、本地限制、已有未提交文件，探测 ≤ 2 次）
   - **用户裁决块**（用户已确认的额外决议，例如 Phase 4 同意提交/建 MR）
   - **重试说明块**（上轮失败原因与门控报错）

## 编排边界

- 状态变更、Phase 推进、用户确认落账与范围补齐统一走 `harness.js`（`guard.js` 会拦截直写 `e2e-state.json` / `.active-story` / 建流后的 `story-info.json` / `open-questions.json#confirmation` / 非 Phase 2 写 `src/` / 跨 Phase 契约文件）。
- 主 Agent 只做调度、用户沟通与门控执行；需求/Bug 分析、TAPD MCP 调用、任务规划、写业务代码、代码审查与交付提交全部交给对应子 Agent。

## 按需读取的参考文档

| 触发场景 | 读取文件 |
|---|---|
| 写 `story-info.json` / 用 `--bypass` 热修复 / 补填 `refresh-input` | `references/启动入口.md` |
| 门控报错、`guard.js` 拦截、需要 `rollback` / `amend-scope` / `debug-replay` | `references/错误恢复.md` |
| 需要查看 `status` / `resume` / `end` / `archive` / `restore` 完整用法 | `references/工作流生命周期.md` |
| 需要核对某 Phase 的产出物与出门门控细则 | `references/phases/README.md`（及 `phases/phase-0.md` ~ `phase-4.md`） |
| 编排中需亲自检索代码定位影响面 | `references/代码检索规范.md` |
| 排查脚本子命令或 Hook 双通道输出协议 | `references/api/commands.md` / `references/api/hooks.md` |
