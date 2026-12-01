#!/usr/bin/env node
/**
 * kb-profile 测试 —— 知识库摘要只读消费层（lib/kb-profile.js）的行为回归:
 *   1. resolveKbRoot: 扁平命中 / 端层命中（frontend）/ 都没有返回 null
 *   2. extractSummaryBlock: 有块（多行）/ 无块 / 非字符串
 *   3. 多仓: repos.json 两仓各有不同 stack.md，各读各的
 *   4. Phase 分级注入: 0/1 只有路径行、2/3 有摘要且单仓 ≤ 800 字符、4/5/6 为空
 *   5. 缺知识库静默跳过不抛错（单仓缺 / 多仓部分缺）
 *   6. 单进程缓存: 同一 Story 二次调用不重读盘（clearProfileCache 供清理）、缓存键含 storyId
 *   7. buildAgentPrompt: Phase 2 的 agentPrompt 含摘要段、Phase 5 不含、增量修复仍注入
 *   8. evidenceKbRefresh 行为不变（扁平与 legacy frontend 路径都能取到 meta.yaml）
 *   9. extractRolesBlock: 有块（多行）/ 无块（旧库降级）/ 非字符串（KB_STACK_EVIDENCE §6.1）
 *   10. ROLES 有效: SUMMARY 紧凑视图（去表头/分隔/证据列 + 丢生产/开发依赖明细行）+ ROLES 优先级重排注入
 *   11. 回退规则: ROLES 空/全 TODO 骨架/块缺失 → 退回含依赖明细形态，净信息量不下降
 *   12. ROLES 场景预算（单仓截断恰 800 / 多仓合计 ≤ 800）、conventions 整块不动、ROLES 随缓存
 *   13. §4.1 真实形态夹具: 紧凑注入（无表格 chrome/证据列）+ 压缩视图/ROLES 预算实测 + 回退
 *   14. 依据列只在落盘文件（注入段不带/文件仍含）+ 混用占位符（<TODO: …>/[TODO]）骨架判定
 *   15. conventions 分界行: 两段正文并存时插入（位于两者之间、计入预算），单段不加
 *   16. 预算感知依赖补充（ROLES 有效+有剩预算才补「- 依赖:」包名行，回退/预算紧不补）+ 表格转义还原 + 半填不塌
 *   17. 回退守卫状态化（不扫文本）/ 退化分支不丢人工判断（残缺表格不整块丢、骨架判定不打穿）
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
 * @param {string} [roles] - stack.md 的 ROLES 块正文（缺省不写该块 = 模拟旧库）
 */
function makeKb (repoRoot, kbRelRoot, stackSummary, convSummary, roles) {
  const kbRoot = path.join(repoRoot, kbRelRoot)
  fs.mkdirSync(path.join(kbRoot, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbRoot, 'meta.yaml'), 'git:\n  hash: "abc123def0"\n')
  // ROLES 块插在 SUMMARY 与「## 详细说明」之间（与 kb-init 写侧布局一致，方案 §4.1）
  const rolesBlock = roles === undefined ? '' : '\n<!-- ROLES:START -->\n' + roles + '\n<!-- ROLES:END -->\n'
  fs.writeFileSync(path.join(kbRoot, 'common', 'stack.md'),
    '# 技术栈\n\n<!-- SUMMARY:START -->\n' + stackSummary + '\n<!-- SUMMARY:END -->\n' + rolesBlock + '\n## 详细说明\n\n<!-- CUSTOM:START -->\n<!-- CUSTOM:END -->\n')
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

// 输入校验：非字符串 / 空 markers 不抛错、不误报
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

// 打分择优 —— 与 kb-update.cjs 同口径（business/ +2、overview.md +1），同分扁平优先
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

// 注入路径一律正斜杠绝对路径（盘符或 / 开头、无反斜杠）—— posixRoot 后续 section 共用
const posixRoot = sandbox.root.replace(/\\/g, '/')

// Phase 字符串数字归一（上游 JSON 来源可能传 '2'）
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
ok('单仓摘要硬截断含截断标记总长 ≤ 800（标记计入预算）', p2long.every(l => l.length <= 800),
  JSON.stringify(p2long.map(l => l.length)))

// 注入路径均为正斜杠绝对路径（含沙箱根、无反斜杠）—— 覆盖路径行 + CUSTOM 指路行
const absPathLines = [...p0, ...p2long]
  .filter(l => l.includes('stack.md') || l.includes('conventions.md'))
ok('注入路径均为正斜杠绝对路径（含沙箱根、无反斜杠）',
  absPathLines.length > 0 && absPathLines.every(l => l.includes(posixRoot) && !l.includes('\\')),
  JSON.stringify(absPathLines.slice(0, 2)))

// SUMMARY 块存在但正文为空 → 只出路径行，不产出「只有小标题的空段」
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

// 修复回路 spawn prompt 注入同一份规范（Phase 3 挑刺与 Phase 2 修复同一标准）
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
section('9. extractRolesBlock: 有块 / 无块 / 非字符串')

ok('抠出 ROLES 多行块正文',
  kbProfile.extractRolesBlock('# x\n\n<!-- ROLES:START -->\nr1\nr2\n<!-- ROLES:END -->\n\n## 详细\n') === 'r1\nr2')
ok('无 ROLES 块返回 null（旧库优雅降级）', kbProfile.extractRolesBlock('# x\n只有 SUMMARY\n') === null)
ok('非字符串返回 null', kbProfile.extractRolesBlock(null) === null)

// ════════════════════════════════════════════════════════════
section('10. ROLES 有效: SUMMARY 压缩视图 + ROLES 注入（方案 §6.1）')

// 表格形态 SUMMARY（与 kb-init 写侧形态一致，方案 §4.1）+ 已填写的 ROLES
const stackTbl = [
  '| 类别 | 事实 | 证据 |',
  '|------|------|------|',
  '| 语言 / 模块 | JavaScript (type=module) | package.json#type |',
  '| 运行时 | Node >=20 (package.json#engines) | package.json |',
  '| 包管理器 | pnpm (pnpm-lock.yaml) | pnpm-lock.yaml |',
  '| 生产依赖 | vue ^3.4.15 · vant ^4.9.22 | package.json#dependencies |',
  '| 开发依赖 | vite ^5.0.12 | package.json#devDependencies |',
  '| 样式 | tailwindcss ^3.4.1 | package.json |',
  '| 命令（原文） | dev=vite · lint=eslint . | package.json#scripts |',
  '| 路径别名 | @ -> src (tsconfig.json) | tsconfig.json |'
].join('\n')
// ROLES 原文故意乱序（表格在前、待确认夹中间）—— 验证注入按优先级重排
const rolesFilled = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| PC UI | element-plus ^2.13.1 | vite.config.js ElementPlusResolver |',
  '| H5 UI | vant ^4.9.22 | vite.config.js VantResolver |',
  '',
  '- 待确认：vuedraggable 是否移除',
  '- 必须：模板内不写 import（auto-import 已接管）',
  '- 禁止：新增第三方 UI 库（双端 UI 已确定）'
].join('\n')

