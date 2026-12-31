#!/usr/bin/env node
/**
 * docs-consistency.test.js — 零依赖 Markdown 一致性与防漂移回归测试
 *
 * 覆盖：
 *   1. 插件运行时零外部依赖（package.json dependencies 保持 {}）
 *   2. 仅扫描现役 agents/*.md 与 skills/**\/*.md（历史区 .docs/plan-to/ 不纳入禁用词拦截），确保不含已淘汰工具名/旧字段/旧指标
 *   3. 关键角色与模板文档与脚本契约对齐（archive/code-review-round、../skills/ 相对路径、403 与零缺陷区分、接受/处理、story-info.json 顺序、TAPD_MCP_Server）
 *   4. README.md / CODEBUDDY.md / start/SKILL.md 与 phases.js 的 5-Phase 模型及锚点一致
 */

const fs = require('fs')
const path = require('path')
const { ok, section, summarize } = require('./_helpers')

const HARNESS_ROOT = path.resolve(__dirname, '../..')
const REPO_ROOT = path.resolve(HARNESS_ROOT, '../..')
const { MAX_PHASE, TERMINAL_PHASE, PHASE_AGENTS } = require(path.join(HARNESS_ROOT, 'scripts/lib/phases'))

function walkMarkdownFiles (dir) {
  const results = []
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full)
    }
  }
  return results
}

function readUtf8 (filePath) {
  return fs.readFileSync(filePath, 'utf-8')
}

// ════════════════════════════════════════════════════════════
section('1. 运行时零依赖约束')

const pkg = JSON.parse(readUtf8(path.join(HARNESS_ROOT, 'package.json')))
ok('plugins/harness/package.json dependencies 保持为空对象 {}',
  pkg && pkg.dependencies && Object.keys(pkg.dependencies).length === 0)

// ════════════════════════════════════════════════════════════
section('2. 现役 agents/*.md 与 skills/**/*.md 禁用漂移词检查')

const activeDocs = [
  ...walkMarkdownFiles(path.join(HARNESS_ROOT, 'agents')),
  ...walkMarkdownFiles(path.join(HARNESS_ROOT, 'skills'))
]
ok('发现足够数量的现役 agents/skills Markdown 文档', activeDocs.length >= 20)

const forbiddenTerms = [
  'read_lints',
  'search_content',
  'search_file',
  'Evo Score',
  'TrainWeChatStore',
  'in_progress=接受处理'
]

for (const term of forbiddenTerms) {
  const hits = activeDocs
    .filter(f => readUtf8(f).includes(term))
    .map(f => path.relative(REPO_ROOT, f).replace(/\\/g, '/'))
  ok(`现役文档不含废弃/漂移词 "${term}"`, hits.length === 0, hits.join(', '))
}

const tapdAnalyzerDoc = readUtf8(path.join(HARNESS_ROOT, 'skills/tapd-bug-analyzer/SKILL.md'))
ok('tapd-bug-analyzer/SKILL.md 不含未被代码消费的 "linked" 字段', !tapdAnalyzerDoc.includes('"linked"'))
ok('tapd-bug-analyzer/SKILL.md 禁止把 403/权限错误等同于 bugs: []',
  tapdAnalyzerDoc.includes('禁止') && tapdAnalyzerDoc.includes('403') && !/403[^\n]*=\s*\*\*本轮\s*0\s*条\*\*/.test(tapdAnalyzerDoc))
ok('tapd-bug-analyzer/SKILL.md Step 3 不要求对每个命中缺陷重复全量调 get_bug',
  !tapdAnalyzerDoc.includes('对过滤后的每个 bug：\n- **必调**：`get_bug`'))

// ════════════════════════════════════════════════════════════
section('3. 关键角色与模板契约对齐')

const reviewerDoc = readUtf8(path.join(HARNESS_ROOT, 'agents/代码审查师.md'))
ok('代码审查师.md fix-loop 指引指向 archive/code-review-round{N}.archived',
  reviewerDoc.includes('archive/code-review-round'))
