#!/usr/bin/env node
/**
 * prompt-builder.js — Agent Prompt 动态上下文构造服务（精简版，静态规范已回归 agents/*.md）
 *
 * 只组装脚本独有的动态事实:
 *   - Story ID / Phase / mode / 产出目录绝对路径
 *   - 上一阶段门控告警（state.lastWarnings）与契约文件路径列表
 *   - story-info 输入源档案 / *bug分析报告.md 发现
 *   - 多仓目录与 graphify-out/graph.json 实测状态
 *   - Phase 2 多 batch 并发切片、fix-loop 窄上下文与 Phase 2/3/fix-loop 用户裁决注入
 *   - Phase 3 范围外改动清单（scope-amendments.json）与修复回路复查上下文
 *   - Phase 2/3 项目技术栈与编码规范摘要（kb-profile）
 *
 * @module prompt-builder
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')
const { PLANS_DIR, getStoryDir, toPosix } = require('../lib/paths')
const { ARTIFACT, ARCHIVE_DIR } = require('../lib/artifacts')
const { PHASE_ARTIFACTS, getPhaseName, getPhaseAgent } = require('../lib/phases')
const { loadRepos } = require('../lib/repos')
const { readStateFile, readStoryInfo, getMaxFixRounds } = require('../lib/story-state')
const {
  getStoryMode,
  detectFigmaSource,
  hasFigmaDesign,
  isPrototypeGateRequired,
  checkOpenQuestions,
  getTasksRequiringFigma,
  readJsonArtifact
} = require('../lib/contracts')
const { buildProjectProfileSection } = require('../lib/kb-profile')

/**
 * 枚举目标 Phase 需要读取的契约/输入文件（按 targetPhase 查表，只列实际存在的文件）
 */
function getContractFiles (storyId, targetPhase, state) {
  const storyDir = getStoryDir(storyId)
  const exists = f => fs.existsSync(path.join(storyDir, f))
  const isBypass = Boolean(state && state.bypass === true)

  const candidates = []
  if (targetPhase === 1) {
    candidates.push(ARTIFACT.PROTOTYPE_ANALYSIS, ARTIFACT.REQUIREMENT_ANALYSIS, ARTIFACT.ACCEPTANCE_CRITERIA, ARTIFACT.OPEN_QUESTIONS, ARTIFACT.BUG_LIST)
  } else if (targetPhase === 2) {
    candidates.push(ARTIFACT.TASK_DAG_JSON, ARTIFACT.TASK_DAG_DOC, ARTIFACT.ACCEPTANCE_CRITERIA, ARTIFACT.REQUIREMENT_ANALYSIS, ARTIFACT.FIX_REQUEST)
  } else if (targetPhase === 3) {
    if (!isBypass) candidates.push(ARTIFACT.TASK_DAG_JSON, ARTIFACT.ACCEPTANCE_CRITERIA, ARTIFACT.REQUIREMENT_ANALYSIS)
    candidates.push(ARTIFACT.FIX_REQUEST, ARTIFACT.FIX_VERIFICATION)
  } else if (targetPhase === 4) {
    candidates.push(ARTIFACT.CODE_REVIEW, ARTIFACT.TASK_DAG_JSON, ARTIFACT.SCOPE_AMENDMENTS, ARTIFACT.REQUIREMENT_ANALYSIS)
  }

  return candidates
    .filter(exists)
    .map(f => toPosix(path.join(storyDir, f)))
}

function readStoryContext (storyId, targetPhase) {
  if (typeof targetPhase === 'number' && targetPhase > 1) return []
  const storyDir = getStoryDir(storyId)
  if (!fs.existsSync(storyDir)) return []
  let names
  try { names = fs.readdirSync(storyDir) } catch (e) { return [] }
  return names
    .filter(n => /bug分析报告\.md$/.test(n) || n === 'story-context.md')
    .sort()
    .map(name => `- \`${toPosix(path.join(storyDir, name))}\``)
}

