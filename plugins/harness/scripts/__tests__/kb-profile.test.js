#!/usr/bin/env node
/**
 * kb-profile.test.js — 知识库规则与技术栈摘要只读消费层回归测试
 *
 * 覆盖：
 *   1. resolveKbRoot: 新版 kb.json 优先 / 遗留 meta.yaml 扁平与端层打分 / 无效入参
 *   2. 新版布局（kb.json + rules.md）: Phase 0/1 路径提示、Phase 2/3 直注、Phase 4/5 空数组
 *   3. 800 字符硬预算: 单仓超长截断（含标记 ≤800）/ 多仓合计 ≤800 仓边界截断
 *   4. 单进程缓存与 clearProfileCache + 缺失知识库静默跳过
 *   5. prompt-builder 联动: Phase 2/3 & fix-loop 注入位置位于约束段之前
 *   6. 遗留布局兼容: frontend/meta.yaml + common/stack.md（SUMMARY + ROLES / TODO 骨架降级）+ conventions.md
 */

const fs = require('fs')
const path = require('path')
const { makeSandbox, ok, section, summarize } = require('./_helpers')

const SCRIPTS_DIR = path.resolve(__dirname, '..')
const sandbox = makeSandbox('harness-kbp-')
const storyDir = sandbox.storyDir

const kbProfile = require(path.join(SCRIPTS_DIR, 'lib/kb-profile'))
const promptBuilder = require(path.join(SCRIPTS_DIR, 'services/prompt-builder'))

function makeV2Kb (repoRoot, rulesContent) {
  const kbRoot = path.join(repoRoot, '.docs', 'llm-knowledge')
  fs.mkdirSync(path.join(kbRoot, 'domains'), { recursive: true })
  fs.writeFileSync(path.join(kbRoot, 'kb.json'), JSON.stringify({
    version: 2,
    project: { name: 'demo', type: 'frontend', sourceRoot: 'src' },
    git: { hash: 'abc1234', updatedAt: '2026-12-28' },
    domains: []
  }, null, 2))
  if (rulesContent !== undefined) {
    fs.writeFileSync(path.join(kbRoot, 'rules.md'), rulesContent, 'utf-8')
  }
  fs.writeFileSync(path.join(kbRoot, 'glossary.md'), '# 业务术语\n', 'utf-8')
}

function makeLegacyKb (repoRoot, kbRelRoot, stackSummary, convSummary, roles) {
  const kbRoot = path.join(repoRoot, kbRelRoot)
  fs.mkdirSync(path.join(kbRoot, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbRoot, 'meta.yaml'), 'git:\n  hash: "abc123def0"\n')
  const rolesBlock = roles === undefined ? '' : `\n<!-- ROLES:START -->\n${roles}\n<!-- ROLES:END -->\n`
  fs.writeFileSync(
    path.join(kbRoot, 'common', 'stack.md'),
    `# 技术栈\n\n<!-- SUMMARY:START -->\n${stackSummary}\n<!-- SUMMARY:END -->\n${rolesBlock}`
  )
  if (convSummary !== undefined) {
    fs.writeFileSync(
      path.join(kbRoot, 'common', 'conventions.md'),
      `# 编码规范\n\n<!-- SUMMARY:START -->\n${convSummary}\n<!-- SUMMARY:END -->\n`
    )
  }
}

function writeRepos (id, repos) {
  fs.mkdirSync(storyDir(id), { recursive: true })
  fs.writeFileSync(path.join(storyDir(id), 'repos.json'), JSON.stringify(repos))
}

// ════════════════════════════════════════════════════════════
section('1. resolveKbRoot: v2 优先 / 遗留兼容 / 异常入参')

const repoV2 = path.join(sandbox.root, 'repo-v2')
const repoLegacyFlat = path.join(sandbox.root, 'repo-legacy-flat')
const repoLegacyFe = path.join(sandbox.root, 'repo-legacy-fe')
const repoBoth = path.join(sandbox.root, 'repo-both')
const repoNone = path.join(sandbox.root, 'repo-none')
fs.mkdirSync(repoNone, { recursive: true })

