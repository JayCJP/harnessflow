# lib/ — 基础库模块

| 文件 | 职责 |
|---|---|
| `paths.js` | 零依赖底座：项目根归一化、`PLANS_DIR`、`HARNESS_CMD` / `ADVANCE_CMD` |
| `artifacts.js` | `ARTIFACT` 文件名常量、`ACTIVE_STORY_FILE`（`.active-story`）、归档路径工具 |
| `phases.js` | 5 Phase（0~4 + 5 终态）定义、`PHASE_ARTIFACTS`、`PHASE_AGENTS` |
| `repos.js` | Story 级 `repos.json` 读写与 `isSrcFile(filePath, reposOrStoryId, opts)` |
| `story-state.js` | `e2e-state.json` CRUD、`.active-story` 读写、终态判定、轻量 `story-info.json` 身份卡 |
| `contracts.js` | 产出物存在性 + 原生 JS 底线契约校验 |
| `scope.js` | Phase 2→3 声明范围提取与匹配 |
| `debug-log.js` | 全流程载荷层调试日志（`debug.jsonl`） |
| `kb-profile.js` | 按端层目录（`.docs/llm-knowledge/<layer>/kb.json` + `rules.md`）读取知识库规则与技术栈摘要，支持多仓与前后端同仓，供 Phase 0/1 路径提示与 Phase 2/3、`fix-loop` 800 字符硬预算注入 |
| `stdin.js` / `hook-runner.js` | Hook stdin 读取与决策 JSON 输出契约 |
