# lib/ — 基础库 3 个脚本（AI 不直接调用）

> 根路径：`${CLAUDE_PLUGIN_ROOT}/scripts/lib/`
> 被 `commands/` `services/` `hooks/` 全线 require。改这里影响面最大。

## state.js — 状态、常量、契约读取的唯一信源

`PROJECT_ROOT` / `PLANS_DIR` 是**模块加载期求值**的（读 `CODEBUDDY_PROJECT_DIR`，
回退 `CLAUDE_PROJECT_DIR`）。测试沙箱必须在 `require` 之前设好这两个环境变量，
只设其中一个会导致沙箱失效、读到真实项目目录。

### 路径与 Phase 常量

| 导出 | 说明 |
|------|------|
| `PROJECT_ROOT` `PLANS_DIR` | 项目根 / `.codebuddy/plans` |
| `PHASE_SLUGS` `PHASE_NAMES` | 0~8 的英文 slug / 中文名，索引 8 是终态 |
| `PHASE_ARTIFACTS` | **产出物清单唯一信源**，门控 / prompt / summary 都从此读 |
| `PHASE_AGENTS` `getPhaseAgent(phase)` | **Phase→Agent 唯一信源**，`agent` 是注册名，`label` 仅供人读 |

### 仓库注册表（repos.json，story 级独立）

`getDefaultRepoName` `getReposFilePath` `loadRepos` `ensureReposJson` `getRepoRoot` `getRepoForFile`

多仓库唯一真实信源 = story 级 `repos.json`，**不依赖任何宿主环境变量**
（`CODEBUDDY_WORKSPACES` / `CLAUDE_WORKSPACES` 均非官方变量）。

### Story 目录 / 路径判断 / stdin

`getStoryDir` `ensureStoryDir` `listStoryDirs` `cleanStoryDir` · `isSrcFile` `isStateFile` · `readStdin`

### 状态文件 CRUD

`readStateFile` `writeStateFile` `findActiveWorkflows` `hasActiveWorkflow`
`isPhaseCompleted` `getPhaseSlug` `getPhaseName`

`writeStateFile` 是 `e2e-state.json` 的唯一合法写入通道 —— `enforce-state-file.js`
会拦截 AI 对该文件的直接写操作。

### 产出物与输入判定

| 导出 | 说明 |
|------|------|
| `checkPhaseArtifact(storyId, phase, state)` | 产出物存在性；传 state 以启用条件必需项 |
| `isPrototypeRequired(storyId)` | `{ required, reason }`；fixbugs 恒 false；**无 story-input.json 时保守返回 true** |
| `detectFigmaSource(storyId)` | `{ hasFigma, urls, reason }`；信源是 `sources.figmaUrls` |
| `findBugAnalysisReports(storyId)` | 按 `*bug分析报告.md` 后缀匹配（文件名含动态标题，进不了 PHASE_ARTIFACTS） |
| `hasFigmaDesign(state)` | 读 `state.hasFigmaDesign` 硬门控开关 |
| `checkFigmaFrameInventory` `validateTaskFigmaReferences` | frame 清单完整性 / task 引用有效性 |
| `getTasksRequiringFigma` `hasTaskRequiringFigma` | 识别**显式绑定** figmaRefs/figmaNodeId 的 task（含 .vue 但未绑定的漏绑由门控 unmatched warning 提醒，不做推断） |
| `checkRequirementDoc` `checkTaskDAGDoc` | md 型产出物检查 |

### 契约 JSON 读取与校验

文件名常量：`ACCEPTANCE_CRITERIA_FILE` `OPEN_QUESTIONS_FILE` `TASK_DAG_JSON_FILE`
`FIGMA_FRAME_INVENTORY_FILE` `STORY_INPUT_FILE`

读取与校验：`readStoryInput` `getStoryMode` `readJsonArtifact` `checkAcceptanceCriteria`
`checkOpenQuestions` `checkTaskDagJson` `validateContractReferences`
`checkAcceptanceVerification` `getDeclaredScope`

`getStoryMode(storyId)`：优先 `story-input.json` 的 `mode`，回退 `e2e-state.json` 的 `mode`，
都没有则 `'run'`。解析失败（`_parseError`）时也走回退。

### dev-pass 管理

`issueDevPass` `revokeDevPass` `checkDevPass` —— 全部由
`advance-phase.js` 自动调用，AI 无需关心时机。凭证**无时间有效期**：文件存在即有效，
是否可写由相位决定（Phase 2→3 撤销 + Phase 3+ 拦截）。

### 范围提取与匹配（越界审计基准）

`getDeclaredScope(storyId)` / `isFileInDeclaredScope(file, declaredPaths, repos)` —— 从
`task-dag.json` 的 `files[]` 提取声明范围并做匹配。`policy.js` 在 Phase 2→3 用它比对 git 实际
变更，产出 `scope-amendments.json`。详见 `../phases/phase-2.md`。

### 修复回路配置与结构化错误

`DEFAULT_MAX_REVIEW_FIX_ROUNDS` `DEFAULT_MAX_TEST_FIX_ROUNDS` `getMaxFixRounds(sourcePhase)`
—— review 与 test **各 2 轮独立预算**，缺省 sourcePhase 走 review 预算。

`structuredError(type, message, level, resolution)` `errorToString` `errorToType`
—— blocker 的统一构造与解构。

## trace.js — 全链路审计（trace.jsonl）

```js
{ appendTrace, traceAgentSpawn, traceAgentResult, traceToolCall, traceAgentMessage,
  traceGitEvent, traceGateDecision, tracePhaseTransition, traceErrorRecovery, traceExperience }
```

写 `<storyDir>/trace.jsonl`，供调试 / 审计 / 经验沉淀。也有 CLI 入口供手工记录 Agent 事件。

持久化顺序约定：`writeStateFile` **先于** trace 写入，确保 trace 不会领先于 state。
trace 写入失败不阻塞任何流程。

`checkResourceIntegrity`（policy.js）就是读 trace 判断开发阶段是否调用过 kb-query / graphify。
注意子 Agent 的 tool_call 不会写进主流程的 trace.jsonl —— 这是 Figma MCP 消费检查被移除的原因。

## debug-log.js — 调试日志载荷层（debug.jsonl）

trace.jsonl 是**索引层**（紧凑事件），debug-log 是**载荷层**（全量输出），供流程回顾分析：

```js
{ record, read, isEnabled, rebuildStateAt }
```

- `record(storyId, kind, data, { source, phase, durationMs, round })` — 静默追加，
  kind: `script_output`（命令输出）/ `method_output`（lint/编译/自动恢复等方法细节）/
  `hook_decision`（enforce-* 拒绝详情）/ `state_change`（writeStateFile 前后 diff + 快照）/
  `agent_report`（Skill/MCP 调用与返回）
- 单条 payload 超 64KB 截断并记 sha1 指纹；`HARNESS_DEBUG=0` 关闭
- 回放入口：`node scripts/audit/debug-replay.js <storyId> [--phase N] [--kind X] [--verbose]`
- 对本模块为惰性 require（writeStateFile 记录 state_change 时防加载期循环依赖）

**改哪里影响什么**：想调整"哪些输出留痕"，改各命令的 emit() 调用与 hooks 的
debugLog.record 调用，不改本模块——它是单一信源。
