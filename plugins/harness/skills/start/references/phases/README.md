# 5 Phase 核心流水线总表

| P | 名称 | Agent 注册名 | 核心产出物 | 出门门控 |
|---:|---|---|---|---|
| 0 | 需求分析 | `requirement-analyst` | `requirement-analysis.md` `acceptance-criteria.json` `open-questions.json`（条件：`prototype-analysis.md` / `bug-list.json`） | 存在性 + 原生底线校验 + 用户确认(`confirmation`) + PRD 覆盖率 / 缺陷清单 |
| 1 | 任务规划 | `task-planner` | `task-dag.md` `task-dag.json`（条件：`figma-frame-inventory.json`） | `task-dag` 底线校验 + AC↔Task 交叉引用 + 前端 Bug 全承接 + Figma 引用 |
| 2 | 代码开发 | `frontend-developer` | 代码变更（`git diff`） | 增量 ESLint +（可选 `HARNESS_RUN_BUILD=1`）编译 + 事后范围审计（`scope-amendments.json`） |
| 3 | 代码审查 | `code-reviewer` | `code-review.json`（AC 核对结论并入 `issues[]`） | 无 `open BLOCKER`（否则 `fix-loop` 回退 Phase 2，最多 2 轮） |
| 4 | 交付收尾 | `release-assistant` | 增量 `kb-update` + Git 提交与 MR + `git-submit.json` | `git-submit.json` 核心字段齐全（`commitHash`/`branch`/`mrUrl`/`targetBranch`） |
| 5 | 工作流完成 | — | `status: "completed"`，自动清除 `.active-story` 解锁 `src/` | 终态 |

> **云端部署**不再占用状态机 Phase，MR 合并后按需由 `release-assistant` 独立执行 DevOps MCP 构建。
