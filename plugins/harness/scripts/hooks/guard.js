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

const path = require('path')
const { runHook, WRITE_TOOLS, SHELL_TOOLS } = require('../lib/hook-runner')
const { ARTIFACT } = require('../lib/artifacts')
const { isSrcFile } = require('../lib/repos')
const { readActiveStory, readStateFile, isWorkflowTerminal } = require('../lib/story-state')
const { getPhaseName } = require('../lib/phases')
const debugLog = require('../lib/debug-log')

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

/** shell 写意图模式（含重定向、Node fs 同步/异步写入、sed、文件操作、PowerShell 写入） */
const WRITE_PATTERNS = [
  /(?:^|[^0-9])>\s*\S+/,
  /(?:writeFile|appendFile)(?:Sync)?\s*\(|createWriteStream/i,
  /\bsed\b[^|]*-i/i,
  /\b(?:rm|mv|cp|del|move|copy)\b/i,
  /\btee\b/i,
  /Set-Content|Add-Content|Out-File/i
]

/** 针对 src/ 额外拦截的破坏性 git 写命令 */
const SRC_GIT_WRITE_RE = /\bgit\s+(?:checkout|restore|apply|clean|reset|rm|mv)\b/i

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
  return String(command || '').split(/\s*(?:&&|\|\||;|\r?\n)\s*/).filter(Boolean)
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

function getActiveContext () {
  const active = readActiveStory()
  if (!active || !active.storyId) return null
  const state = readStateFile(active.storyId)
  if (!state || state._parseError) return null
  if (isWorkflowTerminal(state) || state.status === 'archived') return null
  return { storyId: active.storyId, phase: Number(state.phase), state }
}

function denyAndLog (storyId, payload, decision) {
  debugLog.record(storyId, 'hook_decision', {
    hook: 'guard.js',
    decision: 'deny',
    ...payload
  })
  return { decision: 'deny', ...decision }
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
          { channel: 'file-tool', reason: 'state_file_violation', tool: toolName, targetFile: protectedName, filePath: fp },
          {
            stopReason: `BLOCKED: 禁止直接写入 ${protectedName}。工作流状态只能通过 harness.js 脚本更新。`,
            reason: `State file protection: ${protectedName} can only be updated by harness.js`
          }
        )
      }

      // 2. open-questions.json 的 confirmation 字段写保护（防 AI 自答过门）
      if (isOpenQuestionsPath(fp) && /"confirmation"\s*:/.test(writtenContent)) {
        return denyAndLog(
          extractStoryIdFromPath(fp) || (active && active.storyId),
          { channel: 'file-tool', reason: 'open_questions_confirmation_violation', tool: toolName, filePath: fp },
          {
            stopReason: 'BLOCKED: 禁止直接向 open-questions.json 写入 confirmation 字段。用户确认后必须通过 harness.js confirm 落账。',
            reason: 'open-questions confirmation can only be written via harness.js confirm'
          }
        )
      }

      // 以下规则仅在存在激活工作流时生效
      if (!active) continue

      // 3. 非 Phase 2 禁写 src/（传入 active.storyId 支持多仓 + conservative 保守拦截未注册副仓）
      if (active.phase !== 2 && isSrcFile(fp, active.storyId, { conservative: true })) {
        return denyAndLog(
          active.storyId,
          { channel: 'file-tool', reason: 'src_write_outside_dev_phase', tool: toolName, filePath: fp, currentPhase: active.phase },
          {
            stopReason: `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止编辑 src/。必须先通过 harness.js advance 推进到 Phase 2 代码开发阶段。`,
            reason: `HARNESS MODE: cannot edit src/ during Phase ${active.phase}`
          }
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
              ? '（Phase 3 补齐范围外文件请使用 harness.js amend-scope）'
              : (fileName === ARTIFACT.BUG_LIST && active.phase === 3)
                  ? '（Phase 3 登记回写凭证请使用 tapd-writeback.js --record）'
                  : ''
            return denyAndLog(
              active.storyId,
              { channel: 'file-tool', reason: 'cross_phase_contract_violation', tool: toolName, fileName, filePath: fp, currentPhase: active.phase, allowedPhases: allowed },
              {
                stopReason: `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止直接修改 ${fileName}（仅允许 Phase ${allowed.join('/')} 写入）${extraHint}。`,
                reason: `Cross-phase contract protection: ${fileName} locked in Phase ${active.phase}`
              }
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

  for (const seg of segments) {
    // 1. 状态文件与激活指针保护
    const mentionedState = PROTECTED_STATE_FILES.find(pf => seg.includes(pf))
    if (mentionedState && !isCleanAuthorized(seg, AUTH_HARNESS_RE) && hasShellWriteIntent(seg)) {
      return denyAndLog(
        extractStoryIdFromPath(seg) || (active && active.storyId),
        { channel: 'shell', reason: 'state_file_violation', tool: toolName, command, targetFile: mentionedState },
        {
          stopReason: `BLOCKED: 禁止通过 shell 命令写入 ${mentionedState}。工作流状态只能通过 harness.js 脚本更新。`,
          reason: `State file protection (shell): ${mentionedState} can only be mutated by harness.js`
        }
      )
    }

    // 2. open-questions.json 写保护（禁止 shell 绕过写入）
    if (seg.includes(ARTIFACT.OPEN_QUESTIONS) &&
        !isCleanAuthorized(seg, AUTH_CONFIRM_RE) &&
        !isCleanAuthorized(seg, AUTH_HARNESS_RE) &&
        hasShellWriteIntent(seg)) {
      return denyAndLog(
        extractStoryIdFromPath(seg) || (active && active.storyId),
        { channel: 'shell', reason: 'open_questions_shell_violation', tool: toolName, command },
        {
          stopReason: 'BLOCKED: 禁止通过 shell 修改 open-questions.json。用户确认请使用 harness.js confirm。',
          reason: 'open-questions shell write blocked'
        }
      )
    }

    if (!active) continue

    // 3. 非 Phase 2 禁写 src/（兼容 Unix / 与 Windows \，拦截 fs 写入、重定向、mv/cp/rm/del 及破坏性 git 命令）
    if (active.phase !== 2 &&
        /(?:^|[\s"'\\/])src[\\/]/i.test(seg) &&
        !seg.includes('.codebuddy') &&
        !isCleanAuthorized(seg, AUTH_HARNESS_RE) &&
        (hasShellWriteIntent(seg) || SRC_GIT_WRITE_RE.test(seg))) {
      return denyAndLog(
        active.storyId,
        { channel: 'shell', reason: 'src_write_outside_dev_phase', tool: toolName, command, currentPhase: active.phase },
        {
          stopReason: `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止通过 shell 修改 src/。`,
          reason: `HARNESS MODE (shell): cannot modify src/ during Phase ${active.phase}`
        }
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
        return denyAndLog(
          active.storyId,
          { channel: 'shell', reason: 'cross_phase_contract_violation', tool: toolName, command, fileName, currentPhase: active.phase },
          {
            stopReason: `BLOCKED: 当前处于 Phase ${active.phase} (${getPhaseName(active.phase)})，禁止通过 shell 修改 ${fileName}。`,
            reason: `Cross-phase contract protection (shell): ${fileName} locked in Phase ${active.phase}`
          }
        )
      }
    }
  }

  return { decision: 'allow' }
})
