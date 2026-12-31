#!/usr/bin/env node
/**
 * guard.js — 统一 PreToolUse 写保护守卫
 *
 * 职责:
 *   1. 状态与指针保护: 禁止任何 Agent 直接写 e2e-state.json 与 .active-story（仅放行锚定的 harness.js）
 *   2. open-questions 确认保护: 禁止直接手写 confirmation 字段（仅放行 harness.js confirm）
 *   3. 非 Phase 2 禁写 src/: 依据 .active-story → e2e-state.json.phase，覆盖文件工具（含 MultiEdit）与 Shell 通道（Bash / PowerShell / execute_command，含 Windows src\ 与多仓）
 *   4. 跨 Phase 契约文件保护: 锁定各阶段核心契约仅在对应 Phase 可写（Phase 3 放行 tapd-writeback.js 与 harness.js amend-scope）
 *   5. 全量留痕: 每次拒绝写入 debug.jsonl (kind='hook_decision')
 *
 * @module guard-hook
 */

const fs = require('fs')
const path = require('path')
const { readStdin, runHook, WRITE_TOOLS, SHELL_TOOLS } = require('../lib/hook-runner')
const { ARTIFACT, ACTIVE_STORY_FILE } = require('../lib/artifacts')

/** 即使无 .active-story 也必须进入完整守卫检查的受保护文件名 */
const ALWAYS_GUARDED_NAMES = [
  ARTIFACT.E2E_STATE,
  '.active-story',
  ARTIFACT.OPEN_QUESTIONS,
  ARTIFACT.STORY_INFO
]

/**
 * 极速放行（Fast-Path）：
 * 当当前项目不存在 .active-story 且本次 tool_input 完全不涉及受保护计划文件名时，
 * 直接输出 { continue: true } 并退出，避免在非 Harness 项目高频调用 Bash/Edit 时加载重型模块。
 */
function tryFastPathAllow () {
  const stdinData = readStdin()
  if (!stdinData.trim()) {
    console.log(JSON.stringify({ continue: true }))
    process.exit(0)
  }

  let raw = {}
  try {
    raw = JSON.parse(stdinData)
  } catch (e) {
    console.log(JSON.stringify({ continue: true }))
    process.exit(0)
  }

  const toolName = raw.tool_name || ''
  if (!WRITE_TOOLS.includes(toolName) && !SHELL_TOOLS.includes(toolName)) {
    console.log(JSON.stringify({ continue: true }))
    process.exit(0)
  }

  if (!fs.existsSync(ACTIVE_STORY_FILE) && !ALWAYS_GUARDED_NAMES.some(name => stdinData.includes(name))) {
    console.log(JSON.stringify({ continue: true }))
    process.exit(0)
  }

  return stdinData
}

const preReadStdin = tryFastPathAllow()

const { HARNESS_CMD, toPosix } = require('../lib/paths')
const { isSrcFile } = require('../lib/repos')
const { readActiveStory, readStateFile, isWorkflowTerminal } = require('../lib/story-state')
const { getPhaseName } = require('../lib/phases')
const debugLog = require('../lib/debug-log')

const TAPD_WB_CMD = `node "${toPosix(path.resolve(__dirname, '..', 'services', 'tapd-writeback.js'))}"`

/** 受保护的状态/指针文件 */
const PROTECTED_STATE_FILES = [ARTIFACT.E2E_STATE, '.active-story']

/** 跨 Phase 契约文件写权限表（文件名 → 允许直接写入的 Phase 列表） */
const CONTRACT_WRITE_PHASES = {
  [ARTIFACT.ACCEPTANCE_CRITERIA]: [0],
  [ARTIFACT.REQUIREMENT_ANALYSIS]: [0],
  [ARTIFACT.BUG_LIST]: [0],
  [ARTIFACT.TASK_DAG_JSON]: [1],
  [ARTIFACT.TASK_DAG_DOC]: [1],
  [ARTIFACT.FIGMA_FRAME_INVENTORY]: [1],
  [ARTIFACT.CODE_REVIEW]: [3],
  [ARTIFACT.GIT_SUBMIT]: [4]
}