function buildFigmaAlignInstruction (storyId, targetPhase) {
  if (targetPhase !== 2) return []
  const detected = detectFigmaSource(storyId)
  if (!detected.hasFigma) return []
  const figmaTasks = getTasksRequiringFigma(storyId)
  if (figmaTasks.length === 0) return []
  return [
    '## 🎨 Figma 设计稿对齐（强制）',
    '',
    `- 本 Story 有 ${figmaTasks.length} 个 task 绑定了 Figma 节点，逐个按 \`task-dag.json\` 的 \`figmaRefs[]\` 调 Figma MCP（\`get_design_context\` + \`get_screenshot\`）精准拉取，禁止凭默认样式或截图猜测。`,
    '- 若 Figma MCP 不可用或桌面端未运行，立即停止并上报主 Agent。',
    ...(detected.urls.length > 0 ? ['- 设计稿链接：', ...detected.urls.map(u => `  - ${u}`)] : []),
    ''
  ]
}

function buildTaskPlannerFigmaInstruction (storyId) {
  const detected = detectFigmaSource(storyId)
  if (!detected.hasFigma) return []
  const state = readStateFile(storyId)
  const gateEnabled = state?.hasFigmaDesign === true
  return [
    `## 🌐 Figma 设计稿处理（检测到 ${detected.urls.length} 个链接）`,
    '',
    '- 拆 task 前调用 `use_skill("figma-to-component-map")`，只用 `get_metadata` 扫相关组件帧结构，产出 `figma-frame-inventory.json` 并为 UI task 绑定 `figmaRefs: [{ nodeId, name, link }]`。',
    gateEnabled
      ? '- ⚠️ Figma 硬门控已开启：Phase 1→2 会校验清单完整性与 task 引用有效性。'
      : '- 当前未开启 Figma 硬门控（fixbugs 模式），涉及 UI 改动按清单核对。',
    ...detected.urls.map(u => `  - ${u}`),
    ''
  ]
}

function buildStoryInfoSection (storyId, targetPhase) {
  if (targetPhase !== 0) return ''
  const info = readStoryInfo(storyId)
  if (!info) return ''
  const infoPath = toPosix(path.join(getStoryDir(storyId), ARTIFACT.STORY_INFO))
  if (info._parseError) {
    return `## 本 Story 信息档案\n⚠️ story-info.json 解析失败: ${info._parseError}，请检查 \`${infoPath}\`\n`
  }

  const mode = getStoryMode(storyId)
  const lines = [
    '## 本 Story 信息档案',
    `- 请读取 \`${infoPath}\` 获取完整输入源与参数（不内联全文）。`,
    `- **模式**: \`${mode}\``
  ]

  if (mode === 'fixbugs') {
    lines.push(
      '- 请自行 `use_skill("tapd-bug-analyzer")` 拉取并分析缺陷，产出 `{需求标题}_bug分析报告.md` 与 `bug-list.json`（只记事实，不写修复方案）。',
      '- 若 TAPD 查询 0 条命中：写 `bug-list.json` 为 `{"bugs": []}` 并说明查询条件，工作流会自动收尾，不要编造缺陷。'
    )
  }
  lines.push('')
  return lines.join('\n')
}

function buildFixLoopContext (storyId, targetPhase) {
  if (targetPhase !== 3) return null
  const fixRequest = readJsonArtifact(storyId, ARTIFACT.FIX_REQUEST)
  if (!fixRequest || fixRequest._parseError) return null
  const storyDir = getStoryDir(storyId)
  const hasFixVerification = fs.existsSync(path.join(storyDir, ARTIFACT.FIX_VERIFICATION))
  const maxRounds = getMaxFixRounds(storyId)
  const validRound = Number.isInteger(fixRequest.round) && fixRequest.round >= 1 && fixRequest.round <= maxRounds
  const archivedReviewAbs = validRound
    ? path.join(storyDir, ARCHIVE_DIR, `code-review-round${fixRequest.round}.archived`)
    : null
  const archivedReviewPath = (archivedReviewAbs && fs.existsSync(archivedReviewAbs))
    ? toPosix(archivedReviewAbs)
    : null
  const archivedReviewMissing = Boolean(!archivedReviewPath)
  return {
    active: true,
    round: fixRequest.round,
    maxRounds,
    validRound,
    sourcePhase: fixRequest.sourcePhase || 3,
    issueCount: Array.isArray(fixRequest.issues) ? fixRequest.issues.length : 0,
    affectedFiles: fixRequest.affectedFiles || [],
    fixVerificationExists: hasFixVerification,
    archivedReviewPath,
    archivedReviewMissing,
    instruction: '本次审查为修复回路复查：核对 fix-request.json' +
      (hasFixVerification ? ' + fix-verification.json' : '') +
      (archivedReviewPath ? ' + 上轮审查归档（保留/复核历史 WARNING/SUGGESTION）' : '') +
      '，整合更新后生成本轮 code-review.json。'
  }
}

