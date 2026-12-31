# hooks/ — 精简双 Hook 守卫（自动运行）

| Hook | 事件 | matcher | 职责 |
|---|---|---|---|
| `session-start.js` | `SessionStart` | — | 有活跃 Story 时注入索引卡与可直跑的 `harness.js next <storyId>` 续跑命令；无活跃工作流时静默输出 `{"continue":true}` 零噪音；检测到陈旧 `.active-story` 指针时提醒 `/end` |
| `guard.js` | `PreToolUse` | `write_to_file\|replace_in_file\|apply_patch\|Write\|Edit\|MultiEdit\|execute_command\|Bash\|PowerShell` | ① 禁止直接改写 `e2e-state.json` / `.active-story`（锚定放行 `harness.js`），建流后禁止直写 `story-info.json`（须走 `harness.js refresh-input`）<br>② 禁止直接手写 `open-questions.json` 的 `confirmation`<br>③ `.active-story` 激活且 `phase !== 2` 时禁止编辑 `src/`（文件工具含 `MultiEdit` + Shell 通道含 `PowerShell` / 管道 / `cd src` 上下文 / `eslint --fix` / Windows `src\` / 多仓）<br>④ 跨 Phase 契约文件保护（Phase 3 放行 `tapd-writeback.js` 与 `harness.js amend-scope`）<br>⑤ 每次拒绝写入 `debug.jsonl`（`kind: 'hook_decision'`，含顶层 `source: 'guard.js'` 与 `phase`） |

## 兼容输出协议（Claude Code + CodeBuddy Code）

- **放行（Allow）**：`exit 0`，`stdout` 输出 `{"continue":true}`（不输出 `permissionDecision: "allow"`，把正常权限流交回宿主）。
- **拒绝（Deny）**：
  - **默认模式（`exit 2`，全宿主兼容）**：`stderr` 输出完整中文原因 + 下一步可执行替代命令（Claude Code `exit 2` 协议下读取 `stderr` 并忽略 `stdout`），`stdout` 同步输出标准 JSON 供兼容宿主读取（**不设 `continue: false`**，只拦单次工具调用、不强停整个会话）；
  - **纯 JSON 模式（`HARNESS_HOOK_EXIT_MODE=json`）**：以 `exit 0` 退出，仅向 `stdout` 输出 `{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "..." } }`（不额外写入 `stderr`）。
