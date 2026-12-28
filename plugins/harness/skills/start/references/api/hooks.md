# hooks/ — 精简双 Hook 守卫（自动运行）

| Hook | 事件 | matcher | 职责 |
|---|---|---|---|
| `session-start.js` | `SessionStart` | — | 注入活跃 Story 索引卡与 `harness.js next` 续跑命令 |
| `guard.js` | `PreToolUse` | `write_to_file\|replace_in_file\|apply_patch\|Write\|Edit\|MultiEdit\|execute_command\|Bash\|PowerShell` | ① 禁止直接改写 `e2e-state.json` / `.active-story`（锚定放行 `harness.js`）<br>② 禁止直接手写 `open-questions.json` 的 `confirmation`<br>③ `.active-story` 激活且 `phase !== 2` 时禁止编辑 `src/`（文件工具含 `MultiEdit` + Shell 通道含 `PowerShell` / Windows `src\` / 多仓）<br>④ 跨 Phase 契约文件保护（Phase 3 放行 `tapd-writeback.js` 与 `harness.js amend-scope`）<br>⑤ 每次拒绝写入 `debug.jsonl`（`kind: 'hook_decision'`） |
