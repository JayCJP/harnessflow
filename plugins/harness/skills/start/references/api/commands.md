# commands/ — 统一工作流 CLI（`harness.js`）

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" start [storyId] [title] [--mode=run|fixbugs] [--input <file>] [--bypass] [--figma]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" resume <storyId>
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" refresh-input <storyId> [--figma] [--mode=run|fixbugs] [--input <file>] [--append-text "<text>"]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" status
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" end
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" next <storyId>
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" advance <storyId> <targetPhase> [--lint-fix]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" rollback <storyId> <targetPhase>
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" fix-loop <storyId>
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" confirm <storyId> (--qid <Q-N> (--answer "<用户原话>" | --accept) | --accept-all) [--force]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" amend-scope <storyId> <file1> [file2...]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" archive <storyId> [--dry-run] [--round <N>] [--force]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" restore <storyId> [--round <N>] [--force] [--keep-archive]
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" list <storyId>
node "${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js" archive-status <storyId>
```

所有子命令输出 JSON 到 stdout，并将结果写入 `debug.jsonl`（载荷层）。调试回放：
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/audit/debug-replay.js" <storyId> [--phase N] [--kind X] [--since ISO] [--limit N] [--round N] [--verbose] [--json] [--card [seq]] [--out <file>]
```