/** shell 写意图模式（含重定向、Node fs 同步/异步写入、sed/perl/python、文件操作、PowerShell 写入） */
const WRITE_PATTERNS = [
  /(?:^|[^0-9])>\s*\S+/,
  /(?:writeFile|appendFile)(?:Sync)?\s*\(|createWriteStream/i,
  /\bsed\b[^|]*-i/i,
  /\bperl\b[^|]*-[a-z]*i/i,
  /\bpython3?\b[^|]*\bopen\s*\([^)]*['"][wa]/i,
  /\b(?:rm|mv|cp|del|move|copy|touch|truncate)\b/i,
  /\btee\b/i,
  /\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content)\b/i
]

/** 针对 src/ 额外拦截的写命令（破坏性 git 命令 + eslint --fix） */
const SRC_EXTRA_WRITE_RE = /\bgit\s+(?:checkout|restore|apply|clean|reset|rm|mv|revert|cherry-pick)\b|\beslint\b[^|]*--fix\b/i

/** 切换进 src/ 目录的命令模式（用于防范 `cd src && echo x > App.vue` 绕过） */
const CD_INTO_SRC_RE = /^\s*(?:cd|Set-Location|sl|pushd)\b[^\r\n]*(?:^|[\s"'\\/])src(?:[\\/]|["'\s]|$)/i

/** 切离 src/ 目录的命令模式 */
const CD_OTHER_RE = /^\s*(?:cd|Set-Location|sl|pushd|popd)\b/i

/** 纯只读命令前缀（避免 grep "a > b" src/foo.js 这类误杀） */
const READ_ONLY_CMD_RE = /^\s*(?:grep|rg|findstr|ls|dir|cat|type|head|tail|wc|git\s+(?:status|diff|log|show|blame|ls-files))\b/i

/** 锚定的授权脚本调用（不含 -e 注入与重定向） */
const AUTH_HARNESS_RE = /^\s*node\s+["']?[^"'\s;|&><]+[\\/]harness\.js["']?(?:\s|$)/i
const AUTH_CONFIRM_RE = /^\s*node\s+["']?[^"'\s;|&><]+[\\/]harness\.js["']?\s+confirm\b/i
const AUTH_AMEND_SCOPE_RE = /^\s*node\s+["']?[^"'\s;|&><]+[\\/]harness\.js["']?\s+amend-scope\b/i
const AUTH_TAPD_WB_RE = /^\s*node\s+["']?[^"'\s;|&><]+[\\/]tapd-writeback\.js["']?(?:\s|$)/i

function toNorm (p) {
  return String(p || '').replace(/\\/g, '/')
}

function extractStoryIdFromPath (s) {
  const m = /\.codebuddy[\\/]plans[\\/]([^\\/]+)/.exec(String(s || ''))
  return m ? m[1] : null
}

function isCleanAuthorized (segment, authRe) {
  if (!authRe.test(segment)) return false
  if (/(?:^|\s)-e(?:\s|$)/.test(segment)) return false
  if (/[><`]|(\$\()/.test(segment)) return false
  return true
}

function splitShellSegments (command) {
  // 同时切分 && / || / ; / 换行 / 单管道 |，防止 `cat foo | tee src/App.vue` 被段首 cat 误放行
  return String(command || '').split(/\s*(?:&&|\|\||\||;|\r?\n)\s*/).filter(Boolean)
}

function hasShellWriteIntent (segment) {
  if (READ_ONLY_CMD_RE.test(segment)) return false
  return WRITE_PATTERNS.some(re => re.test(segment))
}

function isProtectedStatePath (filePath) {
  const norm = toNorm(filePath)
  if (!norm.includes('.codebuddy/plans/')) return null
  for (const name of PROTECTED_STATE_FILES) {
    if (norm.endsWith('/' + name)) return name
  }
  return null
}

function isOpenQuestionsPath (filePath) {
  const norm = toNorm(filePath)
  return norm.includes('.codebuddy/plans/') && norm.endsWith('/' + ARTIFACT.OPEN_QUESTIONS)
}

function isStoryInfoPath (filePath) {
  const norm = toNorm(filePath)
  return norm.includes('.codebuddy/plans/') && norm.endsWith('/' + ARTIFACT.STORY_INFO)
}

function isStoryInfoLocked (storyId) {
  if (!storyId) return false
  const st = readStateFile(storyId)
  return Boolean(st && !st._parseError && !isWorkflowTerminal(st) && st.status !== 'archived')
}

function getActiveContext () {
  const active = readActiveStory()
  if (!active || !active.storyId) return null
  const state = readStateFile(active.storyId)
  if (!state || state._parseError) return null
  if (isWorkflowTerminal(state) || state.status === 'archived') return null
  return { storyId: active.storyId, phase: Number(state.phase), state }
}

function denyAndLog (storyId, payload, reason) {
  debugLog.record(storyId, 'hook_decision', {
    hook: 'guard.js',
    decision: 'deny',
    ...payload
  }, {
    source: 'guard.js',
    phase: payload.currentPhase != null ? payload.currentPhase : null
  })
  return { decision: 'deny', reason }
}

runHook('PreToolUse', ctx => {
  const { toolName, toolInput, filePaths } = ctx
  const isWriteTool = WRITE_TOOLS.includes(toolName)
  const isShellTool = SHELL_TOOLS.includes(toolName)
  if (!isWriteTool && !isShellTool) return { decision: 'allow' }

  const active = getActiveContext()

  // ─── A. 文件工具通道（Write / Edit / MultiEdit / write_to_file / replace_in_file / apply_patch） ──
  if (isWriteTool) {
    const writtenContent = toolName === 'apply_patch'
      ? String(toolInput.command || '')
      : (toolName === 'MultiEdit' && Array.isArray(toolInput.edits)
          ? toolInput.edits.map(e => String((e && (e.new_string || e.new_str || e.replacement)) || '')).join('\n')
          : String(toolInput.content || toolInput.new_str || toolInput.new_string || ''))

    for (const fp of filePaths) {
      // 1. 状态文件与激活指针保护（无条件生效）
      const protectedName = isProtectedStatePath(fp)
      if (protectedName) {
        return denyAndLog(
          extractStoryIdFromPath(fp) || (active && active.storyId),
          { channel: 'file-tool', reason: 'state_file_violation', tool: toolName, targetFile: protectedName, filePath: fp, currentPhase: active ? active.phase : null },
          `BLOCKED: 禁止直接写入 ${protectedName}。请改用工作流脚本操作状态，例如 ${HARNESS_CMD} status / next / advance / end。`
        )
      }

      // 2. open-questions.json 的 confirmation 字段写保护（防 AI 自答过门）
      if (isOpenQuestionsPath(fp) && /"confirmation"\s*:/.test(writtenContent)) {
        const sid = extractStoryIdFromPath(fp) || (active && active.storyId) || '<storyId>'
        return denyAndLog(
          extractStoryIdFromPath(fp) || (active && active.storyId),
          { channel: 'file-tool', reason: 'open_questions_confirmation_violation', tool: toolName, filePath: fp, currentPhase: active ? active.phase : null },
          `BLOCKED: 禁止直接向 open-questions.json 写入 confirmation 字段。拿到用户答复后请执行 ${HARNESS_CMD} confirm ${sid} --qid <Q-N> --answer "<用户原话>"（或 --accept / --accept-all）。`
        )
      }

      // 2.5 story-info.json 建流前允许写入；建流后（存在未归档/未终态 e2e-state.json）禁止直写，须走 refresh-input
      if (isStoryInfoPath(fp)) {
        const sid = extractStoryIdFromPath(fp) || (active && active.storyId)
        if (isStoryInfoLocked(sid)) {
          return denyAndLog(
            sid,
            { channel: 'file-tool', reason: 'story_info_locked', tool: toolName, targetFile: ARTIFACT.STORY_INFO, filePath: fp, currentPhase: active ? active.phase : null },
            `BLOCKED: 工作流已启动 (${sid})，禁止直接写入 story-info.json。如需补充或修改输入源，请执行 ${HARNESS_CMD} refresh-input ${sid}。`
          )
        }
      }

      // 以下规则仅在存在激活工作流时生效
      if (!active) continue

      // 3. 非 Phase 2 禁写 src/（传入 active.storyId 支持多仓 + conservative 保守拦截未注册副仓）
      if (active.phase !== 2 && isSrcFile(fp, active.storyId, { conservative: true })) {
        const nextCmd = active.phase < 2
          ? `请先完成当前阶段产出并通过 ${HARNESS_CMD} advance ${active.storyId} ${active.phase + 1} 推进到 Phase 2`
          : `如需改代码请先执行 ${HARNESS_CMD} fix-loop ${active.storyId} 或 ${HARNESS_CMD} rollback ${active.storyId} 2`
        return denyAndLog(
          active.storyId,
          { channel: 'file-tool', reason: 'src_write_outside_dev_phase', tool: toolName, filePath: fp, currentPhase: active.phase },
          `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止编辑 src/。${nextCmd}（退出工作流可执行 ${HARNESS_CMD} end）。`
        )
      }

      // 4. 跨 Phase 契约文件写保护
      const norm = toNorm(fp)
      const storyPrefix = `.codebuddy/plans/${active.storyId}/`
      const idx = norm.indexOf(storyPrefix)
      if (idx >= 0) {
        const rel = norm.slice(idx + storyPrefix.length)
        const fileName = path.posix.basename(rel)
        if (!rel.includes('/') && Object.prototype.hasOwnProperty.call(CONTRACT_WRITE_PHASES, fileName)) {
          const allowed = CONTRACT_WRITE_PHASES[fileName]
          if (!allowed.includes(active.phase)) {
            const extraHint = (fileName === ARTIFACT.TASK_DAG_JSON && active.phase === 3)
              ? `；Phase 3 补齐范围外文件请执行 ${HARNESS_CMD} amend-scope ${active.storyId} <files...>`
              : (fileName === ARTIFACT.BUG_LIST && active.phase === 3)
                  ? `；Phase 3 登记 TAPD 回写凭证请执行 ${TAPD_WB_CMD} ${active.storyId} --record <bugId> --kind fixed`
                  : ''
            return denyAndLog(
              active.storyId,
              { channel: 'file-tool', reason: 'cross_phase_contract_violation', tool: toolName, fileName, filePath: fp, currentPhase: active.phase, allowedPhases: allowed },
              `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止直接修改 ${fileName}（仅允许 Phase ${allowed.join('/')} 写入${extraHint}）。`
            )
          }
        }
      }
    }

    return { decision: 'allow' }
  }

  // ─── B. Shell 工具通道（Bash / PowerShell / execute_command） ──
  const command = String(toolInput.command || '')
  const segments = splitShellSegments(command)
  let inSrcDir = false

  for (const seg of segments) {
    if (CD_INTO_SRC_RE.test(seg)) {
      inSrcDir = true
      continue
    } else if (CD_OTHER_RE.test(seg)) {
      inSrcDir = false
    }

    // 1. 状态文件与激活指针保护
    const mentionedState = PROTECTED_STATE_FILES.find(pf => seg.includes(pf))
    if (mentionedState && !isCleanAuthorized(seg, AUTH_HARNESS_RE) && hasShellWriteIntent(seg)) {
      return denyAndLog(
        extractStoryIdFromPath(seg) || (active && active.storyId),
        { channel: 'shell', reason: 'state_file_violation', tool: toolName, command, targetFile: mentionedState, currentPhase: active ? active.phase : null },
        `BLOCKED: 禁止通过 shell 写入 ${mentionedState}。工作流状态只能通过 ${HARNESS_CMD} 更新。`
      )
    }

    // 2. open-questions.json 写保护（禁止 shell 绕过写入）
    if (seg.includes(ARTIFACT.OPEN_QUESTIONS) &&
        !isCleanAuthorized(seg, AUTH_CONFIRM_RE) &&
        !isCleanAuthorized(seg, AUTH_HARNESS_RE) &&
        hasShellWriteIntent(seg)) {
      const sid = extractStoryIdFromPath(seg) || (active && active.storyId) || '<storyId>'
      return denyAndLog(
        extractStoryIdFromPath(seg) || (active && active.storyId),
        { channel: 'shell', reason: 'open_questions_shell_violation', tool: toolName, command, currentPhase: active ? active.phase : null },
        `BLOCKED: 禁止通过 shell 修改 open-questions.json。用户确认请执行 ${HARNESS_CMD} confirm ${sid} --qid <Q-N> --answer "<用户原话>"（或 --accept / --accept-all）。`
      )
    }

    // 2.5 story-info.json 建流后禁止通过 shell 直写
    if (seg.includes(ARTIFACT.STORY_INFO) &&
        !isCleanAuthorized(seg, AUTH_HARNESS_RE) &&
        hasShellWriteIntent(seg)) {
      const sid = extractStoryIdFromPath(seg) || (active && active.storyId)
      if (isStoryInfoLocked(sid)) {
        return denyAndLog(
          sid,
          { channel: 'shell', reason: 'story_info_locked', tool: toolName, command, targetFile: ARTIFACT.STORY_INFO, currentPhase: active ? active.phase : null },
          `BLOCKED: 工作流已启动 (${sid})，禁止通过 shell 修改 story-info.json。如需变更输入源，请执行 ${HARNESS_CMD} refresh-input ${sid}。`
        )
      }
    }

    if (!active) continue

    // 3. 非 Phase 2 禁写 src/（兼容 Unix / 与 Windows \、管道、PowerShell、cd src 上下文、破坏性 git 与 eslint --fix）
    const targetsSrc = (/(?:^|[\s"'\\/])src[\\/]/i.test(seg) || inSrcDir) && !seg.includes('.codebuddy')
    if (active.phase !== 2 &&
        targetsSrc &&
        !isCleanAuthorized(seg, AUTH_HARNESS_RE) &&
        (hasShellWriteIntent(seg) || SRC_EXTRA_WRITE_RE.test(seg))) {
      const nextCmd = active.phase < 2
        ? `请先推进到 Phase 2（${HARNESS_CMD} advance ${active.storyId} ${active.phase + 1}）`
        : `如需改代码请先执行 ${HARNESS_CMD} fix-loop ${active.storyId} 或 ${HARNESS_CMD} rollback ${active.storyId} 2`
      return denyAndLog(
        active.storyId,
        { channel: 'shell', reason: 'src_write_outside_dev_phase', tool: toolName, command, currentPhase: active.phase },
        `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止通过 shell 修改 src/。${nextCmd}（退出工作流可执行 ${HARNESS_CMD} end）。`
      )
    }

    // 4. 跨 Phase 契约文件保护（shell 通道）
    for (const [fileName, allowed] of Object.entries(CONTRACT_WRITE_PHASES)) {
      if (!seg.includes(fileName)) continue
      if (allowed.includes(active.phase)) continue
      // 授权脚本放行
      if (isCleanAuthorized(seg, AUTH_HARNESS_RE)) continue
      if (fileName === ARTIFACT.BUG_LIST && active.phase === 3 && isCleanAuthorized(seg, AUTH_TAPD_WB_RE)) continue
      if (fileName === ARTIFACT.TASK_DAG_JSON && active.phase === 3 && isCleanAuthorized(seg, AUTH_AMEND_SCOPE_RE)) continue
      if (hasShellWriteIntent(seg)) {
        const extraHint = (fileName === ARTIFACT.TASK_DAG_JSON && active.phase === 3)
          ? `；补齐范围请执行 ${HARNESS_CMD} amend-scope ${active.storyId} <files...>`
          : (fileName === ARTIFACT.BUG_LIST && active.phase === 3)
              ? `；登记回写凭证请执行 ${TAPD_WB_CMD} ${active.storyId} --record <bugId> --kind fixed`
              : ''
        return denyAndLog(
          active.storyId,
          { channel: 'shell', reason: 'cross_phase_contract_violation', tool: toolName, command, fileName, currentPhase: active.phase },
          `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止通过 shell 修改 ${fileName}（仅允许 Phase ${allowed.join('/')} 写入${extraHint}）。`
        )
      }
    }
  }

  return { decision: 'allow' }
}, { stdinData: preReadStdin })
