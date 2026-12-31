/**
 * hook-runner.js — Hook 输入解析与决策输出的统一运行器
 *
 * 职责:
 *   - 读 stdin（Windows 兼容）、解析 hook 事件 JSON，异常一律降级为放行
 *   - 归一化工具调用信息: tool_name / tool_input / apply_patch 补丁内的文件路径
 *   - 把 handler 返回的决策渲染成宿主要求的 JSON 并设置退出码
 *
 * 用法:
 *   const { runHook } = require('../lib/hook-runner')
 *
 *   runHook('PreToolUse', ctx => {
 *     if (!WRITE_TOOLS.includes(ctx.toolName)) return { decision: 'allow' }
 *     if (违规) {
 *       return {
 *         decision: 'deny',
 *         reason: 'BLOCKED: 给 AI 看的完整原因与下一步正确命令'
 *       }
 *     }
 *     return { decision: 'allow' }
 *   })
 *
 * 输出协议（同时兼容 Claude Code 与 CodeBuddy Code）:
 *   - **放行（allow）**: exit 0，stdout 输出 `{ "continue": true }`（仅带 additionalContext 时附
 *     `hookSpecificOutput`），绝不返回 `permissionDecision: "allow"` 以免绕过宿主正常权限流。
 *     空 stdin、非 JSON stdin、handler 抛异常一律放行（Fail-Open，绝不卡死主流程）。
 *   - **拒绝（deny）**:
 *     1. 默认以 `exit 2` 退出（全版本宿主强拦截），`stderr` 输出面向 AI 的完整中文原因与纠偏命令（Claude Code `exit 2` 协议主反馈通道，该退出码下 Claude Code 会忽略 `stdout`），并同步保留标准 `hookSpecificOutput` JSON 供兼容宿主读取（**不设 `continue: false`**）；
 *     2. 若设置 `HARNESS_HOOK_EXIT_MODE=json`，则走 Claude Code 结构化 JSON 通道：仅向 `stdout` 输出 `{ hookSpecificOutput: { hookEventName, permissionDecision: 'deny', permissionDecisionReason } }` 并以 `exit 0` 退出（不额外打印 `stderr`）。
 *   - 只依赖 node 内建与零依赖底座（stdin.js），可被任何 hook 安全引用。
 *
 * @module hook-runner
 */

const { readStdin } = require('./stdin')

/** apply_patch 补丁文本里的文件路径行 */
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm

/** 会写文件的工具名（含 CodeBuddy 与 Claude Code 两套命名） */
const WRITE_TOOLS = ['write_to_file', 'replace_in_file', 'apply_patch', 'Write', 'Edit', 'MultiEdit']

/** 走 shell 通道的工具名（含 Windows PowerShell） */
const SHELL_TOOLS = ['Bash', 'PowerShell', 'execute_command']

/**
 * 从 apply_patch 的 command 文本里提取涉及的文件路径
 * @param {Object} toolInput - 工具入参
 * @param {string} toolName - 工具名，非 apply_patch 时返回空数组
 * @returns {string[]} 补丁涉及的文件路径
 */
function extractPatchPaths (toolInput, toolName) {
  if (toolName !== 'apply_patch') return []
  const text = String((toolInput && toolInput.command) || '')
  if (!text) return []
  return [...text.matchAll(PATCH_FILE_RE)].map(m => m[1].trim())
}

/** 输出放行决策并退出 */
function emitAllow (eventName, additionalContext) {
  if (additionalContext) {
    console.log(JSON.stringify({
      continue: true,
      hookSpecificOutput: { hookEventName: eventName, additionalContext }
    }))
  } else {
    console.log(JSON.stringify({ continue: true }))
  }
  process.exit(0)
}

/** 输出拒绝决策并退出（双通道兼容 Claude Code 与 CodeBuddy Code） */
function emitDeny (eventName, d) {
  const feedback = d.reason || d.stopReason || 'BLOCKED: denied by harness hook'
  const out = {
    hookSpecificOutput: {
      hookEventName: eventName,
      permissionDecision: 'deny',
      permissionDecisionReason: feedback
    }
  }

  // Claude Code `exit 0` 结构化 JSON 通道只解析 stdout，不输出冗余 stderr；
  // 默认 `exit 2` 兼容通道通过 stderr 回传原因（Claude Code 在 exit 2 下忽略 stdout，兼容宿主可读 stdout JSON）。
  if (process.env.HARNESS_HOOK_EXIT_MODE === 'json') {
    console.log(JSON.stringify(out))
    process.exit(0)
  }

  console.error(feedback)
  console.log(JSON.stringify(out))
  process.exit(2)
}

/**
 * 运行一个 hook：解析输入 → 交给 handler → 渲染决策 → 退出
 *
 * @param {string} eventName - hook 事件名（PreToolUse / SessionStart）
 * @param {(ctx: {
 *   event: string, raw: Object, toolName: string, toolInput: Object,
 *   patchPaths: string[], filePath: string, filePaths: string[]
 * }) => ({ decision: 'allow'|'deny', additionalContext?: string, reason?: string }|void)} handler
 *   返回决策；返回 undefined 视为放行。抛异常同样视为放行。
 * @param {{ stdinData?: string }} [opts] - 可选已读取的 stdin 字符串，避免调用方快路径后重复读 fd 0
 * @returns {never}
 */
function runHook (eventName, handler, opts = {}) {
  const stdinData = typeof opts.stdinData === 'string' ? opts.stdinData : readStdin()
  if (!stdinData.trim()) emitAllow(eventName)

  let raw = {}
  try {
    raw = JSON.parse(stdinData)
  } catch (e) {
    emitAllow(eventName)
  }

  const toolName = raw.tool_name || ''
  const toolInput = raw.tool_input || {}
  const patchPaths = extractPatchPaths(toolInput, toolName)
  // CodeBuddy 与 Claude Code 的路径字段名不同，两者都要认
  const single = toolInput.filePath || toolInput.file_path || ''
  const filePaths = patchPaths.length > 0 ? patchPaths : [single].filter(Boolean)

  let decision
  try {
    decision = handler({
      event: eventName,
      raw,
      toolName,
      toolInput,
      patchPaths,
      filePath: single,
      filePaths
    })
  } catch (e) {
    // handler 异常：放行。Hook 失效必须是"不拦"而不是"卡住主流程"
    emitAllow(eventName)
  }

  if (decision && decision.decision === 'deny') emitDeny(eventName, decision)
  emitAllow(eventName, decision && decision.additionalContext)
}

module.exports = {
  runHook,
  readStdin,
  extractPatchPaths,
  PATCH_FILE_RE,
  WRITE_TOOLS,
  SHELL_TOOLS
}
