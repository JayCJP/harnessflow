#!/usr/bin/env node
/**
 * kb-profile.test.js — 按端层分目录的知识库规则只读消费层回归测试
 *
 * 覆盖：
 *   1. resolveKbRoots / resolveKbRoot: frontend/backend 端层探测与排序、--layer 精确筛选、拒绝根层裸 kb.json 与旧版 meta.yaml
 *   2. 单端层 Phase 分级注入（Phase 0/1 路径提示、Phase 2/3 直注 rules.md、Phase 4/无效值空数组）与缓存
 *   3. 全栈同仓多端层（frontend + backend 并存）与多仓多端层标签与预算控制
 *   4. 800 字符硬预算（单行截断、多行整行边界截断、仓/端层边界降级）
 *   5. prompt-builder 联动（Phase 2 & fix-loop 注入位置）与未初始化仓静默跳过
 */

const fs = require('fs')
const path = require('path')
const { makeSandbox, ok, section, summarize } = require('./_helpers')

const SCRIPTS_DIR = path.resolve(__dirname, '..')
const sandbox = makeSandbox('harness-kbp-')
const storyDir = sandbox.storyDir

const kbProfile = require(path.join(SCRIPTS_DIR, 'lib/kb-profile'))
const promptBuilder = require(path.join(SCRIPTS_DIR, 'services/prompt-builder'))

function makeLayerKb (repoRoot, layer, rulesContent, opts = {}) {
  const kbRoot = path.join(repoRoot, '.docs', 'llm-knowledge', layer)
  fs.mkdirSync(path.join(kbRoot, 'domains'), { recursive: true })
  fs.writeFileSync(path.join(kbRoot, 'kb.json'), JSON.stringify({
    version: 3,
    layer,
    project: { name: 'demo', type: layer, sourceRoot: opts.sourceRoot || 'src' },
    git: { hash: 'abc1234', updatedAt: '2026-12-29' },
    domains: []
  }, null, 2))
  if (rulesContent !== undefined) {
    fs.writeFileSync(path.join(kbRoot, 'rules.md'), rulesContent, 'utf-8')
  }
  if (opts.glossary !== false) {
    fs.writeFileSync(path.join(kbRoot, 'glossary.md'), '# 业务术语\n', 'utf-8')
  }
}

function writeRepos (id, repos) {
  fs.mkdirSync(storyDir(id), { recursive: true })
  fs.writeFileSync(path.join(storyDir(id), 'repos.json'), JSON.stringify(repos))
}

// ════════════════════════════════════════════════════════════
section('1. resolveKbRoots / resolveKbRoot: 端层发现、排序与旧版拒绝')

const repoFe = path.join(sandbox.root, 'repo-fe')
const repoFullstack = path.join(sandbox.root, 'repo-fullstack')
const repoFlatOnly = path.join(sandbox.root, 'repo-flat-only')
const repoLegacyOnly = path.join(sandbox.root, 'repo-legacy-only')
const repoNone = path.join(sandbox.root, 'repo-none')
fs.mkdirSync(repoNone, { recursive: true })

makeLayerKb(repoFe, 'frontend', '# 前端工程规则\n- 命令: `pnpm test`\n- 禁止: 组件内直调 axios')
makeLayerKb(repoFullstack, 'backend', '# 后端规则\n- 命令: `go test ./...`')
makeLayerKb(repoFullstack, 'frontend', '# 前端规则\n- 命令: `pnpm dev`')
makeLayerKb(repoFullstack, 'shared', '# 公共规则\n- 共享契约')

// 根层裸 kb.json 与旧版 meta.yaml 不应再被识别
fs.mkdirSync(path.join(repoFlatOnly, '.docs', 'llm-knowledge'), { recursive: true })
fs.writeFileSync(path.join(repoFlatOnly, '.docs', 'llm-knowledge', 'kb.json'), '{"version":2}')
fs.mkdirSync(path.join(repoLegacyOnly, '.docs', 'llm-knowledge', 'frontend', 'common'), { recursive: true })
fs.writeFileSync(path.join(repoLegacyOnly, '.docs', 'llm-knowledge', 'frontend', 'meta.yaml'), 'git:\n  hash: "abc"\n')
fs.writeFileSync(path.join(repoLegacyOnly, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), '# legacy\n')

ok('纯前端仓命中 .docs/llm-knowledge/frontend',
  kbProfile.resolveKbRoot(repoFe) === path.join(repoFe, '.docs', 'llm-knowledge', 'frontend'))