makeV2Kb(repoV2, '# 工程规则\n- 命令: `pnpm test`\n- 禁止: 组件内直调 axios')
makeLegacyKb(repoLegacyFlat, path.join('.docs', 'llm-knowledge'), '- 语言: Node 20')
makeLegacyKb(repoLegacyFe, path.join('.docs', 'llm-knowledge', 'frontend'), '- 框架: Vue 3')
makeV2Kb(repoBoth, '# 新版规则')
makeLegacyKb(repoBoth, path.join('.docs', 'llm-knowledge', 'frontend'), '- 旧版前端')

ok('v2 布局命中 .docs/llm-knowledge',
  kbProfile.resolveKbRoot(repoV2) === path.join(repoV2, '.docs', 'llm-knowledge'))
ok('v2 与旧端层共存时优先命中 v2 根',
  kbProfile.resolveKbRoot(repoBoth) === path.join(repoBoth, '.docs', 'llm-knowledge'))
ok('旧扁平布局命中 .docs/llm-knowledge',
  kbProfile.resolveKbRoot(repoLegacyFlat) === path.join(repoLegacyFlat, '.docs', 'llm-knowledge'))
ok('旧端层布局命中 .docs/llm-knowledge/frontend',
  kbProfile.resolveKbRoot(repoLegacyFe) === path.join(repoLegacyFe, '.docs', 'llm-knowledge', 'frontend'))
ok('未初始化仓返回 null', kbProfile.resolveKbRoot(repoNone) === null)
ok('非法入参返回 null 不抛错', kbProfile.resolveKbRoot(null) === null && kbProfile.resolveKbRoot(123) === null)

// ════════════════════════════════════════════════════════════
section('2. 新版 rules.md Phase 分级注入与缓存')

writeRepos('S-V2', { primary: 'app', repos: { app: repoV2 } })
kbProfile.clearProfileCache()

const p0 = kbProfile.buildProjectProfileSection('S-V2', 0)
const p1 = kbProfile.buildProjectProfileSection('S-V2', 1)
const p2 = kbProfile.buildProjectProfileSection('S-V2', 2)
const p3 = kbProfile.buildProjectProfileSection('S-V2', '3')
const p4 = kbProfile.buildProjectProfileSection('S-V2', 4)
const pNull = kbProfile.buildProjectProfileSection('S-V2', null)

ok('Phase 0 仅输出路径提示（含 rules.md、kb.json 与 glossary.md）',
  p0.length === 1 && p0[0].includes('rules.md') && p0[0].includes('kb.json') && p0[0].includes('glossary.md'))
ok('Phase 1 与 Phase 0 口径一致', p1.length === 1 && p1[0].includes('rules.md'))
ok('Phase 2 直接注入 rules.md 正文与指路行',
  p2.join('\n').includes('组件内直调 axios') && p2.join('\n').includes('完整规则见'))
ok('Phase "3" 字符串数字正确归一并注入', p3.join('\n').includes('pnpm test'))
ok('Phase 4 返回空数组', p4.length === 0)
ok('无效 phase 返回空数组', pNull.length === 0)

// 缓存验证
const rulesFile = path.join(repoV2, '.docs', 'llm-knowledge', 'rules.md')
fs.writeFileSync(rulesFile, '# 更新后规则\n- 必须: 使用 Pinia', 'utf-8')
const p2Cached = kbProfile.buildProjectProfileSection('S-V2', 2)
ok('单进程内缓存命中（未清缓存前仍返回旧正文）', p2Cached.join('\n').includes('组件内直调 axios'))
kbProfile.clearProfileCache()
const p2Reloaded = kbProfile.buildProjectProfileSection('S-V2', 2)
ok('clearProfileCache 后重新读盘生效', p2Reloaded.join('\n').includes('使用 Pinia'))

