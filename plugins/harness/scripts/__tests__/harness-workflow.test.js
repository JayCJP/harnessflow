#!/usr/bin/env node
/**
 * harness-workflow.test.js — V2 5-Phase 核心工作流端到端回归测试
 *
 * 覆盖:
 *   1. start --input 强校验（typo/非数组/mode 冲突 fail-closed，不写 .active-story）
 *   2. 单例锁与 end/status
 *   3. run 模式 0→1→2→3→4→5 全链路（含 open-questions confirm + 裁决投影 + Figma + batches + fix-loop + amend-scope + git-submit + 自动解锁）
 *   4. advance 越界/倒退/跳相阻断 + rollback 归档与重置预算
 *   5. archive / restore / list / archive-status 与归档后同 storyId 复跑（tapd-bug-cron 兼容）
 *   6. --bypass 热修复模式跳过范围审计
 */

const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { makeSandbox, ok, section, summarize } = require('./_helpers')

const sandbox = makeSandbox('harness-v2-flow-')
const SCRIPTS_DIR = path.join(__dirname, '..')
const HARNESS_JS = path.join(SCRIPTS_DIR, 'commands', 'harness.js')

const harness = require(HARNESS_JS)
const { readStateFile, readActiveStory, readStoryInfo, isWorkflowTerminal } = require(path.join(SCRIPTS_DIR, 'lib/story-state'))
const debugLog = require(path.join(SCRIPTS_DIR, 'lib/debug-log'))

