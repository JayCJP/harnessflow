# commands/ — 统一工作流 CLI（`harness.js`）

```bash
HARNESS=${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js

node $HARNESS start [storyId] [title] [--mode=run|fixbugs] [--input <file>] [--bypass] [--figma]
node $HARNESS refresh-input <storyId> [--figma]
node $HARNESS status
node $HARNESS end
node $HARNESS next <storyId>
node $HARNESS advance <storyId> <targetPhase> [--lint-fix]
node $HARNESS rollback <storyId> <targetPhase>
node $HARNESS fix-loop <storyId>
node $HARNESS confirm <storyId> (--qid <Q-N> (--answer "<用户原话>" | --accept) | --accept-all) [--force]
node $HARNESS amend-scope <storyId> <file1> [file2...]
node $HARNESS archive <storyId> [--dry-run] [--round <N>] [--force]
node $HARNESS restore <storyId> [--round <N>] [--force] [--keep-archive]
node $HARNESS list <storyId>
node $HARNESS archive-status <storyId>
```

所有子命令输出 JSON 到 stdout，并将结果写入 `debug.jsonl`（载荷层）。调试回放：
```bash
node ${CLAUDE_PLUGIN_ROOT}/scripts/audit/debug-replay.js <storyId> [--phase N] [--kind X] [--round N] [--verbose] [--card [seq]]
```