// ════════════════════════════════════════════════════════════
section('3. 800 字符硬预算（单仓截断 & 多仓仓边界截断）')

const repoLong = path.join(sandbox.root, 'repo-long')
makeV2Kb(repoLong, '规'.repeat(1200))
writeRepos('S-LONG', { primary: 'app', repos: { app: repoLong } })
kbProfile.clearProfileCache()

const longLines = kbProfile.buildProjectProfileSection('S-LONG', 2)
const longBody = longLines[1]
ok('单仓超 800 字符被硬截断且含截断标记',
  longBody.length === 800 && longBody.endsWith('…（已截断）'),
  `len=${longBody.length}`)

const repoMultiLineLong = path.join(sandbox.root, 'repo-multiline-long')
const multiLineRules = Array.from({ length: 30 }, (_, i) => `- 规则-${String(i + 1).padStart(2, '0')}: 必须使用统一封装模块 package-entry-${i + 1}`).join('\n')
makeV2Kb(repoMultiLineLong, multiLineRules)
writeRepos('S-MLLONG', { primary: 'app', repos: { app: repoMultiLineLong } })
kbProfile.clearProfileCache()
const mlBody = kbProfile.buildProjectProfileSection('S-MLLONG', 2)[1]
const mlRows = mlBody.split('\n')
const lastContentRow = mlRows[mlRows.length - 2] || ''
ok('多行超 800 字符按整行边界截断（不劈断单词且总长 ≤800）',
  mlBody.length <= 800 &&
  mlRows[mlRows.length - 1] === '…（已截断）' &&
  /package-entry-\d+$/.test(lastContentRow),
  `len=${mlBody.length}, lastRow=${lastContentRow}`)

const repoA = path.join(sandbox.root, 'repo-a')
const repoB = path.join(sandbox.root, 'repo-b')
makeV2Kb(repoA, 'A'.repeat(500))
makeV2Kb(repoB, 'B'.repeat(500))
writeRepos('S-MULTI', { primary: 'a', repos: { a: repoA, b: repoB } })
kbProfile.clearProfileCache()

const multiText = kbProfile.buildProjectProfileSection('S-MULTI', 2).join('\n')
ok('多仓首仓完整注入、次仓在仓边界降级为路径提示并标注截断',
  multiText.includes('A'.repeat(500)) &&
  !multiText.includes('B'.repeat(500)) &&
  multiText.includes('b: 摘要超出预算') &&
  multiText.includes('…（已截断）'))

// ════════════════════════════════════════════════════════════
section('4. prompt-builder 联动（Phase 2 & fix-loop 注入位置）')

fs.writeFileSync(path.join(storyDir('S-V2'), 'e2e-state.json'), JSON.stringify({
  storyId: 'S-V2', phase: 2, status: 'running', mode: 'run'
}))
const pb = promptBuilder.buildAgentPrompt({ storyId: 'S-V2', targetPhase: 2 })
const profIdx = pb.agentPrompt.indexOf('## 项目技术栈与编码规范（知识库摘要）')
const consIdx = pb.agentPrompt.indexOf('## 约束')
ok('buildAgentPrompt(Phase 2) 注入摘要段且位于「## 约束」之前',
  profIdx > -1 && consIdx > profIdx && pb.agentPrompt.includes('使用 Pinia'))

const fixPrompt = promptBuilder.buildFixLoopSpawnPrompt({
  storyId: 'S-V2',
  round: 1,
  maxRounds: 2,
  issues: [{ id: 'B1', severity: 'BLOCKER', description: '缺清理', file: 'src/a.vue' }],
  affectedFiles: ['src/a.vue']
})
const fixProfIdx = fixPrompt.indexOf('## 项目技术栈与编码规范（知识库摘要）')
const fixConsIdx = fixPrompt.indexOf('### 约束')
ok('buildFixLoopSpawnPrompt 注入摘要段且位于「### 约束」之前',
  fixProfIdx > -1 && fixConsIdx > fixProfIdx && fixPrompt.includes('使用 Pinia'))

