# hooks/ — Hook 守卫 6 个脚本（自动运行，AI 无需干预）

> 根路径：`${CLAUDE_PLUGIN_ROOT}/scripts/hooks/`，注册在 `plugins/harness/hooks/hooks.json`。
> **读本文件的场景：某个编辑/命令被拒绝了，需要知道是谁拒的、怎么办。**

## 注册总表

| Hook | 事件 | matcher | 超时 |
|------|------|---------|------|
| `session-start.js` | SessionStart | — | 30s |
| `enforce-state-file.js` | PreToolUse | `write_to_file\|replace_in_file\|apply_patch\|Write\|Edit\|execute_command\|Bash` | 5s |
| `enforce-dev-pass.js` | PreToolUse | `write_to_file\|replace_in_file\|apply_patch\|Write\|Edit` | 10s |
| `enforce-artifact.js` | PreToolUse | 同上 | 10s |
| `trace-command.js` | PostToolUse | `execute_command\|Bash\|Agent\|Skill\|use_skill\|mcp__` | 5s |
| `session-stop.js` | Stop | — | 10s |

注意 `enforce-state-file.js` 的 matcher **包含 Bash/execute_command** —— 想用 shell 重定向
绕过文件写工具去改状态文件，同样会被拦。

## enforce-state-file.js — 状态文件写保护

拦截对 `e2e-state.json` 与 `dev-pass.json` 的一切写操作。

**被拦了怎么办**：这两个文件只能由脚本维护。要改 phase 用 `advance-phase.js`；
要改原型/Figma 判定用 `create-workflow.js --refresh-input`；
要签发/撤销 dev-pass 什么都不用做，`advance-phase.js` 在 Phase 1→2 / 2→3 / 3→4 自动处理。

## enforce-dev-pass.js — src/ 编辑保护

两重校验：dev-pass **有效性**（凭证文件存在即可，无时间有效期）+ **Phase 校验**（必须 Phase 2；
Phase 2→3 会撤销凭证，Phase 3+ 即便文件残留也拦截）。

总开关是 `.codebuddy/plans/.harness-active`：有标记才校验，无标记直接放行
（即 `harness-workflow.js end` 之后 `src/` 恢复自由编辑）。

> **本 hook 不做文件路径校验**。2026-09 前这里会拿 `task-dag.json` 的 `files[]` 白名单
> 逐个比对目标路径（`failureType: dev_pass_scope_violation`），已取消 —— Phase 1 无法穷尽
> 依赖，且 Bash 写入不在本 hook 的 matcher 内，只会逼出绕道。
> 范围对账改由 `policy.js` 在 Phase 2→3 用 git 实际变更做，产出 `scope-amendments.json`
> 交 Phase 3 审查核对（详见 `../phases/phase-2.md`）。

**被拦了怎么办**，按提示逐项排查：

| 提示 | 处理 |
|------|------|
| 当前 Phase ≠ 2 | 不要设法绕过。走 `advance-phase.js <id> 2 --rollback` 回退到开发，凭证会重新签发 |
| 无 dev-pass（凭证缺失） | 走 `advance-phase.js <id> 2 --rollback` 回退到开发，凭证会重新签发 |

## enforce-artifact.js — 防跳 Phase

检查前置产出物是否存在（Phase 0-1 的产出物确认）。目的是防止 Agent 在没有需求分析 /
任务规划的情况下直接动代码。

**被拦了怎么办**：补齐前置 Phase 的产出物。产出物清单看 `../phases/phase-<N>.md`（N 取实际 Phase 号）。

## session-start.js — 断点恢复

对话启动时扫描活跃工作流，注入「索引卡」：每个 Story 的 ID / 标题 / 当前 Phase / 未确认项数，
附强制规则与续跑命令（`dispatch.js <storyId>`）。新会话据此发现有哪些工作流在跑、卡在哪、怎么续，
无需主 Agent 主动扫描状态目录。

摘要 / 历史教训 / 契约清单**不在此注入** —— 它们由 `prompt-builder.js` 在 spawn 子 Agent 时
按单一信源注入（会话启动注入属重复计费且受众错位：教训面向开发 Agent，主 Agent 不写代码）。

## session-stop.js — 收尾清理

把本次会话的 Hook 拒绝事件通过 `experience.js:recordHookFailure`
沉淀到经验库。所以被 hook 拒绝不只是当场失败，它会变成下次的注入教训。

## trace-command.js — 命令留痕

命令 / Agent / Skill / MCP 调用后自动写 `trace.jsonl`（事件索引）；
Skill / MCP 调用同时写 `debug.jsonl` 的 `agent_report` 记录（载荷层，
宿主提供 tool_response 时含完整返回，2026-09 起）。
`policy.js:checkResourceIntegrity` 读它判断开发阶段是否真的调用过 kb-query / graphify。

⚠️ 子 Agent 的 tool_call 不会写进主流程的 `trace.jsonl` —— 这是 Figma MCP 消费检查
被移除的原因，也是 kb-query 检查只给 WARNING 不给 BLOCKER 的原因。
（debug.jsonl 的 agent_report 在宿主提供 tool_response 时可部分补齐这一盲区。）
