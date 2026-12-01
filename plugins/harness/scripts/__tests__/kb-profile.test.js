#!/usr/bin/env node
/**
 * kb-profile 测试 —— 覆盖 KB_TECH_STACK 方案第二段「使用消费」:
 *   1. resolveKbRoot: 扁平命中 / 端层命中（frontend）/ 都没有返回 null
 *   2. extractSummaryBlock: 有块（多行）/ 无块 / 非字符串
 *   3. 多仓: repos.json 两仓各有不同 stack.md，各读各的
 *   4. Phase 分级注入: 0/1 只有路径行、2/3 有摘要且单仓 ≤ 800 字符、4/5/6 为空
 *   5. 缺知识库静默跳过不抛错（单仓缺 / 多仓部分缺）
 *   6. 单进程缓存: 同一 Story 二次调用不重读盘（clearProfileCache 供清理）、缓存键含 storyId
 *   7. buildAgentPrompt: Phase 2 的 agentPrompt 含摘要段、Phase 5 不含、增量修复仍注入
 *   8. evidenceKbRefresh 行为不变（扁平与 legacy frontend 路径都能取到 meta.yaml）
 *
 * 无外部依赖，用临时沙箱（同时覆盖 CODEBUDDY/CLAUDE_PROJECT_DIR），跑完自动清理。
 *
 * 用法:
 *   node scripts/__tests__/kb-profile.test.js
 *   npm test            （在 plugins/harness 下，run-all.js 自动发现）
 */

const fs = require('fs')
const path = require('path')

const { makeSandbox, ok, section, summarize } = require('./_helpers')

const SCRIPTS_DIR = path.resolve(__dirname, '..')

// ── 沙箱: 必须在 require 被测模块之前建好，PLANS_DIR 是模块加载期求值的 ──
const sandbox = makeSandbox('harness-kbp-')
const storyDir = sandbox.storyDir

const kbProfile = require(path.join(SCRIPTS_DIR, 'lib/kb-profile'))
const promptBuilder = require(path.join(SCRIPTS_DIR, 'services/prompt-builder'))
const contextRefresh = require(path.join(SCRIPTS_DIR, 'services/context-refresh'))

/**
 * 在指定仓根下造一份知识库（meta.yaml + common/stack.md + common/conventions.md）
 * @param {string} repoRoot - 仓库根目录
 * @param {string} kbRelRoot - 知识库根相对仓库根的路径（如 '.docs/llm-knowledge'）
 * @param {string} stackSummary - stack.md 的 SUMMARY 块正文
 * @param {string} [convSummary] - conventions.md 的 SUMMARY 块正文（缺省不生成该文件）
 */
function makeKb (repoRoot, kbRelRoot, stackSummary, convSummary) {
  const kbRoot = path.join(repoRoot, kbRelRoot)
  fs.mkdirSync(path.join(kbRoot, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbRoot, 'meta.yaml'), 'git:\n  hash: "abc123def0"\n')
  fs.writeFileSync(path.join(kbRoot, 'common', 'stack.md'),
    '# 技术栈\n\n<!-- SUMMARY:START -->\n' + stackSummary + '\n<!-- SUMMARY:END -->\n\n## 详细说明\n\n<!-- CUSTOM:START -->\n<!-- CUSTOM:END -->\n')
  if (convSummary !== undefined) {
    fs.writeFileSync(path.join(kbRoot, 'common', 'conventions.md'),
      '# 编码规范\n\n<!-- SUMMARY:START -->\n' + convSummary + '\n<!-- SUMMARY:END -->\n')
  }
}

/** 写指定 Story 的 repos.json
 * @param {string} id - Story ID
 * @param {Object} repos - { primary, repos } 配置
 */
function writeRepos (id, repos) {
  fs.mkdirSync(storyDir(id), { recursive: true })
  fs.writeFileSync(path.join(storyDir(id), 'repos.json'), JSON.stringify(repos))
}

// ════════════════════════════════════════════════════════════
section('1. resolveKbRoot: 扁平 / 端层 / 未命中')