ok('代码审查师.md 使用基于 agents/ 目录可解析的 ../skills/ 相对路径',
  reviewerDoc.includes('../skills/tapd-bug-cron/references/query-rules.md') &&
  reviewerDoc.includes('../skills/start/references/phases/phase-3.md'))
ok('代码审查师.md 已移除孤立编号 P-002', !reviewerDoc.includes('P-002'))

const analystDoc = readUtf8(path.join(HARNESS_ROOT, 'agents/需求分析师.md'))
ok('需求分析师.md mcpServers 收窄为 TAPD_MCP_Server',
  /^mcpServers:\s*TAPD_MCP_Server\s*$/m.test(analystDoc))

const fixCronTpl = readUtf8(path.join(HARNESS_ROOT, 'skills/tapd-bug-cron/assets/fix-prompt-template.md'))
const storyInfoPos = fixCronTpl.indexOf('story-info.json')
const startCmdPos = fixCronTpl.indexOf('harness.js" start')
ok('fix-prompt-template.md 【3-2】先写 story-info.json 再执行 harness.js start，且状态为 接受/处理',
  storyInfoPos >= 0 && startCmdPos > storyInfoPos && fixCronTpl.includes('in_progress=接受/处理'))
ok('fix-prompt-template.md 零命中不落盘报告',
  fixCronTpl.includes('若本轮 0 条命中') && fixCronTpl.includes('不落盘报告文件'))

const devDoc = readUtf8(path.join(HARNESS_ROOT, 'agents/前端开发工程师.md'))
ok('前端开发工程师.md 不引用已废弃的 designSpec', !devDoc.includes('designSpec'))
ok('前端开发工程师.md 保留跨框架通用底线',
  devDoc.includes('不预设框架') && devDoc.includes('AC 与用户裁决优先'))

// ════════════════════════════════════════════════════════════
section('4. 核心入口与 phases.js（5 Phase + 终态 5）一致性')

ok('phases.js MAX_PHASE 与 TERMINAL_PHASE 均为 5',
  MAX_PHASE === 5 && TERMINAL_PHASE === 5 && Object.keys(PHASE_AGENTS).length === 5)

for (const relPath of ['README.md', 'CODEBUDDY.md', 'plugins/harness/skills/start/SKILL.md']) {
  const txt = readUtf8(path.join(REPO_ROOT, relPath))
  ok(`${relPath} 描述 5 Phase 模型（含 Phase 5 终态）`,
    txt.includes('5 Phase') && (txt.includes('Phase 5') || txt.includes('0~5') || txt.includes('终态 5')))
}

const readmeDoc = readUtf8(path.join(REPO_ROOT, 'README.md'))
ok('README.md 平台徽章锚点 #安装与环境 与标题 ## 安装与环境 一致',
  readmeDoc.includes('](#安装与环境)') && readmeDoc.includes('## 安装与环境'))

// ════════════════════════════════════════════════════════════
section('5. Claude Plugin 清单与 hooks.json 规范一致性')

const claudeManifest = JSON.parse(readUtf8(path.join(HARNESS_ROOT, '.claude-plugin/plugin.json')))
const rootManifest = JSON.parse(readUtf8(path.join(HARNESS_ROOT, 'plugin.json')))
ok('.claude-plugin/plugin.json 不重复声明默认 hooks/hooks.json（避免 Claude Code 重复加载）',
  claudeManifest.hooks === undefined)
ok('.claude-plugin/plugin.json 同步声明符合 Claude 规范的 userConfig.workspaceRoot',
  Boolean(claudeManifest.userConfig && claudeManifest.userConfig.workspaceRoot &&
    claudeManifest.userConfig.workspaceRoot.title &&
    claudeManifest.userConfig.workspaceRoot.description &&
    rootManifest.userConfig && rootManifest.userConfig.workspaceRoot &&
    claudeManifest.userConfig.workspaceRoot.default === rootManifest.userConfig.workspaceRoot.default))

summarize()