// 无 KB 仓静默跳过
writeRepos('S-NONE', { primary: 'none', repos: { none: repoNone } })
kbProfile.clearProfileCache()
ok('无知识库静默返回空数组', kbProfile.buildProjectProfileSection('S-NONE', 2).length === 0)

// ════════════════════════════════════════════════════════════
section('5. 遗留布局兼容（meta.yaml + common/stack.md + conventions.md）')

const repoLegacyFull = path.join(sandbox.root, 'repo-legacy-full')
makeLegacyKb(
  repoLegacyFull,
  path.join('.docs', 'llm-knowledge', 'frontend'),
  '- 框架: Vue 3\n- 命令: pnpm dev',
  '- 缩进: 2 spaces',
  '- 禁止: 组件内直调 axios'
)
writeRepos('S-LEG', { primary: 'fe', repos: { fe: repoLegacyFull } })
kbProfile.clearProfileCache()

const legText = kbProfile.buildProjectProfileSection('S-LEG', 2).join('\n')
ok('遗留布局提取 SUMMARY + 有效 ROLES + conventions 分界行',
  legText.includes('Vue 3') &&
  legText.includes('组件内直调 axios') &&
  legText.includes('编码规范（common/conventions）：') &&
  legText.includes('2 spaces'))

// TODO 骨架不泄入 prompt
const repoLegacyTodo = path.join(sandbox.root, 'repo-legacy-todo')
makeLegacyKb(
  repoLegacyTodo,
  path.join('.docs', 'llm-knowledge'),
  '- 语言: Node 20',
  undefined,
  '| 角色 | 选型 | 依据 |\n|---|---|---|\n| <TODO> | <TODO> | <TODO> |'
)
writeRepos('S-LEG-TODO', { primary: 'app', repos: { app: repoLegacyTodo } })
kbProfile.clearProfileCache()
const todoText = kbProfile.buildProjectProfileSection('S-LEG-TODO', 2).join('\n')
ok('遗留 ROLES 全 TODO 骨架时不泄入 prompt，回退 SUMMARY',
  todoText.includes('Node 20') && !todoText.includes('<TODO>'))

// 真实大仓库场景：超长生产依赖表不得把 ROLES 必须/禁止挤出 800 字符预算
const repoLegacyBig = path.join(sandbox.root, 'repo-legacy-big')
const hugeDeps = Array.from({ length: 40 }, (_, i) => `pkg-name-${i} ^1.0.${i}`).join(' · ')
makeLegacyKb(
  repoLegacyBig,
  path.join('.docs', 'llm-knowledge', 'frontend'),
  `| 类别 | 事实 | 证据 |\n|------|------|------|\n| 生产依赖 | ${hugeDeps} | package.json |\n| 命令 | dev=vite | package.json |`,
  '- .eslintrc.cjs: 显式关闭规则=vue/multi-word-component-names',
  '| 角色 | 选型 | 依据 |\n|------|------|------|\n| 框架 | vue ^3.4 | src/App.vue |\n- 禁止：组件内直调 axios'
)
writeRepos('S-LEG-BIG', { primary: 'fe', repos: { fe: repoLegacyBig } })
kbProfile.clearProfileCache()
const bigText = kbProfile.buildProjectProfileSection('S-LEG-BIG', 2).join('\n')
ok('遗留超长生产依赖表被压缩剔除，ROLES 禁止规则与框架角色成功进入 800 预算',
  bigText.includes('组件内直调 axios') && bigText.includes('- 框架: vue ^3.4') && !bigText.includes('pkg-name-0'))

sandbox.cleanup()
summarize('kb-profile.test.js')
