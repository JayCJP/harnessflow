#!/usr/bin/env node
/**
 * guard.test.js — 统一 PreToolUse 守卫 guard.js 回归测试
 */

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { makeSandbox, ok, section, summarize } = require('./_helpers')

const sandbox = makeSandbox('harness-guard-')
const SCRIPTS_DIR = path.join(__dirname, '..')
const GUARD_JS = path.join(SCRIPTS_DIR, 'hooks', 'guard.js')
const HARNESS_JS = path.join(SCRIPTS_DIR, 'commands', 'harness.js')
const TAPD_WB_JS = path.join(SCRIPTS_DIR, 'services', 'tapd-writeback.js')

const {
  writeStateFile,
  writeActiveStory,
  clearActiveStory
} = require(path.join(SCRIPTS_DIR, 'lib/story-state'))
const { ensureReposJson } = require(path.join(SCRIPTS_DIR, 'lib/repos'))
const debugLog = require(path.join(SCRIPTS_DIR, 'lib/debug-log'))

function runGuard (payload) {
  const r = spawnSync(process.execPath, [GUARD_JS], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: {
      ...process.env,
      CODEBUDDY_PROJECT_DIR: sandbox.root,
      CLAUDE_PROJECT_DIR: sandbox.root
    }
  })
  let json = null
  try { json = JSON.parse((r.stdout || '').trim()) } catch (e) {}
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr }
}

const storyId = 'G-1'
const storyDir = sandbox.storyDir(storyId)
fs.mkdirSync(storyDir, { recursive: true })
const statePath = path.join(storyDir, 'e2e-state.json')
const pointerPath = path.join(sandbox.root, '.codebuddy', 'plans', '.active-story')
const srcFile = path.join(sandbox.root, 'src', 'App.vue')

// ── 1. 状态文件与激活指针保护 ──
section('1. 状态文件与激活指针写保护（含 Bash 注释绕过防御）')

ok('Write e2e-state.json -> DENY (exit 2)',
  runGuard({ tool_name: 'Write', tool_input: { file_path: statePath, content: '{}' } }).status === 2)
