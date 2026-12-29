---
name: "kb-query"
description: "两步极速检索端层代码知识库（.docs/llm-knowledge/frontend/ 或 backend/），并与 graphify 双源交叉验证。覆盖三类高频场景：业务需求对齐（术语/业务流/不变量/原型）、代码修改定位（需求→代码地图/历史踩坑/调用链）、工程规则与选型核对（rules.md）。自动触发：需求分析、任务拆解、改代码、修 Bug、代码审查、接口查找、技术方案设计。"
---

# kb-query — 两步极速知识库检索

围绕 `.docs/llm-knowledge/<layer>/`（按前后端区分 `frontend/`、`backend/`）将多层跳转收敛为 **2 步精准命中**，兼顾**业务需求对齐**与**改码定位效率**。

## 核心检索流程（2 步完成）

### Step 1: 定位端层并读索引（1 次读盘）

根据当前任务归属选择端层目录 `<layer>`（前端任务读 `frontend`，后端任务读 `backend`；前后端同仓跨端联调并行读两份），读取 `.docs/llm-knowledge/<layer>/kb.json`：
- 用问题中的业务词或英文模块名匹配 `domains[].keywords` / `summary` / `paths`，收敛到 **1~2 个目标域**。
- 同步识别目标域的 `doc`、`entryFiles` 及关联 `designDocs`。

> 若目标端层尚未建立 `.docs/llm-knowledge/<layer>/kb.json`，直接走 `graphify` + 源码检索兜底，并在汇报末尾提示可运行 `kb-init` 初始化。

### Step 2: 按任务模式精准加载（只读所需，均位于 `.docs/llm-knowledge/<layer>/` 下）

| 任务模式 | 典型场景 | 加载文件（并行读盘） | 核心产出 |
|---------|---------|---------------------|---------|
| **A. 业务需求对齐** | Phase 0 需求分析、PRD 拆解、业务口径确认、验收标准设计 | `glossary.md` + `domains/<id>.md`（重点看 §1 术语、§2 业务流与不变量、§3 需求→代码地图）+ `domains/<id>.custom.md` / `custom/<id>/*.md`（若存在）+ 命中的 `design/` 原型文档 | 业务术语口径、不可破坏的不变量、端侧/契约差异、涉及页面/接口范围 |
| **B. 代码修改定位** | Phase 1 任务规划、Phase 2 编码/修 Bug、Phase 3 代码审查 | `domains/<id>.md`（重点看 §3 代码地图、§4 历史踩坑与决策）+ `domains/<id>.custom.md` / `custom/<id>/*.md`（若存在）+ `rules.md` | 精确待改文件、历史同类 Bug 与防踩坑要点、Must/Never 约束 |
| **C. 规则与选型核对** | 「用什么库」「怎么发请求」「命名/边界规范是什么」 | `rules.md`（必要时辅以 `changelog.md` 最近变更） | 明确选型结论、强约束与反模式 |

## 双源交叉验证（kb-query ∥ graphify）

凡涉及**查找代码、评估改动影响面、排查 Bug 根因、审查副作用**，必须将 `kb-query` 与 `graphify` 并行使用：

- **`kb-query`（业务语义层）**：回答「业务规则是什么、历史踩过什么坑、需求对应哪几个入口文件」。
- **`graphify`（代码结构层）**：在目标仓库根目录存在 `graphify-out/graph.json` 时，并行运行 `graphify query "<英文标识符>"` / `explain "<模块>"` / `path "<API>" "<组件>"`，回答「谁调用了它、改了会波及谁」。

| 交叉结果 | 处理动作 |
|---------|---------|
| 两者指向同一文件 | 高置信度，直接精读该文件 |
| 仅 `kb-query` 命中 | 补跑 `graphify query` 或 LSP `findReferences` 查上游调用方 |
| 仅 `graphify` 命中 | 说明知识库漏记该模块，以源码为准并在报告末尾提醒执行 `kb-update` |
| 两者冲突 | **一律以源码为准**，明确标注知识库过期文件与差异，要求交付时同步 `kb-update` |

### 兜底策略

仅当 `kb-query` 与 `graphify` 均未命中具体文件时，再使用源码文本/文件搜索（`Grep` / `Glob` / `search_content` / `search_file`）精搜源码；避免跳过 `kb.json` 直接全仓盲搜，避免一次加载全部域文档。

## 输出规范

检索结果保持精炼，直接给出：
1. **命中端层、域与模式**（如 `端层: frontend | 命中域: order | 模式: B-代码修改定位`）
2. **业务对齐要点**（相关术语、核心不变量、双端/接口差异）
3. **精准代码入口与影响面**（来自 `<layer>/domains/<id>.md` ∥ `graphify` 交叉结论）
4. **必避坑与约束**（来自 `<layer>/domains/<id>.md §4` 与 `<layer>/rules.md`）