function readTaskBatches (storyId) {
  const taskData = readJsonArtifact(storyId, ARTIFACT.TASK_DAG_JSON)
  if (!taskData || taskData._parseError || !Array.isArray(taskData.tasks)) {
    return { batches: [], tasks: [] }
  }
  return {
    batches: Array.isArray(taskData.batches) ? taskData.batches : [],
    tasks: taskData.tasks
  }
}

function buildBatchScopeSection (storyId, batchId) {
  const { batches, tasks } = readTaskBatches(storyId)
  if (batches.length === 0) return null
  const batch = batches.find(b => b.batchId === batchId)
  if (!batch) return null

  const batchTasks = (batch.taskIds || []).map(id => tasks.find(t => t.id === id)).filter(Boolean)
  let primaryName = 'primary'
  try {
    const repos = loadRepos(storyId)
    if (repos && repos.primary) primaryName = repos.primary
  } catch (e) { /* 忽略 */ }

  const repoSet = new Set(batchTasks.map(t => t.project || primaryName))
  const lines = [
    `## 本批次任务范围（batch ${batchId}/${batches.length}${batch.description ? `: ${batch.description}` : ''}）`,
    '',
    `- 目标仓: ${[...repoSet].join(', ')}`,
    `- task 清单: ${batchTasks.map(t => `${t.id}(${t.title})`).join('、')}`,
    '- files 目标范围:'
  ]
  for (const t of batchTasks) {
    for (const f of (t.files || [])) {
      lines.push(`  - ${t.id}: ${f}${t.project ? ` (仓: ${t.project}${t.repoPath ? `: ${toPosix(t.repoPath)}` : ''})` : ''}`)
    }
  }
  lines.push('- 只实现本批次 task，详情以 task-dag.json 为准。', '')
  return { lines, taskIds: batchTasks.map(t => t.id), repos: [...repoSet], totalBatches: batches.length }
}

function buildIncrementalFixSection (storyId) {
  const storyDir = getStoryDir(storyId)
  const candidates = [
    { file: ARTIFACT.FIX_REQUEST, desc: '本轮修复请求（affectedFiles + issue 清单）' },
    { file: ARTIFACT.FIX_VERIFICATION, desc: '上一轮修复核对结果（如存在）' }
  ]
  const lines = ['## 增量修复上下文（窄范围）', '', '仅修复被点名的问题，不要重新全量消化需求文档：']
  let found = false
  for (const c of candidates) {
    const p = path.join(storyDir, c.file)
    if (fs.existsSync(p)) {
      lines.push(`- \`${toPosix(p)}\` — ${c.desc}`)
      found = true
    }
  }
  if (!found) return ''
  lines.push('')
  return lines.join('\n')
}

function probeGraphStatus (repoRoot) {
  const graphPath = path.join(repoRoot, 'graphify-out', 'graph.json')
  try {
    const st = fs.statSync(graphPath)
    if (!st.isFile()) return { built: false, label: '图谱：未建' }
    const mb = st.size / (1024 * 1024)
    const size = mb >= 1 ? `${mb.toFixed(1)}MB` : `${Math.max(1, Math.round(mb * 1024))}KB`
    return { built: true, label: `图谱：已建 ${size}` }
  } catch (e) {
    return { built: false, label: '图谱：未建' }
  }
}