ok('Write .active-story -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: pointerPath, content: '{}' } }).status === 2)
ok('Bash 重定向写 e2e-state.json -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: `echo '{}' > "${statePath}"` } }).status === 2)
ok('Bash 注释伪装 /* harness.js */ 写 e2e-state.json -> DENY（堵住子串绕过）',
  runGuard({ tool_name: 'Bash', tool_input: { command: `node -e "/* harness.js */ require('fs').writeFileSync('${statePath.replace(/\\/g, '/')}', '{}')"` } }).status === 2)
ok('Bash 锚定调用 harness.js -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: `node "${HARNESS_JS}" advance ${storyId} 1` } }).status === 0)
ok('Bash 只读 cat e2e-state.json -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: `cat "${statePath}"` } }).status === 0)

// ── 2. open-questions.json confirmation 保护 ──
section('2. open-questions.json confirmation 保护')

const oqPath = path.join(storyDir, 'open-questions.json')
ok('Write open-questions.json 无 confirmation -> ALLOW',
  runGuard({ tool_name: 'Write', tool_input: { file_path: oqPath, content: '{"questions":[{"id":"Q-1","question":"x","resolution":"y"}]}' } }).status === 0)
ok('Write open-questions.json 含 confirmation -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: oqPath, content: '{"questions":[{"id":"Q-1","confirmation":{"answer":"ok"}}]}' } }).status === 2)
ok('Bash 调 harness.js confirm -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: `node "${HARNESS_JS}" confirm ${storyId} --qid Q-1 --accept` } }).status === 0)

// ── 3. 历史 running 残留不锁 src/（无 .active-story） ──
section('3. 历史 running 残留升级兼容（无 .active-story 时不锁 src/）')

writeStateFile(storyId, { storyId, phase: 0, status: 'running' })
clearActiveStory()
ok('无 .active-story 时即使存在 running e2e-state.json 也放行 src/',
  runGuard({ tool_name: 'Write', tool_input: { file_path: srcFile, content: 'x' } }).status === 0)

// ── 4. 激活后按 Phase 拦截 src/（文件工具 + Bash + Windows + 多仓） ──
section('4. 激活后非 Phase 2 禁写 src/，Phase 2 放行')

writeActiveStory(storyId)
ok('Phase 0 Write src/ -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: srcFile, content: 'x' } }).status === 2)
ok('Phase 0 Bash 重定向 src/ -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'echo x > src/App.vue' } }).status === 2)
ok('Phase 0 Bash Windows 反斜杠 src\\ -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'Set-Content src\\App.vue "hello"' } }).status === 2)
ok('Phase 0 Bash node writeFileSync src/ -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'node -e "require(\'fs\').writeFileSync(\'src/a.js\', \'1\')"' } }).status === 2)
ok('Phase 0 Bash 只读 grep "a > b" src/App.vue -> ALLOW（不误杀）',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'grep "a > b" src/App.vue' } }).status === 0)

// 多仓 src/ 拦截
const extraRepo = path.join(sandbox.root, 'other-repo')
fs.mkdirSync(path.join(extraRepo, 'src'), { recursive: true })
ensureReposJson(storyId, { primary: path.basename(sandbox.root), repos: { [path.basename(sandbox.root)]: sandbox.root, other: extraRepo } })
ok('Phase 0 Write 副仓 src/ -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: path.join(extraRepo, 'src', 'index.js'), content: 'x' } }).status === 2)
ok('Phase 0 PowerShell Set-Content src/ -> DENY',
  runGuard({ tool_name: 'PowerShell', tool_input: { command: 'Set-Content src\\App.vue "x"' } }).status === 2)
ok('Phase 0 PowerShell 写 e2e-state.json -> DENY',
  runGuard({ tool_name: 'PowerShell', tool_input: { command: `Set-Content "${statePath}" "{}"` } }).status === 2)
ok('Phase 0 Bash git mv src/ -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'git mv src/App.vue src/Old.vue' } }).status === 2)
ok('MultiEdit 写入 open-questions.json confirmation -> DENY',
  runGuard({ tool_name: 'MultiEdit', tool_input: { file_path: oqPath, edits: [{ old_string: '{}', new_string: '{"confirmation":{"answer":"ok"}}' }] } }).status === 2)

// 推进到 Phase 2 -> 放行
writeStateFile(storyId, { storyId, phase: 2, status: 'running' })
ok('Phase 2 Write src/ -> ALLOW',
  runGuard({ tool_name: 'Write', tool_input: { file_path: srcFile, content: 'x' } }).status === 0)
ok('Phase 2 Write 副仓 src/ -> ALLOW',
  runGuard({ tool_name: 'Write', tool_input: { file_path: path.join(extraRepo, 'src', 'index.js'), content: 'x' } }).status === 0)

// ── 5. 跨 Phase 契约文件写保护与 Phase 3 合法豁免 ──
section('5. 跨 Phase 契约保护与 Phase 3 授权豁免')

const acPath = path.join(storyDir, 'acceptance-criteria.json')
const dagPath = path.join(storyDir, 'task-dag.json')
const bugListPath = path.join(storyDir, 'bug-list.json')
const crPath = path.join(storyDir, 'code-review.json')

ok('Phase 2 试图写 acceptance-criteria.json -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: acPath, content: '{}' } }).status === 2)
ok('Phase 2 试图写 code-review.json -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: crPath, content: '{}' } }).status === 2)

writeStateFile(storyId, { storyId, phase: 3, status: 'running' })
ok('Phase 3 Write code-review.json -> ALLOW',
  runGuard({ tool_name: 'Write', tool_input: { file_path: crPath, content: '{"issues":[]}' } }).status === 0)
ok('Phase 3 直接 Write task-dag.json -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: dagPath, content: '{}' } }).status === 2)
ok('Phase 3 直接 Write bug-list.json -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: bugListPath, content: '{}' } }).status === 2)
ok('Phase 3 授权调用 tapd-writeback.js --record -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: `node "${TAPD_WB_JS}" ${storyId} --record 123 --kind fixed` } }).status === 0)
ok('Phase 3 授权调用 harness.js amend-scope -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: `node "${HARNESS_JS}" amend-scope ${storyId} src/extra.js` } }).status === 0)

// ── 6. debug.jsonl 留痕校验 ──
section('6. guard.js 拒绝事件写入 debug.jsonl')

const decisions = debugLog.read(storyId, { kind: 'hook_decision' })
ok('debug.jsonl 已记录 hook_decision 拒绝详情', decisions.length > 0)
ok('记录含 source/hook=guard.js 与 decision=deny',
  decisions.every(d => d.data && d.data.hook === 'guard.js' && d.data.decision === 'deny'))

summarize(sandbox)