const repoV31 = path.join(sandbox.root, 'repo-v31')
makeKb(repoV31, path.join('.docs', 'llm-knowledge'), stackTbl, undefined, rolesFilled)
writeRepos('KBP-V31', { primary: 'v', repos: { v: repoV31 } })
const v31sec = kbProfile.buildProjectProfileSection('KBP-V31', 2).join('\n')
ok('压缩视图丢生产依赖明细行', !v31sec.includes('| 生产依赖 |') && !v31sec.includes('vue ^3.4.15'))
ok('压缩视图丢开发依赖明细行', !v31sec.includes('| 开发依赖 |') && !v31sec.includes('vite ^5.0.12'))
ok('其余维度行全保留且转紧凑形态（- 类别: 事实，无表格 chrome）',
  ['- 语言 / 模块: JavaScript (type=module)', '- 运行时: Node >=20 (package.json#engines)',
    '- 包管理器: pnpm (pnpm-lock.yaml)', '- 样式: tailwindcss ^3.4.1',
    '- 命令（原文）: dev=vite · lint=eslint .', '- 路径别名: @ -> src (tsconfig.json)']
    .every(s => v31sec.includes(s)), v31sec.slice(0, 300))
ok('注入段无表格 chrome（表头/分隔行都丢弃）',
  !v31sec.includes('| 类别 |') && !v31sec.includes('| ---') &&
  !v31sec.split('\n').some(l => l.trim().startsWith('|')))
ok('证据列文本不出现（evidence 只在落盘文件里）',
  !v31sec.includes('package.json#type') && !v31sec.includes('package.json#devDependencies'))
ok('ROLES 正文随之注入（角色表紧凑形态 + 条目）',
  v31sec.includes('- PC UI: element-plus ^2.13.1') && v31sec.includes('- 禁止：新增第三方 UI 库'))
ok('优先级重排: 必须/禁止 → 角色表行 → 待确认（原文乱序）',
  v31sec.indexOf('- 必须：') < v31sec.indexOf('- 禁止：') &&
  v31sec.indexOf('- 禁止：') < v31sec.indexOf('- PC UI:') &&
  v31sec.indexOf('- PC UI:') < v31sec.indexOf('- 待确认：'))

// SUMMARY 为旧 bullet 形态 + ROLES 有效 → bullet 依赖明细行同样被压缩丢弃
const repoB31 = path.join(sandbox.root, 'repo-bullet-v31')
makeKb(repoB31, path.join('.docs', 'llm-knowledge'),
  '- 语言: JavaScript\n- 生产依赖: vue ^3.4.15; element-plus ^2.13.1\n- 样式: tailwindcss ^3.4.1\n- 关键命令: dev=vite',
  undefined, rolesFilled)
writeRepos('KBP-B31', { primary: 'b', repos: { b: repoB31 } })
const b31Sec = kbProfile.buildProjectProfileSection('KBP-B31', 2).join('\n')
ok('旧 bullet 形态的生产依赖行同样被丢弃',
  !b31Sec.includes('- 生产依赖: vue') && b31Sec.includes('- 样式: tailwindcss ^3.4.1'))

// ════════════════════════════════════════════════════════════
section('11. 回退规则: ROLES 无效 → 退回含依赖明细形态（净信息量不下降）')

