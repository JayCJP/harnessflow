# 历史设计文档归档说明（`.docs/plan-to/`）

> **⚠️ 阅读提示**：本目录存放 Harness 演进过程中的调研稿、方案草案与优化记录，**不代表当前运行期现行实现**。
> 其中部分早期方案（如旧版 6/7/8 Phase 拓扑、`services/experience.js`、`meta.yaml`/`pitfalls.md` 旧知识库布局、`story-input.json` 拆分设计等）已被后续版本（v2.3.x）重构或废弃。
>
> **现行规范与逻辑的唯一真相源**：
> - 运行时代码：`plugins/harness/scripts/`（`commands/harness.js`、`lib/phases.js`、`lib/contracts.js`、`services/policy.js`、`services/prompt-builder.js`、`hooks/guard.js`）
> - 现行文档：`CODEBUDDY.md`、`plugins/harness/agents/*.md`、`plugins/harness/skills/start/references/`

## 目录索引

| 文档 | 主题 | 状态参考 |
|---|---|---|
| `MD_DRIFT_CLEANUP_文档瘦身与漂移治理方案.md` | 2026-12 文档去重瘦身、漂移纠偏与一致性回归方案 | 已实施并验证通过（2026-12-31） |
| `KB_TECH_STACK_技术栈与编码风格沉淀方案.md` / `KB_STACK_EVIDENCE_...md` / `KB_DESIGN_...md` | 端层知识库设计参考 | 已演进落地为 `.docs/llm-knowledge/<layer>/` 现行体系 |
| `OPEN_QUESTIONS_GRILL_ME_多轮追问方案.md` | `open-questions` 追问与确认机制设计 | 核心已落地（含 `blocking: false` 优化） |
| `DEBUG_LOG_全流程调试日志_设计方案.md` | `debug.jsonl` 全流程日志设计 | 已落地（以 `lib/debug-log.js` 为准） |
| `AGENT_TEMPLATE_子Agent创建模板.md` | 子 Agent 创建模板参考 | 仅供参考（现用 `contracts.js` 原生校验，已无 `scripts/schemas/` 与 `dev-pass.json`） |
| `DYNAMIC_WORKFLOW_设计方案.md` / `code-review-open-questions-v4.md` / `EVOLVE_FLYWHEEL_自进化飞轮优化参考.md` | 动态拓扑 / 早期审校 / 自进化调研稿 | 历史归档（含已移除的旧 Phase 与 `experience.js` 概念） |
