# CODEBUDDY.md

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

## 项目是什么

Harness Marketplace —— 一个 **AI 编程助手的插件市场仓库**（同时兼容 Claude Code / CodeBuddy Code）。
仓库本身不产出业务代码，产出的是 **Harness 插件**：一条覆盖「需求分析 → 任务规划 → 代码开发 → 代码审查 → 知识库更新 → Git 提交 + MR」的端到端自动化流水线（云端部署为可选阶段）。

- 主文档：[README.md](./README.md)（面向用户） / [INSTALL.md](./INSTALL.md)（面向 AI 代理的安装验证）
- 插件本体：`plugins/harness/`
- 市场清单（两份内容须保持一致）：`.claude-plugin/marketplace.json`、`.codebuddy-plugin/marketplace.json`

## 核心设计原则（改代码前必读）

**轻脚本底线护栏 + Markdown 规则驱动。**

- `scripts/commands/harness.js` 是**工作流唯一 CLI 入口**（统一提供 `start` / `resume` / `refresh-input` / `status` / `end` / `next` / `advance` / `rollback` / `fix-loop` / `confirm` / `amend-scope` / `archive` / `restore` / `list` / `archive-status`）
- `scripts/hooks/guard.js` 是**统一写保护守卫**：保护 `e2e-state.json` / `.active-story`（及建流后的 `story-info.json`）、禁止手写 `open-questions.json` 的 `confirmation`、非 Phase 2 禁写 `src/`（覆盖文件工具与 Bash 通道）、按 Phase 锁定核心契约文件
- `scripts/lib/contracts.js` + `scripts/services/policy.js` 用**原生 JS 底线校验**约束产出物（允许额外字段，只校验下游强依赖字段与交叉引用）
- `scripts/lib/paths.js` **只允许依赖 node 内建 fs/path**，不得 require 仓库内其他模块（断掉 story-state / debug-log 的循环依赖）
- **事后审计优于事前硬拦**：Phase 2→3 用 git 实际变更比对 `task-dag.json` 的 `files[]`，范围外改动落 `scope-amendments.json` 交 Phase 3 核对，确认必需后用 `harness.js amend-scope` 补齐声明。

## 插件结构

```
plugins/harness/
├── plugin.json            # 插件元信息（agents/skills/hooks/outputStyles 入口）
├── agents/                # 5 个角色 Agent（中文文件名 + 英文 frontmatter name，内含精简 JSON 样例）
├── skills/                # start/end/archive/evolve、kb-init/kb-query/kb-update、api-generator、figma-*、prototype-capture、tapd-*
├── hooks/hooks.json       # SessionStart (session-start.js) + PreToolUse (guard.js)
├── scripts/
│   ├── commands/          # harness.js（统一 CLI 入口）
│   ├── services/          # policy.js、prompt-builder.js、tapd-writeback.js、archive.js
│   ├── lib/               # paths / phases / artifacts / repos / story-state / contracts / scope / debug-log / kb-profile / hook-runner / stdin
│   ├── hooks/             # guard.js、session-start.js
│   ├── audit/             # debug-replay.js（回放 debug.jsonl）
│   └── __tests__/         # 串行回归测试（run-all.js）
└── output-styles/
```

## 关键约束

- **运行时零依赖。** 插件安装后由 node 直跑，**绝不能**要求 `npm install`。`package.json` 里 `dependencies` 必须保持 `{}`。
- **Agent 注册名是英文。** `PHASE_AGENTS` 的 `agent` 字段对应 agent 文件 frontmatter 的 `name`（如 `requirement-analyst`）。
- **`PHASE_SLUGS` 固定为 5 核心 Phase + 1 终态（0~5）**：`0 需求分析 → 1 任务规划 → 2 代码开发 → 3 代码审查 → 4 交付收尾（KB更新 + Git提交 + MR）→ 5 工作流完成`。云端部署为交付后的独立按需操作。
- **测试沙箱必须在 require 之前设环境变量。** `paths.js` 的 `PROJECT_ROOT` / `PLANS_DIR` 是**模块加载期求值**（读 `CODEBUDDY_PROJECT_DIR`，回退 `CLAUDE_PROJECT_DIR`，再回退 cwd）。
- **测试串行执行。** `run-all.js` 逐个 spawn。
- **路径注入用正斜杠。** 注入 prompt / 输出给人看的路径走 `toPosix`。