function buildRepoSearchEntries (storyId, targetPhase) {
  if (![0, 1, 2].includes(targetPhase)) return []
  let repos
  try { repos = loadRepos(storyId) } catch (e) { return [] }
  if (!repos || !repos.repos) return []

  const primary = repos.primary
  const names = [primary, ...Object.keys(repos.repos).filter(n => n !== primary)].filter(n => repos.repos[n])
  const entries = names.map(name => ({
    name,
    isPrimary: name === primary,
    graph: probeGraphStatus(repos.repos[name])
  }))
  const hasAnyGraph = entries.some(e => e.graph.built)

  const lines = [
    '## 🔎 代码检索入口',
    '',
    ...entries.map(e => `- ${e.name}${e.isPrimary ? '（主仓）' : ''} → \`${toPosix(repos.repos[e.name])}\`（${e.graph.label}）`),
    '',
    hasAnyGraph
      ? '> 已建图谱的仓库先 `cd` 到该仓根目录再 `graphify query`，配合 `kb-query` 交叉验证；未建图谱的仓改用 `kb-query` + Grep。'
      : '> 涉及仓库均未建图谱，直接用 `kb-query` + Grep 检索，不要耗时探测图谱。',
    ''
  ]
  return lines
}

function buildFixLoopSpawnPrompt (opts) {
  const { storyId, round, maxRounds, issues, affectedFiles } = opts
  const fixRequestPath = toPosix(path.join(getStoryDir(storyId), ARTIFACT.FIX_REQUEST))
  const decisionsLines = buildConfirmedDecisionsSection(storyId, 2)
  const decisionsSection = decisionsLines.length > 0 ? `${decisionsLines.join('\n')}\n` : ''
  const profileLines = buildProjectProfileSection(storyId, 2)
  const profileSection = profileLines.length > 0
    ? ['## 项目技术栈与编码规范（知识库摘要）', '', ...profileLines, ''].join('\n')
    : ''

  const issueList = issues.map(i =>
    `\n**${i.id}** [${i.severity}]${i.file ? ` \`${i.file}${i.line ? ':' + i.line : ''}\`` : ''}\n` +
    `- 问题: ${i.description}\n` +
    (i.reason ? `- 根因: ${i.reason}\n` : '') +
    `- 建议: ${i.suggestion || '请分析并修复'}\n`
  ).join('\n')

  return [
    `## 🔧 修复任务 (第 ${round}/${maxRounds} 轮)`,
    '',
    `### 待修复问题 (共 ${issues.length} 个)`,
    issueList,
    '### 受影响文件',
    affectedFiles.length > 0 ? affectedFiles.map(f => `- \`${f}\``).join('\n') : '- 见 fix-request.json',
    '',
    decisionsSection,
    profileSection,
    '### 约束',
    `- 完整请求: \`${fixRequestPath}\``,
    `- 仅修复列出的文件，完成后产出 \`fix-report-round${round}.md\` 与 \`fix-verification.json\`（顶层键为 \`fixes\`，非 \`issues\`）。`,
    '- 汇报产出路径，推进由主 Agent 调用 harness.js 完成。',
    ''
  ].join('\n')
}

const DECISION_QUESTION_MAX = 110
const DECISION_ANSWER_MAX = 400
const DECISION_TOTAL_BUDGET = 1600
const DECISION_OVER_BUDGET_ANSWER_MAX = 120

function truncateInline (text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return { text: clean, truncated: false }
  return { text: `${clean.slice(0, maxLen)}…`, truncated: true }
}