const repoFlat = path.join(sandbox.root, 'repo-flat')
const repoLayer = path.join(sandbox.root, 'repo-layer')
const repoNone = path.join(sandbox.root, 'repo-none')
const repoNoMeta = path.join(sandbox.root, 'repo-nometa')
fs.mkdirSync(repoNone, { recursive: true })
makeKb(repoFlat, path.join('.docs', 'llm-knowledge'), '- 语言: Node 20')
makeKb(repoLayer, path.join('.docs', 'llm-knowledge', 'frontend'), '- 框架: Vue 3')
// 有 common/stack.md 但无 meta.yaml（marker 不命中）→ 不算知识库根
fs.mkdirSync(path.join(repoNoMeta, '.docs', 'llm-knowledge', 'common'), { recursive: true })
fs.writeFileSync(path.join(repoNoMeta, '.docs', 'llm-knowledge', 'common', 'stack.md'), '# 技术栈\n')

ok('扁平布局命中 .docs/llm-knowledge',
  kbProfile.resolveKbRoot(repoFlat) === path.join(repoFlat, '.docs', 'llm-knowledge'),
  String(kbProfile.resolveKbRoot(repoFlat)))
ok('端层布局命中 .docs/llm-knowledge/frontend',
  kbProfile.resolveKbRoot(repoLayer) === path.join(repoLayer, '.docs', 'llm-knowledge', 'frontend'),
  String(kbProfile.resolveKbRoot(repoLayer)))
ok('无知识库返回 null', kbProfile.resolveKbRoot(repoNone) === null)
ok('缺 marker（无 meta.yaml）返回 null', kbProfile.resolveKbRoot(repoNoMeta) === null)
ok('空路径返回 null', kbProfile.resolveKbRoot(null) === null)

// m-06: 输入校验 —— 非字符串 / 空 markers 不抛错、不误报
let nonStringOk = true
try {
  nonStringOk = kbProfile.resolveKbRoot(123) === null
} catch (e) {
  nonStringOk = false
}
ok('非字符串 repoRoot 返回 null（不抛 TypeError）', nonStringOk)
ok('空 markers 数组回退默认 meta.yaml',
  kbProfile.resolveKbRoot(repoFlat, []) === path.join(repoFlat, '.docs', 'llm-knowledge'))
ok('非数组 markers 回退默认 meta.yaml',
  kbProfile.resolveKbRoot(repoFlat, 'meta.yaml') === path.join(repoFlat, '.docs', 'llm-knowledge'))

// m-16: 打分择优 —— 与 kb-update.cjs 同口径（business/ +2、overview.md +1），同分扁平优先
const repoScore = path.join(sandbox.root, 'repo-score')
makeKb(repoScore, path.join('.docs', 'llm-knowledge'), '- 扁平仓')
makeKb(repoScore, path.join('.docs', 'llm-knowledge', 'frontend'), '- 端层仓')
fs.mkdirSync(path.join(repoScore, '.docs', 'llm-knowledge', 'frontend', 'business'), { recursive: true })
fs.writeFileSync(path.join(repoScore, '.docs', 'llm-knowledge', 'frontend', 'overview.md'), '# 总览\n')
ok('打分择优: 含 business/ + overview.md 的端层胜出',
  kbProfile.resolveKbRoot(repoScore) === path.join(repoScore, '.docs', 'llm-knowledge', 'frontend'),
  String(kbProfile.resolveKbRoot(repoScore)))
const repoTie = path.join(sandbox.root, 'repo-tie')
makeKb(repoTie, path.join('.docs', 'llm-knowledge'), '- 扁平仓')
makeKb(repoTie, path.join('.docs', 'llm-knowledge', 'frontend'), '- 端层仓')
ok('同分时扁平根优先（旧行为）',
  kbProfile.resolveKbRoot(repoTie) === path.join(repoTie, '.docs', 'llm-knowledge'),
  String(kbProfile.resolveKbRoot(repoTie)))

// ════════════════════════════════════════════════════════════
section('2. extractSummaryBlock: 有块 / 无块')