// 全 TODO 骨架（kb-init 生成的待填形态）→ 回退
const repoSkel = path.join(sandbox.root, 'repo-skeleton')
const rolesSkeleton = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| UI 库 | [TODO] | [TODO] |',
  '- 必须：[TODO]',
  '- 禁止：[TODO]',
  '- 待确认：[TODO]'
].join('\n')
makeKb(repoSkel, path.join('.docs', 'llm-knowledge'), stackTbl, undefined, rolesSkeleton)
writeRepos('KBP-SKEL', { primary: 's', repos: { s: repoSkel } })
const skelSec = kbProfile.buildProjectProfileSection('KBP-SKEL', 2).join('\n')
ok('全 TODO 骨架 → 退回含依赖明细形态', skelSec.includes('| 生产依赖 |') && skelSec.includes('vue ^3.4.15'))
ok('骨架不注入 TODO 占位行', !skelSec.includes('[TODO]'))

// 空 ROLES 块（块存在但正文空）→ 同样回退
const repoEmptyRoles = path.join(sandbox.root, 'repo-empty-roles')
makeKb(repoEmptyRoles, path.join('.docs', 'llm-knowledge'), stackTbl, undefined, '')
writeRepos('KBP-ER', { primary: 'e', repos: { e: repoEmptyRoles } })
ok('空 ROLES 块 → 退回含依赖明细形态',
  kbProfile.buildProjectProfileSection('KBP-ER', 2).join('\n').includes('| 生产依赖 |'))

// 旧库（无 ROLES 块，v3 bullet 形态）→ 不抛错、注入仍含依赖明细、不产出空段
const repoOldB = path.join(sandbox.root, 'repo-old-bullet')
makeKb(repoOldB, path.join('.docs', 'llm-knowledge'), '- 框架: vue ^3.4.15; element-plus ^2.13.1\n- 关键命令: dev=vite')
writeRepos('KBP-OLD', { primary: 'o', repos: { o: repoOldB } })
let oldNoThrow = true
let oldSec = null
try {
  oldSec = kbProfile.buildProjectProfileSection('KBP-OLD', 2)
} catch (e) {
  oldNoThrow = false
}
ok('ROLES 块缺失的旧库不抛错', oldNoThrow)
ok('旧库注入仍含依赖明细（bullet 原样，静默降级）',
  Array.isArray(oldSec) && oldSec.join('\n').includes('- 框架: vue ^3.4.15; element-plus ^2.13.1'))
ok('旧库不产出空段（有小标题且有正文）',
  oldSec.some(l => l.startsWith('### ')) && oldSec.some(l => l.includes('- 框架: vue')))

// ════════════════════════════════════════════════════════════
section('12. ROLES 场景预算 / conventions 不动 / ROLES 随缓存')

/** 造一段超长的表格形态 SUMMARY（压缩视图只丢依赖行，表头/数据行都保留 → 预算压力真实） */
const longStack = (tag, n) => [
  '| 类别 | 事实 | 证据 |',
  '|------|------|------|',
  `| 语言 / 模块 | ${tag} ${'x'.repeat(n)} | package.json#type |`
].join('\n')
const longRoles = (tag, n) => `- 必须：${tag} 走按需引入 ${'y'.repeat(n)}`

// 单仓超长（SUMMARY 压缩视图 + ROLES 合计 > 800）→ 截断行恰 800（含截断标记，口径不变）
const repoR800 = path.join(sandbox.root, 'repo-r800')
makeKb(repoR800, path.join('.docs', 'llm-knowledge'), longStack('R8', 700), undefined, longRoles('R8', 150))
writeRepos('KBP-R800', { primary: 'r', repos: { r: repoR800 } })
const sec800 = kbProfile.buildProjectProfileSection('KBP-R800', 2)
const bodyLine800 = sec800.find(l => l.includes('x'.repeat(50)))
ok('ROLES 场景单仓截断行恰 800 字符（正文+截断标记，口径不变）',
  Boolean(bodyLine800) && bodyLine800.length === 800, String(bodyLine800 && bodyLine800.length))
ok('截断行落在 800 内（其它行不受影响）', sec800.every(l => l.length <= 800),
  JSON.stringify(sec800.map(l => l.length)))

// 多仓合计（ROLES 场景）: 摘要正文合计 ≤ 800，放不下的仓给路径提示行
const repoBd1 = path.join(sandbox.root, 'repo-bd1')
const repoBd2 = path.join(sandbox.root, 'repo-bd2')
makeKb(repoBd1, path.join('.docs', 'llm-knowledge'), longStack('B1', 280), undefined, longRoles('B1', 120))
makeKb(repoBd2, path.join('.docs', 'llm-knowledge'), longStack('B2', 280), undefined, longRoles('B2', 120))
writeRepos('KBP-BD', { primary: 'bd1', repos: { bd1: repoBd1, bd2: repoBd2 } })
const bdSec = kbProfile.buildProjectProfileSection('KBP-BD', 2)
// 摘要正文 = 排除小标题 / CUSTOM 指路行 / 超预算提示行 / 截断标记 / 空行（与第 4 节同口径）
const bdBodyChars = bdSec
  .filter(l => !l.startsWith('###'))
  .filter(l => !l.includes('CUSTOM 区'))
  .filter(l => !l.includes('摘要超出预算'))
  .filter(l => l !== '…（已截断）')
  .filter(l => l !== '')
  .reduce((n, l) => n + l.length, 0)
