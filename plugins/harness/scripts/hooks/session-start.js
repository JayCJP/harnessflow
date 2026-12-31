#!/usr/bin/env node
/**
 * session-start.js — 会话启动时注入活跃工作流索引卡（无活跃工作流时零噪音静默放行）
 *
 * @module session-start-hook
 */

const fs = require('fs')
const { readStdin } = require('../lib/stdin')
const { PLANS_DIR, HARNESS_CMD } = require('../lib/paths')
const { ACTIVE_STORY_FILE } = require('../lib/artifacts')

function isPointerStale (activePointer, readStateFile, isWorkflowTerminal) {
  if (!activePointer || !activePointer.storyId) return false
  const st = readStateFile(activePointer.storyId)
  return !st || Boolean(st._parseError) || isWorkflowTerminal(st) || st.status === 'archived'
}

function buildAdditionalContext (activePointer, stalePointer, workflowResults, deps) {
  if (workflowResults.length === 0 && !stalePointer) {
    return null
  }

  const { getStoryTitle, getPhaseName } = deps
  const lines = []
  if (stalePointer) {
    lines.push(`⚠️ 检测到陈旧激活指针 .active-story (${activePointer.storyId} 已完结/归档/不存在)，建议执行 ${HARNESS_CMD} end 清理。`)
    if (workflowResults.length === 0) return lines.join('\n')
    lines.push('')
  }

  const MAX_LISTED = 5
  lines.push(
    '⛔ 核心约束:',
    '1. 禁止直接修改 e2e-state.json / .active-story，推进与状态变更统一走 harness.js',
    '2. 非 Phase 2 禁止修改 src/（guard.js 会拦截）；主 Agent 不亲自写业务代码',
    '3. open-questions.json 的 confirmation 仅由 harness.js confirm 在用户确认后写入',
    ''
  )

  const sorted = [...workflowResults].sort((a, b) =>
    String(b.state.updatedAt || '').localeCompare(String(a.state.updatedAt || ''))
  )

  const lockHeader = activePointer && !stalePointer ? `，当前锁定: ${activePointer.storyId}` : ''
  lines.push(`⚡ 活跃工作流（${workflowResults.length} 个${lockHeader}）:`)
  for (let i = 0; i < Math.min(sorted.length, MAX_LISTED); i++) {
    const { storyId, state, pendingCount } = sorted[i]
    const lockTag = activePointer && !stalePointer && activePointer.storyId === storyId ? ' [ACTIVE]' : ''
    const bits = [
      `${storyId}${lockTag} 「${getStoryTitle(storyId) || '未知'}」`,
      `Phase ${state.phase}(${getPhaseName(state.phase)})`,
      state.status
    ]
    if (pendingCount > 0) bits.push(`⛔ 待用户确认 ${pendingCount} 项`)
    lines.push(`${i + 1}. ${bits.join(' · ')}`)
  }
  if (sorted.length > MAX_LISTED) {
    lines.push(`… 另有 ${sorted.length - MAX_LISTED} 个未列出（执行 ${HARNESS_CMD} status 查看全部）`)
  }

  const targetId = (activePointer && !stalePointer) ? activePointer.storyId : sorted[0].storyId
  lines.push('')
  lines.push(`→ 续跑指令: ${HARNESS_CMD} next ${targetId}`)
  return lines.join('\n')
}

function main () {
  try { readStdin() } catch (e) { /* 忽略空 stdin */ }

  try {
    // 非 Harness 项目快速静默放行，不加载工作流状态与契约校验模块
    if (!fs.existsSync(PLANS_DIR) && !fs.existsSync(ACTIVE_STORY_FILE)) {
      console.log(JSON.stringify({ continue: true }))
      return
    }

    const { findActiveWorkflows, readActiveStory, readStateFile, isWorkflowTerminal, getStoryTitle } = require('../lib/story-state')
    const { getPhaseName } = require('../lib/phases')
    const { checkOpenQuestions } = require('../lib/contracts')

    const activePointer = readActiveStory()
    const stalePointer = isPointerStale(activePointer, readStateFile, isWorkflowTerminal)
    const activeWorkflows = findActiveWorkflows()
    const workflowResults = activeWorkflows.map(wf => {
      const oq = wf.state.phase === 0 ? checkOpenQuestions(wf.storyId) : { exists: false, allResolved: true, unresolved: [] }
      return {
        storyId: wf.storyId,
        state: wf.state,
        pendingCount: (oq.exists && !oq.allResolved) ? oq.unresolved.length : 0
      }
    })

    const additionalContext = buildAdditionalContext(
      activePointer,
      stalePointer,
      workflowResults,
      { getStoryTitle, getPhaseName }
    )
    if (!additionalContext) {
      console.log(JSON.stringify({ continue: true }))
      return
    }

    console.log(JSON.stringify({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext
      }
    }))
  } catch (e) {
    // SessionStart 统一 Fail-Open，避免状态损坏或权限异常阻断宿主会话启动
    console.log(JSON.stringify({ continue: true }))
  }
}

main()