function buildConfirmedDecisionsSection (storyId, targetPhase) {
  if (![2, 3].includes(targetPhase)) return []
  const oq = checkOpenQuestions(storyId)
  if (!oq.exists) return []
  const entries = [
    ...[...oq.confirmed, ...oq.confirmedInformal].map(q => ({
      q,
      label: '裁决',
      text: q.confirmation && q.confirmation.answer
    })),
    ...(oq.assumedProposal || []).map(q => ({
      q,
      label: '默认建议稿（非阻塞，未经用户单独确认）',
      text: q.resolution
    }))
  ]
  if (entries.length === 0) return []

  let usedChars = 0
  let anyTruncated = false
  const items = entries.map(({ q, label, text }) => {
    const qRes = truncateInline(q.question, DECISION_QUESTION_MAX)
    const remaining = DECISION_TOTAL_BUDGET - usedChars - qRes.text.length
    const answerLimit = remaining >= DECISION_ANSWER_MAX
      ? DECISION_ANSWER_MAX
      : Math.max(DECISION_OVER_BUDGET_ANSWER_MAX, remaining)
    const aRes = truncateInline(text, answerLimit)
    if (qRes.truncated || aRes.truncated) anyTruncated = true
    const line = `- **${q.id}** ${qRes.text} → **${label}**：${aRes.text}`
    usedChars += line.length
    return line
  })

  const hasAssumed = oq.assumedProposal && oq.assumedProposal.length > 0
  const heading = targetPhase === 3
    ? `## ⚖️ 用户已确认裁决与默认建议稿（核对 AC 与实现时以用户裁决为准${hasAssumed ? '，非阻塞项按默认建议稿验收' : ''}；违背时按 BLOCKER「AC 与用户裁决冲突」处理）`
    : `## ⚖️ 用户已确认裁决与默认建议稿（开发以用户裁决为准，冲突时优先于 AC${hasAssumed ? '；标注默认建议稿的项按建议稿实现' : ''}）`

  const lines = [heading, '', ...items]
  if (anyTruncated) {
    const storyDir = getStoryDir(storyId)
    const reqPath = path.join(storyDir, ARTIFACT.REQUIREMENT_ANALYSIS)
    const sourceLine = fs.existsSync(reqPath)
      ? `- 完整裁决原文见 \`${toPosix(reqPath)}\` 末尾「用户裁决与默认采纳建议稿」小节。`
      : `- 完整裁决原文见 \`${toPosix(path.join(storyDir, ARTIFACT.OPEN_QUESTIONS))}\`。`
    lines.push(sourceLine)
  }
  lines.push('')
  return lines
}

function runGitReadOnly (repoRoot, cmd) {
  try {
    return execSync(cmd, {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 3000
    }).trim()
  } catch (e) {
    return null
  }
}

function buildPhase4GitPrecheckSection (storyId, targetPhase, state) {
  if (targetPhase !== 4) return []
  let repoRoot = null
  try {
    const repos = loadRepos(storyId)
    repoRoot = repos && repos.primary && repos.repos ? repos.repos[repos.primary] : null
  } catch (e) { /* 忽略 */ }
  if (!repoRoot || !fs.existsSync(repoRoot)) return []

  const currentBranch = runGitReadOnly(repoRoot, 'git branch --show-current')
  const headCommit = runGitReadOnly(repoRoot, 'git rev-parse --short HEAD')
  if (currentBranch === null && headCommit === null) return []

  const lines = [
    '## 🔀 Git 分支基线预检（提交前务必向用户核对）',
    '',
    `- 当前分支: \`${currentBranch || '(detached HEAD)'}\`${headCommit ? ` (\`${headCommit}\`)` : ''}`
  ]

  const base = state && state.gitBaseline
  if (base && (base.branch || base.commit)) {
    lines.push(`- 建流时基线: \`${base.branch || '(detached)'}\`${base.commit ? ` (\`${base.commit}\`)` : ''}`)
  }

  const isProtected = Boolean(currentBranch && /^(?:main|master|prod(?:[-_].*)?|release(?:[/-].*)?)$/i.test(currentBranch))
  if (isProtected) {
    lines.push(`- ⚠️ **当前处于受保护/生产分支 \`${currentBranch}\`**：禁止直接提交，须先切新开发分支并向用户确认目标分支。`)
  }

  const devRef = runGitReadOnly(repoRoot, 'git rev-parse --verify origin/dev')
    ? 'origin/dev'
    : (runGitReadOnly(repoRoot, 'git rev-parse --verify dev') ? 'dev' : null)
  if (devRef && currentBranch !== 'dev') {
    const counts = runGitReadOnly(repoRoot, `git rev-list --left-right --count ${devRef}...HEAD`)
    if (counts) {
      const [behindStr, aheadStr] = counts.split(/\s+/)
      const behind = Number(behindStr)
      const ahead = Number(aheadStr)
      if (Number.isFinite(behind) && Number.isFinite(ahead) && (ahead > 0 || behind > 0)) {
        const divergeNote = (ahead > 0 && behind > 0)
          ? '（存在历史分叉，直接提 MR 到 `dev` 会携带额外历史 commit，**必须先向用户确认 MR 目标分支或是否基于 `origin/dev` 重放**）'
          : ''
        lines.push(`- 与 \`${devRef}\` 差异: 领先 ${ahead} commits / 落后 ${behind} commits${divergeNote}`)
      }
    }
  }

  const wtRaw = runGitReadOnly(repoRoot, 'git worktree list --porcelain')
  if (wtRaw) {
    const normRoot = path.resolve(repoRoot).toLowerCase()
    const otherBranches = []
    let curWt = null
    for (const rawLine of wtRaw.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line.startsWith('worktree ')) {
        curWt = line.slice('worktree '.length).trim()
      } else if (line.startsWith('branch refs/heads/') && curWt) {
        if (path.resolve(curWt).toLowerCase() !== normRoot) {
          otherBranches.push(line.slice('branch refs/heads/'.length))
        }
      } else if (!line) {
        curWt = null
      }
    }
    if (otherBranches.length > 0) {
      lines.push(`- 其他 worktree 已占用分支（建新分支时避免重名）: ${otherBranches.map(b => `\`${b}\``).join('、')}`)
    }
  }

  lines.push('')
  return lines
}

function buildScopeAmendmentSection (storyId, phase, state) {
  if (phase !== 3 || (state && state.bypass === true)) return []
  const amPath = path.join(getStoryDir(storyId), ARTIFACT.SCOPE_AMENDMENTS)
  if (!fs.existsSync(amPath)) return []
  const data = readJsonArtifact(storyId, ARTIFACT.SCOPE_AMENDMENTS)
  if (!data || data._parseError) {
    return ['## 范围外改动核对', '', `\`${ARTIFACT.SCOPE_AMENDMENTS}\` 解析失败，请手动检查。`, '']
  }
  const out = data.outOfScope || []
  if (out.length === 0) {
    return ['## 范围外改动核对', '', `全部 src/ 变更均在 task-dag.json 声明范围内（范围内 ${data.inScopeCount} 个文件）。`, '']
  }
  return [
    '## 范围外改动核对',
    '',
    `Phase 2 改动了 **${out.length} 个范围外文件**:`,
    ...out.map(f => `- \`${f.repo}:${f.path}\``),
    '- 确属需求必需：说明理由并执行 `harness.js amend-scope <storyId> <files...>` 补齐声明（勿直接编辑 task-dag.json）。',
    '- 属越界改动：记为 BLOCKER 要求回退。',
    `清单路径: \`${toPosix(amPath)}\``,
    ''
  ]
}