ok('ROLES 场景多仓正文合计 ≤ 800（整段预算口径不变）', bdBodyChars <= 800, String(bdBodyChars))
ok('放不下的仓给路径提示行（含仓名）', bdSec.some(l => l.includes('bd2: 摘要超出预算')), JSON.stringify(bdSec))
ok('仓边界截断末尾有整段标记', bdSec.some(l => l === '…（已截断）'))

// conventions 整块保留（压缩逻辑不动，方案 §4.3: 本期 conventions 不分层）
const convKeep = '- 缩进: 2 空格\n- 引号: single\n- 提交钩子: 不跳过'
const repoConv = path.join(sandbox.root, 'repo-conv-keep')
makeKb(repoConv, path.join('.docs', 'llm-knowledge'), stackTbl, convKeep, rolesFilled)
writeRepos('KBP-CONV', { primary: 'c', repos: { c: repoConv } })
ok('conventions SUMMARY 整块逐字保留（压缩只作用于 stack）',
  kbProfile.buildProjectProfileSection('KBP-CONV', 2).join('\n').includes(convKeep))

// ROLES 随缓存: 改盘后同 Story 二次调用不重读盘（缓存键仍为 storyId）
fs.writeFileSync(path.join(repoV31, '.docs', 'llm-knowledge', 'common', 'stack.md'),
  '# 技术栈\n\n<!-- SUMMARY:START -->\n- v2 摘要\n<!-- SUMMARY:END -->\n\n<!-- ROLES:START -->\n- 必须：v2 约束\n<!-- ROLES:END -->\n')
ok('ROLES 一并缓存（改盘后同 Story 仍读旧 ROLES，紧凑形态）',
  !kbProfile.buildProjectProfileSection('KBP-V31', 2).join('\n').includes('v2 摘要') &&
  kbProfile.buildProjectProfileSection('KBP-V31', 2).join('\n').includes('- PC UI: element-plus ^2.13.1'))
kbProfile.clearProfileCache()
const v2sec = kbProfile.buildProjectProfileSection('KBP-V31', 2).join('\n')
ok('清缓存后读到新 SUMMARY 与新 ROLES', v2sec.includes('v2 摘要') && v2sec.includes('- 必须：v2 约束'))

// ════════════════════════════════════════════════════════════
section('13. §4.1 真实形态夹具: 紧凑注入 + 预算实测 + 回退')

// 夹具 = 方案 §4.1 原始形态（表头/分隔/证据列齐全 + 长依赖行 + 全量 ROLES），
// 与 kb-init.cjs formatStackSummary / buildRolesBlock 的落盘形态逐字对齐
const stackBig = [
  '| 类别 | 事实 | 证据 |',
  '|------|------|------|',
  '| 语言 / 模块 | JavaScript (type=module) | package.json#type |',
  '| 运行时 | TS target=ESNext (jsconfig.json) · Node 未声明 | jsconfig.json |',
  '| 包管理器 | 未发现锁文件（依赖不可复现） | — |',
  '| 生产依赖 | vue ^3.4.15 · vue-router ^4.2.5 · pinia ^3.0.4 · element-plus ^2.13.1 · vant ^4.9.22 · axios ^1.13.2 · echarts ^6.1.0 | package.json#dependencies |',
  '| 开发依赖 | vite ^5.0.12 · @vitejs/plugin-legacy ^5.4.3 · unplugin-auto-import ^20.3.0 · unplugin-vue-components ^30.0.0 | package.json#devDependencies |',
  '| 样式 | tailwindcss ^3.4.1 · sass-embedded ^1.97.2 · postcss-pxtorem ^6.1.0 | package.json |',
  '| 命令（原文） | start=vite · build=vite build --mode prod · test=vite build --mode test（构建，非测试） · test:unit=node --test "tests/*.test.js"（测试） · lint=lint-staged（仅暂存区；全仓: lint:all） | package.json#scripts |',
  '| 环境与配置 | envDir=env · 代理 /live/ /liveajax/ /marketing/ · mode: dev/pre/pre-txnj/prod/prod-txnj | vite.config.js |',
  '| 兼容目标 | 未声明 browserslist；legacy 目标见配置 | — |',
  '| 路径别名 | @ -> src · @api -> src/api | jsconfig.json · vite.config.js |'
].join('\n')
const rolesBig = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| PC UI | element-plus ^2.13.1 | vite.config.js ElementPlusResolver |',
  '| H5 UI | vant ^4.9.22 | vite.config.js VantResolver |',
  '',
  '- 必须：模板内不写 import（auto-import 已接管 vue / vue-router / pinia / src/utils）',
  '- 必须：ECharts 走 echarts/core 按需引入',
  '- 禁止：新增第三方 UI 库（双端 UI 已确定）',
  '- 禁止：组件内直调 axios（统一走 src/api 封装）',
  '- 待确认：vuedraggable 源码 0 引用，是否移除'
].join('\n')

const repoBig = path.join(sandbox.root, 'repo-big')
makeKb(repoBig, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesBig)
writeRepos('KBP-BIG', { primary: 'big', repos: { big: repoBig } })
const bigLines = kbProfile.buildProjectProfileSection('KBP-BIG', 2)
const bigText = bigLines.join('\n')

// ① 紧凑形态: 无表格 chrome、无证据列文本、事实逐字保留
ok('注入段无表格 chrome（表头/分隔行丢弃，全部为列表行）',
  bigLines.filter(l => l && !l.startsWith('###') && !l.includes('ROLES / CUSTOM 区'))
    .every(l => !l.trim().startsWith('|')), bigText.slice(0, 200))
