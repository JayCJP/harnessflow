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
const SESSION_START_JS = path.join(SCRIPTS_DIR, 'hooks', 'session-start.js')
const HARNESS_JS = path.join(SCRIPTS_DIR, 'commands', 'harness.js')
const TAPD_WB_JS = path.join(SCRIPTS_DIR, 'services', 'tapd-writeback.js')

const {
  writeStateFile,
  writeActiveStory,
  clearActiveStory
} = require(path.join(SCRIPTS_DIR, 'lib/story-state'))
const { ensureReposJson } = require(path.join(SCRIPTS_DIR, 'lib/repos'))
const debugLog = require(path.join(SCRIPTS_DIR, 'lib/debug-log'))

function runGuard (payload, extraEnv = {}) {
  const r = spawnSync(process.execPath, [GUARD_JS], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: {
      ...process.env,
      CODEBUDDY_PROJECT_DIR: sandbox.root,
      CLAUDE_PROJECT_DIR: sandbox.root,
      ...extraEnv
    }
  })
  let json = null
  try { json = JSON.parse((r.stdout || '').trim()) } catch (e) {}
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr }
}

function runSessionStart () {
  const r = spawnSync(process.execPath, [SESSION_START_JS], {
    input: '{}',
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
const storyInfoPath = path.join(storyDir, 'story-info.json')
const pointerPath = path.join(sandbox.root, '.codebuddy', 'plans', '.active-story')
const srcFile = path.join(sandbox.root, 'src', 'App.vue')

// ── 1. 状态文件与激活指针保护 ──
section('1. 状态文件与激活指针写保护（含 Bash 注释绕过防御）')

ok('建流前（无 e2e-state.json）Write story-info.json -> ALLOW',
  runGuard({ tool_name: 'Write', tool_input: { file_path: storyInfoPath, content: '{"mode":"run","sources":{}}' } }).status === 0)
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

// ── 3. 历史 running 残留不锁 src/（无 .active-story）+ 建流后锁 story-info.json ──
section('3. 历史 running 残留升级兼容 + 建流后锁定 story-info.json')

writeStateFile(storyId, { storyId, phase: 0, status: 'running' })
clearActiveStory()
ok('无 .active-story 时即使存在 running e2e-state.json 也放行 src/',
  runGuard({ tool_name: 'Write', tool_input: { file_path: srcFile, content: 'x' } }).status === 0)
ok('建流后（存在未终态 e2e-state.json）Write story-info.json -> DENY',
  runGuard({ tool_name: 'Write', tool_input: { file_path: storyInfoPath, content: '{}' } }).status === 2)
ok('建流后 Bash 重定向写 story-info.json -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: `echo '{}' > "${storyInfoPath}"` } }).status === 2)
ok('建流后 Bash 调 harness.js refresh-input -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: `node "${HARNESS_JS}" refresh-input ${storyId} --append-text "x"` } }).status === 0)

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
ok('Phase 0 Bash 管道绕过 cat foo | tee src/App.vue -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'cat foo | tee src/App.vue' } }).status === 2)
ok('Phase 0 PowerShell 管道绕过 git diff | Out-File src\\a.js -> DENY',
  runGuard({ tool_name: 'PowerShell', tool_input: { command: 'git diff | Out-File src\\a.js' } }).status === 2)
ok('Phase 0 PowerShell Remove-Item src\\App.vue -> DENY',
  runGuard({ tool_name: 'PowerShell', tool_input: { command: 'Remove-Item src\\App.vue' } }).status === 2)
ok('Phase 0 Bash cd src && echo x > App.vue -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'cd src && echo x > App.vue' } }).status === 2)
ok('Phase 0 Bash cd src && cd .. && echo x > README.md -> ALLOW',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'cd src && cd .. && echo x > README.md' } }).status === 0)
ok('Phase 0 Bash npx eslint src/ --fix -> DENY',
  runGuard({ tool_name: 'Bash', tool_input: { command: 'npx eslint src/ --fix' } }).status === 2)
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

// ── 6. 双通道兼容输出契约校验（Claude Code + CodeBuddy Code） ──
section('6. 拒绝输出协议（stderr + 标准 JSON + 无 continue:false）')

const denyRes = runGuard({ tool_name: 'Write', tool_input: { file_path: srcFile, content: 'x' } })
const hso = denyRes.json && denyRes.json.hookSpecificOutput
ok('默认拒绝返回 exit 2', denyRes.status === 2)
ok('stderr 输出完整中文反馈与可执行命令',
  denyRes.stderr.includes('BLOCKED:') && denyRes.stderr.includes('harness.js'),
  denyRes.stderr)
ok('stdout 为标准 hookSpecificOutput.permissionDecision=deny 且与 stderr 一致',
  hso && hso.hookEventName === 'PreToolUse' && hso.permissionDecision === 'deny' &&
  hso.permissionDecisionReason === denyRes.stderr.trim(),
  denyRes.stdout)
ok('stdout 不含 continue:false / stopReason / recordFailure（避免强停整个会话）',
  denyRes.json && denyRes.json.continue === undefined && denyRes.json.stopReason === undefined && hso.recordFailure === undefined,
  denyRes.stdout)

const jsonModeRes = runGuard(
  { tool_name: 'Write', tool_input: { file_path: srcFile, content: 'x' } },
  { HARNESS_HOOK_EXIT_MODE: 'json' }
)
ok('HARNESS_HOOK_EXIT_MODE=json 返回 exit 0 + permissionDecision=deny 且无冗余 stderr',
  jsonModeRes.status === 0 &&
  jsonModeRes.json?.hookSpecificOutput?.permissionDecision === 'deny' &&
  (jsonModeRes.stderr || '').trim() === '',
  `status=${jsonModeRes.status} stdout=${jsonModeRes.stdout} stderr=${jsonModeRes.stderr}`)

// ── 7. debug.jsonl 留痕校验（含顶层 source 与 phase） ──
section('7. guard.js 拒绝事件写入 debug.jsonl（含 source/phase）')

const decisions = debugLog.read(storyId, { kind: 'hook_decision' })
ok('debug.jsonl 已记录 hook_decision 拒绝详情', decisions.length > 0)
ok('记录含顶层 source=guard.js 与 data.decision=deny',
  decisions.every(d => d.source === 'guard.js' && d.data && d.data.hook === 'guard.js' && d.data.decision === 'deny'))
ok('可按 phase=0 精准回放 guard 拒绝记录',
  debugLog.read(storyId, { kind: 'hook_decision', phase: 0 }).length > 0)

// ── 8. session-start.js 输出契约校验 ──
section('8. session-start.js 零噪音 + 真实路径 + 陈旧指针提醒')

// 活跃工作流场景
const ssActive = runSessionStart()
const ssCtx = ssActive.json?.hookSpecificOutput?.additionalContext || ''
ok('有活跃工作流时返回 exit 0 且注入 SessionStart additionalContext',
  ssActive.status === 0 && ssActive.json?.hookSpecificOutput?.hookEventName === 'SessionStart' && ssCtx.includes(storyId),
  ssActive.stdout)
ok('续跑指令使用真实绝对 harness.js 路径与真实 storyId（不含未展开占位）',
  ssCtx.includes('harness.js" next ' + storyId) && !ssCtx.includes('${CLAUDE_PLUGIN_ROOT}') && !ssCtx.includes('<storyId>'),
  ssCtx)

// 陈旧指针场景（指向已完结 Story）
writeStateFile(storyId, { storyId, phase: 5, status: 'completed' })
const ssStale = runSessionStart()
ok('陈旧 .active-story 指针输出清理提醒',
  ssStale.status === 0 && (ssStale.json?.hookSpecificOutput?.additionalContext || '').includes('陈旧激活指针'),
  ssStale.stdout)

// 无活跃工作流且无指针 -> 零噪音
clearActiveStory()
const ssIdle = runSessionStart()
ok('无活跃工作流时仅输出 {continue:true}，不注入 additionalContext',
  ssIdle.status === 0 && ssIdle.json?.continue === true && ssIdle.json?.hookSpecificOutput === undefined,
  ssIdle.stdout)

// ── 9. 非 Harness 项目快路径与 SessionStart Fail-Open ──
section('9. 无 .codebuddy/plans 快路径（不绕过无条件保护）与 SessionStart Fail-Open')

const idleSandbox = makeSandbox('harness-idle-')
try {
  const runIdleGuard = (payload) => {
    const r = spawnSync(process.execPath, [GUARD_JS], {
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      env: { ...process.env, CODEBUDDY_PROJECT_DIR: idleSandbox.root, CLAUDE_PROJECT_DIR: idleSandbox.root }
    })
    let json = null
    try { json = JSON.parse((r.stdout || '').trim()) } catch (e) {}
    return { status: r.status, json }
  }
  const runIdleSessionStart = () => {
    const r = spawnSync(process.execPath, [SESSION_START_JS], {
      input: '{}',
      encoding: 'utf-8',
      env: { ...process.env, CODEBUDDY_PROJECT_DIR: idleSandbox.root, CLAUDE_PROJECT_DIR: idleSandbox.root }
    })
    let json = null
    try { json = JSON.parse((r.stdout || '').trim()) } catch (e) {}
    return { status: r.status, json, stderr: r.stderr }
  }

  const fastWrite = runIdleGuard({ tool_name: 'Write', tool_input: { file_path: path.join(idleSandbox.root, 'src', 'App.vue'), content: 'x' } })
  ok('无 .codebuddy/plans 时 Write src/ 快路径放行', fastWrite.status === 0 && fastWrite.json?.continue === true)

  const extStateWrite = runIdleGuard({
    tool_name: 'Bash',
    tool_input: { command: `echo '{}' > "${path.join(idleSandbox.root, '.codebuddy', 'plans', 'X-1', 'e2e-state.json')}"` }
  })
  ok('快路径不绕过无条件状态保护: Bash 写 e2e-state.json -> DENY', extStateWrite.status === 2)

  const extOqWrite = runIdleGuard({
    tool_name: 'Write',
    tool_input: {
      file_path: path.join(idleSandbox.root, '.codebuddy', 'plans', 'X-1', 'open-questions.json'),
      content: '{"questions":[{"id":"Q-1","confirmation":{"answer":"ok"}}]}'
    }
  })
  ok('快路径不绕过 open-questions.json confirmation 保护 -> DENY', extOqWrite.status === 2)

  const ssNoPlans = runIdleSessionStart()
  ok('无 .codebuddy/plans 时 session-start.js 静默输出 {continue:true}',
    ssNoPlans.status === 0 && ssNoPlans.json?.continue === true && ssNoPlans.json?.hookSpecificOutput === undefined)

  // 构造异常现场（.active-story 是目录而非文件），验证 SessionStart Fail-Open 不炸会话
  fs.mkdirSync(path.join(idleSandbox.root, '.codebuddy', 'plans', '.active-story'), { recursive: true })
  const ssCorrupt = runIdleSessionStart()
  ok('异常状态文件时 session-start.js Fail-Open 返回 exit 0 + {continue:true}',
    ssCorrupt.status === 0 && ssCorrupt.json?.continue === true,
    `status=${ssCorrupt.status} stderr=${ssCorrupt.stderr}`)
} finally {
  idleSandbox.cleanup()
}

summarize(sandbox)
