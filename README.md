# Harness Marketplace

> **端到端 AI 开发自动化工作流插件市场。** 一句话驱动 AI 编程助手跑完「需求 → 规划 → 开发 → 审查 → 沉淀 → 提交」完整研发链路。

[![version](https://img.shields.io/badge/version-2.3.5-blue.svg)](./plugins/harness/plugin.json)
[![license](https://img.shields.io/badge/license-MIT-green.svg)](#license)
[![platform](https://img.shields.io/badge/platform-Claude%20Code%20%7C%20CodeBuddy%20Code-purple.svg)](#安装与环境)

兼容 **Claude Code** 与 **CodeBuddy Code**（另附 Codex 清单）· 安装源：`https://github.com/JayCJP/harnessflow.git`

---

## 核心特性

### 端到端 5 Phase 流水线

| Phase | 阶段 | 负责 Agent | 关键产出物 |
|---|---|---|---|
| 0 | 需求分析 | 需求分析师 | `requirement-analysis.md`、`acceptance-criteria.json`、`open-questions.json`（按需含 `prototype-analysis.md` / `bug-list.json` + `*_bug分析报告.md`） |
| 1 | 任务规划 | 任务规划师 | `task-dag.md`、`task-dag.json`（有 Figma 时含 `figma-frame-inventory.json`） |
| 2 | 代码开发 | 前端开发工程师 | 代码变更（`guard.js` 仅 Phase 2 开放 `src/` 写权限；返工产 `fix-report-round{N}.md` + `fix-verification.json`） |
| 3 | 代码审查 | 代码审查师 | `code-review.json`（AC 逐条核对结论并入 `issues[]`；open BLOCKER 自动进 `fix-loop`） |
| 4 | 交付收尾 | 发布助手 | `kb-update` 增量更新 + 提交开发分支 + 创建 MR（默认 `→ dev`，用户确认目标分支）+ `git-submit.json` |

- **主流程 = 0 → 4（推进到 Phase 5 即 `completed`）**：建完 MR 推进到 Phase 5 自动清除 `.active-story` 解锁 `src/`；云端部署不占用状态机 Phase，MR 合并后按需触发发布助手独立构建。
- **轻脚本护栏 + Markdown 驱动**：`harness.js` 收口全部状态跃迁；`guard.js` 保护状态/输入/确认字段与跨 Phase 契约；`contracts.js` + `policy.js` 原生 JS 底线门控（零外部依赖）；`debug-replay.js` 回放 `debug.jsonl`。

### 知识库（KB）、设计稿与接口协作

- **端层知识库**（`.docs/llm-knowledge/<layer>/`，`frontend/` 与 `backend/` 同构，含 `kb.json` / `rules.md` / `glossary.md` / `domains/<id>.md` / `changelog.md`，手工补充放只读 `domains/<id>.custom.md` 或 `custom/<id>/*.md`）：`/kb-init` 建库、`/kb-query` 两步检索 ∥ `graphify` 双源验证、`/kb-update` 增量同步与代码更改总结。
- **Figma 与原型**：提供 Figma 链接自动开启 Phase 1→2 硬门控；墨刀/Axure 等在线原型通过内置 `prototype-capture`（`playwright-cli` 驱动，需 Node.js ≥ 20）抓取。
- **接口代码生成**：内置 `api-generator`，可从 Swagger v2 / OpenAPI v3 JSON 生成 JS + JSDoc 或 TypeScript 请求函数。

---

## 安装与环境

- **零运行时依赖**：纯 Node.js 内建模块，无需 `npm install`；按需配置外部 MCP（TAPD / Figma / GitLab / DevOps）。
- 完整前置检查、安装验证与故障排查请见 **[INSTALL.md](./INSTALL.md)**，核心三步如下：

```bash
/plugin marketplace add https://github.com/JayCJP/harnessflow.git
/plugin install harness@harness-marketplace
/reload-plugins   # 安装后执行 /plugin list 确认含 harness
```

---

## 快速上手

### 1. 新功能开发（`run`）与缺陷修复（`fixbugs`）

只需用自然语言触发 `/start`，主控 Agent 会自动判别 `run` / `fixbugs`、搬运输入到 `.codebuddy/plans/<storyId>/story-info.json` 并调度脚本推进全流程，无需人工手动拼接内部 CLI：

```text
/start STORY-001 "1v1客服等级分配模式"（附原型/Figma链接、TAPD需求/缺陷链接或文字说明）
```

> 参考：静默/手工预置 `story-info.json`（只含 `mode` 与 `sources`）、`--bypass` 紧急热修复与 `refresh-input` 补充输入细节见 [`plugins/harness/skills/start/references/启动入口.md`](./plugins/harness/skills/start/references/启动入口.md)。同 `storyId` 归档后发起新一轮时会自动继承上一轮 `sources`。

- **`run` 模式**：支持原型链接（触发 `prototype-analysis.md` 门控）、Figma 链接（触发组件映射与设计还原门控）与纯文字需求；遇阻塞项暂停等待确认，非阻塞项（`blocking: false`）按建议稿推进。
- **`fixbugs` 模式**：Phase 0 自动拉取关联缺陷与全量评论并分诊（`frontend` / `backend` / `collab`）；`backend`/`collab` 当场回写转交评论，前端缺陷验收通过后由代码审查师写「已修复」评论并置状态为 `in_progress`（接受/处理）。

### 2. 常用命令与技能

| 命令 / 技能 | 说明 |
|---|---|
| `/start` | 启动或继续已有 Story（复用已有 `storyId`，支持 `--bypass` 跳过 Phase 0-1 热修复） |
| `/end` | 暂停当前工作流（清除 `.active-story` 解锁 `src/`），可用 `resume` 恢复 |
| `/archive` | 归档已完结 Story 至 `archive/round-N/`（root 保留 `story-info.json` 与 `debug.jsonl`） |
| `/evolve` | 基于 `e2e-state.json`、`debug-replay.js` 与 `code-review.json` 复盘流程瓶颈（只读） |
| `/kb-init` / `/kb-query` / `/kb-update` | 端层知识库初始化、双源检索与增量同步 |
| `/api-generator` | 解析 Swagger / OpenAPI JSON 生成接口请求函数与类型定义 |
| `tapd-bug-cron` | 说「给这个需求建个定时查/修 bug 任务」；只查零副作用，自动修复复用同一 `storyId` 交 `/start` 执行 |

---

## 关键实践铁律

- **状态文件不手改**：`e2e-state.json`、`.active-story`、建流后的 `story-info.json` 与 `open-questions.json#confirmation` 一律由 `harness.js` 维护（`guard.js` 拦截直写）；`bug-list.json#writeback` 只由 `tapd-writeback.js --record` 写入。
- **Phase ≠ 2 禁写 `src/`**：文件工具与 Shell（Bash / PowerShell）通道统一受 `guard.js` 守卫；范围外改动通过 Phase 2→3 审计写入 `scope-amendments.json`，Phase 3 审查确认必需后用 `amend-scope` 补齐。
- **多项目协作**：涉及多仓时 Phase 0 写入 story 级 `repos.json`（`primary` + `repos` 映射），`git-submit.json` 支持多仓 `commitHash` / `mrUrl` 映射校验。
- **插件配置与版本维护**：安装后在 `/plugin` 界面可配 `workspaceRoot`（默认 `D:/workfile`）。卸载与详尽排障见 [INSTALL.md](./INSTALL.md)；维护者发版统一在 `plugins/harness/` 下执行 `npm run version:bump -- <版本>`。

---

## 仓库结构

```text
harness-marketplace/
├── .codebuddy-plugin/marketplace.json   # CodeBuddy Code 市场清单
├── .claude-plugin/marketplace.json      # Claude Code 市场清单
├── CODEBUDDY.md                         # 开发者/维护者架构与约束指南
├── INSTALL.md                           # AI 代理安装、验证与完整排障指南
├── scripts/bump-version.js              # 多清单版本号统一更新与校验脚本
└── plugins/harness/
    ├── plugin.json                      # 插件主清单（含 .claude-plugin / .codebuddy-plugin / .codex-plugin 清单）
    ├── agents/                          # 5 个工程角色代理
    ├── skills/                          # start/end/archive/evolve、kb-*、api-generator、figma-to-component-map、prototype-capture、tapd-*
    ├── hooks/hooks.json                 # Hook 注册配置（SessionStart / PreToolUse）
    ├── output-styles/                   # 输出风格定义（harness.md）
    └── scripts/
        ├── commands/harness.js          # 工作流唯一 CLI 入口
        ├── hooks/                       # guard.js（写保护守卫）/ session-start.js（断点恢复）
        ├── services/                    # policy / prompt-builder / tapd-writeback / archive
        ├── lib/                         # paths / phases / artifacts / repos / story-state / contracts / scope / debug-log / kb-profile / hook-runner / stdin
        ├── audit/debug-replay.js        # debug.jsonl 调试日志回放
        └── __tests__/                   # 零依赖串行回归测试（npm test）
```

## License

MIT © Harness Marketplace 贡献者（各清单已声明 `"license": "MIT"`）。