ok('证据列文本不出现（evidence 只在落盘文件里）',
  !bigText.includes('package.json#type') && !bigText.includes('package.json#scripts') &&
  !bigText.includes('vite.config.js'))
ok('事实内容逐字保留（版本串/命令原文/语义标注/缺失措辞）',
  bigText.includes('- 语言 / 模块: JavaScript (type=module)') &&
  bigText.includes('test=vite build --mode test（构建，非测试）') &&
  bigText.includes('未发现锁文件（依赖不可复现）'))
ok('依赖明细行丢弃（由 ROLES 角色表承担）',
  !bigText.includes('vue-router ^4.2.5') && !bigText.includes('unplugin-vue-components'))

// ② 压缩视图实测（目标 ≤ 550；命令/环境两行事实原文长 171+92，实测值见断言详情）
const bigBody = bigLines
  .filter(l => l && !l.startsWith('###') && !l.includes('ROLES / CUSTOM 区'))
  .join('\n')
const compactView = bigBody.split('\n- 必须：')[0]
ok('压缩视图正文实测 ≤ 550（§4.1 夹具，详情见断言输出）',
  compactView.length > 0 && compactView.length <= 550, String(compactView.length))

// ③ ROLES 判断层全量进入 800 预算
ok('「必须/禁止」4 条全部进入 800 预算',
  bigBody.includes('- 必须：模板内不写 import（auto-import 已接管 vue / vue-router / pinia / src/utils）') &&
  bigBody.includes('- 必须：ECharts 走 echarts/core 按需引入') &&
  bigBody.includes('- 禁止：新增第三方 UI 库（双端 UI 已确定）') &&
  bigBody.includes('- 禁止：组件内直调 axios（统一走 src/api 封装）'))
ok('角色表主行全部进入 800 预算（紧凑形态 - 角色: 选型）',
  bigBody.includes('- PC UI: element-plus ^2.13.1') && bigBody.includes('- H5 UI: vant ^4.9.22'))
ok('整套注入正文 ≤ 800（无截断标记）', !bigBody.includes('…（已截断）') && bigBody.length <= 800,
  String(bigBody.length))

// ④ 回退路径（ROLES 无效）: 同一 SUMMARY 退回含依赖明细的表格形态，且 ≤ 800
const repoBigSkel = path.join(sandbox.root, 'repo-big-skel')
makeKb(repoBigSkel, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesSkeleton)
writeRepos('KBP-BIGSKEL', { primary: 'bs', repos: { bs: repoBigSkel } })
const bigSkelLines = kbProfile.buildProjectProfileSection('KBP-BIGSKEL', 2)
const bigSkelText = bigSkelLines.join('\n')
ok('回退路径仍含依赖明细（表格原样保留）',
  bigSkelText.includes('| 生产依赖 |') && bigSkelText.includes('vue ^3.4.15'))
ok('回退路径正文 + 截断标记 ≤ 800（预算口径不变）',
  bigSkelLines.every(l => l.length <= 800) && bigSkelText.includes('…（已截断）'),
  JSON.stringify(bigSkelLines.map(l => l.length)))

// ════════════════════════════════════════════════════════════
section('14. 依据列只在落盘文件 / 混用占位符骨架判定')

// ① 注入段不带依据文本，落盘文件仍含（校验锚点还在）—— 防止将来有人把落盘校验一并删掉而无人发现
const bigStackFile = path.join(repoBig, '.docs', 'llm-knowledge', 'common', 'stack.md')
ok('注入段不含依据文本（ElementPlusResolver），落盘文件仍含该依据',
  !bigText.includes('ElementPlusResolver') &&
  fs.readFileSync(bigStackFile, 'utf-8').includes('vite.config.js ElementPlusResolver'),
  bigText.slice(0, 120))

// ② 混用占位符（写侧骨架 <TODO: …> / [TODO] 两种风格并存）全骨架 → 仍回退（判定按包含匹配，非精确等于）
const rolesMixedSkel = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| UI 库 | <TODO: 依赖与版本> | <TODO: 文件 标识符> |',
  '- 必须：<TODO>',
  '- 禁止：[TODO]',
  '- 待确认：[TODO]'
].join('\n')
const repoMixedSkel = path.join(sandbox.root, 'repo-mixed-todo')
makeKb(repoMixedSkel, path.join('.docs', 'llm-knowledge'), stackTbl, undefined, rolesMixedSkel)
writeRepos('KBP-MIXED', { primary: 'mx', repos: { mx: repoMixedSkel } })
const mixedSkelSec = kbProfile.buildProjectProfileSection('KBP-MIXED', 2).join('\n')
ok('混用占位符的全骨架仍回退（含依赖明细，不注入任何占位行）',
  mixedSkelSec.includes('| 生产依赖 |') &&
  !mixedSkelSec.includes('<TODO') && !mixedSkelSec.includes('[TODO]'))