const fsRoots = kbProfile.resolveKbRoots(repoFullstack)
ok('全栈同仓按 frontend → backend → 其余字母序返回全部端层',
  fsRoots.map(r => r.layer).join(',') === 'frontend,backend,shared',
  fsRoots.map(r => r.layer).join(','))
ok('按 layer 参数精确筛选 backend 端层',
  kbProfile.resolveKbRoot(repoFullstack, 'backend') === path.join(repoFullstack, '.docs', 'llm-knowledge', 'backend'))
ok('按不存在的 layer 筛选返回 null',
  kbProfile.resolveKbRoot(repoFe, 'backend') === null)
ok('不再兼容根层裸 kb.json（无端层子目录返回 null）',
  kbProfile.resolveKbRoot(repoFlatOnly) === null)
ok('不再兼容旧版 meta.yaml（返回 null）',
  kbProfile.resolveKbRoot(repoLegacyOnly) === null)
ok('未初始化仓与非法入参返回 null/空数组不抛错',
  kbProfile.resolveKbRoot(repoNone) === null &&
  kbProfile.resolveKbRoot(null) === null &&
  kbProfile.resolveKbRoots(123).length === 0)

// ════════════════════════════════════════════════════════════
section('2. 单端层 Phase 分级注入与缓存')

writeRepos('S-FE', { primary: 'app', repos: { app: repoFe } })
kbProfile.clearProfileCache()

const p0 = kbProfile.buildProjectProfileSection('S-FE', 0)
const p1 = kbProfile.buildProjectProfileSection('S-FE', 1)
const p2 = kbProfile.buildProjectProfileSection('S-FE', 2)
const p3 = kbProfile.buildProjectProfileSection('S-FE', '3')
const p4 = kbProfile.buildProjectProfileSection('S-FE', 4)
const pNull = kbProfile.buildProjectProfileSection('S-FE', null)

ok('Phase 0 仅输出路径提示（含 frontend/rules.md、frontend/kb.json、frontend/glossary.md）',
  p0.length === 1 &&
  p0[0].includes('frontend/rules.md') &&
  p0[0].includes('frontend/kb.json') &&
  p0[0].includes('frontend/glossary.md'))
ok('Phase 1 与 Phase 0 口径一致', p1.length === 1 && p1[0].includes('frontend/rules.md'))
ok('Phase 2 直接注入 rules.md 正文与指路行',
  p2.join('\n').includes('组件内直调 axios') && p2.join('\n').includes('完整规则见'))
ok('Phase "3" 字符串数字正确归一并注入', p3.join('\n').includes('pnpm test'))
ok('Phase 4 返回空数组', p4.length === 0)
ok('无效 phase 返回空数组', pNull.length === 0)

// 缓存验证
const rulesFile = path.join(repoFe, '.docs', 'llm-knowledge', 'frontend', 'rules.md')
fs.writeFileSync(rulesFile, '# 更新后规则\n- 必须: 使用 Pinia', 'utf-8')
const p2Cached = kbProfile.buildProjectProfileSection('S-FE', 2)
ok('单进程内缓存命中（未清缓存前仍返回旧正文）', p2Cached.join('\n').includes('组件内直调 axios'))
kbProfile.clearProfileCache()
const p2Reloaded = kbProfile.buildProjectProfileSection('S-FE', 2)
ok('clearProfileCache 后重新读盘生效', p2Reloaded.join('\n').includes('使用 Pinia'))

// ════════════════════════════════════════════════════════════
section('3. 全栈同仓多端层（frontend + backend）注入与标签')

writeRepos('S-FS', { primary: 'mono', repos: { mono: repoFullstack } })
kbProfile.clearProfileCache()

const fsP0 = kbProfile.buildProjectProfileSection('S-FS', 0)
const fsP2 = kbProfile.buildProjectProfileSection('S-FS', 2).join('\n')
ok('全栈同仓 Phase 0 按端层输出 3 条路径提示并标注端层名',
  fsP0.length === 3 &&
  fsP0[0].includes('（frontend）') &&
  fsP0[1].includes('（backend）') &&
  fsP0[2].includes('（shared）'))
ok('全栈同仓 Phase 2 依次注入 frontend 与 backend 规则并标注端层标题',
  fsP2.includes('### 技术栈与编码规范摘要（frontend）') &&
  fsP2.includes('pnpm dev') &&
  fsP2.includes('### 技术栈与编码规范摘要（backend）') &&
  fsP2.includes('go test ./...'))

// ════════════════════════════════════════════════════════════
section('4. 800 字符硬预算（单行截断、多行整行边界截断、多端层边界降级）')