ok('抠出多行块正文',
  kbProfile.extractSummaryBlock('# x\n\n<!-- SUMMARY:START -->\nline1\nline2\n<!-- SUMMARY:END -->\n\n## 详细说明\n') === 'line1\nline2')
ok('无块返回 null', kbProfile.extractSummaryBlock('# x\n无块\n') === null)
ok('非字符串返回 null', kbProfile.extractSummaryBlock(null) === null)

// ════════════════════════════════════════════════════════════
section('3. 多仓: 各读各的知识库')

writeRepos('KBP-MR', { primary: 'front', repos: { front: repoLayer, plugin: repoFlat } })
const mrText = kbProfile.buildProjectProfileSection('KBP-MR', 2).join('\n')
ok('两仓摘要都在', mrText.includes('- 框架: Vue 3') && mrText.includes('- 语言: Node 20'), mrText.slice(0, 200))
ok('各仓摘要归属正确（front 仓是 Vue、plugin 仓是 Node）',
  /技术栈与编码规范摘要（仓: front）[\s\S]*?- 框架: Vue 3/.test(mrText) &&
  /技术栈与编码规范摘要（仓: plugin）[\s\S]*?- 语言: Node 20/.test(mrText))
ok('多仓路径行带仓名',
  kbProfile.buildProjectProfileSection('KBP-MR', 0).every(l => /（仓: (front|plugin)）/.test(l)),
  JSON.stringify(kbProfile.buildProjectProfileSection('KBP-MR', 0)))
ok('端层仓路径行含 frontend 端层',
  kbProfile.buildProjectProfileSection('KBP-MR', 0).some(l => l.includes('.docs/llm-knowledge/frontend/common/stack.md')))

// ════════════════════════════════════════════════════════════
section('4. Phase 分级注入')

const p0 = kbProfile.buildProjectProfileSection('KBP-MR', 0)
const p1 = kbProfile.buildProjectProfileSection('KBP-MR', 1)
ok('Phase 0/1 只给路径行（指向 stack.md，不内联摘要）',
  p0.length === 2 && p0.every(l => l.includes('common/stack.md')) && !p0.join('\n').includes('Vue 3'),
  JSON.stringify(p0))
ok('Phase 0 与 1 行为一致', JSON.stringify(p0) === JSON.stringify(p1))
ok('单仓路径行不带仓名（减噪）', (() => {
  writeRepos('KBP-SG', { primary: 'flat', repos: { flat: repoFlat } })
  const lines = kbProfile.buildProjectProfileSection('KBP-SG', 0)
  return lines.length === 1 && lines[0] === '- 项目技术栈与规范见 ' +
    repoFlat.replace(/\\/g, '/').replace(/\/$/, '') + '/.docs/llm-knowledge/common/stack.md'
})(), JSON.stringify(kbProfile.buildProjectProfileSection('KBP-SG', 0)))

// M-02: 注入路径一律正斜杠绝对路径（盘符或 / 开头、无反斜杠）—— posixRoot 后续 section 共用
const posixRoot = sandbox.root.replace(/\\/g, '/')

// m-06: Phase 字符串数字归一（上游 JSON 来源可能传 '2'）
ok("phase 字符串 '2' 归一为 Phase 2",
  kbProfile.buildProjectProfileSection('KBP-SG', '2').some(l => l.startsWith('### ')))
ok('phase 无效输入（null）不注入', kbProfile.buildProjectProfileSection('KBP-SG', null).length === 0)
ok('phase 无效输入（abc）不注入', kbProfile.buildProjectProfileSection('KBP-SG', 'abc').length === 0)

// Phase 2/3: 超长摘要硬截断
const repoLong = path.join(sandbox.root, 'repo-long')
makeKb(repoLong, path.join('.docs', 'llm-knowledge'), 'X'.repeat(2000), '- 缩进 2 空格')
writeRepos('KBP-LONG', { primary: 'long', repos: { long: repoLong } })
const p2long = kbProfile.buildProjectProfileSection('KBP-LONG', 2)
ok('超长摘要带截断标记', p2long.some(l => l.includes('…（已截断）')), JSON.stringify(p2long.map(l => l.length)))
ok('单仓摘要硬截断含截断标记总长 ≤ 800（m-07: 标记计入预算）', p2long.every(l => l.length <= 800),
  JSON.stringify(p2long.map(l => l.length)))