// ③ 混用占位符但已有真实判断行 → 有效（不能因占位符风格混用误判为骨架）
const rolesMixedFilled = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| PC UI | element-plus ^2.13.1 | vite.config.js ElementPlusResolver |',
  '- 必须：模板内不写 import（auto-import 已接管）',
  '- 禁止：[TODO]',
  '- 待确认：<TODO>'
].join('\n')
const repoMixedFilled = path.join(sandbox.root, 'repo-mixed-filled')
makeKb(repoMixedFilled, path.join('.docs', 'llm-knowledge'), stackTbl, undefined, rolesMixedFilled)
writeRepos('KBP-MF', { primary: 'mf', repos: { mf: repoMixedFilled } })
const mixedFilledSec = kbProfile.buildProjectProfileSection('KBP-MF', 2).join('\n')
ok('混用占位符但含真实判断行 → 按 ROLES 有效注入（丢依赖明细）',
  mixedFilledSec.includes('- PC UI: element-plus ^2.13.1') &&
  mixedFilledSec.includes('- 必须：模板内不写 import') &&
  !mixedFilledSec.includes('| 生产依赖 |'))

// ════════════════════════════════════════════════════════════
section('15. conventions 分界行: 两段正文并存时插入')

// ① 两段并存: 分界行存在、位于 conventions 首行之前、ROLES 条目之后（不读成第 6 条判断）
const repoDiv = path.join(sandbox.root, 'repo-divider')
makeKb(repoDiv, path.join('.docs', 'llm-knowledge'), stackTbl, '- 缩进 2\n- 引号 single', rolesFilled)
writeRepos('KBP-DIV', { primary: 'd', repos: { d: repoDiv } })
const divText = kbProfile.buildProjectProfileSection('KBP-DIV', 2).join('\n')
ok('两段并存时插入分界行（位于 ROLES 之后、conventions 首行之前）',
  divText.indexOf('- 待确认：vuedraggable 是否移除') < divText.indexOf('编码规范（common/conventions）：') &&
  divText.indexOf('编码规范（common/conventions）：') < divText.indexOf('- 缩进 2'),
  divText.slice(-120))

// ② 只有 stack（无 conventions）→ 不加分界
ok('只有 stack（无 conventions）时注入段不含分界行',
  !bigText.includes('编码规范（common/conventions）：'))

// ②' 只有 conventions（无 stack 正文）→ 不加分界（单段不加，避免噪音）
const repoConvOnly = path.join(sandbox.root, 'repo-conv-only')
const kbConvOnly = path.join(repoConvOnly, '.docs', 'llm-knowledge')
fs.mkdirSync(path.join(kbConvOnly, 'common'), { recursive: true })
fs.writeFileSync(path.join(kbConvOnly, 'meta.yaml'), 'git:\n  hash: "x"\n')
fs.writeFileSync(path.join(kbConvOnly, 'common', 'stack.md'), '# 技术栈\n无 SUMMARY 块\n')
fs.writeFileSync(path.join(kbConvOnly, 'common', 'conventions.md'),
  '# 编码规范\n\n<!-- SUMMARY:START -->\n- 缩进 2\n<!-- SUMMARY:END -->\n')
writeRepos('KBP-CONVONLY', { primary: 'co', repos: { co: repoConvOnly } })
const convOnlyText = kbProfile.buildProjectProfileSection('KBP-CONVONLY', 2).join('\n')
ok('只有 conventions（无 stack 正文）时不加分界行',
  convOnlyText.includes('- 缩进 2') && !convOnlyText.includes('编码规范（common/conventions）：'))

// ③ 大夹具（紧凑 525 + ROLES 248）+ 分界 + conventions → 正文合计仍 ≤ 800（分界行计入预算，截断兜底）
const repoDivBig = path.join(sandbox.root, 'repo-divider-big')
makeKb(repoDivBig, path.join('.docs', 'llm-knowledge'), stackBig, '- 缩进 2 空格 · 引号 single', rolesBig)
writeRepos('KBP-DIVBIG', { primary: 'db', repos: { db: repoDivBig } })
const divBigLines = kbProfile.buildProjectProfileSection('KBP-DIVBIG', 2)
const divBigBody = divBigLines
  .filter(l => l && !l.startsWith('###') && !l.includes('ROLES / CUSTOM 区'))
  .join('\n')
ok('加分界行后正文合计仍 ≤ 800（分界行计入预算，截断兜底）',
  divBigBody.length <= 800 && divBigLines.every(l => l.length <= 800), String(divBigBody.length))

// ════════════════════════════════════════════════════════════
section('16. 预算感知依赖补充 / 表格转义还原 / 半填不塌')

// 半填 ROLES（审查场景: 2 角色 + 2 条清单即判有效）→ 正文短、剩余预算大 → 补充行出现
const rolesHalf = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| PC UI | element-plus ^2.13.1 | vite.config.js ElementPlusResolver |',
  '| H5 UI | vant ^4.9.22 | vite.config.js VantResolver |',
  '',
  '- 必须：模板内不写 import（auto-import 已接管）',
  '- 禁止：新增第三方 UI 库'
].join('\n')
const repoDep = path.join(sandbox.root, 'repo-dep')
makeKb(repoDep, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesHalf)
writeRepos('KBP-DEP', { primary: 'dep', repos: { dep: repoDep } })
const depLinesOut = kbProfile.buildProjectProfileSection('KBP-DEP', 2)
const depText = depLinesOut.join('\n')
// body 是含换行的单元素，用多行正则从拼接文本中提取补充行
const depLine = (depText.match(/^- 依赖: .+$/m) || [])[0] || null
ok('①ROLES 有效且有剩余预算 → 补「- 依赖:」行且至少列出 3 个包名',
  Boolean(depLine) && depLine.slice('- 依赖: '.length).split(' · ').length >= 3, depLine)