const repoLong = path.join(sandbox.root, 'repo-long')
makeLayerKb(repoLong, 'frontend', '规'.repeat(1200))
writeRepos('S-LONG', { primary: 'app', repos: { app: repoLong } })
kbProfile.clearProfileCache()

const longBody = kbProfile.buildProjectProfileSection('S-LONG', 2)[1]
ok('单行超 800 字符被硬截断且含截断标记',
  longBody.length === 800 && longBody.endsWith('…（已截断）'),
  `len=${longBody.length}`)

const repoMultiLineLong = path.join(sandbox.root, 'repo-multiline-long')
const multiLineRules = Array.from({ length: 30 }, (_, i) => `- 规则-${String(i + 1).padStart(2, '0')}: 必须使用统一封装模块 package-entry-${i + 1}`).join('\n')
makeLayerKb(repoMultiLineLong, 'frontend', multiLineRules)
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

const repoBudgetMono = path.join(sandbox.root, 'repo-budget-mono')
makeLayerKb(repoBudgetMono, 'frontend', 'F'.repeat(500))
makeLayerKb(repoBudgetMono, 'backend', 'B'.repeat(500))
writeRepos('S-BUDGET-MONO', { primary: 'mono', repos: { mono: repoBudgetMono } })
kbProfile.clearProfileCache()

const monoBudgetText = kbProfile.buildProjectProfileSection('S-BUDGET-MONO', 2).join('\n')
ok('全栈同仓超预算时优先完整保留 frontend，backend 降级为路径提示并标注截断',
  monoBudgetText.includes('F'.repeat(500)) &&
  !monoBudgetText.includes('B'.repeat(500)) &&
  monoBudgetText.includes('backend: 摘要超出预算') &&
  monoBudgetText.includes('…（已截断）'))

const repoA = path.join(sandbox.root, 'repo-a')
const repoB = path.join(sandbox.root, 'repo-b')
makeLayerKb(repoA, 'frontend', 'A'.repeat(500))
makeLayerKb(repoB, 'backend', 'B'.repeat(500))
writeRepos('S-MULTI', { primary: 'a', repos: { a: repoA, b: repoB } })
kbProfile.clearProfileCache()

const multiText = kbProfile.buildProjectProfileSection('S-MULTI', 2).join('\n')
ok('多仓首仓完整注入、次仓在仓边界降级为路径提示并标注截断',
  multiText.includes('A'.repeat(500)) &&
  !multiText.includes('B'.repeat(500)) &&
  multiText.includes('仓: b: 摘要超出预算') &&
  multiText.includes('…（已截断）'))

// ════════════════════════════════════════════════════════════
section('5. prompt-builder 联动（Phase 2 & fix-loop 注入位置）与无 KB 跳过')

fs.writeFileSync(path.join(storyDir('S-FE'), 'e2e-state.json'), JSON.stringify({
  storyId: 'S-FE', phase: 2, status: 'running', mode: 'run'
}))
const pb = promptBuilder.buildAgentPrompt({ storyId: 'S-FE', targetPhase: 2 })
const profIdx = pb.agentPrompt.indexOf('## 项目技术栈与编码规范（知识库摘要）')
const consIdx = pb.agentPrompt.indexOf('## 约束')
ok('buildAgentPrompt(Phase 2) 注入摘要段且位于「## 约束」之前',
  profIdx > -1 && consIdx > profIdx && pb.agentPrompt.includes('使用 Pinia'))

const fixPrompt = promptBuilder.buildFixLoopSpawnPrompt({
  storyId: 'S-FE',
  round: 1,
  maxRounds: 2,
  issues: [{ id: 'B1', severity: 'BLOCKER', description: '缺清理', file: 'src/a.vue' }],
  affectedFiles: ['src/a.vue']
})
const fixProfIdx = fixPrompt.indexOf('## 项目技术栈与编码规范（知识库摘要）')
const fixConsIdx = fixPrompt.indexOf('### 约束')
ok('buildFixLoopSpawnPrompt 注入摘要段且位于「### 约束」之前',
  fixProfIdx > -1 && fixConsIdx > fixProfIdx && fixPrompt.includes('使用 Pinia'))

writeRepos('S-NONE', { primary: 'none', repos: { none: repoNone } })
kbProfile.clearProfileCache()
ok('无知识库静默返回空数组', kbProfile.buildProjectProfileSection('S-NONE', 2).length === 0)

sandbox.cleanup()
summarize('kb-profile.test.js')