// M-02: 注入路径均为正斜杠绝对路径（含沙箱根、无反斜杠）—— 覆盖路径行 + CUSTOM 指路行
const absPathLines = [...p0, ...p2long]
  .filter(l => l.includes('stack.md') || l.includes('conventions.md'))
ok('注入路径均为正斜杠绝对路径（含沙箱根、无反斜杠）',
  absPathLines.length > 0 && absPathLines.every(l => l.includes(posixRoot) && !l.includes('\\')),
  JSON.stringify(absPathLines.slice(0, 2)))

// m-07: SUMMARY 块存在但正文为空 → 只出路径行，不产出「只有小标题的空段」
const repoEmpty = path.join(sandbox.root, 'repo-empty')
const kbEmpty = path.join(repoEmpty, '.docs', 'llm-knowledge')
fs.mkdirSync(path.join(kbEmpty, 'common'), { recursive: true })
fs.writeFileSync(path.join(kbEmpty, 'meta.yaml'), 'git:\n  hash: "x"\n')
fs.writeFileSync(path.join(kbEmpty, 'common', 'stack.md'), '# 技术栈\n\n<!-- SUMMARY:START -->\n<!-- SUMMARY:END -->\n')
writeRepos('KBP-EMPTY', { primary: 'e', repos: { e: repoEmpty } })
const emptySec = kbProfile.buildProjectProfileSection('KBP-EMPTY', 2)
ok('空 SUMMARY 块的仓只出路径行（无小标题空段）',
  emptySec.length === 1 && emptySec[0].startsWith('- 项目技术栈与规范见') &&
  !emptySec.join('\n').includes('### '),
  JSON.stringify(emptySec))

// 多仓整段预算: 两仓摘要都超长 → 摘要正文合计 ≤ 800，放不下的仓给路径提示行
const repoOv1 = path.join(sandbox.root, 'repo-ov1')
const repoOv2 = path.join(sandbox.root, 'repo-ov2')
makeKb(repoOv1, path.join('.docs', 'llm-knowledge'), 'A'.repeat(600))
makeKb(repoOv2, path.join('.docs', 'llm-knowledge'), 'B'.repeat(600))
writeRepos('KBP-OVR', { primary: 'ov1', repos: { ov1: repoOv1, ov2: repoOv2 } })
const ovr = kbProfile.buildProjectProfileSection('KBP-OVR', 2)
// 摘要正文 = 排除小标题 / CUSTOM 指路行 / 超预算提示行 / 截断标记 / 空行后的内容行
const ovrBodyChars = ovr
  .filter(l => !l.startsWith('###'))
  .filter(l => !l.includes('CUSTOM 区'))
  .filter(l => !l.includes('摘要超出预算'))
  .filter(l => l !== '…（已截断）')
  .filter(l => l !== '')
  .reduce((n, l) => n + l.length, 0)
ok('两仓都超长时摘要正文合计 ≤ 800（整段预算）', ovrBodyChars <= 800, String(ovrBodyChars))
ok('放不下的仓有路径提示行（含仓名与 stack.md 路径）',
  ovr.some(l => l.includes('ov2: 摘要超出预算') && l.includes('.docs/llm-knowledge/common/stack.md')),
  JSON.stringify(ovr))
ok('首仓仍注入摘要（不空手）', ovr.some(l => l.startsWith('A'.repeat(50))))
ok('仓边界截断末尾有整段标记', ovr.some(l => l === '…（已截断）'))

ok('Phase 2 与 3 注入同一份摘要',
  JSON.stringify(kbProfile.buildProjectProfileSection('KBP-MR', 2)) === JSON.stringify(kbProfile.buildProjectProfileSection('KBP-MR', 3)))
ok('Phase 4/5/6 及其它不注入',
  [4, 5, 6, 7, -1, undefined].every(p => kbProfile.buildProjectProfileSection('KBP-MR', p).length === 0))

