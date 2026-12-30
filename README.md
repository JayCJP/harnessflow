# Harness Marketplace

> **端到端 AI 开发自动化工作流插件市场。** 一条命令，让 AI 编程助手跑完「需求 → 规划 → 开发 → 审查 → 沉淀 → 提交 → 部署」的完整研发链路。

[![version](https://img.shields.io/badge/version-2.3.5-blue.svg)](./plugins/harness/plugin.json)
[![license](https://img.shields.io/badge/license-MIT-green.svg)](#license)
[![platform](https://img.shields.io/badge/platform-Claude%20Code%20%7C%20CodeBuddy%20Code-purple.svg)](#安装)

兼容 **Claude Code** 与 **CodeBuddy Code**（安装步骤完全一致）。

**安装源：** `https://github.com/JayCJP/harnessflow.git`

---

## 30 秒了解

| 问题 | 答案 |
|------|------|
| **这是什么？** | 一个插件市场，核心插件 `harness` 为 AI 编程助手接入一条 5 Phase 自动化开发流水线，并配套知识库、API 生成、Figma 协作等能力。 |
| **解决什么？** | 把「分析需求 → 拆任务 → 写代码 → 审查 → 沉淀经验 → 提交建 MR → 可选部署」变成可门控、可回溯、契约驱动的自动流程，AI 只机械执行、不操作状态。 |
| **怎么用？** | 3 步安装（见[安装](#安装)），然后 `/start <storyId> "<标题>"` 启动（见[快速上手](#快速上手)）。 |

---

## 目录

- [核心特性](#核心特性)
- [环境要求](#环境要求)
- [安装](#安装)
- [快速上手](#快速上手)
- [常用命令](#常用命令)
- [关键实践](#关键实践)
- [插件配置](#插件配置)
- [故障排除](#故障排除)
- [仓库结构](#仓库结构)
- [License](#license)

---

## 核心特性

### 端到端 5 Phase 工作流

一条命令驱动完整研发链路，每个 Phase 有明确的 Agent 分工、产出物与原生底线门控：

| Phase | 阶段 | 负责 Agent | 关键产出物 |
|-------|------|-----------|-----------|
| 0 | 需求分析 | 需求分析师 | requirement-analysis.md、acceptance-criteria.json、open-questions.json |
| 1 | 任务规划 | 任务规划师 | task-dag.md / task-dag.json（可并行任务 DAG） |
| 2 | 代码开发 | 前端开发工程师 | 代码变更（`guard.js` 仅 Phase 2 开放 `src/` 写权限） |
| 3 | 代码审查 | 代码审查师 | code-review.json（AC 逐条核对结论并入 issues[]） |
| 4 | 交付收尾 | 发布助手 | 增量知识库更新（kb-update）+ 提交开发分支 + 创建 MR（→ dev）+ git-submit.json |

> **主流程 = 0 → 4（推进到 5 即 `status: completed`）**：
> MR 建完推进到 Phase 5 自动清除 `.active-story` 并解锁 `src/`。
> **云端部署**不再占用状态机 Phase，在 MR 合并进 `dev` 后按需独立触发发布助手执行 DevOps MCP 构建。

> **核心设计：轻脚本底线护栏 + Markdown 规则驱动。**
> 统一 CLI `scripts/commands/harness.js` 收口 `start / next / advance / rollback / fix-loop / confirm / amend-scope / archive / end`；`guard.js` 守住状态文件、非 Phase 2 禁写 `src/` 与跨 Phase 契约保护；`contracts.js` + `policy.js` 用原生 JS 校验下游强依赖字段（放开 `additionalProperties`）；`debug-log.js` 保留 `debug.jsonl` 全量载荷留痕。

### 底线门控与写保护（`guard.js`）

- 每个 Phase 推进前，`policy.js` 校验上一 Phase 产出物存在性与核心字段完整性（无需 `ajv` / 严格 JSON Schema）
- 验收标准（AC）与任务（Task）交叉引用校验，杜绝「AC 全绿但功能缺失」
- Phase 2→3 自动跑增量 ESLint（可选 `HARNESS_RUN_BUILD=1` 本地编译）与事后 git 范围审计（`scope-amendments.json`）
- `guard.js` 结合 `.active-story` 与 `e2e-state.json` 保护状态文件、`open-questions.json` 的 `confirmation`、非 Phase 2 禁写 `src/`（覆盖文件工具与 Bash 通道）及跨 Phase 契约文件

### 知识库（KB）管理

| Skill | 职责 | 何时用 |
|-------|------|--------|
| `kb-init` | 纯 AI 建库 / 全量重建 / 单域刷新 / 规则刷新（零脚本） | 新项目初始化或重建 `.docs/llm-knowledge/` |
| `kb-query` | 两步极速检索（`kb.json` → `domains/<id>.md` + `glossary.md` + `rules.md`）并配合 `graphify` 双源验证 | 需求对齐、任务拆解、改代码、审查前 |
| `kb-update` | 轻量 `kb-update.cjs` 采集 `git diff` + AI 增量同步域文档/规则并写入结构化「代码更改总结」（`changelog.md`） | Phase 4 交付前或代码变更后 |

统一扁平布局 `.docs/llm-knowledge/`（`kb.json` + `rules.md` + `glossary.md` + `domains/<id>.md` + `domains/<id>.custom.md` + `changelog.md`），同时向下兼容旧版 `[frontend/]meta.yaml`。

### Figma 设计稿协作

提供 Figma 链接即自动开启设计稿硬门控，强制 100% 还原；`figma-to-component-map` 产出 frame 清单与组件映射，零猜测对齐。

---

## 环境要求

- 已安装 **Claude Code** 或 **CodeBuddy Code**（任一即可）
- 可访问 `https://github.com/JayCJP/harnessflow.git`
- **零运行时依赖**：纯 Node.js 内建模块运行，无需 `npm install`

**按需配置外部 MCP 服务**（市场本身不携带）：

| MCP 服务 | 使用场景 | 必需程度 |
|---------|---------|---------|
| TAPD MCP | Bug 分析、缺陷修复、需求详情拉取 | fixbugs 模式必需 |
| Figma MCP | 设计稿读取、frame 清单、组件映射 | 有 Figma 设计稿时必需 |
| GitLab MCP | 创建 Merge Request | 需走 MR 流程时必需 |
| DevOps MCP | 云端构建、部署 | 需云端部署时必需 |

> 服务名需与工具配置中的 MCP 名称一致；未配置时相关环节会失败并如实告知，不会静默跳过。
> 原型抓取（墨刀/Axure）由内置 `prototype-capture` 通过 `playwright-cli` 完成，不占 MCP 槽位（`npm install -g @playwright/cli@latest`，需 ≥ 0.1.17）。

---

## 安装

三步：**添加市场 → 安装插件 → 重载**。

```bash
# 1. 添加市场（有 SSH 密钥时可改用 git@github.com:JayCJP/harnessflow.git）
/plugin marketplace add https://github.com/JayCJP/harnessflow.git

# 2. 安装插件（作用域：用户 / 项目 / 本地）
/plugin install harness@harness-marketplace

# 3. 重载生效
/plugin list    # 列表含 harness 即成功
```

添加成功后市场名为 **`harness-marketplace`**。AI 代理的完整安装验证与排障见 [INSTALL.md](./INSTALL.md)。

---

## 快速上手

### 新功能开发（run）

```bash
/start STORY-001 "1v1客服等级分配模式"
```

在 `.codebuddy/plans/STORY-001/story-info.json` 写静态输入档案：

```json
{
  "mode": "run",
  "sources": {
    "prototypeUrls": ["https://proto.example.com/xxx"],
    "figmaUrls": ["https://www.figma.com/design/AbC123/订单中心?node-id=12-345"],
    "terminal": "H5",
    "text": "补充说明"
  }
}
```

启动（或建流后修改 `sources` 则执行 `refresh-input`）：

```bash
node <插件安装路径>/plugins/harness/scripts/commands/harness.js start STORY-001 "1v1客服等级分配模式"
# 建流后补充链接/说明：
node <插件安装路径>/plugins/harness/scripts/commands/harness.js refresh-input STORY-001
```

之后由主控 Agent 自动调度，逐 Phase 推进至 Git 提交；云端部署按需触发。

### Bug 修复（fixbugs）

`/start <storyId> "<标题>"`，模式由输入内容自动判定。Phase 0 自动拉取 TAPD 缺陷并产出：

| 产物 | 读者 | 内容 |
|------|------|------|
| `{需求标题}_bug分析报告.md` | 人 | 问题复述、复现步骤、代码定位、根因、责任方分类 |
| `bug-list.json` | 程序 | 每个缺陷的 TAPD 状态、分诊分类、评论摘要、回写凭证 |

**Phase 0 会读每个缺陷的评论**（不论 new / reopened）：测试常把复现环境写在评论里，只看描述会漏掉。修复后按分类自动回写 TAPD：

| 分类 | 动作 |
|------|------|
| `frontend` 且验收通过 | 写「已修复」评论 + 状态置 `in_progress` |
| `frontend` 但修复回路用尽转人工 | 写「未自动修复」评论，**不改状态** |
| `backend` / `collab` | Phase 0 分析完即写评论转交，**不改状态** |

> 评论写协议契约（后端服务 / 接口 / 字段 / 预期值），不贴代码片段或源码路径，目标 500 字内说清楚。

---

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `/start` | 启动 / 推进工作流；新功能与 Bug 修复同一入口，模式按输入判定 |
| `/end` | 结束当前工作流（解除 `src/` 编辑限制） |
| `/evolve` | 插件自进化体检（audit → 度量 → 诊断 → 治疗 → 验证） |
| `/archive` | 归档已完成的迭代 / 任务 |

**TAPD 缺陷定时巡检**：直接说「给这个需求建个定时修复 bug 的任务」并给出 TAPD 链接。两种模式：**只查**（全程只读）或**自动修复**（命中后交给 `/start` 走完整流水线）。自动修复模式不自行实现修复，分析/门控/guard 写保护/验收/回写全部由 harness 负责，定时任务只决定「何时触发」。创建前必须确认（会改代码、写 TAPD 评论、改状态）。

---

## 关键实践

> 完整的使用约束与判断细则见 [INSTALL.md](./INSTALL.md) 与各 Phase 参考文档（`plugins/harness/skills/start/references/`）。

### 状态文件铁律

- 🚫 AI 不手改 `e2e-state.json` / `.active-story` —— Phase 推进与激活锁全部由 `harness.js` 维护
- 🚫 AI 不替用户确认 `open-questions.json` 待确认项 —— `confirmation` 只经 `harness.js confirm` 在用户答复后写入（`guard.js` 拦截直接手写）
- 🚫 Phase ≠ 2 时不编辑 `src/`（`guard.js` 直接拒绝文件工具与 Bash 写入）
- 🚫 不手写 `bug-list.json` 的 `writeback` 字段（跨轮去重唯一依据，只由 `tapd-writeback.js --record` 写入）

### 工作流初始化

- `/start` 前需先写 `.codebuddy/plans/<storyId>/story-info.json` 再调用 `harness.js start <storyId> "<标题>"`（建流后补充参数则执行 `harness.js refresh-input <storyId>`）；漏掉会导致纯文字需求被卡「必须产出原型分析」或 Figma 门控不触发
- `story-info.json` 统一承载静态身份、输入源 `sources` 与归档轮次历史（不参与归档），运行时状态由 `e2e-state.json` 独立记录（跟随归档），分析归 Phase 0

### 模式选择与建流

- **run vs fixbugs**：有新增能力 → `run`；让已有能力正常工作 → `fixbugs`。信号冲突时**宁可判 run**（误判 fixbugs 会静默关闭 Figma 硬门控与功能点枚举，代价不对称）
- **storyId 默认复用而非新建**：重复建流会让已有分析/状态/产物全部作废。给了 id 直接用；同主题 Story 列给用户选；确实全新才新建且自己定 id

### Figma / 修复回路 / KB

- 给 `sources.figmaUrls` 即开启硬门控（run 模式），前置要求 Figma 桌面端运行并打开文件；fixbugs 不开硬门控
- 审查发现 BLOCKER（含 AC 未通过）自动回退 Phase 2 修复，默认最多 2 轮，超出转人工
- 新项目执行 `/kb-init` 一次性生成 `kb.json`、`rules.md`、`glossary.md` 与单域 `domains/<id>.md`；变更交付时由 `/kb-update` 增量同步并向 `changelog.md` 写入结构化代码更改总结（手工补充放只读 `domains/<id>.custom.md`，永不覆盖）

### 多项目协作

涉及多仓库时，Phase 0 写入 story 级 `repos.json`（`primary` + `repos` 映射）；跨项目 task 的 `description` 必须含行号引用。

---

## 插件配置

安装后在 `/plugin` 界面可修改：

| 配置项 | 类型 | 说明 | 默认值 |
| --- | --- | --- | --- |
| `workspaceRoot` | string | 默认工作区根目录 | `D:/workfile` |

---

## 故障排除

```bash
/plugin uninstall harness@harness-marketplace
/plugin marketplace remove harness-marketplace   # 会卸载该市场下所有插件
```

| 问题 | 解决方法 |
| --- | --- |
| 市场添加后无法加载 | 确认 GitHub 地址可访问，仓库根目录存在 `.codebuddy-plugin/marketplace.json` |
| 安装提示「路径未找到」 | 使用 Git 型市场（`https://...git`），不要用 URL 型 |
| 命令 / 技能不显示 | `/reload-plugins`，或删缓存 `rm -rf ~/.codebuddy/plugins/cache` 后重启重装 |
| 需要调试日志 | 启动工具时加 `--debug`，或用 `debug-replay.js <storyId>` 回放 `debug.jsonl` |

完整排障见 [INSTALL.md](./INSTALL.md)。

---

## 仓库结构

```
harness-marketplace/
├── .codebuddy-plugin/marketplace.json   # CodeBuddy Code 市场清单
├── .claude-plugin/marketplace.json      # Claude Code 市场清单（内容一致）
├── INSTALL.md                           # AI 代理安装验证与排障
└── plugins/
    └── harness/                          # Claude Code / CodeBuddy 插件本体
        ├── plugin.json                   # 插件元信息（agents/skills/hooks 入口）
        ├── agents/                       # 5 个工程角色代理
        ├── skills/                       # 工作流 / 知识库 / 接口 / Figma / 原型 / TAPD 技能
        ├── hooks/                        # 阶段钩子（guard.js / session-start.js）
        ├── scripts/                      # commands(harness.js) / services / lib / audit(debug-replay.js)
        └── output-styles/
```

---

## License

MIT © Harness Marketplace 贡献者。各插件清单（`plugin.json` / `marketplace.json`）均已声明 `"license": "MIT"`。