ok('①补充行位于 ROLES 之后（角色表行之后）',
  depText.indexOf('- H5 UI: vant ^4.9.22') < depText.indexOf('- 依赖: '), depText.slice(-160))
ok('④补充行只含包名、不含 ^ 版本号',
  Boolean(depLine) && !depLine.includes('^'), depLine)
const depBodyChars = depLinesOut
  .filter(l => l && !l.startsWith('###') && !l.includes('ROLES / CUSTOM 区'))
  .join('\n')
ok('①含补充行的正文合计 ≤ 800', depBodyChars.length <= 800, String(depBodyChars.length))

// ② 预算紧张（全量 ROLES，剩余 25 < 60 阈值）→ 不追加，正文仍 ≤ 800（section 13 的 KBP-BIG 夹具）
ok('②预算紧张时该行不出现，正文仍 ≤ 800',
  !bigText.includes('- 依赖: ') && bigBody.length <= 800)

// ③ ROLES 无效（回退完整 SUMMARY，依赖明细已在正文里）→ 不重复追加，避免同物两处
ok('③回退路径不追加补充行（依赖明细已含，不重复）',
  !bigSkelText.includes('- 依赖: ') && bigSkelText.includes('| 生产依赖 |'))

// ⑤ 半填（只填 1 条必须，其余 TODO）→ 信息量不塌：补充行仍在
const rolesOne = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '- 必须：模板内不写 import（auto-import 已接管）',
  '- 禁止：[TODO]',
  '- 待确认：<TODO>'
].join('\n')
const repoOne = path.join(sandbox.root, 'repo-one-must')
makeKb(repoOne, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesOne)
writeRepos('KBP-ONE', { primary: 'one', repos: { one: repoOne } })
const oneText = kbProfile.buildProjectProfileSection('KBP-ONE', 2).join('\n')
ok('⑤只填 1 条必须（半填 ROLES）→ 注入段仍含「- 依赖:」行（信息量不塌）',
  oneText.includes('- 依赖: ') && oneText.includes('- 必须：模板内不写 import'),
  oneText.slice(-140))

// escapeCell 的 `\|`（Markdown 表格转义）在紧凑列表中还原成 `|`
const stackEsc = [
  '| 类别 | 事实 | 证据 |',
  '|------|------|------|',
  '| 语言 / 模块 | JavaScript | package.json#type |',
  '| 命令（原文） | lint=eslint . --ext \\|.js\\| | package.json#scripts |'
].join('\n')
const repoEsc = path.join(sandbox.root, 'repo-esc')
makeKb(repoEsc, path.join('.docs', 'llm-knowledge'), stackEsc, undefined, rolesFilled)
writeRepos('KBP-ESC', { primary: 'esc', repos: { esc: repoEsc } })
const escText = kbProfile.buildProjectProfileSection('KBP-ESC', 2).join('\n')
ok('注入段不含 \\|（表格转义还原成 |），事实逐字',
  !escText.includes('\\|') && escText.includes('- 命令（原文）: lint=eslint . --ext |.js|'),
  escText.slice(0, 200))

// ════════════════════════════════════════════════════════════
section('17. 回退守卫状态化 / 退化分支不丢人工判断')

// 回退（骨架 ROLES）+ bullet 依赖明细 → 明细原样注入、不追加「- 依赖:」、无表格行
const stackBulletDeps = [
  '- 语言: JavaScript (type=module)',
  '- 生产依赖: vue ^3.4.15; element-plus ^2.13.1; vant ^4.9.22',
  '- 开发依赖: vite ^5.0.12',
  '- 关键命令: dev=vite'
].join('\n')
const repoN1 = path.join(sandbox.root, 'repo-n01')
makeKb(repoN1, path.join('.docs', 'llm-knowledge'), stackBulletDeps, undefined, rolesSkeleton)
writeRepos('KBP-N01', { primary: 'n1', repos: { n1: repoN1 } })
const n1Lines = kbProfile.buildProjectProfileSection('KBP-N01', 2)
const n1Text = n1Lines.join('\n')
ok('回退形态 + bullet 依赖明细 → 明细原样注入且不追加「- 依赖:」（守卫用 usedFallback 状态量，不扫文本）',
  n1Text.includes('- 生产依赖: vue ^3.4.15') && !n1Text.includes('- 依赖: '), n1Text.slice(0, 200))
ok('纯 bullet 夹具回退 → 注入段不含任何 | 分隔的表格行',
  !n1Lines.some(l => l.includes('|')), JSON.stringify(n1Lines))

// ①: 角色表被删空、只剩必须/禁止 → ROLES 有效，两条人工判断不丢
const rolesBulletsOnly = '- 必须：模板内不写 import（auto-import 已接管）\n- 禁止：组件内直调 axios（统一走 src/api 封装）'
const repoN2a = path.join(sandbox.root, 'repo-n02a')
makeKb(repoN2a, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesBulletsOnly)
writeRepos('KBP-N2A', { primary: 'n2a', repos: { n2a: repoN2a } })
const n2aText = kbProfile.buildProjectProfileSection('KBP-N2A', 2).join('\n')
ok('①无角色表、只剩必须/禁止 → ROLES 有效注入，两条人工判断都在',
  n2aText.includes('- 必须：模板内不写 import') && n2aText.includes('- 禁止：组件内直调 axios'),
  n2aText.slice(-200))
