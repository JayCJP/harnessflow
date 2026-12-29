#!/usr/bin/env node
/**
 * policy.js — 精简风险门控层（原生 JS 底线校验 + 增量 Lint + 范围审计）
 *
 * 职责:
 *   - runGateCheck(storyId, phaseNum, state): 校验是否允许离开当前 Phase
 *   - Phase 0: AC + open-questions(confirmation) + PRD 覆盖率(run) / bug-list(fixbugs)
 *   - Phase 1: task-dag + AC↔Task 交叉引用 + Figma 校验(条件) + 前端 Bug 排期(fixbugs)
 *   - Phase 2: 增量 ESLint + 可选编译(HARNESS_RUN_BUILD=1) + 事后范围审计(bypass 跳过)
 *   - Phase 3: code-review(open BLOCKER) + fix-verification + fixLoopAvailable 标记
 *   - Phase 4: git-submit.json 契约校验（commitHash / branch / mrUrl / targetBranch）
 *
 * @module policy
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')
const { HARNESS_CMD, ADVANCE_CMD, getStoryDir } = require('../lib/paths')
const { ARTIFACT } = require('../lib/artifacts')
const { getPhaseName } = require('../lib/phases')
const { loadRepos, getRepoRoot, isSrcFile } = require('../lib/repos')
const { getDeclaredScope, isFileInDeclaredScope } = require('../lib/scope')
const {
  readJsonArtifact,
  getStoryMode,
  findBugAnalysisReports,
  hasFigmaDesign,
  checkPhaseArtifact,
  checkAcceptanceCriteria,
  checkOpenQuestions,
  checkBugListData,
  checkTaskDagJson,
  validateContractReferences,
  checkFigmaFrameInventory,
  validateTaskFigmaReferences,
  checkFixVerification,
  checkCodeReview,
  checkGitSubmit
} = require('../lib/contracts')
const debugLog = require('../lib/debug-log')

function blocker (type, message, resolution = '') {
  return { type, message, resolution }
}

function isNoBugsOutcome (b) {
  return Boolean(b && b.type === 'bug_list_empty')
}

function runGateCheck (storyId, phaseNum, state) {
  const result = { passed: true, blockers: [], warnings: [], _meta: {} }
  if (phaseNum < 0) return result

  // 1. 产出物存在性检查
  const artifact = checkPhaseArtifact(storyId, phaseNum, state)
  if (!artifact.exists) {
    for (const m of artifact.missing) {
      result.blockers.push(blocker(
        'artifact_missing',
        `Phase ${phaseNum}(${getPhaseName(phaseNum)}) 产出物缺失: ${m.description} (${m.fileName})`,
        `请先完成 Phase ${phaseNum} 的产出物 ${m.fileName}`
      ))
    }
    result.passed = false
  }

  // 2. Phase 专属底线契约检查
  if (phaseNum === 0) checkPhase0Gate(storyId, state, result)
  else if (phaseNum === 1) checkPhase1Gate(storyId, state, result)
  else if (phaseNum === 2) checkPhase2Gate(storyId, state, result)
  else if (phaseNum === 3) checkPhase3Gate(storyId, state, result)
  else if (phaseNum === 4) checkPhase4Gate(storyId, state, result)

  return result
}

// ─── Phase 0 门控 ───────────────────────────────────────────────

function checkPhase0Gate (storyId, state, result) {
  const acCheck = checkAcceptanceCriteria(storyId)
  if (acCheck.exists && !acCheck.valid) {
    for (const issue of acCheck.issues) {
      result.blockers.push(blocker(issue.type, issue.message, issue.resolution))
    }
    result.passed = false
  }

  const oqCheck = checkOpenQuestions(storyId)
  if (oqCheck.exists) {
    if (oqCheck.pendingConfirmation.length > 0) {
      const ids = oqCheck.pendingConfirmation.map(q => q.id || '?').slice(0, 5).join(', ')
      result.blockers.push(blocker(
        'user_confirmation_required',
        `open-questions: ${oqCheck.pendingConfirmation.length} 项待确认问题必须经用户确认: ${ids}`,
        `把待确认项列给用户，拿到答复后执行 ${HARNESS_CMD} confirm ${storyId} --qid <Q-N> --answer "<用户原话>"（或 --accept / --accept-all）`
      ))
      result.passed = false
    }
    if (oqCheck.noProposal.length > 0) {
      const ids = oqCheck.noProposal.map(q => q.id || '?').slice(0, 5).join(', ')
      result.blockers.push(blocker(
        'open_questions_unresolved',
        `open-questions: ${oqCheck.noProposal.length} 项缺建议稿（resolution 为空）: ${ids}`,
        '由需求分析师补写非空 resolution 建议稿后再交用户确认'
      ))
      result.passed = false
    }
    if (oqCheck.confirmedInformal.length > 0) {
      const ids = oqCheck.confirmedInformal.map(q => q.id || '?').slice(0, 5).join(', ')
      result.warnings.push(`open-questions: ${oqCheck.confirmedInformal.length} 项 confirmation 缺 confirmedVia/confirmedAt (${ids})，疑似未经 harness.js confirm 写入，请人工核对`)
    }
  } else if (oqCheck.errors.some(e => e.includes('JSON 解析失败'))) {
    result.blockers.push(blocker('json_parse_error', oqCheck.errors[0], '请修正 open-questions.json 语法'))
    result.passed = false
  }

  checkPrdCoverage(storyId, result)
  checkBugReportScope(storyId, result)
  checkBugListGate(storyId, result)
}

function checkPrdCoverage (storyId, result) {
  if (getStoryMode(storyId) !== 'run') return
  const ac = readJsonArtifact(storyId, ARTIFACT.ACCEPTANCE_CRITERIA)
  if (!ac || ac._parseError) return

  const fps = ac.featurePoints
  if (!Array.isArray(fps) || fps.length === 0) {
    result.blockers.push(blocker(
      'prd_coverage_missing',
      'acceptance-criteria.json 缺少 featurePoints：run 模式必须枚举需求功能点并声明 AC 覆盖情况',
      '增加 featurePoints 数组，每项含 id / source / coverage(covered+acIds 或 deferred+deferredReason)'
    ))
    result.passed = false
    return
  }

  const acIds = new Set((ac.criteria || []).map(c => c.id).filter(Boolean))
  for (const fp of fps) {
    const tag = fp.id || '(缺少 id)'
    if (!fp.coverage && (fp.status === 'deferred' || fp.status === 'covered')) {
      result.blockers.push(blocker(
        'prd_coverage_missing',
        `功能点 ${tag} 使用了 status="${fp.status}" 而非门控字段 coverage="${fp.status}"`,
        '将 status 改为 coverage（合法值: "covered" 附 acIds，或 "deferred" 附 deferredReason）'
      ))
      result.passed = false
      continue
    }
    if (fp.coverage === 'deferred') {
      if (!fp.deferredReason || !String(fp.deferredReason).trim()) {
        result.blockers.push(blocker('prd_coverage_missing', `功能点 ${tag} 标记为 deferred 但未写 deferredReason`, '写明本次不做的原因'))
        result.passed = false
      }
      continue
    }
    const refs = Array.isArray(fp.acIds) ? fp.acIds : []
    if (refs.length === 0) {
      result.blockers.push(blocker('prd_coverage_missing', `功能点 ${tag} 未关联任何 AC`, '补充 acIds，或设置 coverage="deferred" 并写 deferredReason'))
      result.passed = false
      continue
    }
    const dangling = refs.filter(id => !acIds.has(id))
    if (dangling.length > 0) {
      result.blockers.push(blocker('prd_coverage_missing', `功能点 ${tag} 引用的 AC 不存在: ${dangling.join(', ')}`, '确保 acIds 引用 criteria 中真实存在的 ID'))
      result.passed = false
    }
  }
}

function checkBugReportScope (storyId, result) {
  if (getStoryMode(storyId) !== 'fixbugs') return
  const found = findBugAnalysisReports(storyId)
  if (!found.exists) return
  const SOLUTION_HEADINGS = /^#{1,6}\s*.*(修复建议|修复方案|解决方案|改造建议|优化建议|测试验证)/
  const hints = []
  for (const p of found.paths) {
    let raw
    try { raw = fs.readFileSync(p, 'utf-8') } catch (e) { continue }
    const name = path.basename(p)
    for (const line of raw.split(/\r?\n/)) {
      if (SOLUTION_HEADINGS.test(line.trim())) hints.push(`${name}: ${line.trim()}`)
    }
  }
  if (hints.length > 0) {
    result.warnings.push('Bug 分析报告疑似包含修复方案章节（应只记录事实）:\n' + hints.map(h => `  - ${h}`).join('\n'))
  }
}

function checkBugListGate (storyId, result) {
  if (getStoryMode(storyId) !== 'fixbugs') return
  const data = readJsonArtifact(storyId, ARTIFACT.BUG_LIST)
  if (!data) {
    result.blockers.push(blocker('bug_list_missing', 'fixbugs 模式缺少 bug-list.json', '由需求分析师在 Phase 0 产出 bug-list.json'))
    result.passed = false
    return
  }
  if (data._parseError) {
    result.blockers.push(blocker('json_parse_error', `bug-list.json JSON 解析失败: ${data._parseError}`, '请修正 JSON 语法'))
    result.passed = false
    return
  }
  const check = checkBugListData(data)
  result.warnings.push(...check.warnings)
  if (!check.valid) {
    for (const issue of check.issues) {
      result.blockers.push(blocker(issue.type, issue.message, issue.resolution))
    }
    result.passed = false
  }
}

// ─── Phase 1 门控 ───────────────────────────────────────────────

function checkPhase1Gate (storyId, state, result) {
  const taskCheck = checkTaskDagJson(storyId)
  if (!taskCheck.valid) {
    for (const issue of taskCheck.issues) {
      result.blockers.push(blocker(issue.type, issue.message, issue.resolution))
    }
    result.passed = false
  }

  const refCheck = validateContractReferences(storyId)
  if (refCheck.warnings.length > 0) result.warnings.push(...refCheck.warnings)
  if (!refCheck.valid) {
    for (const issue of refCheck.issues) {
      result.blockers.push(blocker(issue.type, issue.message, issue.resolution))
    }
    result.passed = false
  }

  if (hasFigmaDesign(state)) {
    const ffi = checkFigmaFrameInventory(storyId)
    if (ffi.exists && !ffi.valid) {
      for (const e of ffi.errors) {
        result.blockers.push(blocker('figma_frame_incomplete', `figma-frame-inventory.json 不完整: ${e}`, '每个 frame 需含 id / name / link / type'))
      }
      result.passed = false
    }
    const figmaRef = validateTaskFigmaReferences(storyId)
    for (const r of figmaRef.invalidRefs || []) {
      result.blockers.push(blocker('invalid_figma_ref', `Task ${r.taskId || ''} 引用的 figmaNodeId 无效: ${r.reason}`, '确保 figmaNodeId 存在于 figma-frame-inventory.json'))
      result.passed = false
    }
    if ((figmaRef.unmatched || []).length > 0) {
      result.warnings.push(
        `${figmaRef.unmatched.length} 个含 .vue 文件的 Task 未绑定 figmaRefs/figmaNodeId: ` +
        figmaRef.unmatched.map(u => `${u.taskId}(${u.title})`).join(', ')
      )
    }
  }

  checkBugScheduling(storyId, result)
}

function checkBugScheduling (storyId, result) {
  if (getStoryMode(storyId) !== 'fixbugs') return
  const list = readJsonArtifact(storyId, ARTIFACT.BUG_LIST)
  if (!list || list._parseError || !Array.isArray(list.bugs)) return
  const frontendBugs = list.bugs.filter(b => b.category === 'frontend' && b.bugId)
  if (frontendBugs.length === 0) return

  const dag = readJsonArtifact(storyId, ARTIFACT.TASK_DAG_JSON)
  if (!dag || dag._parseError || !Array.isArray(dag.tasks)) return

  const haystack = dag.tasks.map(t => [t.bugId || '', t.id || '', t.title || '', t.description || ''].join(' ')).join('\n')
  const isScheduled = bugId => new RegExp(`(?<!\\d)${String(bugId)}(?!\\d)`).test(haystack)
  const notScheduled = frontendBugs.filter(b => !isScheduled(b.bugId)).map(b => b.bugId)

  if (notScheduled.length > 0) {
    result.blockers.push(blocker(
      'bug_not_scheduled',
      `${notScheduled.length} 个前端缺陷未被任何 task 承接: ${notScheduled.slice(0, 5).join(', ')}`,
      '在 task-dag.json 对应 task 上补 bugId 或在 title/description 写缺陷编号'
    ))
    result.passed = false
  }
}

// ─── Phase 2 门控（增量 ESLint + 可选编译 + 范围审计） ───────────

function checkPhase2Gate (storyId, state, result) {
  const repos = loadRepos(storyId)
  const repoNames = Object.keys(repos.repos || {})
  const targets = repoNames.length > 0 ? repoNames : [null]
  const changedByRepo = new Map()
  let anyChange = false
  let anyBuildScript = false

  for (const name of targets) {
    const repoRoot = getRepoRoot(name, repos)
    const label = name ? `[${name}] ` : ''
    if (!repoRoot || !fs.existsSync(repoRoot)) {
      result.warnings.push(`${label}仓库路径不存在，无法执行 lint/编译校验: ${repoRoot}`)
      continue
    }

    if (findBuildScript(repoRoot)) anyBuildScript = true

    const changed = getChangedFiles(repoRoot)
    if (changed.length === 0) continue
    anyChange = true
    changedByRepo.set(name || repos.primary, { repoRoot, files: changed })

    const lintTargets = changed.filter(f => /\.(js|jsx|ts|tsx|vue)$/i.test(f) && fs.existsSync(path.join(repoRoot, f)))
    if (lintTargets.length > 0) {
      const lint = runIncrementalLint(repoRoot, lintTargets)
      debugLog.record(storyId, 'method_output', {
        method: 'runIncrementalLint',
        repo: name || 'primary',
        repoRoot,
        files: lintTargets,
        result: lint
      }, { source: 'policy.js', phase: 2 })
      if (lint.skipped) {
        result.warnings.push(`${label}未找到可用的 eslint，已跳过增量 lint`)
      } else if (lint.hasErrors) {
        result.blockers.push(blocker(
          'lint_error',
          `${label}本次变更文件存在 lint error:\n${lint.details}`,
          `修复上述 lint error 后重新执行 ${ADVANCE_CMD} ${storyId} 3`
        ))
        result.passed = false
      }
    }

    if (process.env.HARNESS_RUN_BUILD === '1') {
      const build = runBuildCheck(repoRoot)
      debugLog.record(storyId, 'method_output', {
        method: 'runBuildCheck',
        repo: name || 'primary',
        repoRoot,
        result: build
      }, { source: 'policy.js', phase: 2 })
      if (build.skipped) {
        result.warnings.push(`${label}package.json 未找到 build script，已跳过编译校验`)
      } else if (!build.ok) {
        result.blockers.push(blocker(
          'build_failed',
          `${label}本地编译失败（${build.command}）:\n${build.details}`,
          `在 ${repoRoot} 复现并修复编译错误后重试`
        ))
        result.passed = false
      }
    }
  }

  if (!anyChange) {
    result.warnings.push('Phase 2 未检测到未提交的代码变更，已跳过 lint 校验')
  }

  // --bypass 模式跳过 Phase 0-1（无 task-dag.json），不做范围审计
  if (anyChange && !(state && state.bypass === true)) {
    auditScopeAmendments(storyId, repos, changedByRepo, result)
  }

  if (process.env.HARNESS_RUN_BUILD !== '1' && anyBuildScript) {
    result.warnings.push('编译校验默认关闭（设 HARNESS_RUN_BUILD=1 启用）')
  }
}

function auditScopeAmendments (storyId, repos, changedByRepo, result) {
  const declared = getDeclaredScope(storyId)
  const inScope = []
  const outOfScope = []

  for (const [repoName, entry] of changedByRepo) {
    for (const rel of entry.files) {
      const abs = path.join(entry.repoRoot, rel)
      if (!isSrcFile(abs, repos)) continue
      const item = { repo: repoName, path: rel.replace(/\\/g, '/') }
      if (isFileInDeclaredScope(abs, declared.paths, repos)) inScope.push(item)
      else outOfScope.push(item)
    }
  }

  for (const w of declared.warnings) result.warnings.push(w)

  const payload = {
    storyId,
    generatedAt: new Date().toISOString(),
    declaredSource: declared.source,
    declaredCount: declared.paths.length,
    inScopeCount: inScope.length,
    outOfScope
  }

  try {
    fs.writeFileSync(path.join(getStoryDir(storyId), ARTIFACT.SCOPE_AMENDMENTS), JSON.stringify(payload, null, 2), 'utf-8')
  } catch (e) {
    result.warnings.push(`范围外改动清单写入失败: ${e.message}`)
  }

  debugLog.record(storyId, 'method_output', {
    method: 'auditScopeAmendments',
    declaredSource: declared.source,
    declaredCount: declared.paths.length,
    inScopeCount: inScope.length,
    outOfScope
  }, { source: 'policy.js', phase: 2 })

  if (outOfScope.length > 0) {
    const list = outOfScope.map(f => `${f.repo}:${f.path}`).join(', ')
    result.warnings.push(`检测到 ${outOfScope.length} 个范围外改动文件: ${list}（已写入 scope-amendments.json，Phase 3 审查核对）`)
  }
}

// ─── Phase 3 门控（代码审查 + fix-loop） ─────────────────────────

function checkPhase3Gate (storyId, state, result) {
  const cr = checkCodeReview(storyId)
  if (!cr.exists) return
  if (!cr.valid) {
    for (const issue of cr.issues) {
      result.blockers.push(blocker(issue.type, issue.message, issue.resolution))
    }
    result.passed = false
    return
  }

  if (cr.openBlockers.length > 0) {
    for (const b of cr.openBlockers) {
      result.blockers.push(blocker(
        'code_review_blocker',
        `BLOCKER ${b.id}: ${b.title || b.description} (${b.file}${b.line ? ':' + b.line : ''})`,
        `执行修复回路: ${HARNESS_CMD} fix-loop ${storyId}`
      ))
    }
    result.passed = false
    result._meta.fixLoopAvailable = true
    result._meta.fixLoopSource = 'phase3'
    result._meta.fixLoopHint = `${HARNESS_CMD} fix-loop ${storyId}`
  }

  const fixRequestPath = path.join(getStoryDir(storyId), ARTIFACT.FIX_REQUEST)
  if (fs.existsSync(fixRequestPath)) {
    const fv = checkFixVerification(storyId)
    if (!fv.exists) {
      result.warnings.push('修复回路复查: 缺少 fix-verification.json')
    } else if (!fv.valid) {
      for (const err of fv.errors) result.warnings.push(`修复回路复查: ${err}`)
    } else if (fv.skipped.length > 0) {
      result.warnings.push(`修复回路复查: ${fv.skipped.length} 个问题被标记为 skipped，请审查师确认`)
    }
  }
}

// ─── Phase 4 门控（交付收尾：git-submit.json） ──────────────────

function checkPhase4Gate (storyId, state, result) {
  const gs = checkGitSubmit(storyId)
  if (!gs.exists) return
  if (!gs.valid) {
    for (const issue of gs.issues) {
      result.blockers.push(blocker(issue.type, issue.message, issue.resolution))
    }
    result.passed = false
  } else if (gs.data && gs.data.kbUpdated === false) {
    result.warnings.push('git-submit.json 标记 kbUpdated=false，请注意后续补同步知识库')
  }
}

// ─── 辅助函数（git 变更 / 增量 eslint / 本地 build） ──────────────

function getChangedFiles (repoRoot) {
  try {
    const out = execSync('git -c core.quotepath=false status --porcelain -uall', {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30000,
      maxBuffer: 64 * 1024 * 1024
    })
    return out.split(/\r?\n/)
      .filter(l => l.length > 3)
      .map(l => {
        const p = l.slice(3).trim()
        return p.includes(' -> ') ? p.split(' -> ')[1] : p
      })
      .map(p => p.replace(/^"|"$/g, ''))
      .filter(p => p && !p.endsWith('/'))
  } catch (e) {
    const msg = String((e && e.message) || '')
    if (!/not a git repository/i.test(msg)) {
      console.error(`[policy] getChangedFiles 失败 (${repoRoot}): ${msg.split('\n')[0]}`)
    }
    return []
  }
}

function runIncrementalLint (repoRoot, files) {
  if (!fs.existsSync(path.join(repoRoot, 'node_modules', 'eslint'))) {
    return { hasErrors: false, details: '', skipped: true }
  }
  const args = files.map(f => `"${f}"`).join(' ')
  let stdout = ''
  let failed = false
  let errOutput = ''
  try {
    stdout = execSync(`npx eslint ${args} --format json`, {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 180000,
      maxBuffer: 64 * 1024 * 1024
    })
  } catch (e) {
    failed = true
    stdout = String(e.stdout || '')
    errOutput = String(e.stderr || e.message || '')
    if (e && (e.code === 'ENOBUFS' || /maxBuffer/i.test(String(e.message || '')))) {
      return {
        hasErrors: true,
        details: `eslint 输出超过 maxBuffer(64MB)，请手动复核 (${repoRoot})`,
        skipped: false
      }
    }
  }
  const trimmed = stdout.trim()
  const jsonStart = trimmed.indexOf('[')
  if (jsonStart >= 0) {
    try {
      const report = JSON.parse(trimmed.slice(jsonStart))
      const errLines = []
      for (const fileRes of report) {
        const rel = path.relative(repoRoot, fileRes.filePath || '').replace(/\\/g, '/')
        for (const m of (fileRes.messages || [])) {
          if (m.severity === 2) {
            errLines.push(`${rel}: line ${m.line || 0}, col ${m.column || 0}, Error - ${m.message}${m.ruleId ? ` (${m.ruleId})` : ''}`)
          }
        }
      }
      return { hasErrors: errLines.length > 0, details: errLines.slice(0, 10).join('\n'), skipped: false }
    } catch (e) { /* JSON 解析失败走下方兜底 */ }
  }
  if (failed) {
    const summary = (errOutput || stdout).split(/\r?\n/).filter(Boolean).slice(0, 10).join('\n')
    return { hasErrors: true, details: summary || 'eslint 执行失败', skipped: false }
  }
  return { hasErrors: false, details: '', skipped: false }
}

function findBuildScript (repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json')
  if (!fs.existsSync(pkgPath)) return null
  try {
    const scripts = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).scripts || {}
    return ['build:dev', 'build:test', 'build'].find(s => scripts[s]) || null
  } catch (e) {
    return null
  }
}

function runBuildCheck (repoRoot) {
  const name = findBuildScript(repoRoot)
  if (!name) return { ok: true, details: '', command: '', skipped: true }
  const command = `npm run ${name}`
  try {
    execSync(command, {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 900000,
      maxBuffer: 64 * 1024 * 1024
    })
    return { ok: true, details: '', command, skipped: false }
  } catch (e) {
    if (e && (e.code === 'ENOBUFS' || /maxBuffer/i.test(String(e.message || '')))) {
      return { ok: true, details: '', command, skipped: false, bufferOverflow: true }
    }
    const output = String(e.stdout || '') + '\n' + String(e.stderr || e.message || '')
    const lines = output.split('\n').filter(l => l.trim())
    return { ok: false, details: lines.slice(-25).join('\n'), command, skipped: false }
  }
}

module.exports = {
  runGateCheck,
  isNoBugsOutcome
}
