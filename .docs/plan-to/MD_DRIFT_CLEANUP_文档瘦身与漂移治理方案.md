# Markdown 瘦身与漂移治理优化方案

> 状态：已实施并验证通过（2026-12-31），实施基线：`feat/kb-tech-stack`（`HEAD 3fde023`）。
> 目标：在不破坏工作区既有修改与运行时零依赖（`dependencies: {}`）的前提下，消除跨文档多重复制、框架硬编码与脚本行为漂移，并建立零依赖文档一致性回归校验。

---

## 一、诊断根因与设计原则

1. **按消费者拆分边界**：
   - 交互式参考（`SKILL.md` / `references/`）与定时自包含运行体（`tapd-bug-cron/assets/*-prompt-template.md`）分工明确：模板保持代码块内自包含，交互文档严禁跨文件抄写，仅保留单一信源（SSOT）索引。
   - 运行期手册 ≠ 研发期调研日志（如 `prototype-capture/references/troubleshooting.md`、`建任务实操.md`）。
2. **通用 Agent 去框架化 + 空窗保底**：
   - `agents/前端开发工程师.md` 剥离 Vue3/Element/Vant 细节与 52 行 Hooks 教科书（交由 `.docs/llm-knowledge/<layer>/rules.md` 注入），但保留 **4 条跨框架工程底线**，防止未初始化 `kb-init` 的仓库出现空窗。
3. **工具名、字段与代码实现严格对齐**：
   - 清理幽灵工具名（`read_lints` / `search_content` / `search_file` → `Grep` / `Glob` / 门控与项目 lint）；
   - 清理无人消费字段（`linked`、`designSpec` 引用、`P-002`、`TrainWeChatStore` / `Evo Score` / `debt`）；
   - 对齐 `fix-loop` 归档路径 `archive/code-review-round{N}.archived` 与原始 `id` 规则、对齐 `in_progress=接受/处理` 与 `story-info.json` 建流前置。
4. **保持向后兼容与零依赖**：
   - `contracts.js` 保留 `figmaNodeId` 只读兼容；`package.json` 保持 `dependencies: {}`，防漂移回归检查用纯 Node.js 写入 `scripts/__tests__/`。

---

## 二、4 步实施清单

### Step A — 核心漂移纠偏（P0）

1. `plugins/harness/agents/代码审查师.md`：
   - 修复回路改为读取 `fix-request.json` + `fix-verification.json` + `archive/code-review-round{N}.archived`（保留/复核上轮 `WARNING` / `SUGGESTION`）；
   - `id` 规则改为沿用 `fix-request.json` 原 `id`（如 `B1`），仅缺失时回退 `FIX-01`；
   - 删除 `read_lints`、`search_content` 与孤立编号 `（P-002）`。
2. `plugins/harness/agents/前端开发工程师.md`：
   - 删除 `TrainWeChatStore`、`debt / Evo Score`、`frame-inventory` `designSpec` 引用与 `search_content`。
3. `plugins/harness/agents/需求分析师.md`：
   - `mcpServers` 收窄为 `TAPD_MCP_Server`；标注 `resolutionSource` 为可选字段；弱化无 `story-info.json` 的旧式回退。
4. `plugins/harness/skills/tapd-bug-analyzer/SKILL.md`、`tapd-bug-cron/assets/fix-prompt-template.md`、`query-prompt-template.md`：
   - 移除未消费的 `linked` 字段与 `search_content` / `search_file`；统一 `story-info.json` 为 `mode` 来源；
   - 两份 cron 模板 `in_progress=接受处理` → `in_progress=接受/处理`；自动修复模板 `【3-2】` 补全先落盘 `story-info.json` 再调 `harness.js start`。
5. `plugins/harness/skills/kb-query/SKILL.md` & `plugins/harness/skills/start/references/代码检索规范.md`：
   - `search_content` / `search_file` → `Grep` / `Glob`。

### Step B — 结构瘦身与单一信源收敛（P1）

1. **TAPD 缺陷域 6 文档**：
   - `query-rules.md` 补全 `N > 200` 分批与 `count/data` 对账口径，作为交互式单一信源；
   - `tapd-bug-analyzer/SKILL.md` 瘦身至 ~180 行（保留红线表、5 步流、契约与转交命令，引用 `query-rules.md`）；
   - `tapd-bug-cron/SKILL.md` 瘦身至 ~75 行；
   - `建任务实操.md` 瘦身至 ~65 行（删除个人案例、旧 `.lock` 对比与重复表，`.codebuddy/scheduled_tasks.json` 降级为可选辅助核对）；
   - `assets/*-prompt-template.md` 保留代码块内自包含执行体，裁掉代码块外冗余说明与旧版 Agent Team 对比表。
2. **`plugins/harness/agents/前端开发工程师.md`**：剥离 Vue3 细节与 52 行 Hooks 教科书，保留 4 条跨框架工程底线（~130 行）。
3. **`plugins/harness/skills/figma-to-component-map/SKILL.md`**：裁掉启发式匹配兜底与双旧版输出模板，合并重复红线，泛化页面根画板尺寸描述（~165 行）。
4. **`plugins/harness/skills/prototype-capture/references/troubleshooting.md`**：裁为纯运行期排障手册（速查表 + daemon 清理 + `need_llm`/`partial`/缩放/登录判读，~75 行）。
5. **门面与辅助**：精简 `README.md` 与 `INSTALL.md` 重叠；`api-generator/SKILL.md` 与 `CODEBUDDY.md` 精简重复并澄清 `${ai_url}` / `ApiResponse<T>` 为当前脚本模板约定；`.docs/plan-to/` 新增 `README.md` 标明历史归档属性。

### Step C — 必要代码协同与防漂移单测（P2）

1. `plugins/harness/scripts/services/prompt-builder.js`：
   - Phase 3 `fix-loop` 注入 `archive/code-review-round${fixRequest.round}.archived` 路径，供审查师保留历史 `WARNING` / `SUGGESTION`；
   - 移除死函数 `readFigmaDesignSpec()`；保留 `contracts.js` `figmaNodeId` 只读兼容。
2. 新增 `plugins/harness/scripts/__tests__/docs-consistency.test.js`（并在 `run-all.js` 注册执行）+ 在 `harness-workflow.test.js` 补充 `fix-loop` 归档路径断言。

### Step D — 验收与二次复核补强（已完成）

- 已完成 `npm test`（10 个测试文件全绿）、`npm run lint`（ESLint 无报错）、`npm run version:check`（8 处声明一致 `2.3.5`）。
- 经 `t129` 对比复核后额外补齐：
  1. `tapd-bug-analyzer/SKILL.md` 禁止将 `403`/权限异常写成 `bugs: []`，Step 3 取消重复逐条 `get_bug`；
  2. `fix-prompt-template.md` 统一零命中不落盘规则；
  3. 修正 `代码审查师.md` `../skills/` 相对路径与 `README.md` `#安装与环境` 锚点；
  4. `prompt-builder.js` 校验 `fixRequest.round` 合法范围，并在归档文件缺失时明示基线不可用，同步补充 round 2 与缺失告警单测。