ok('①不回退成完整 SUMMARY（无依赖明细表格行），依赖补充行兜底',
  !n2aText.includes('| 生产依赖 |') && n2aText.includes('- 依赖: '))

// ①': 残缺表格（无表头的分隔行 + 已填数据行，旧的表格行门槛会整块丢）→ 现判有效
const rolesNoHeader = [
  '|------|------|------|',
  '| PC UI | element-plus ^2.13.1 | vite.config.js ElementPlusResolver |'
].join('\n')
const repoN2b = path.join(sandbox.root, 'repo-n02b')
makeKb(repoN2b, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesNoHeader)
writeRepos('KBP-N2B', { primary: 'n2b', repos: { n2b: repoN2b } })
const n2bText = kbProfile.buildProjectProfileSection('KBP-N2B', 2).join('\n')
ok('①\'残缺表格（无表头）+ 已填数据行 → ROLES 有效注入（旧表格行门槛会整块丢）',
  n2bText.includes('- PC UI: element-plus ^2.13.1') && !n2bText.includes('| 生产依赖 |'),
  n2bText.slice(-160))

// ②: 表头存在但内容全是 TODO → 仍判骨架并回退（防止骨架判定被打穿）
const repoN2c = path.join(sandbox.root, 'repo-n02c')
makeKb(repoN2c, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesSkeleton)
writeRepos('KBP-N2C', { primary: 'n2c', repos: { n2c: repoN2c } })
const n2cText = kbProfile.buildProjectProfileSection('KBP-N2C', 2).join('\n')
ok('②全 TODO 骨架仍判骨架并回退（含依赖明细、不注入 TODO 占位行）',
  n2cText.includes('| 生产依赖 |') && !n2cText.includes('[TODO]') && !n2cText.includes('<TODO'),
  n2cText.slice(0, 120))

// 表头行兜底：人工把分隔行删掉后，`| 角色 | 选型 | 依据 |` 不得被压成 `- 角色: 选型` 噪声
// （结构识别依赖「分隔行紧邻表头」，残缺表格只能靠首列文案兜底，见 ROLES_HEADER_RE）
const rolesHeaderNoSep = [
  '| 角色 | 选型 | 依据 |',
  '| PC UI | element-plus ^2.13.1 | vite.config.js ElementPlusResolver |'
].join('\n')
const repoHdr = path.join(sandbox.root, 'repo-hdr-nosep')
makeKb(repoHdr, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesHeaderNoSep)
writeRepos('KBP-HDR', { primary: 'hdr', repos: { hdr: repoHdr } })
const hdrText = kbProfile.buildProjectProfileSection('KBP-HDR', 2).join('\n')
ok('表头缺分隔行 → 不把表头压成「- 角色: 选型」噪声',
  !hdrText.includes('- 角色:') && hdrText.includes('- PC UI: element-plus ^2.13.1'),
  hdrText.slice(-160))

// 角色名恰好叫「角色」的合法数据行不得被表头兜底误伤
const rolesNameIsRole = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| 角色 | admin-service ^1.2.0 | vite.config.js roleResolver |'
].join('\n')
const repoRoleNamedRole = path.join(sandbox.root, 'repo-role-named-role')
makeKb(repoRoleNamedRole, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesNameIsRole)
writeRepos('KBP-ROLENAME', { primary: 'rn', repos: { rn: repoRoleNamedRole } })
const roleNamedRoleText = kbProfile.buildProjectProfileSection('KBP-ROLENAME', 2).join('\n')
ok('角色名恰为「角色」的数据行不被当表头丢弃',
  roleNamedRoleText.includes('- 角色: admin-service ^1.2.0'), roleNamedRoleText.slice(-160))

// 缺分隔行 + 全 TODO → 判定层与渲染层同口径，必须判骨架并回退（不得把 TODO 泄进 prompt）
const rolesNoSepAllTodo = [
  '| 角色 | 选型 | 依据 |',
  '| [TODO: 角色] | [TODO: 依赖与版本] | [TODO: 文件 标识符] |',
  '- 必须：[TODO]'
].join('\n')
const repoHeaderNoSepAllTodo = path.join(sandbox.root, 'repo-hdr-nosep-todo')
makeKb(repoHeaderNoSepAllTodo, path.join('.docs', 'llm-knowledge'), stackBig, undefined, rolesNoSepAllTodo)
writeRepos('KBP-HDRTODO', { primary: 'ht', repos: { ht: repoHeaderNoSepAllTodo } })
const headerNoSepTodoText = kbProfile.buildProjectProfileSection('KBP-HDRTODO', 2).join('\n')
ok('缺分隔行 + 全 TODO → 判骨架回退，TODO 占位不进注入段',
  headerNoSepTodoText.includes('| 生产依赖 |') && !headerNoSepTodoText.includes('[TODO]') &&
  !headerNoSepTodoText.includes('<TODO'), headerNoSepTodoText.slice(0, 140))

// ════════════════════════════════════════════════════════════
summarize(sandbox)