function buildAgentPrompt (opts) {
  const { storyId, targetPhase } = opts
  const state = readStateFile(storyId)
  const isBypass = Boolean(state && state.bypass === true)
  const agentInfo = getPhaseAgent(targetPhase)
  const incremental = opts.scope === 'incremental'

  const contractFilesToLoad = getContractFiles(storyId, targetPhase, state)
  const storyContext = incremental ? [] : readStoryContext(storyId, targetPhase)
  const storyInfoSection = buildStoryInfoSection(storyId, targetPhase)
  const storyMode = getStoryMode(storyId)
  const figmaAlignInstruction = buildFigmaAlignInstruction(storyId, targetPhase)
  const taskPlannerFigmaInstruction = targetPhase === 1 ? buildTaskPlannerFigmaInstruction(storyId) : []
  const fixLoopContext = buildFixLoopContext(storyId, targetPhase)
  const batchScope = (targetPhase === 2 && opts.batchId != null) ? buildBatchScopeSection(storyId, opts.batchId) : null
  const incrementalFixSection = incremental ? buildIncrementalFixSection(storyId) : ''
  const repoSearchEntries = buildRepoSearchEntries(storyId, targetPhase)

  const phaseArtifacts = PHASE_ARTIFACTS[targetPhase]
  const requiredArtifacts = phaseArtifacts
    ? phaseArtifacts.artifacts.filter(a => {
      if (!a.optional) return true
      if (!state) return false
      if (a.requiredWhen === 'hasFigmaDesign') return hasFigmaDesign(state)
      if (a.requiredWhen === 'prototypeRequired') return isPrototypeGateRequired(state)
      return false
    })
    : []
  const expectedOutputs = requiredArtifacts.filter(a => a.fileName).map(a => a.fileName)
  const expectedDescriptions = requiredArtifacts.map(a => a.fileName ? `${a.fileName} — ${a.description}` : a.description)

  if (targetPhase === 0 && storyMode === 'fixbugs') {
    expectedOutputs.unshift('bug-list.json', '*bug分析报告.md')
    expectedDescriptions.unshift(
      'bug-list.json — 缺陷清单契约（bugId / title / status / category / commentCount / commentDigest）',
      '{需求标题}_bug分析报告.md — Bug 事实记录（不含修复方案）'
    )
  }

  const producedBefore = expectedOutputs.filter(f => !f.includes('*') && fs.existsSync(path.join(PLANS_DIR, storyId, f)))
  const isRework = !incremental && producedBefore.length > 0
  const pendingBlockers = Array.isArray(opts.pendingBlockers) ? opts.pendingBlockers : []
  const reworkBlockerLines = (isRework && pendingBlockers.length > 0)
    ? [
        '### 本轮门控报错（逐条修复）',
        ...pendingBlockers.map(b => {
          const line = `- **[${b.type || 'blocker'}]** ${b.message || ''}`
          return b.resolution ? `${line}\n  - 修复指引: ${b.resolution}` : line
        })
      ]
    : []
  const reworkSection = isRework
    ? [
        '## ⚠️ 本轮为返工（增量模式）',
        `本 Phase 已产出: ${producedBefore.join('、')} —— 请只补齐缺口与修正报错项，不要从零重写。`,
        ...reworkBlockerLines,
        ''
      ].join('\n')
    : ''

  // 前序门控告警传递（读取 state.lastWarnings）
  const prevWarnings = Array.isArray(state?.lastWarnings) ? state.lastWarnings : []
  const prevWarningsSection = prevWarnings.length > 0
    ? ['## 前序阶段告警（请关注）', ...prevWarnings.map(w => `- ${w}`), ''].join('\n')
    : ''

  const profileLines = buildProjectProfileSection(storyId, targetPhase)
  const profileSection = profileLines.length > 0
    ? ['## 项目技术栈与编码规范（知识库摘要）', '', ...profileLines, ''].join('\n')
    : ''

  const confirmedDecisionsSection = buildConfirmedDecisionsSection(storyId, targetPhase)
  const phase4GitPrecheckSection = buildPhase4GitPrecheckSection(storyId, targetPhase, state)

  const promptLines = [
    `## Story: ${storyId} | Phase: ${targetPhase} (${getPhaseName(targetPhase)})`,
    '',
    agentInfo ? `## 你的角色\n${agentInfo.label} (注册名: ${agentInfo.agent})\n\n## 你的任务\n${agentInfo.instruction}` : '',
    '',
    reworkSection,
    prevWarningsSection,
    storyInfoSection,
    storyContext.length > 0 ? `## Story 背景资料\n${storyContext.join('\n')}\n` : '',
    taskPlannerFigmaInstruction.join('\n'),
    figmaAlignInstruction.join('\n'),
    confirmedDecisionsSection.join('\n'),
    phase4GitPrecheckSection.join('\n'),
    buildScopeAmendmentSection(storyId, targetPhase, state).join('\n'),
    (isBypass && targetPhase === 3) ? '## bypass 热修复说明\n本 Story 跳过 Phase 0-1，无 acceptance-criteria.json 与 task-dag.json，请直接围绕 git diff 做代码质量与风险审查。\n' : '',
    fixLoopContext
      ? `## 修复回路上下文 (第 ${fixLoopContext.round}/${fixLoopContext.maxRounds} 轮)\n${fixLoopContext.instruction}\n受影响文件: ${fixLoopContext.affectedFiles.join(', ') || '(见 fix-request.json)'}\n` +
        (fixLoopContext.archivedReviewPath
          ? `上轮审查归档基线（含历史 WARNING/SUGGESTION）: \`${fixLoopContext.archivedReviewPath}\`\n`
          : `⚠️ ${fixLoopContext.validRound ? `未找到上轮审查归档（archive/code-review-round${fixLoopContext.round}.archived）` : `fix-request.round 非法（${String(fixLoopContext.round)}/${fixLoopContext.maxRounds}）`}，历史 WARNING/SUGGESTION 基线不可用。\n`)
      : '',
    incrementalFixSection,
    batchScope ? batchScope.lines.join('\n') : '',
    contractFilesToLoad.length > 0 ? `## 需读取的契约文件\n${contractFilesToLoad.map(p => `- \`${p}\``).join('\n')}\n` : '',
    expectedDescriptions.length > 0
      ? `## 产出要求\n${expectedDescriptions.map(d => `- ${d}`).join('\n')}\n产出目录: \`${toPosix(getStoryDir(storyId))}\`\n`
      : '',
    (targetPhase === 0)
      ? '## ⚠️ Phase 0 契约字段提醒\n- `acceptance-criteria.json`: 顶层 `criteria[]` 每项必填 `id` + `description`；`run` 模式必须另有非空 `featurePoints[]`，每项使用字段 `coverage`（`"covered"` 附有效 `acIds`，或 `"deferred"` 附 `deferredReason`，**勿写 `status`**）。\n- `open-questions.json`: 每条必须写 `resolution` 建议稿，**禁止自行填写 `confirmation` 字段**。`blocking` 默认（或 `true`）为阻塞项，须用户确认后经 `harness.js confirm` 落账才能推进；仅可自行动手按建议稿推进的非关键项显式标 `blocking: false`（门控不卡，下游按建议稿实现）。\n'
      : '',
    (storyMode === 'fixbugs' && targetPhase === 3)
      ? `## Bug 回写说明（fixbugs）\n验收通过后读取 \`${toPosix(path.join(getStoryDir(storyId), ARTIFACT.BUG_LIST))}\`，仅对 \`category=frontend\` 条目通过 \`tapd-writeback.js\` 生成评论并 \`--record\` 落账。\n`
      : '',
    (targetPhase === 4)
      ? '## 交付收尾顺序\n1. 先调用 `kb-update` 增量更新知识库（并对照 `requirement-analysis.md` 中的「知识库过期」小节修正过时条目；若本次为提交确认后的二次进入且已完成更新，则跳过不重复跑）；\n2. 结合上方 Git 分支基线预检，经主 Agent 向用户确认待提交文件、新开发分支与 MR 目标分支（默认 `dev`，如当前基线非 `dev` 或存在分叉须先由用户拍板）后执行 `git commit + push` 与创建 MR；\n3. 落盘 `git-submit.json`（含 `storyId/commitHash/branch/mrUrl/targetBranch`，并记录 `kbUpdated: true|false`）。\n'
      : '',
    repoSearchEntries.join('\n'),
    profileSection,
    '## 约束\n- 禁止直接修改 e2e-state.json / .active-story，Phase 推进由主 Agent 调用 harness.js 完成',
    '',
    '## 完成后\n汇报产出物路径，不要自行推进 Phase。'
  ]

  const result = {
    agent: agentInfo ? agentInfo.agent : null,
    agentLabel: agentInfo ? agentInfo.label : null,
    phaseInstruction: agentInfo ? agentInfo.instruction : null,
    agentPrompt: promptLines.filter(Boolean).join('\n'),
    contractFilesToLoad,
    expectedOutputs,
    storyMode
  }
  if (fixLoopContext) result.fixLoopContext = fixLoopContext
  if (batchScope) {
    result.batchScope = {
      batchId: opts.batchId,
      taskIds: batchScope.taskIds,
      repos: batchScope.repos,
      totalBatches: batchScope.totalBatches
    }
  }
  return result
}

function buildBatchSequence (opts) {
  const { storyId } = opts
  const targetPhase = opts.targetPhase !== undefined ? opts.targetPhase : 2
  const { batches } = readTaskBatches(storyId)
  if (batches.length <= 1) return { batches: [], instruction: null }

  const seq = batches.map(b => {
    const pb = buildAgentPrompt({ storyId, targetPhase, batchId: b.batchId })
    return {
      batchId: b.batchId,
      taskIds: b.taskIds,
      agent: pb.agent,
      agentLabel: pb.agentLabel,
      agentPrompt: pb.agentPrompt,
      expectedOutputs: pb.expectedOutputs
    }
  })

  const agent = seq[0] ? seq[0].agent : null
  const instruction = `task-dag 声明了 ${batches.length} 个 batch，逐 batch Spawn ${agent} 并注入对应 agentPrompt，全部完成后执行 advanceCommand`
  return { batches: seq, instruction }
}

module.exports = {
  buildAgentPrompt,
  buildBatchSequence,
  buildFixLoopSpawnPrompt
}
