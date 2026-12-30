#!/usr/bin/env node
/**
 * fixbugs-workflow.test.js — fixbugs 模式核心流转回归测试
 */

const fs = require('fs')
const path = require('path')
const { makeSandbox, ok, section, summarize } = require('./_helpers')

const sandbox = makeSandbox('harness-v2-fixbugs-')
const SCRIPTS_DIR = path.join(__dirname, '..')
const harness = require(path.join(SCRIPTS_DIR, 'commands', 'harness'))
const policy = require(path.join(SCRIPTS_DIR, 'services', 'policy'))
const { buildAgentPrompt } = require(path.join(SCRIPTS_DIR, 'services', 'prompt-builder'))
const { readStateFile, readStoryInfo } = require(path.join(SCRIPTS_DIR, 'lib/story-state'))

// ── 1. 0 条缺陷命中直接结束 ──
section('1. fixbugs 0 条缺陷命中 → terminal(no_bugs_matched)')

const r0 = harness.startWorkflow({ storyId: 'FB-ZERO', title: '空缺陷', mode: 'fixbugs' })
ok('fixbugs 建流成功且免原型/免 Figma 硬门控', r0.ok && !r0.prototypeRequired && !r0.hasFigmaDesign)

const dir0 = sandbox.storyDir('FB-ZERO')
fs.writeFileSync(path.join(dir0, 'requirement-analysis.md'), '# 无缺陷\n')
fs.writeFileSync(path.join(dir0, 'acceptance-criteria.json'), JSON.stringify({ criteria: [{ id: 'AC-1', description: '无' }] }))
fs.writeFileSync(path.join(dir0, 'open-questions.json'), JSON.stringify({ questions: [] }))
fs.writeFileSync(path.join(dir0, 'bug-list.json'), JSON.stringify({ bugs: [] }))

const n0 = harness.nextStep('FB-ZERO')
ok('bugs=[] -> next 直接返回 terminal / no_bugs_matched', n0.status === 'terminal' && n0.recovery.type === 'no_bugs_matched')
harness.endWorkflow()

// ── 2. 预置 story-info.json 直接建流 + 归档复跑自动继承 sources + 前端排期边界 ──
section('2. fixbugs 分诊门控 + 排期边界 + story-info 跨轮合并继承')

const dir1 = sandbox.storyDir('FB-1')
fs.mkdirSync(dir1, { recursive: true })
// 新方案：主 Agent 直接写 story-info.json 再调用 start（无需 story-input.json + --input）
fs.writeFileSync(path.join(dir1, 'story-info.json'), JSON.stringify({
  mode: 'fixbugs',
  sources: { tapdUrl: 'https://tapd.cn/1', workspaceId: '100', storyIdInTapd: '200', owner: 'Alice' }
}))
const r1 = harness.startWorkflow({ storyId: 'FB-1', title: '修弹窗 Bug' })
ok('预置 story-info.json 直接 start 成功（自动识别 mode=fixbugs）', r1.ok && r1.mode === 'fixbugs')

const p0 = buildAgentPrompt({ storyId: 'FB-1', targetPhase: 0 })
ok('Phase 0 prompt 指向 story-info.json', p0.agentPrompt.includes('story-info.json'))

fs.writeFileSync(path.join(dir1, 'requirement-analysis.md'), '# 需求\nBug #1218765\n')
fs.writeFileSync(path.join(dir1, 'acceptance-criteria.json'), JSON.stringify({ criteria: [{ id: 'AC-1', description: 'Bug #1218765 修复' }] }))
fs.writeFileSync(path.join(dir1, 'open-questions.json'), JSON.stringify({ questions: [] }))
fs.writeFileSync(path.join(dir1, 'bug-list.json'), JSON.stringify({
  bugs: [
    { bugId: '1218765', title: '弹窗关闭未重置', status: 'new', category: 'frontend', commentCount: 1, commentDigest: 'H5 复现' },
    { bugId: '1218799', title: '接口返回 500', status: 'new', category: 'backend', commentCount: 0 }
  ]
}))

ok('fixbugs Phase 0→1 门控通过', harness.advancePhase('FB-1', 1).exitCode === 0)

// Phase 1：校验 12187651 不会误匹配 1218765
fs.writeFileSync(path.join(dir1, 'task-dag.md'), '# DAG\n')
fs.writeFileSync(path.join(dir1, 'task-dag.json'), JSON.stringify({
  tasks: [{ id: 'task-01', title: '修复 Bug #12187651', files: ['src/Modal.vue'], acceptanceCriteria: ['AC-1'] }]
}))
const g1 = policy.runGateCheck('FB-1', 1, readStateFile('FB-1'))
ok('更长编号 12187651 不误判为已排期 1218765', g1.blockers.some(b => b.type === 'bug_not_scheduled'))

fs.writeFileSync(path.join(dir1, 'task-dag.json'), JSON.stringify({
  tasks: [{ id: 'task-01', bugId: '1218765', title: '修复弹窗重置', files: ['src/Modal.vue'], acceptanceCriteria: ['AC-1'] }]
}))
ok('正确承接前端 Bug 后 Phase 1→2 门控通过', harness.advancePhase('FB-1', 2).exitCode === 0)

// 强制归档后用仅含 owner 的第二轮输入复跑，验证自动继承 tapdUrl/workspaceId/storyIdInTapd
harness.archiveStory('FB-1', { force: true })
const r2In = path.join(sandbox.root, 'fb-r2.json')
fs.writeFileSync(r2In, JSON.stringify({ mode: 'fixbugs', sources: { owner: 'Bob' } }))
const r2 = harness.startWorkflow({ storyId: 'FB-1', title: '修弹窗 Bug R2', inputFile: r2In })
const infoR2 = readStoryInfo('FB-1')
ok('二轮复跑脚本层自动合并继承 tapd 三要素并更新 owner',
  r2.ok && r2.round === 2 &&
  infoR2?.sources?.tapdUrl === 'https://tapd.cn/1' &&
  infoR2?.sources?.workspaceId === '100' &&
  infoR2?.sources?.storyIdInTapd === '200' &&
  infoR2?.sources?.owner === 'Bob')

harness.endWorkflow()
summarize(sandbox)
