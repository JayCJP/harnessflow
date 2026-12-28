---
name: start
description: >
  Start — Harness 工作流执行器（启动/推进 5 Phase 流水线：需求分析 → 任务规划 → 代码开发 →
  代码审查 → 交付收尾（KB更新 + Git提交 + MR））。两条入口：新建工作流（判模式、写 story-input.json、启动）
  与继续编排（已有工作流三步循环推进）。云端部署为交付后的独立按需操作。
  用户说「做个需求 / 开发功能」「修 bug / 处理 TAPD 缺陷」「继续 / 恢复某个 Story」或调用 /start 时使用。
---

# Start — Harness 工作流执行器

## 入口：先选一条

| 条件 | 走哪条 |
|------|--------|
| 还没有 Story（`.codebuddy/plans/<storyId>/e2e-state.json` 不存在） | **入口 A：新建** |
| 工作流已存在，或入口 A 刚启动完 | **入口 B：继续编排** |

> 复用优先：用户已给出 storyId 或存在同主题 Story 时先复用或询问，不要重复新建。

### 入口 A：新建工作流

1. **判模式**（`run` vs `fixbugs`）：
   - 有缺陷载体（TAPD 缺陷链接 / bug 单号 / 报错回归）→ `fixbugs`
   - 有新增能力载体（原型链接 / Figma 链接 / PRD / 新增功能）→ `run`
   - 两类信号混杂 → 问用户拆成两个 Story；拿不准时问一次，兜底选 `run`（fail-loud）。
2. **定 storyId**：用户给了 id 直接用；同主题列给用户选；确实全新才自己定 id（如 `STORY-20261228-01`）。
3. **写输入并启动**（字段表与样例见 `references/启动入口.md`）：
   先写 `.codebuddy/plans/<storyId>/story-input.json`，再执行：
   ```bash
   HARNESS=${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js
   node $HARNESS start <storyId> "<标题>" --input=.codebuddy/plans/<storyId>/story-input.json
   ```
   成功后进入**入口 B**。

### 入口 B：继续编排（三步循环）

所有状态管理与调度收口在统一 CLI **`harness.js`**：

```bash
HARNESS=${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js
```

```
Step 1: 执行 node $HARNESS next <storyId>
        → 输出纯 JSON（status / nextAgent / agentPrompt / advanceCommand / recovery）

Step 2: 按 status 四态互斥分支

  ┌ ready     → 若 readyToAdvance=true: 执行 advanceCommand，回 Step 1
  │             否则: Spawn nextAgent，原样注入 agentPrompt（多 batch 时按 batches[] 逐批 Spawn）
  ├ fix_loop  → 执行 recovery.command（harness.js fix-loop <storyId>），
  │              用返回的 spawnPrompt Spawn frontend-developer 修复
  ├ blocked   → 按 recovery.description 处理:
  │             ├ user_confirmation_required: 把待确认项一次性列给用户，拿到答复后逐条执行
  │             │  node $HARNESS confirm <storyId> --qid <Q-N> --answer "<用户原话>"
  │             │  （采纳建议稿用 --accept；明确说"全部采纳"用 --accept-all）；
  │             │  若答复引出需求变更或新问题，再 Spawn requirement-analyst 同步更新文档/AC/追加新 Q；
  │             │  然后回 Step 1
  │             └ 其他阻塞: 按 recovery.description 处理或转人工
  └ terminal  → 主流程结束（未创建 / 无匹配缺陷 / 已完成 / 已归档），按 recovery 提示收尾

Step 3: 子 Agent 汇报产出物路径 → 回到 Step 1
```

> `advance` 执行完无论成功或门控失败，一律回 Step 1 重新 `next`。

## Spawn 前置注入（唯一允许的 prompt 加工）

`agentPrompt` 正文原样注入，只允许在正文**之前** prepend 三类短块：
1. **已验证环境事实块**（CLI 路径、本地限制、遗留未提交文件、探测预算 ≤ 2 次）
2. **用户裁决块**（用户已确认的额外决议）
3. **重试说明块**（上轮失败原因）

## 铁律

- 🚫 禁止直接写/改 `e2e-state.json`、`.active-story` 或直接手写 `open-questions.json` 的 `confirmation`（`guard.js` 硬拦截）。
- 🚫 非 Phase 2 禁止改 `src/`（`guard.js` 硬拦截）；跨 Phase 禁止直接改其他 Phase 的契约文件。
- 🚫 禁止不经 `harness.js` 跳 Phase 或自行拼装完整 `agentPrompt`。
- 🚫 主 Agent 不亲自分析 Bug / 不调 TAPD MCP / 不亲自写业务代码。

## 按需读取的资源

| 场景 | 读取文件 |
|------|---------|
| 新建工作流 / `story-input.json` 字段与样例 | `references/启动入口.md` |
| 门控失败或异常恢复 | `references/错误恢复.md` |
| 激活/查看/归档/复档命令速查 | `references/工作流生命周期.md` |
| 5 Phase 产出物与门控总表 | `references/phases/README.md` |
| 脚本 API 与 Hook 说明 | `references/api/commands.md` / `references/api/hooks.md` |