// ════════════════════════════════════════════════════════════
section('5. 缺知识库静默跳过不抛错')

writeRepos('KBP-NO', { primary: 'none', repos: { none: repoNone } })
let noThrow = true
let emptySection = null
try {
  emptySection = kbProfile.buildProjectProfileSection('KBP-NO', 2)
} catch (e) {
  noThrow = false
}
ok('缺知识库不抛错', noThrow)
ok('缺知识库返回空数组', Array.isArray(emptySection) && emptySection.length === 0)

// 多仓部分缺知识库: 只注入有知识库的仓
writeRepos('KBP-MIX', { primary: 'has', repos: { has: repoFlat, none: repoNone } })
const mix = kbProfile.buildProjectProfileSection('KBP-MIX', 0)
ok('部分仓缺知识库时只注入有知识库的仓', mix.length === 1 && mix[0].includes('（仓: has）'), JSON.stringify(mix))

// ════════════════════════════════════════════════════════════
section('6. 单进程缓存（Phase 2 batch 级多次 spawn 只读一次盘）')

const cacheRepo = path.join(sandbox.root, 'repo-cache')
makeKb(cacheRepo, path.join('.docs', 'llm-knowledge'), '- v1 摘要')
writeRepos('KBP-CA', { primary: 'c', repos: { c: cacheRepo } })
const ca1 = kbProfile.buildProjectProfileSection('KBP-CA', 2).join('\n')
ok('首次注入 v1 摘要', ca1.includes('- v1 摘要'))

// 改盘上内容 → 缓存期内不重读盘（同一 Story 读盘只发生一次）
fs.writeFileSync(path.join(cacheRepo, '.docs', 'llm-knowledge', 'common', 'stack.md'),
  '# 技术栈\n\n<!-- SUMMARY:START -->\n- v2 摘要\n<!-- SUMMARY:END -->\n')
const ca2 = kbProfile.buildProjectProfileSection('KBP-CA', 2).join('\n')
ok('同 Story 二次调用走缓存（仍是 v1）', ca2.includes('- v1 摘要') && !ca2.includes('- v2 摘要'))

// 缓存键含 storyId: 另一 Story 读同一仓不受上一 Story 缓存污染
writeRepos('KBP-CA2', { primary: 'c', repos: { c: cacheRepo } })
ok('缓存键含 storyId（不同 Story 读到新值不串台）',
  kbProfile.buildProjectProfileSection('KBP-CA2', 2).join('\n').includes('- v2 摘要'))

kbProfile.clearProfileCache()
ok('clearProfileCache 后读到新值',
  kbProfile.buildProjectProfileSection('KBP-CA', 2).join('\n').includes('- v2 摘要'))

// ════════════════════════════════════════════════════════════
section('7. buildAgentPrompt 注入（Phase 分级 + 增量修复仍注入）')

writeRepos('KBP-PB', { primary: 'solo', repos: { solo: repoFlat } })
const pb2 = promptBuilder.buildAgentPrompt({ storyId: 'KBP-PB', targetPhase: 2, summaryPhase: 1 })
ok('Phase 2 agentPrompt 含摘要段小标题', pb2.agentPrompt.includes('## 项目技术栈与编码规范（知识库摘要）'))
ok('Phase 2 agentPrompt 含 SUMMARY 内容', pb2.agentPrompt.includes('- 语言: Node 20'))
ok('Phase 2 agentPrompt 指路 CUSTOM 区', /stack\.md[\s\S]{0,120}CUSTOM 区/.test(pb2.agentPrompt))
ok('摘要段排在「## 约束」之前',
  pb2.agentPrompt.indexOf('## 项目技术栈与编码规范') < pb2.agentPrompt.indexOf('## 约束'))

const pb5 = promptBuilder.buildAgentPrompt({ storyId: 'KBP-PB', targetPhase: 5, summaryPhase: 4 })
ok('Phase 5 agentPrompt 不含摘要段', !pb5.agentPrompt.includes('## 项目技术栈与编码规范'))