## 常用命令

全部在 `plugins/harness/` 下执行：

```bash
npm test                    # 或 node scripts/__tests__/run-all.js
node scripts/__tests__/fixbugs-workflow.test.js          # 单跑某个用例
npm run lint                # eslint（neostandard）
node scripts/audit/debug-replay.js <storyId> --card      # 回放调试日志与状态卡
```

调试：宿主启动时加 `--debug`；`scripts/audit/debug-replay.js` 可回放调试日志（`debug.jsonl`）。

## 版本更新（统一入口，禁止手改多处）

插件版本散落在 **8 处**（4 份 plugin.json + 2 份市场清单 + README badge + 本地 `.plugins-cache.json`），
**只能通过 `scripts/bump-version.js` 更新**，不要逐文件手改 —— 2026-11-20 曾因只改顶层 plugin.json
和市场清单、漏了 `.codebuddy-plugin/plugin.json`（安装器实际读这份）导致 `/plugin list` 一直显示旧版本。

```bash
# 在 plugins/harness/ 下执行（npm script 已封装路径）
npm run version:bump -- 2.3.3   # 升版本，8 处一次性全员对齐
npm run version:check           # 只校验一致性，不一致退出码 1（可进 CI / pre-commit）
npm run version:sync            # 不升版本，以主清单为准修复遗漏点（如 README / 缓存落后）
```

脚本特性：结构感知定位（不误改市场清单自身的 `1.0.1`）、替换前后 JSON 校验、
刷新 `.plugins-cache.json` 的 `manifestMtime`（破除安装器"manifest 未变化不再解析"的缓存）、
只改「当前版本声明」不碰注释或文档中提及历史版本号的文字。
新增版本声明位置时，只改脚本顶部的 `DECLARATIONS` 数组一处。

`.plugins-cache.json` 是**未入库的机器本地缓存**：干净 clone / CI 上本来就不存在，
因此它缺失只输出 warning 并跳过（不计入「N 处声明」），文件存在但解析不出才是致命错误。

## 状态文件纪律（铁律）

- 🚫 **不手改** `.codebuddy/plans/<storyId>/e2e-state.json` / `.active-story`（以及建流后的 `story-info.json`）—— 全部由 `harness.js` 维护，`guard.js` 会拦截
- 🚫 **Phase ≠ 2 时不编辑 `src/`** —— `guard.js` 直接拒绝（文件工具 + Bash 通道）
- 🚫 **不直接向 `open-questions.json` 手写 `confirmation`** —— 必须由 `harness.js confirm` 在用户答复后写入
- `.codebuddy/` 被 gitignore，是运行时状态目录，不入库

## Phase 顺序（5 Phase 核心模型）

主流程：`0 需求分析 → 1 任务规划 → 2 代码开发 → 3 代码审查 → 4 交付收尾（KB更新 + Git提交 + 建MR）→ 5 已完成`。
云端部署为交付后的独立按需操作，不占状态机 Phase。
终态判定唯一信源：`story-state.js` 的 `isWorkflowTerminal`（`status === 'completed' || phase >= 5`）。

## 分支与交付

- 主干 `master`；当前工作分支以 `git branch --show-current` 为准
- 另有 `for-claude-code` / `for-codex` 适配分支
- 远程有两个 origin（`origin` / `origin2`）
- 插件版本号**不要手改**：统一走 `npm run version:bump -- <版本>`（见「版本更新」小节），它负责同步全部 8 处声明
- 提交时不要跳过 pre-commit 钩子
