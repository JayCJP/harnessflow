#!/usr/bin/env node
/**
 * session-start.js — 会话启动时注入活跃工作流索引卡（极简只读）
 *
 * @module session-start-hook
 */

const { readStdin } = require('../lib/stdin')
const { findActiveWorkflows, readActiveStory } = require('../lib/story-state')
const { getPhaseName } = require('../lib/phases')
const { checkOpenQuestions } = require('../lib/contracts')

function buildAdditionalContext (activePointer, workflowResults) {
  if (workflowResults.length === 0) {
    return '✅ 无活跃工作流。正常服务用户请求。'
  }

  const MAX_LISTED = 5
  const lines = [
    '⛔ 核心约束:',
    '1. 禁止直接修改 e2e-state.json / .active-story，推进与状态变更统一走 harness.js',
    '2. 非 Phase 2 禁止修改 src/（guard.js 会拦截）；主 Agent 不亲自写业务代码',
    '3. open-questions.json 的 confirmation 仅由 harness.js confirm 在用户确认后写入',
    ''
  ]

  const sorted = [...workflowResults].sort((a, b) =>
    String(b.state.updatedAt || '').localeCompare(String(a.state.updatedAt || ''))
  )

  lines.push(`⚡ 活跃工作流（${workflowResults.length} 个${activePointer ? `，当前锁定: ${activePointer.storyId}` : ''}）:`)
  for (let i = 0; i < Math.min(sorted.length, MAX_LISTED); i++) {
    const { storyId, state, pendingCount } = sorted[i]
    const lockTag = activePointer && activePointer.storyId === storyId ? ' [ACTIVE]' : ''
    const bits = [
      `${storyId}${lockTag} 「${state.title || '未知'}」`,
      `Phase ${state.phase}(${getPhaseName(state.phase)})`,
      state.status
    ]
    if (pendingCount > 0) bits.push(`⛔ 待用户确认 ${pendingCount} 项`)
    lines.push(`${i + 1}. ${bits.join(' · ')}`)
  }
  if (sorted.length > MAX_LISTED) {
    lines.push(`… 另有 ${sorted.length - MAX_LISTED} 个未列出（执行 harness.js status 查看全部）`)
  }

  lines.push('')
  lines.push('→ 续跑指令: node ${CLAUDE_PLUGIN_ROOT}/scripts/commands/harness.js next <storyId>')
  return lines.join('\n')
}

function main () {
  try { readStdin() } catch (e) { /* 忽略空 stdin */ }

  const activePointer = readActiveStory()
  const activeWorkflows = findActiveWorkflows()
  const workflowResults = activeWorkflows.map(wf => {
    const oq = wf.state.phase === 0 ? checkOpenQuestions(wf.storyId) : { exists: false, allResolved: true, unresolved: [] }
    return {
      storyId: wf.storyId,
      state: wf.state,
      pendingCount: (oq.exists && !oq.allResolved) ? oq.unresolved.length : 0
    }
  })

  const output = {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: buildAdditionalContext(activePointer, workflowResults)
    }
  }
  console.log(JSON.stringify(output))
}

main()