const pbInc = promptBuilder.buildAgentPrompt({ storyId: 'KBP-PB', targetPhase: 2, summaryPhase: 1, scope: 'incremental' })
ok('增量修复（scope=incremental）Phase 2 仍注入摘要段',
  pbInc.agentPrompt.includes('## 项目技术栈与编码规范（知识库摘要）'))

const pb0 = promptBuilder.buildAgentPrompt({ storyId: 'KBP-PB', targetPhase: 0 })
ok('Phase 0 agentPrompt 含绝对路径行（不内联摘要）',
  pb0.agentPrompt.includes('项目技术栈与规范见 ' + posixRoot + '/repo-flat/.docs/llm-knowledge/common/stack.md') &&
  !/SUMMARY:START/.test(pb0.agentPrompt))

// m-08: 修复回路 spawn prompt 注入同一份规范（Phase 3 挑刺与 Phase 2 修复同一标准）
const flp = promptBuilder.buildFixLoopSpawnPrompt({
  storyId: 'KBP-PB',
  round: 1,
  maxRounds: 2,
  sourcePhase: 3,
  issues: [{ id: 'FIX-01', severity: 'BLOCKER', file: 'src/a.vue', line: '10', description: '描述', suggestion: '建议' }],
  affectedFiles: ['src/a.vue']
})
ok('fix-loop prompt 注入技术栈与规范段（与审查同一份）',
  flp.includes('## 项目技术栈与编码规范（知识库摘要）') && flp.includes('- 语言: Node 20'))
ok('fix-loop 的规范段排在「### 约束」之前',
  flp.indexOf('项目技术栈与编码规范') < flp.indexOf('### 约束'))
const flpNoKb = promptBuilder.buildFixLoopSpawnPrompt({
  storyId: 'KBP-NO',
  round: 1,
  maxRounds: 2,
  sourcePhase: 3,
  issues: [{ id: 'FIX-01', severity: 'BLOCKER', file: 'src/a.vue', line: '10', description: '描述', suggestion: '建议' }],
  affectedFiles: ['src/a.vue']
})
ok('无知识库时 fix-loop prompt 静默跳过规范段',
  !flpNoKb.includes('## 项目技术栈与编码规范（知识库摘要）'))

// ════════════════════════════════════════════════════════════
section('8. evidenceKbRefresh 行为不变（收敛到 resolveKbRoot）')

// 扁平路径: .docs/llm-knowledge/meta.yaml
writeRepos('KBP-KB1', { primary: 'f', repos: { f: repoFlat } })
const ev1 = contextRefresh.getRuntimeEvidence('KBP-KB1', 4)
ok('扁平 meta.yaml 能取到记录 hash', ev1.some(l => l.includes('abc123de')), JSON.stringify(ev1))
ok('扁平场景不报「未找到知识库」', !ev1.some(l => l.includes('未找到知识库')))

// legacy frontend 端层路径: .docs/llm-knowledge/frontend/meta.yaml
writeRepos('KBP-KB2', { primary: 'l', repos: { l: repoLayer } })
const ev2 = contextRefresh.getRuntimeEvidence('KBP-KB2', 4)
ok('legacy frontend 路径同样取到 meta.yaml',
  ev2.some(l => l.includes('abc123de')) && !ev2.some(l => l.includes('未找到知识库')),
  JSON.stringify(ev2))

// 两处都有时扁平优先（与收敛前「新路径优先」一致）
const repoBoth = path.join(sandbox.root, 'repo-both')
makeKb(repoBoth, path.join('.docs', 'llm-knowledge'), '- 扁平仓')
makeKb(repoBoth, path.join('.docs', 'llm-knowledge', 'frontend'), '- 端层仓')
writeRepos('KBP-KB3', { primary: 'b', repos: { b: repoBoth } })
const ev3 = contextRefresh.getRuntimeEvidence('KBP-KB3', 4)
ok('扁平与端层并存时扁平优先', ev3.some(l => l.includes('abc123de')) && !ev3.some(l => l.includes('未找到知识库')))

// ════════════════════════════════════════════════════════════
summarize(sandbox)
