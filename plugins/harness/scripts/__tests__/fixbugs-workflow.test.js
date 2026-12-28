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
const { readStateFile } = require(path.join(SCRIPTS_DIR, 'lib/story-state'))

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

// ── 2. story-info 缺参回退 + bug-list 分诊 + 前端排期边界 ──
section('2. fixbugs 分诊门控 + 排期边界 + story-info 缺参回退')

const inputFile = path.join(sandbox.root, 'fb-in.json')
fs.writeFileSync(inputFile, JSON.stringify({
  mode: 'fixbugs',
  sources: { tapdUrl: 'https://tapd.cn/1', workspaceId: '100', storyIdInTapd: '200', owner: 'Alice' }
}))
const r1 = harness.startWorkflow({ storyId: 'FB-1', title: '修弹窗 Bug', inputFile })
ok('fixbugs --input 启动成功', r1.ok)

const dir1 = sandbox.storyDir('FB-1')
// 模拟二轮 story-input 省略 tapd 三要素，验证从 story-info.json 补缺提示
fs.writeFileSync(path.join(dir1, 'story-input.json'), JSON.stringify({ mode: 'fixbugs', sources: { owner: 'Alice' } }))
const p0 = buildAgentPrompt({ storyId: 'FB-1', targetPhase: 0 })
ok('Phase 0 prompt 注入 story-info 缺参回退提示', p0.agentPrompt.includes('story-info.json'))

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

harness.endWorkflow()
summarize(sandbox)