function runCli (args) {
  const r = spawnSync(process.execPath, [HARNESS_JS, ...args], {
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

// ── 1. start --input / 预置 story-info.json 强校验 ──
section('1. start --input / 预置 story-info.json 原生底线校验（fail-closed）')

const badInput1 = path.join(sandbox.root, 'bad-typo.json')
fs.writeFileSync(badInput1, JSON.stringify({ mode: 'run', sources: { figmaUrl: 'https://figma.com/x' } }))
const rBad1 = runCli(['start', 'S-BAD1', '测试', '--input', badInput1])
ok('figmaUrl 单数拼写错键 -> exit 1', rBad1.status === 1 && !rBad1.json.ok)
ok('失败时不写 .active-story', readActiveStory() === null)

const badInput2 = path.join(sandbox.root, 'bad-arr.json')
fs.writeFileSync(badInput2, JSON.stringify({ mode: 'run', sources: { figmaUrls: 'https://figma.com/x' } }))
ok('figmaUrls 非数组 -> exit 1', runCli(['start', 'S-BAD2', '测试', '--input', badInput2]).status === 1)

const conflictInput = path.join(sandbox.root, 'conflict.json')
fs.writeFileSync(conflictInput, JSON.stringify({ mode: 'fixbugs', sources: {} }))
ok('CLI --mode 与文件 mode 冲突 -> exit 1',
  runCli(['start', 'S-BAD3', '测试', '--mode=run', '--input', conflictInput]).status === 1)

// 预置 story-info.json（无 --input）校验与直接建流
const preBadDir = sandbox.storyDir('S-PREBAD')
fs.mkdirSync(preBadDir, { recursive: true })
fs.writeFileSync(path.join(preBadDir, 'story-info.json'), JSON.stringify({ mode: 'run', sources: { prototypeUrl: 'https://modao.cc/x' } }))
ok('预置 story-info.json 拼写错误 -> exit 1 且不写 e2e-state.json',
  runCli(['start', 'S-PREBAD', '预置错误']).status === 1 && !readStateFile('S-PREBAD'))

// ── 2. 完整 0 → 1 → 2 → 3 → 4 → 5 端到端链路 ──
section('2. run 模式 5-Phase 全链路流转')

const goodInput = path.join(sandbox.root, 'good-run.json')
fs.writeFileSync(goodInput, JSON.stringify({
  mode: 'run',
  sources: {
    figmaUrls: ['https://www.figma.com/design/abc/order?node-id=1-2'],
    terminal: 'PC',
    text: '订单列表导出'
  }
}))

const s1 = runCli(['start', 'S-RUN', '订单导出', '--input', goodInput])
ok('start --input 成功 (exit 0)', s1.status === 0 && s1.json.ok)
ok('合并后只生成 story-info.json，不再生成 story-input.json',
  fs.existsSync(path.join(sandbox.storyDir('S-RUN'), 'story-info.json')) &&
  !fs.existsSync(path.join(sandbox.storyDir('S-RUN'), 'story-input.json')))
const s1Info = readStoryInfo('S-RUN')
const s1State = readStateFile('S-RUN')
ok('story-info.json 与 e2e-state.json 职责无重叠（不存 status/repos/initialPhase，保留 sources.text）',
  s1Info && s1Info.version === 2 && s1Info.status === undefined && s1Info.repos === undefined && s1Info.initialPhase === undefined &&
  s1Info.sources?.text === '订单列表导出' &&
  s1State && s1State.round === 1 && s1State.title === undefined && s1State.sources === undefined)
ok('hasFigmaDesign 自动推导为 true，仅 Figma 时 prototypeRequired=false',
  s1.json.hasFigmaDesign === true && s1.json.prototypeRequired === false)
ok('.active-story 已写入指向 S-RUN', readActiveStory()?.storyId === 'S-RUN')
ok('单例锁拦截第二个 start', runCli(['start', 'S-DUP', '另一个']).status === 1)

// 测试 refresh-input --append-text
const refRes = runCli(['refresh-input', 'S-RUN', '--append-text', '追加导出字段要求'])
ok('refresh-input --append-text 更新 story-info.json.sources.text',
  refRes.status === 0 && readStoryInfo('S-RUN')?.sources?.text === '订单列表导出\n追加导出字段要求')

const dir = sandbox.storyDir('S-RUN')

// Phase 0：写需求、AC、带未确认项的 open-questions
fs.writeFileSync(path.join(dir, 'requirement-analysis.md'), '# 需求分析\n订单导出功能\n')
fs.writeFileSync(path.join(dir, 'acceptance-criteria.json'), JSON.stringify({
  featurePoints: [{ id: 'FP-1', source: '导出按钮', coverage: 'covered', acIds: ['AC-1'] }],
  criteria: [{ id: 'AC-1', description: '点击导出下载 CSV', extraNote: '允许额外字段' }]
}, null, 2))
fs.writeFileSync(path.join(dir, 'open-questions.json'), JSON.stringify({
  questions: [
    { id: 'Q-1', question: '导出上限条数？', blocking: true, resolution: '最多 5000 条' },
    { id: 'Q-2', question: '空态文案用哪句？', blocking: false, resolution: '暂无导出记录' },
    { id: 'Q-3', question: '非阻塞但缺建议稿？', blocking: false, resolution: '' }
  ]
}, null, 2))

const next0Blocked = harness.nextStep('S-RUN')
ok('Phase 0 存在未确认阻塞问题 -> next 返回 blocked', next0Blocked.status === 'blocked' && next0Blocked.recovery.type === 'user_confirmation_required')
ok('阻塞门控只列阻塞项，不含 blocking:false 项',
  next0Blocked.recovery.description.includes('Q-1') && !next0Blocked.recovery.description.includes('Q-2'))
ok('blocking:false 但缺 resolution 建议稿仍卡门控（noProposal）',
  fs.readFileSync(path.join(dir, 'open-questions.json'), 'utf-8').length > 0 &&
  require(path.join(SCRIPTS_DIR, 'lib/contracts')).checkOpenQuestions('S-RUN').noProposal.map(q => q.id).join(',') === 'Q-3')
ok('未确认时 advance 0→1 被门控拦截', harness.advancePhase('S-RUN', 1).exitCode === 1)

const conf3 = harness.confirmQuestion('S-RUN', { qid: 'Q-3', answer: '用默认提示' })
ok('非阻塞缺建议稿可经 confirm 显式补答复后解除', conf3.ok && !conf3.pending.includes('Q-3'))

const conf = harness.confirmQuestion('S-RUN', { qid: 'Q-1', answer: '最多 10000 条' })
ok('confirm 落账成功且 pending 为空（blocking:false 有建议稿的 Q-2 不计入 pending）',
  conf.ok && conf.pending.length === 0)

const oqAfterConf = JSON.parse(fs.readFileSync(path.join(dir, 'open-questions.json'), 'utf-8'))
ok('blocking:false 未确认项不被伪造写入 confirmation',
  !oqAfterConf.questions.find(q => q.id === 'Q-2').confirmation)

const next0Ready = harness.nextStep('S-RUN')
ok('确认阻塞项后 next 返回 readyToAdvance=true', next0Ready.status === 'ready' && next0Ready.readyToAdvance === true)

const adv01 = harness.advancePhase('S-RUN', 1)
ok('advance 0→1 成功（无需 confirm 非阻塞项）', adv01.exitCode === 0 && adv01.output.toPhase === 1)
const reqAfter01 = fs.readFileSync(path.join(dir, 'requirement-analysis.md'), 'utf-8')
ok('用户裁决已自动投影到 requirement-analysis.md', reqAfter01.includes('最多 10000 条'))
ok('非阻塞建议稿作为「默认采纳建议稿」投影到 requirement-analysis.md',
  reqAfter01.includes('暂无导出记录') && reqAfter01.includes('默认采纳建议稿'))

// Phase 1：Figma 硬门控 + task-dag + batches
fs.writeFileSync(path.join(dir, 'task-dag.md'), '# Task DAG\n')
fs.writeFileSync(path.join(dir, 'task-dag.json'), JSON.stringify({
  tasks: [
    { id: 'task-01', title: '导出按钮', files: ['src/Export.vue'], acceptanceCriteria: ['AC-1'], figmaRefs: [{ nodeId: '1:2', name: '导出按钮', link: 'https://figma.com/x?node-id=1-2' }] },
    { id: 'task-02', title: '导出接口', files: ['src/api.js'], acceptanceCriteria: ['AC-1'] }
  ],
  batches: [
    { batchId: 1, taskIds: ['task-01'] },
    { batchId: 2, taskIds: ['task-02'] }
  ]
}, null, 2))

ok('缺少 figma-frame-inventory.json 时 1→2 门控拦截', harness.advancePhase('S-RUN', 2).exitCode === 1)

fs.writeFileSync(path.join(dir, 'figma-frame-inventory.json'), JSON.stringify({
  frames: [{ id: '1:2', name: '导出按钮', link: 'https://figma.com/x?node-id=1-2', type: 'component' }]
}, null, 2))

const adv12 = harness.advancePhase('S-RUN', 2)
ok('补齐 frame-inventory 后 advance 1→2 成功', adv12.exitCode === 0)

// Phase 2：多 batch + advance 2→3
const next2 = harness.nextStep('S-RUN')
ok('Phase 2 多 batch 时 next 必派发 frontend-developer，顶层 agentPrompt 置 null 并输出 batches(2)',
  next2.nextAgent === 'frontend-developer' &&
  next2.agentPrompt === null &&
  !next2.readyToAdvance &&
  Array.isArray(next2.batches) &&
  next2.batches.length === 2)
ok('Phase 2 batch prompt 内联用户裁决且未截断时不打印多余回查与 open-questions.json',
  next2.batches[0].agentPrompt.includes('用户已确认裁决') &&
  next2.batches[0].agentPrompt.includes('最多 10000 条') &&
  next2.batches[0].agentPrompt.includes('requirement-analysis.md') &&
  !next2.batches[0].agentPrompt.includes('完整裁决原文见') &&
  !next2.batches[0].agentPrompt.includes('open-questions.json'))
ok('Phase 2 prompt 同时内联非阻塞默认建议稿（标注未经用户单独确认）',
  next2.batches[0].agentPrompt.includes('暂无导出记录') && next2.batches[0].agentPrompt.includes('默认建议稿'))
const adv23 = harness.advancePhase('S-RUN', 3)
ok('advance 2→3 成功', adv23.exitCode === 0)

// Phase 3：先验证审查 prompt 注入裁决块 -> BLOCKER -> fix-loop -> fix-verification -> amend-scope -> 通过
const next3Pre = harness.nextStep('S-RUN')
ok('Phase 3 prompt 注入审查视角用户已确认裁决块',
  next3Pre.status === 'ready' &&
  next3Pre.nextAgent === 'code-reviewer' &&
  next3Pre.agentPrompt.includes('核对 AC 与实现时以用户裁决为准') &&
  next3Pre.agentPrompt.includes('最多 10000 条') &&
  next3Pre.agentPrompt.includes('暂无导出记录'))

fs.writeFileSync(path.join(dir, 'code-review.json'), JSON.stringify({
  issues: [{ id: 'B1', severity: 'BLOCKER', status: 'open', file: 'src/Export.vue', title: '缺少错误处理' }]
}, null, 2))

const next3Fix = harness.nextStep('S-RUN')
ok('Phase 3 有 open BLOCKER -> next 返回 fix_loop', next3Fix.status === 'fix_loop')

const fl = harness.runFixLoop('S-RUN')
ok('fix-loop 成功回退 Phase 2 (round 1/2)', fl.exitCode === 0 && fl.output.round === 1 && readStateFile('S-RUN').phase === 2)
ok('fix-loop spawnPrompt 注入用户已确认裁决',
  fl.output.spawnPrompt.includes('用户已确认裁决') &&
  fl.output.spawnPrompt.includes('最多 10000 条'))
const next2Inc = harness.nextStep('S-RUN')
ok('fix-loop 增量修复模式下 next 仍返回顶层 agentPrompt 且含裁决',
  typeof next2Inc.agentPrompt === 'string' &&
  !next2Inc.batches &&
  next2Inc.agentPrompt.includes('最多 10000 条'))
ok('fix-loop 生成 fix-request.json', fs.existsSync(path.join(dir, 'fix-request.json')))

// 修复后回到 Phase 3 并验证 fix-loop 审查上下文注入归档基线、round 2 与缺失告警及 amend-scope
ok('修复完成推进回 Phase 3', harness.advancePhase('S-RUN', 3).exitCode === 0)
const next3FixReview = harness.nextStep('S-RUN')
ok('Phase 3 fix-loop (round 1) prompt 注入上轮审查归档路径',
  next3FixReview.status === 'ready' &&
  next3FixReview.nextAgent === 'code-reviewer' &&
  next3FixReview.fixLoopContext?.validRound === true &&
  next3FixReview.agentPrompt.includes('archive/code-review-round1.archived'))

// 验证归档缺失或 round 2 时 prompt 显式处理
const round1ArchivePath = path.join(dir, 'archive', 'code-review-round1.archived')
const round1Backup = fs.readFileSync(round1ArchivePath, 'utf-8')
fs.unlinkSync(round1ArchivePath)
const next3MissingArch = harness.nextStep('S-RUN')
ok('归档缺失时 Phase 3 prompt 明示历史基线不可用',
  next3MissingArch.fixLoopContext?.archivedReviewMissing === true &&
  next3MissingArch.agentPrompt.includes('历史 WARNING/SUGGESTION 基线不可用'))
fs.writeFileSync(round1ArchivePath, round1Backup, 'utf-8')

// 模拟 round 2 再次打回后回 Phase 3 注入 code-review-round2.archived
fs.writeFileSync(path.join(dir, 'code-review.json'), JSON.stringify({
  issues: [{ id: 'B1', severity: 'BLOCKER', status: 'open', file: 'src/Export.vue', title: '仍缺重试保护' }]
}, null, 2))
const fl2 = harness.runFixLoop('S-RUN')
ok('fix-loop round 2 成功回退 Phase 2', fl2.exitCode === 0 && fl2.output.round === 2)
ok('round 2 修复完成推进回 Phase 3', harness.advancePhase('S-RUN', 3).exitCode === 0)
const next3Round2 = harness.nextStep('S-RUN')
ok('Phase 3 fix-loop (round 2) prompt 注入 archive/code-review-round2.archived',
  next3Round2.fixLoopContext?.round === 2 &&
  next3Round2.agentPrompt.includes('archive/code-review-round2.archived'))

const amend = harness.amendScope('S-RUN', ['src/utils/csv.js'])
ok('amend-scope 成功追加范围外文件到 task-dag.json', amend.ok && amend.added.length === 1)

fs.writeFileSync(path.join(dir, 'fix-verification.json'), JSON.stringify({
  round: 1,
  fixes: [{ id: 'B1', status: 'fixed', actualChange: '加 try-catch' }]
}, null, 2))
fs.writeFileSync(path.join(dir, 'code-review.json'), JSON.stringify({
  issues: [{ id: 'B1', severity: 'BLOCKER', status: 'fixed', file: 'src/Export.vue', title: '缺少错误处理' }]
}, null, 2))

const adv34 = harness.advancePhase('S-RUN', 4)
ok('Phase 3 无 open BLOCKER -> advance 3→4 成功', adv34.exitCode === 0)
ok('刚进入 Phase 4 尚未提交 MR -> 非终态（修正 M3）', isWorkflowTerminal(readStateFile('S-RUN')) === false)

// Phase 4：git-submit.json 校验 & 自动终态解锁
ok('缺少 git-submit.json 时 4→5 拦截', harness.advancePhase('S-RUN', 5).exitCode === 1)
fs.writeFileSync(path.join(dir, 'git-submit.json'), JSON.stringify({
  storyId: 'S-RUN',
  commitHash: 'a1b2c3d4',
  branch: 'feat/S-RUN',
  mrUrl: 'https://gitlab.example.com/mr/1',
  targetBranch: 'dev',
  kbUpdated: true
}, null, 2))

const adv45 = harness.advancePhase('S-RUN', 5)
ok('advance 4→5 成功且 completed=true', adv45.exitCode === 0 && adv45.output.completed === true)
ok('终态自动清除 .active-story 解锁 src/', readActiveStory() === null)
ok('终态 next 返回 terminal + archive 建议', harness.nextStep('S-RUN').status === 'terminal')

// ── 3. archive / restore / 同 ID 复跑 ──
section('3. archive / restore / 同 storyId 复跑（cron 兼容）')

const arch = harness.archiveStory('S-RUN')
ok('archive 成功', arch.ok && arch.round === 1)
ok('归档后 root 保留 story-info.json 且记录 archiveHistory（不镜像 status）',
  readStoryInfo('S-RUN')?.archiveHistory?.length === 1 &&
  readStoryInfo('S-RUN')?.archiveHistory?.[0]?.round === 1 &&
  readStoryInfo('S-RUN')?.status === undefined)
ok('归档后 archiveStatus 正确识别为 archived',
  harness.archiveStatus('S-RUN').archived === true && harness.archiveStatus('S-RUN').status === 'archived')
ok('归档后 nextStep 返回 terminal/archived（不再误报未创建）',
  harness.nextStep('S-RUN').status === 'terminal' && harness.nextStep('S-RUN').recovery?.type === 'archived')
ok('归档后 debug.jsonl 快照已复制到 archive/round-1/', debugLog.read('S-RUN', { round: 1 }).length > 0)
ok('归档后 list 可查到 round 1（含 story-info 标题）',
  harness.listArchives('S-RUN').rounds.length === 1 && harness.listArchives('S-RUN').rounds[0].title === '订单导出')
const rerunInput = path.join(sandbox.root, 'rerun-fixbugs.json')
fs.writeFileSync(rerunInput, JSON.stringify({ mode: 'fixbugs', sources: { owner: 'Alice' } }))
const s1Rerun = harness.startWorkflow({ storyId: 'S-RUN', title: '第二轮', inputFile: rerunInput })
ok('归档后可用同一 storyId 重新 start（round=2，刷新 title/mode 并自动合并继承 sources）',
  s1Rerun.ok === true && s1Rerun.round === 2 &&
  readStoryInfo('S-RUN')?.title === '第二轮' &&
  readStoryInfo('S-RUN')?.mode === 'fixbugs' &&
  readStoryInfo('S-RUN')?.sources?.owner === 'Alice' &&
  readStoryInfo('S-RUN')?.sources?.terminal === 'PC' &&
  readStoryInfo('S-RUN')?.archiveHistory?.length === 1)
harness.endWorkflow()

// ── 4. advance 越界/跳相/倒退 & rollback & --bypass ──
section('4. 步长护栏 / rollback / --bypass')

ok('跨相 advance 0→2 拒绝', harness.advancePhase('S-RUN', 2).exitCode === 1)
ok('越界 advance 0→9 拒绝', harness.advancePhase('S-RUN', 9).exitCode === 1)

const bp = harness.startWorkflow({ storyId: 'S-HOTFIX', title: '紧急修复', bypass: true })
ok('--bypass 直接进入 Phase 2', bp.ok && bp.phase === 2)
ok('--bypass Phase 2→3 跳过范围审计不报错', harness.advancePhase('S-HOTFIX', 3).exitCode === 0)
const rb = harness.rollbackPhase('S-HOTFIX', 2)
ok('rollback 3→2 成功', rb.exitCode === 0 && readStateFile('S-HOTFIX').phase === 2)
const endRes = harness.endWorkflow()
ok('end 清除 .active-story 并返回 resumeCommand',
  endRes.ok && endRes.ended && readActiveStory() === null && String(endRes.resumeCommand || '').includes('resume S-HOTFIX'))
ok('end 幂等', harness.endWorkflow().ok === true && harness.endWorkflow().ended === false)

const pausedNext = harness.nextStep('S-HOTFIX')
ok('paused 态 next 返回 blocked/paused 并给出 resume 命令',
  pausedNext.status === 'blocked' && pausedNext.recovery?.type === 'paused' && String(pausedNext.recovery.command || '').includes('resume S-HOTFIX'))

const resumed = harness.resumeWorkflow('S-HOTFIX')
ok('resume 恢复 running 状态并重建 .active-story 写保护锁',
  resumed.ok && resumed.resumed && readStateFile('S-HOTFIX').status === 'running' && readActiveStory()?.storyId === 'S-HOTFIX')
ok('resume 后 next 恢复正常派发', harness.nextStep('S-HOTFIX').status === 'ready')
harness.endWorkflow()

// ── 5. 历史 7-Phase Story 终态兼容 ──
section('5. 历史 7-Phase Story（phase=5/6, status=running）不误报活跃')

const { getPhaseName } = require('../lib/phases')
const legacyDir = sandbox.storyDir('S-LEGACY-P6')
fs.mkdirSync(legacyDir, { recursive: true })
fs.writeFileSync(path.join(legacyDir, 'e2e-state.json'), JSON.stringify({
  storyId: 'S-LEGACY-P6', title: '旧7阶段故事', phase: 6, status: 'running', mode: 'run'
}))
ok('getPhaseName(6) 返回「工作流完成」而非「未知」', getPhaseName(6) === '工作流完成')
ok('getStatus().workflows 不再把 phase>=5 的历史 running Story 报为活跃',
  !harness.getStatus().workflows.some(w => w.storyId === 'S-LEGACY-P6'))

// ── 6. 原型强门控 + 返工报错注入 + status→coverage 纠偏 ──
section('6. prototypeRequired 硬门控 / 返工报错透传 / status→coverage 纠偏')

const protoInput = path.join(sandbox.root, 'proto-run.json')
fs.writeFileSync(protoInput, JSON.stringify({
  mode: 'run',
  sources: {
    prototypeUrls: ['https://modao.cc/proto/demo/sharing'],
    terminal: 'PC'
  }
}))
const sp = runCli(['start', 'S-PROTO', '原型强门控测试', '--input', protoInput])
ok('带 prototypeUrls 建流成功且 prototypeRequired=true', sp.status === 0 && sp.json.prototypeRequired === true)

const nextProto0 = harness.nextStep('S-PROTO')
ok('Phase 0 expectedOutputs 与 prompt 自动包含 prototype-analysis.md 与契约字段提醒',
  Array.isArray(nextProto0.expectedOutputs) &&
  nextProto0.expectedOutputs.includes('prototype-analysis.md') &&
  nextProto0.agentPrompt.includes('prototype-analysis.md') &&
  nextProto0.agentPrompt.includes('勿写 `status`'))

const pDir = sandbox.storyDir('S-PROTO')
fs.writeFileSync(path.join(pDir, 'requirement-analysis.md'), '# 需求\n')
fs.writeFileSync(path.join(pDir, 'open-questions.json'), JSON.stringify({ questions: [] }))
// 故意省略 prototype-analysis.md，且把 FP-2 的 coverage 错写成 status
fs.writeFileSync(path.join(pDir, 'acceptance-criteria.json'), JSON.stringify({
  featurePoints: [
    { id: 'FP-1', coverage: 'covered', acIds: ['AC-1'] },
    { id: 'FP-2', status: 'deferred', deferredReason: '后端负责' }
  ],
  criteria: [{ id: 'AC-1', description: '基础功能' }]
}, null, 2))

const advProtoFail = harness.advancePhase('S-PROTO', 1)
ok('缺 prototype-analysis.md 且 FP-2 误写 status 时门控拦截', advProtoFail.exitCode === 1)
const nextProtoRework = harness.nextStep('S-PROTO')
ok('Phase 0 返工 prompt 直接注入本轮门控报错与 status→coverage 精准纠偏指引',
  nextProtoRework.status === 'ready' &&
  nextProtoRework.agentPrompt.includes('本轮为返工') &&
  nextProtoRework.agentPrompt.includes('本轮门控报错') &&
  nextProtoRework.agentPrompt.includes('status="deferred"') &&
  nextProtoRework.agentPrompt.includes('prototype-analysis.md'))

// 补齐 prototype-analysis.md 并修正 coverage 后通过
fs.writeFileSync(path.join(pDir, 'prototype-analysis.md'), '# 原型分析\n')
fs.writeFileSync(path.join(pDir, 'acceptance-criteria.json'), JSON.stringify({
  featurePoints: [
    { id: 'FP-1', coverage: 'covered', acIds: ['AC-1'] },
    { id: 'FP-2', coverage: 'deferred', deferredReason: '后端负责' }
  ],
  criteria: [{ id: 'AC-1', description: '基础功能' }]
}, null, 2))
ok('补齐 prototype-analysis.md 与修正 coverage 后 0→1 通过', harness.advancePhase('S-PROTO', 1).exitCode === 0)
harness.endWorkflow()

// ── 7. Git 基线记录与 Phase 4 分支/分叉预检 ──
section('7. start 记录 gitBaseline 与 Phase 4 分支基线预检')

const gitRepo = path.join(sandbox.root, 'git-precheck-repo')
fs.mkdirSync(gitRepo, { recursive: true })
const gitRun = (args) => spawnSync('git', args, { cwd: gitRepo, encoding: 'utf-8' })
gitRun(['init', '-b', 'dev'])
gitRun(['config', 'user.email', 'test@example.com'])
gitRun(['config', 'user.name', 'Tester'])
fs.writeFileSync(path.join(gitRepo, 'README.md'), 'init\n')
gitRun(['add', 'README.md'])
gitRun(['commit', '-m', 'init'])
gitRun(['checkout', '-b', 'prod-txnj'])
fs.writeFileSync(path.join(gitRepo, 'prod.txt'), 'prod only\n')
gitRun(['add', 'prod.txt'])
gitRun(['commit', '-m', 'prod commit'])
gitRun(['checkout', 'dev'])
fs.writeFileSync(path.join(gitRepo, 'dev.txt'), 'dev only\n')
gitRun(['add', 'dev.txt'])
gitRun(['commit', '-m', 'dev commit'])
gitRun(['checkout', 'prod-txnj'])

const runCliInGitRepo = (args) => {
  const r = spawnSync(process.execPath, [HARNESS_JS, ...args], {
    cwd: gitRepo,
    encoding: 'utf-8',
    env: {
      ...process.env,
      CODEBUDDY_PROJECT_DIR: gitRepo,
      CLAUDE_PROJECT_DIR: gitRepo
    }
  })
  let json = null
  try { json = JSON.parse((r.stdout || '').trim()) } catch (e) {}
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr }
}

const sg = runCliInGitRepo(['start', 'S-GIT', '分支预检测试', '--bypass'])
ok('git 仓建流成功', sg.status === 0 && sg.json.ok)
const gitState = JSON.parse(fs.readFileSync(path.join(gitRepo, '.codebuddy', 'plans', 'S-GIT', 'e2e-state.json'), 'utf-8'))
ok('start 自动记录 gitBaseline.branch=prod-txnj 与短 commit',
  gitState.gitBaseline && gitState.gitBaseline.branch === 'prod-txnj' && typeof gitState.gitBaseline.commit === 'string' && gitState.gitBaseline.commit.length >= 7)

// 推进到 Phase 4 并检查 next 注入的 Git 分支基线预检
runCliInGitRepo(['advance', 'S-GIT', '3'])
fs.writeFileSync(path.join(gitRepo, '.codebuddy', 'plans', 'S-GIT', 'code-review.json'), JSON.stringify({ issues: [] }))
runCliInGitRepo(['advance', 'S-GIT', '4'])
const nextGit4 = runCliInGitRepo(['next', 'S-GIT'])
ok('Phase 4 prompt 注入 Git 分支基线预检（受保护生产分支告警 + 与 dev 分叉提示）',
  nextGit4.status === 0 &&
  nextGit4.json.agentPrompt.includes('Git 分支基线预检') &&
  nextGit4.json.agentPrompt.includes('受保护/生产分支 `prod-txnj`') &&
  nextGit4.json.agentPrompt.includes('领先 1 commits / 落后 1 commits') &&
  nextGit4.json.agentPrompt.includes('存在历史分叉'))
runCliInGitRepo(['end'])

// ── 8. 裁决阈值、总预算截断与单信源回查指向 ──
section('8. 裁决阈值、总预算截断与单信源回查指向')

const promptBuilder = require(path.join(SCRIPTS_DIR, 'services/prompt-builder'))
const decDir = sandbox.storyDir('S-DEC')
fs.mkdirSync(decDir, { recursive: true })
const answer220 = '甲'.repeat(220) + 'TAIL_END'
fs.writeFileSync(path.join(decDir, 'e2e-state.json'), JSON.stringify({ storyId: 'S-DEC', phase: 2, status: 'running', mode: 'run' }))
fs.writeFileSync(path.join(decDir, 'requirement-analysis.md'), '# 需求\n')
fs.writeFileSync(path.join(decDir, 'open-questions.json'), JSON.stringify({
  questions: [{
    id: 'Q-1',
    question: '短问题标题？',
    resolution: '建议',
    confirmation: { answer: answer220, confirmedVia: 'manual', confirmedAt: '2026-12-30T00:00:00.000Z' }
  }]
}))
const decPbMid = promptBuilder.buildAgentPrompt({ storyId: 'S-DEC', targetPhase: 2 })
ok('220 字 answer（>160 且 <=400）完整保留结尾且不打印回查提示',
  decPbMid.agentPrompt.includes('TAIL_END') &&
  !decPbMid.agentPrompt.includes('完整裁决原文见'))

const answer450 = '乙'.repeat(450)
fs.writeFileSync(path.join(decDir, 'open-questions.json'), JSON.stringify({
  questions: [{
    id: 'Q-1',
    question: '超长裁决问题？',
    resolution: '建议',
    confirmation: { answer: answer450, confirmedVia: 'manual', confirmedAt: '2026-12-30T00:00:00.000Z' }
  }]
}))
const decPbLong = promptBuilder.buildAgentPrompt({ storyId: 'S-DEC', targetPhase: 2 })
ok('超 400 字 answer 触发截断，且仅提示 requirement-analysis.md 绝对路径',
  decPbLong.agentPrompt.includes('…') &&
  decPbLong.agentPrompt.includes('完整裁决原文见') &&
  decPbLong.agentPrompt.includes('requirement-analysis.md') &&
  !decPbLong.agentPrompt.includes('open-questions.json'))

fs.unlinkSync(path.join(decDir, 'requirement-analysis.md'))
const decPbFallback = promptBuilder.buildAgentPrompt({ storyId: 'S-DEC', targetPhase: 2 })
ok('requirement-analysis.md 缺失且发生截断时，兜底指向 open-questions.json',
  decPbFallback.agentPrompt.includes('完整裁决原文见') &&
  decPbFallback.agentPrompt.includes('open-questions.json'))

// 恢复 requirement-analysis.md 并验证多条超总预算 1600 字时触发截断
fs.writeFileSync(path.join(decDir, 'requirement-analysis.md'), '# 需求\n')
const manyQuestions = Array.from({ length: 6 }, (_, idx) => ({
  id: `Q-${idx + 1}`,
  question: `问题 ${idx + 1}`,
  resolution: '建议',
  confirmation: { answer: String(idx + 1).repeat(350), confirmedVia: 'manual', confirmedAt: '2026-12-30T00:00:00.000Z' }
}))
fs.writeFileSync(path.join(decDir, 'open-questions.json'), JSON.stringify({ questions: manyQuestions }))
const decPbBudget = promptBuilder.buildAgentPrompt({ storyId: 'S-DEC', targetPhase: 2 })
ok('多条累计超过 1600 字预算时降级截断并附回查提示',
  decPbBudget.agentPrompt.includes('完整裁决原文见') &&
  decPbBudget.agentPrompt.includes('requirement-analysis.md'))

// ── 9. 多仓 git-submit.json 校验 & Phase 0 多轮询问 ──
section('9. 多仓 git-submit.json 校验 & Phase 0 多轮询问')

const { checkGitSubmit } = require('../lib/contracts')

const multiDir = path.join(sandbox.root, '.codebuddy', 'plans', 'S-MULTI')
fs.mkdirSync(multiDir, { recursive: true })
fs.writeFileSync(path.join(multiDir, 'story-info.json'), JSON.stringify({
  mode: 'run',
  sources: { text: '多仓交付与多轮询问测试' }
}, null, 2))
harness.endWorkflow()
harness.startWorkflow({ storyId: 'S-MULTI', title: '多仓与多轮询问' })
fs.writeFileSync(path.join(multiDir, 'requirement-analysis.md'), '# 需求\n')
fs.writeFileSync(path.join(multiDir, 'acceptance-criteria.json'), JSON.stringify({
  featurePoints: [{ id: 'FP-1', source: '需求', coverage: 'covered', acIds: ['AC-1'] }],
  criteria: [{ id: 'AC-1', description: '功能正常' }]
}, null, 2))
fs.writeFileSync(path.join(multiDir, 'open-questions.json'), JSON.stringify({
  questions: [
    { id: 'Q-1', blocking: true, question: '第一轮阻塞问题？', resolution: '选 A' },
    { id: 'Q-2', blocking: false, question: '非阻塞问题？', resolution: '按默认' }
  ]
}, null, 2))

const mr1 = harness.nextStep('S-MULTI')
ok('多轮询问第 1 轮：next 返回 blocked/user_confirmation_required',
  mr1.status === 'blocked' && mr1.recovery?.type === 'user_confirmation_required')
ok('confirm Q-1 成功', harness.confirmQuestion('S-MULTI', { qid: 'Q-1', answer: '选 A' }).ok === true)

// 模拟需求分析师根据 Q-1 答复追加第 2 轮阻塞问题 Q-3（保留 Q-1 confirmation 与未答复的 Q-2）
const oqAfterR1 = JSON.parse(fs.readFileSync(path.join(multiDir, 'open-questions.json'), 'utf8'))
oqAfterR1.questions.push({ id: 'Q-3', blocking: true, question: '第二轮追问？', resolution: '选 B' })
fs.writeFileSync(path.join(multiDir, 'open-questions.json'), JSON.stringify(oqAfterR1, null, 2))

const mr2 = harness.nextStep('S-MULTI')
ok('多轮询问第 2 轮：追加阻塞 Q-3 后 next 再次返回 blocked/user_confirmation_required',
  mr2.status === 'blocked' && mr2.recovery?.type === 'user_confirmation_required' &&
  mr2.recovery.description.includes('Q-3'))
ok('confirm Q-3 成功', harness.confirmQuestion('S-MULTI', { qid: 'Q-3', answer: '选 B' }).ok === true)

const mrDone = harness.nextStep('S-MULTI')
ok('两轮阻塞问题均确认后（非阻塞 Q-2 无需 confirmation），next 返回 readyToAdvance=true',
  mrDone.status === 'ready' && mrDone.readyToAdvance === true)

// 校验 checkGitSubmit 对多仓对象映射的兼容性
fs.writeFileSync(path.join(multiDir, 'git-submit.json'), JSON.stringify({
  storyId: 'S-MULTI',
  commitHash: { userlive: '3ef66b2b8a', imliveweb: '995945315e' },
  branch: 'feat/S-MULTI',
  mrUrl: { userlive: 'https://gitlab.example.com/u/1', imliveweb: 'https://gitlab.example.com/i/2' },
  targetBranch: 'dev'
}, null, 2))
ok('checkGitSubmit 支持多仓 commitHash/mrUrl 对象映射', checkGitSubmit('S-MULTI').valid === true)

fs.writeFileSync(path.join(multiDir, 'git-submit.json'), JSON.stringify({
  storyId: 'S-MULTI',
  commitHash: { userlive: '3ef66b2b8a', imliveweb: 'bad' },
  branch: 'feat/S-MULTI',
  mrUrl: { userlive: 'https://gitlab.example.com/u/1', imliveweb: '' },
  targetBranch: 'dev'
}, null, 2))
const badMultiSubmit = checkGitSubmit('S-MULTI')
ok('checkGitSubmit 拦截多仓映射中过短 commitHash 或空 mrUrl',
  badMultiSubmit.valid === false && badMultiSubmit.errors.length === 2)

summarize(sandbox)
