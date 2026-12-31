#!/usr/bin/env node
/**
 * harness.js — Harness 工作流统一 CLI 入口
 *
 * 统一承载工作流生命周期、只读调度、相位推进、修复回路、用户确认、范围补齐与归档复档。
 *
 * 子命令:
 *   start [storyId] [title] [--mode=run|fixbugs] [--input <file>] [--bypass] [--figma]
 *   resume <storyId>
 *   refresh-input <storyId> [--figma]
 *   status
 *   end
 *   next <storyId>
 *   advance <storyId> <targetPhase> [--lint-fix]
 *   rollback <storyId> <targetPhase>
 *   fix-loop <storyId>
 *   confirm <storyId> (--qid <Q-N> (--answer "<text>" | --accept) | --accept-all) [--force]
 *   amend-scope <storyId> <file1> [file2...]
 *   archive <storyId> [--dry-run] [--round <N>] [--force]
 *   restore <storyId> [--round <N>] [--force] [--keep-archive]
 *   list <storyId>
 *   archive-status <storyId>
 *
 * @module harness
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const {
  PLANS_DIR,
  getStoryDir,
  ensureStoryDir,
  HARNESS_CMD,
  ADVANCE_CMD,
  toPosix
} = require('../lib/paths')
const { ARTIFACT, ARCHIVE_DIR } = require('../lib/artifacts')
const {
  PHASE_SLUGS,
  MAX_PHASE,
  TERMINAL_PHASE,
  PHASE_ARTIFACTS,
  getPhaseName,
  getPhaseAgent
} = require('../lib/phases')
const { loadRepos, ensureReposJson, getRepoRoot } = require('../lib/repos')
const {
  DEFAULT_MAX_REVIEW_FIX_ROUNDS,
  readStateFile,
  writeStateFile,
  findActiveWorkflows,
  isWorkflowTerminal,
  getMaxFixRounds,
  readActiveStory,
  writeActiveStory,
  clearActiveStory,
  readStoryInfo,
  getStoryTitle,
  upsertStoryInfo,
  updateStoryInfoSources
} = require('../lib/story-state')
const {
  readJsonArtifact,
  validateStoryInfoData,
  validateStoryInfoFile,
  detectFigmaSource,
  isPrototypeRequired,
  checkOpenQuestions,
  evaluateOpenQuestion
} = require('../lib/contracts')
const policy = require('../services/policy')
const promptBuilder = require('../services/prompt-builder')
const {
  listRoundNumbers,
  archiveStory,
  restoreStory,
  listArchives,
  archiveStatus
} = require('../services/archive')
const debugLog = require('../lib/debug-log')

const DECISIONS_START = '<!-- harness:decisions:start -->'
const DECISIONS_END = '<!-- harness:decisions:end -->'

// ─── 通用工具 ───────────────────────────────────────────────────

function stripStoryPrefix (s) {
  return s ? String(s).replace(/^(plans\/|\.codebuddy\/plans\/)/i, '') : null
}

function takeFlagValue (args, flag) {
  const rest = []
  let value = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === flag) {
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) {
        value = args[++i]
      }
      continue
    }
    if (a.startsWith(flag + '=')) {
      value = a.slice(flag.length + 1)
      continue
    }
    rest.push(a)
  }
  return { value, rest }
}

function generateStoryId () {
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const prefix = `STORY-${today}`
  let maxSeq = 0
  if (fs.existsSync(PLANS_DIR)) {
    for (const d of fs.readdirSync(PLANS_DIR, { withFileTypes: true })) {
      if (d.isDirectory() && d.name.startsWith(prefix)) {
        const seq = parseInt(d.name.split('-').pop(), 10)
        if (!Number.isNaN(seq) && seq > maxSeq) maxSeq = seq
      }
    }
  }
  return `${prefix}-${String(maxSeq + 1).padStart(2, '0')}`
}

function resolveFigmaDesign (storyId, hasFigmaFlag, mode, bypass) {
  const detected = detectFigmaSource(storyId)
  if (hasFigmaFlag) return { enabled: true, reason: '--figma 手工指定' }
  if (bypass) return { enabled: false, reason: 'bypass 模式跳过 Phase 0-1' }
  if (mode === 'fixbugs') return { enabled: false, reason: 'fixbugs 模式默认关闭 Figma 硬门控' }
  return { enabled: detected.hasFigma, reason: detected.reason }
}

function pushHistory (state, entry) {
  if (!Array.isArray(state.history)) state.history = []
  state.history.push({ at: new Date().toISOString(), ...entry })
}

function probeGitBaseline (repoRoot) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return null
  const run = cmd => {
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
  const branch = run('git branch --show-current')
  const commit = run('git rev-parse --short HEAD')
  if (branch === null && commit === null) return null
  return { branch: branch || null, commit: commit || null }
}

/**
 * 将 open-questions.json 中已确认的用户裁决投影到 requirement-analysis.md 末尾
 * 供 Phase 2/3 对照（防止分析员漏改 AC 时下游看不到真实裁决）
 */
function syncDecisionsToRequirementDoc (storyId) {
  const reqPath = path.join(getStoryDir(storyId), ARTIFACT.REQUIREMENT_ANALYSIS)
  if (!fs.existsSync(reqPath)) return false
  const oq = checkOpenQuestions(storyId)
  if (!oq.exists) return false

  const confirmed = [...oq.confirmed, ...oq.confirmedInformal]
  const assumed = oq.assumedProposal || []
  let content = fs.readFileSync(reqPath, 'utf-8')
  const re = new RegExp(`${DECISIONS_START}[\\s\\S]*?${DECISIONS_END}\\r?\\n?`, 'g')

  if (confirmed.length === 0 && assumed.length === 0) {
    if (!re.test(content)) return false
    fs.writeFileSync(reqPath, content.replace(re, '').trimEnd() + '\n', 'utf-8')
    return true
  }

  const block = [
    DECISIONS_START,
    '## 用户裁决与默认采纳建议稿（由 harness.js 自动投影）',
    '',
    ...confirmed.map(q => `- **${q.id}** ${q.question} → **用户裁决**：${q.confirmation.answer}`),
    ...assumed.map(q => `- **${q.id}** ${q.question} → **默认采纳建议稿（非阻塞，未经用户单独确认）**：${q.resolution.trim()}`),
    DECISIONS_END
  ].join('\n')

  if (re.test(content)) {
    content = content.replace(new RegExp(`${DECISIONS_START}[\\s\\S]*?${DECISIONS_END}`), block)
  } else {
    content = content.trimEnd() + '\n\n' + block + '\n'
  }
  fs.writeFileSync(reqPath, content, 'utf-8')
  return true
}

// ─── 1. start / refresh-input / end / status ────────────────────

function startWorkflow (opts = {}) {
  const { inputFile, bypass = false, hasFigma = false, modeExplicit = false } = opts
  let mode = opts.mode === 'fixbugs' ? 'fixbugs' : 'run'
  const candidateStoryId = stripStoryPrefix(opts.storyId)
  let parsedInput = null

  // 1. 先做无副作用输入校验（fail-closed）：优先 --input，其次预置的 story-info.json
  if (inputFile) {
    const check = validateStoryInfoFile(inputFile)
    if (!check.valid) {
      return { ok: false, errors: [`--input 校验失败: ${inputFile}`, ...check.errors] }
    }
    parsedInput = check.data
    const fileMode = parsedInput.mode
    if (modeExplicit && mode !== fileMode) {
      return {
        ok: false,
        errors: [`mode 冲突: --mode=${mode} 与输入文件的 mode="${fileMode}" 不一致`]
      }
    }
    mode = fileMode
  } else if (candidateStoryId) {
    const existingInfo = readStoryInfo(candidateStoryId)
    if (existingInfo) {
      if (existingInfo._parseError) {
        return { ok: false, errors: [`story-info.json 解析失败: ${existingInfo._parseError}`] }
      }
      const check = validateStoryInfoData(existingInfo)
      if (!check.valid) {
        return { ok: false, errors: ['story-info.json 校验失败', ...check.errors] }
      }
      parsedInput = existingInfo
      if (!modeExplicit) mode = existingInfo.mode
    }
  }

  // 2. 单例锁检查（.active-story）
  const active = readActiveStory()
  if (active) {
    const activeState = readStateFile(active.storyId)
    if (activeState && !activeState._parseError && !isWorkflowTerminal(activeState) && activeState.status !== 'archived') {
      return {
        ok: false,
        rejected: 'already_active',
        message: `⚠️ Harness 模式已激活 (storyId: ${active.storyId} "${getStoryTitle(active.storyId)}", Phase ${activeState.phase})，请先执行 ${HARNESS_CMD} end`,
        current: { storyId: active.storyId, phase: activeState.phase, title: getStoryTitle(active.storyId) }
      }
    }
    // 过期指针（对应 Story 已完结/归档/删除）自动清理
    clearActiveStory()
  }

  const storyId = candidateStoryId || generateStoryId()
  const title = opts.title || (parsedInput && parsedInput.title) || '待定'

  // 3. 防覆盖保护
  const existing = readStateFile(storyId)
  if (existing) {
    return {
      ok: false,
      errors: [`工作流已存在: .codebuddy/plans/${storyId}/e2e-state.json (phase=${existing.phase})，请直接用 next 续跑`]
    }
  }

  // 4. 合并并写入唯一静态输入/身份档案 story-info.json（不参与归档）
  ensureStoryDir(storyId)
  const info = upsertStoryInfo(storyId, {
    title,
    mode,
    sources: parsedInput ? parsedInput.sources : null
  })
  const storyInfoPath = path.join(getStoryDir(storyId), ARTIFACT.STORY_INFO)

  // 5. 推导原型/Figma 门控 & 确保 repos.json
  const protoRequired = (bypass || mode === 'fixbugs')
    ? { required: false, reason: bypass ? 'bypass 跳过 Phase 0' : 'fixbugs 无原型依赖' }
    : isPrototypeRequired(storyId)
  const figma = resolveFigmaDesign(storyId, hasFigma, mode, bypass)
  const reposConfig = ensureReposJson(storyId)
  const primaryRoot = reposConfig && reposConfig.primary && reposConfig.repos ? reposConfig.repos[reposConfig.primary] : null
  const gitBaseline = probeGitBaseline(primaryRoot)

  // 6. 构建并写入纯运行时状态机 e2e-state.json（跟随归档）
  const now = new Date().toISOString()
  const initialPhase = bypass ? 2 : 0
  const round = Math.max(0, ...listRoundNumbers(getStoryDir(storyId))) + 1
  const phases = {}
  for (let i = 0; i < PHASE_SLUGS.length; i++) {
    const key = `${i}_${PHASE_SLUGS[i]}`
    if (bypass && i < initialPhase) phases[key] = { status: 'skipped' }
    else if (i === initialPhase) phases[key] = { status: 'running', startedAt: now }
    else phases[key] = { status: 'pending' }
  }

  const state = {
    storyId,
    round,
    mode,
    bypass: Boolean(bypass),
    phase: initialPhase,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    hasFigmaDesign: figma.enabled,
    hasFigmaDesignReason: figma.reason,
    ...(gitBaseline ? { gitBaseline } : {}),
    maxReviewFixRounds: DEFAULT_MAX_REVIEW_FIX_ROUNDS,
    gateChecks: {
      prototypeRequired: protoRequired.required,
      prototypeRequiredReason: protoRequired.reason
    },
    lastWarnings: [],
    history: [{ at: now, event: 'started', round, phase: initialPhase, mode, bypass: Boolean(bypass) }],
    phases
  }

  writeStateFile(storyId, state)
  writeActiveStory(storyId)

  return {
    ok: true,
    storyId,
    round,
    title: info.title,
    mode,
    phase: initialPhase,
    phaseName: getPhaseName(initialPhase),
    hasFigmaDesign: figma.enabled,
    prototypeRequired: protoRequired.required,
    primaryRepo: reposConfig.primary,
    storyInfoFile: toPosix(storyInfoPath),
    nextCommand: `${HARNESS_CMD} next ${storyId}`
  }
}

function refreshStoryInput (storyId, opts = {}) {
  storyId = stripStoryPrefix(storyId)
  const hasFigma = Boolean(opts && opts.hasFigma)

  const state = readStateFile(storyId)
  if (!state || state._parseError) {
    return { ok: false, errors: [state?._parseError || `e2e-state.json 不存在: ${storyId}`] }
  }

  let incomingSources = null
  let incomingMode = opts.modeExplicit ? opts.mode : null
  let incomingTitle = opts.title || null
  if (opts.inputFile) {
    const fileCheck = validateStoryInfoFile(opts.inputFile)
    if (!fileCheck.valid) return { ok: false, errors: fileCheck.errors }
    if (opts.modeExplicit && opts.mode !== fileCheck.data.mode) {
      return { ok: false, errors: [`mode 冲突: --mode=${opts.mode} 与输入文件的 mode="${fileCheck.data.mode}" 不一致`] }
    }
    incomingSources = fileCheck.data.sources
    incomingMode = fileCheck.data.mode
    if (fileCheck.data.title && !incomingTitle) incomingTitle = fileCheck.data.title
  }

  if (incomingSources || opts.appendText || incomingMode || incomingTitle) {
    const upd = updateStoryInfoSources(storyId, {
      sources: incomingSources,
      appendText: opts.appendText,
      mode: incomingMode,
      title: incomingTitle
    })
    if (!upd.info) {
      return { ok: false, errors: [`story-info.json 不存在或解析失败: ${storyId}`] }
    }
  }

  const info = readStoryInfo(storyId)
  if (!info || info._parseError) {
    return { ok: false, errors: [info?._parseError || `story-info.json 不存在: ${storyId}`] }
  }
  const check = validateStoryInfoData(info)
  if (!check.valid) return { ok: false, errors: check.errors }

  const mode = info.mode
  const protoRequired = (state.bypass || mode === 'fixbugs')
    ? { required: false, reason: state.bypass ? 'bypass 模式' : 'fixbugs 无原型依赖' }
    : isPrototypeRequired(storyId)
  const figma = resolveFigmaDesign(storyId, hasFigma, mode, state.bypass)

  state.mode = mode
  state.hasFigmaDesign = figma.enabled
  state.hasFigmaDesignReason = figma.reason
  state.gateChecks = {
    ...(state.gateChecks || {}),
    prototypeRequired: protoRequired.required,
    prototypeRequiredReason: protoRequired.reason
  }
  state.updatedAt = new Date().toISOString()
  pushHistory(state, { event: 'refresh_input', mode, hasFigmaDesign: figma.enabled, prototypeRequired: protoRequired.required })
  writeStateFile(storyId, state)

  return {
    ok: true,
    storyId,
    mode,
    hasFigmaDesign: figma.enabled,
    prototypeRequired: protoRequired.required
  }
}

function endWorkflow () {
  const active = readActiveStory()
  if (!active) {
    return { ok: true, ended: false, message: 'ℹ️ Harness 模式未激活，无需关闭' }
  }
  const state = readStateFile(active.storyId)
  let phase = null
  if (state && !state._parseError) {
    phase = Number(state.phase)
    if (state.status === 'running') {
      state.status = 'paused'
      state.updatedAt = new Date().toISOString()
      pushHistory(state, { event: 'ended', phase: state.phase })
      writeStateFile(active.storyId, state)
    }
  }
  clearActiveStory()
  return {
    ok: true,
    ended: true,
    storyId: active.storyId,
    phase,
    phaseName: phase != null ? getPhaseName(phase) : null,
    resumeCommand: `${HARNESS_CMD} resume ${active.storyId}`,
    message: `✅ Harness 模式已关闭（${active.storyId}），src/ 已恢复自由编辑`
  }
}

function resumeWorkflow (storyId) {
  storyId = stripStoryPrefix(storyId)
  if (!storyId) return { ok: false, error: '用法: harness.js resume <storyId>' }

  const state = readStateFile(storyId)
  if (!state) {
    const rounds = listRoundNumbers(getStoryDir(storyId))
    if (rounds.length > 0) {
      return { ok: false, error: `Story 已归档 (round ${rounds[rounds.length - 1]})，请先执行 ${HARNESS_CMD} restore ${storyId}` }
    }
    return { ok: false, error: `e2e-state.json 不存在: ${storyId}` }
  }
  if (state._parseError) {
    return { ok: false, error: state._parseError }
  }
  if (state.status === 'archived') {
    return { ok: false, error: `Story 已归档，请先执行 ${HARNESS_CMD} restore ${storyId}` }
  }
  if (isWorkflowTerminal(state)) {
    return { ok: false, error: `Story 已到达终态 (Phase ${state.phase})，无需恢复` }
  }

  // 单例锁检查（排除自身；过期指针自动清理）
  const active = readActiveStory()
  if (active && active.storyId !== storyId) {
    const activeState = readStateFile(active.storyId)
    if (activeState && !activeState._parseError && !isWorkflowTerminal(activeState) && activeState.status !== 'archived') {
      return {
        ok: false,
        rejected: 'already_active',
        message: `⚠️ 另有活跃工作流 (${active.storyId}, Phase ${activeState.phase})，请先执行 ${HARNESS_CMD} end`,
        current: { storyId: active.storyId, phase: activeState.phase, title: getStoryTitle(active.storyId) }
      }
    }
    clearActiveStory()
  }

  if (state.status !== 'running') {
    state.status = 'running'
    state.updatedAt = new Date().toISOString()
    pushHistory(state, { event: 'resumed', phase: state.phase })
    writeStateFile(storyId, state)
  }
  writeActiveStory(storyId)

  return {
    ok: true,
    resumed: true,
    storyId,
    title: getStoryTitle(storyId),
    phase: Number(state.phase),
    phaseName: getPhaseName(Number(state.phase)),
    status: 'running',
    nextCommand: `${HARNESS_CMD} next ${storyId}`
  }
}

function getStatus () {
  const active = readActiveStory()
  let activeState = null
  let repos = null
  if (active) {
    activeState = readStateFile(active.storyId)
    if (activeState && !activeState._parseError) {
      repos = loadRepos(active.storyId)
    }
  }
  const workflows = findActiveWorkflows().map(w => ({
    storyId: w.storyId,
    title: getStoryTitle(w.storyId),
    mode: w.state.mode || 'run',
    phase: w.state.phase,
    phaseName: getPhaseName(w.state.phase),
    status: w.state.status
  }))
  return {
    ok: true,
    active: Boolean(active && activeState && !activeState._parseError && !isWorkflowTerminal(activeState) && activeState.status !== 'archived'),
    activeStoryId: active ? active.storyId : null,
    phase: activeState && !activeState._parseError ? activeState.phase : null,
    phaseName: activeState && !activeState._parseError ? getPhaseName(activeState.phase) : null,
    status: activeState && !activeState._parseError ? activeState.status : null,
    repos: repos ? { primary: repos.primary, count: Object.keys(repos.repos || {}).length } : null,
    workflows
  }
}

// ─── 2. next（只读调度器） ───────────────────────────────────────

function nextStep (storyId) {
  storyId = stripStoryPrefix(storyId)
  const state = readStateFile(storyId)
  if (!state) {
    const rounds = listRoundNumbers(getStoryDir(storyId))
    if (rounds.length > 0) {
      return {
        storyId,
        phase: null,
        phaseName: null,
        status: 'terminal',
        nextAgent: null,
        agentLabel: null,
        agentPrompt: null,
        advanceCommand: null,
        warnings: [`Story 已归档 (round ${rounds[rounds.length - 1]})，工作流结束。`],
        recovery: {
          type: 'archived',
          command: `${HARNESS_CMD} restore ${storyId}`,
          description: '如需继续，先执行复档'
        }
      }
    }
    return {
      storyId,
      phase: null,
      phaseName: null,
      status: 'terminal',
      nextAgent: null,
      agentLabel: null,
      agentPrompt: null,
      advanceCommand: null,
      warnings: [`工作流尚未创建: .codebuddy/plans/${storyId}/e2e-state.json 不存在`],
      recovery: {
        type: 'not_started',
        command: `${HARNESS_CMD} start ${storyId} "<标题>"`,
        description: '先创建工作流，再执行 next'
      }
    }
  }
  if (state._parseError) {
    return {
      storyId,
      phase: null,
      phaseName: null,
      status: 'blocked',
      nextAgent: null,
      agentLabel: null,
      agentPrompt: null,
      advanceCommand: null,
      warnings: [],
      recovery: {
        type: 'state_parse_error',
        command: null,
        description: `e2e-state.json 解析失败: ${state._parseError}，需人工修复`
      }
    }
  }

  const phase = Number(state.phase)
  const base = {
    storyId,
    phase,
    phaseName: getPhaseName(phase),
    status: 'ready',
    nextAgent: null,
    agentLabel: null,
    agentPrompt: null,
    advanceCommand: null,
    warnings: [],
    recovery: null
  }

  if (state.status === 'archived') {
    base.status = 'terminal'
    base.warnings.push(`Story 已归档 (round ${state.archiveRound || '?'})，工作流结束。`)
    base.recovery = {
      type: 'archived',
      command: `${HARNESS_CMD} restore ${storyId}`,
      description: '如需继续，先执行复档'
    }
    return base
  }

  if (isWorkflowTerminal(state)) {
    base.status = 'terminal'
    base.warnings.push('主流程已完成（需求 → 规划 → 开发 → 审查 → 交付收尾）。')
    base.recovery = {
      type: 'completed',
      command: `${HARNESS_CMD} archive ${storyId}`,
      description: '主流程已完成，可执行归档收尾（如需云端部署，在 MR 合并后按需触发发布助手）'
    }
    return base
  }

  if (state.status === 'paused') {
    base.status = 'blocked'
    base.recovery = {
      type: 'paused',
      command: `${HARNESS_CMD} resume ${storyId}`,
      description: '工作流已暂停（.active-story 未激活，guard 写保护未生效），先执行 recovery.command 恢复运行后再重新执行 next'
    }
    return base
  }

  // Phase 2 无契约文件（产出为 git diff），next 必须始终派发开发工程师并给出 advanceCommand，
  // 不能因尚未改代码（0 变更文件 ESLint 通过）而直接跳过开发返回 readyToAdvance。
  if (phase === 2) {
    const isIncrementalFix = fs.existsSync(path.join(getStoryDir(storyId), ARTIFACT.FIX_REQUEST))
    base.status = 'ready'
    base.advanceCommand = `${ADVANCE_CMD} ${storyId} 3`
    if (!isIncrementalFix) {
      const seq = promptBuilder.buildBatchSequence({ storyId, targetPhase: 2 })
      if (seq.batches.length > 0) {
        base.nextAgent = seq.batches[0].agent
        base.agentLabel = seq.batches[0].agentLabel
        base.agentPrompt = null
        base.expectedOutputs = seq.batches[0].expectedOutputs || []
        base.batches = seq.batches
        base.instruction = seq.instruction
        return base
      }
    }
    const pb = promptBuilder.buildAgentPrompt({
      storyId,
      targetPhase: 2,
      scope: isIncrementalFix ? 'incremental' : undefined
    })
    base.nextAgent = pb.agent
    base.agentLabel = pb.agentLabel
    base.agentPrompt = pb.agentPrompt
    base.expectedOutputs = pb.expectedOutputs
    return base
  }

  let gate = { passed: true, blockers: [], warnings: [], _meta: {} }
  try {
    gate = policy.runGateCheck(storyId, phase, state)
  } catch (e) {
    base.warnings.push(`门控预检异常: ${e.message}`)
  }
  base.warnings.push(...(gate.warnings || []))

  // fixbugs 0 条缺陷命中 → 直接结束
  if (phase === 0 && state.mode === 'fixbugs' && gate.blockers.some(policy.isNoBugsOutcome)) {
    base.status = 'terminal'
    base.recovery = {
      type: 'no_bugs_matched',
      command: `${HARNESS_CMD} end`,
      description: '本轮 TAPD 查询无符合条件的缺陷（bug-list.json 的 bugs 为空），执行 end 结束工作流。'
    }
    return base
  }

  if (!gate.passed) {
    // 待用户确认 → blocked
    if (gate.blockers.some(b => b.type === 'user_confirmation_required')) {
      const oq = checkOpenQuestions(storyId)
      const sorted = [...oq.pendingConfirmation].sort((a, b) => (b.blocking ? 1 : 0) - (a.blocking ? 1 : 0))
      const list = sorted.map(q =>
        `  ❓ ${q.id}${q.blocking ? ' [优先]' : ''} ${q.question}\n    ➡️ 建议稿: ${(q.resolution || '').trim()}`
      ).join('\n')
      const noPropNote = oq.noProposal.length > 0
        ? `\n另有 ${oq.noProposal.length} 项缺建议稿 (${oq.noProposal.map(q => q.id).join(', ')})，需先由需求分析师补稿。`
        : ''
      base.status = 'blocked'
      base.recovery = {
        type: 'user_confirmation_required',
        command: null,
        description:
          '以下待确认项必须经用户确认:\n' + list +
          `\n\n拿到用户答复后逐条执行:\n  ${HARNESS_CMD} confirm ${storyId} --qid <Q-N> --answer "<用户原话>"\n` +
          '（采纳建议稿用 --accept；用户明确说“全部采纳”用 --accept-all）\n' +
          '若用户答复引出需求变更或新问题，须留在 Phase 0 先 Spawn 需求分析师更新需求/AC/追加新 Q，然后再重新执行 next（严禁提前 advance 1）。' +
          noPropNote
      }
      return base
    }

    // Phase 3 存在 BLOCKER → fix_loop
    if (phase === 3 && gate._meta && gate._meta.fixLoopAvailable) {
      const pb = promptBuilder.buildAgentPrompt({ storyId, targetPhase: 2, scope: 'incremental' })
      base.status = 'fix_loop'
      base.nextAgent = pb.agent
      base.agentLabel = pb.agentLabel
      base.agentPrompt = pb.agentPrompt
      base.expectedOutputs = pb.expectedOutputs
      base.recovery = {
        type: 'fix_loop',
        command: gate._meta.fixLoopHint,
        description: 'Phase 3 代码审查存在 BLOCKER，执行修复回路回退 Phase 2 修复',
        blockers: gate.blockers.map(b => ({ type: b.type, message: b.message }))
      }
      base.instruction = `先执行 recovery.command 回退到 Phase 2，再用其返回的 spawnPrompt（或本 agentPrompt）Spawn ${pb.agent} 修复`
      return base
    }

    // 当前 Phase 尚未完成 → 派发当前 Phase 的 Agent（把门控报错注入返工上下文）
    const agentInfo = getPhaseAgent(phase)
    if (agentInfo) {
      const pb = promptBuilder.buildAgentPrompt({ storyId, targetPhase: phase, pendingBlockers: gate.blockers })
      base.status = 'ready'
      base.nextAgent = pb.agent
      base.agentLabel = pb.agentLabel
      base.agentPrompt = pb.agentPrompt
      base.expectedOutputs = pb.expectedOutputs
      base.advanceCommand = `${ADVANCE_CMD} ${storyId} ${phase + 1}`
      base.pendingBlockers = gate.blockers.map(b => ({ type: b.type, message: b.message }))
      if (pb.fixLoopContext) base.fixLoopContext = pb.fixLoopContext
      return base
    }

    base.status = 'blocked'
    base.recovery = { type: 'no_agent_for_phase', command: null, description: `Phase ${phase} 无对应 Agent` }
    return base
  }

  // 门控通过 → 推进到下一 Phase
  const nextPhase = phase + 1
  base.status = 'ready'
  base.readyToAdvance = true
  base.advanceCommand = `${ADVANCE_CMD} ${storyId} ${nextPhase}`
  base.instruction = nextPhase >= TERMINAL_PHASE
    ? `执行 advanceCommand 推进到 Phase ${nextPhase}（完成主流程并自动解除 src/ 锁定）`
    : `执行 advanceCommand 推进到 Phase ${nextPhase}，完成后重新执行 next 取新阶段指令`
  return base
}

// ─── 3. advance（相位跃迁唯一执行者） ───────────────────────────

function advancePhase (storyId, targetPhase, opts = {}) {
  storyId = stripStoryPrefix(storyId)
  const state = readStateFile(storyId)
  if (!state || state._parseError) {
    return { exitCode: 1, output: { success: false, error: state?._parseError || 'e2e-state.json 不存在', storyId } }
  }

  const currentPhase = Number(state.phase)
  if (!Number.isInteger(targetPhase) || targetPhase < 0 || targetPhase > MAX_PHASE) {
    return {
      exitCode: 1,
      output: {
        success: false,
        error: `targetPhase 越界: ${targetPhase}（合法范围 0~${MAX_PHASE}）`,
        storyId,
        currentPhase
      }
    }
  }

  if (targetPhase === currentPhase) {
    return {
      exitCode: 0,
      output: { success: true, storyId, phase: currentPhase, name: getPhaseName(currentPhase), note: '已在目标 Phase，无需推进' }
    }
  }

  if (targetPhase !== currentPhase + 1) {
    const isBackward = targetPhase < currentPhase
    return {
      exitCode: 1,
      output: {
        success: false,
        error: isBackward
          ? `禁止倒退推进: Phase ${currentPhase} → ${targetPhase}，请使用 rollback`
          : `禁止跨 Phase 推进: Phase ${currentPhase} → ${targetPhase}，一次只能推进 +1`,
        storyId,
        currentPhase,
        targetPhase,
        fixCommand: isBackward
          ? `${HARNESS_CMD} rollback ${storyId} ${targetPhase}`
          : `${ADVANCE_CMD} ${storyId} ${currentPhase + 1}`
      }
    }
  }

  // 执行门控校验
  const gate = policy.runGateCheck(storyId, currentPhase, state)
  if (!gate.passed) {
    return {
      exitCode: 1,
      output: {
        success: false,
        storyId,
        fromPhase: currentPhase,
        targetPhase,
        targetPhaseName: getPhaseName(targetPhase),
        gatePassed: false,
        structuredBlockers: gate.blockers,
        warnings: gate.warnings,
        hint: '门控未通过，修复 structuredBlockers 后重新执行 next'
      }
    }
  }

  // Phase 0→1：把已确认的用户裁决投影进 requirement-analysis.md
  if (currentPhase === 0) {
    try { syncDecisionsToRequirementDoc(storyId) } catch (e) { /* 非阻塞 */ }
  }

  // Phase 2→3：可选 --lint-fix
  if (targetPhase === 3 && opts.lintFix) {
    const repos = loadRepos(storyId)
    const taskData = readJsonArtifact(storyId, ARTIFACT.TASK_DAG_JSON)
    const involved = new Set((taskData?.tasks || []).map(t => t.project || t.repo || repos.primary))
    if (involved.size === 0) involved.add(repos.primary)
    for (const repoName of involved) {
      try {
        execSync('npx eslint src/ --fix', {
          cwd: getRepoRoot(repoName, repos),
          timeout: 30000,
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (e) {
        gate.warnings.push(`eslint --fix 异常 (${repoName}): ${(e.stderr || e.message || '').slice(0, 150)}`)
      }
    }
  }

  const now = new Date().toISOString()
  const curKey = `${currentPhase}_${PHASE_SLUGS[currentPhase]}`
  const nextKey = `${targetPhase}_${PHASE_SLUGS[targetPhase]}`

  if (!state.phases) state.phases = {}
  state.phases[curKey] = { ...(state.phases[curKey] || {}), status: 'completed', completedAt: now }
  state.phases[nextKey] = { status: targetPhase >= TERMINAL_PHASE ? 'completed' : 'running', startedAt: now }
  state.phase = targetPhase
  state.updatedAt = now
  state.lastWarnings = gate.warnings

  const completedNow = targetPhase >= TERMINAL_PHASE
  if (completedNow) {
    state.status = 'completed'
    state.completedAt = now
  } else {
    state.status = 'running'
  }
  pushHistory(state, { event: 'advanced', from: currentPhase, to: targetPhase, warningCount: gate.warnings.length })

  writeStateFile(storyId, state)

  // 主流程完成 → 自动清除 .active-story；未完成且无锁时兜底补写 .active-story
  const active = readActiveStory()
  if (completedNow) {
    if (active && active.storyId === storyId) clearActiveStory()
  } else if (!active) {
    writeActiveStory(storyId)
  }

  return {
    exitCode: 0,
    output: {
      success: true,
      storyId,
      fromPhase: currentPhase,
      fromPhaseName: getPhaseName(currentPhase),
      toPhase: targetPhase,
      toPhaseName: getPhaseName(targetPhase),
      completed: completedNow,
      warnings: gate.warnings
    }
  }
}

// ─── 4. rollback / fix-loop ─────────────────────────────────────

function rollbackPhase (storyId, targetPhase) {
  storyId = stripStoryPrefix(storyId)
  const state = readStateFile(storyId)
  if (!state) {
    const rounds = listRoundNumbers(getStoryDir(storyId))
    const err = rounds.length > 0 ? 'Story 已归档，禁止 rollback，请先 restore' : 'e2e-state.json 不存在'
    return { exitCode: 1, output: { success: false, error: err, storyId } }
  }
  if (state._parseError) {
    return { exitCode: 1, output: { success: false, error: state._parseError, storyId } }
  }
  if (state.status === 'archived') {
    return { exitCode: 1, output: { success: false, error: 'Story 已归档，禁止 rollback，请先 restore', storyId } }
  }
  const currentPhase = Number(state.phase)
  if (!Number.isInteger(targetPhase) || targetPhase < 0 || targetPhase >= currentPhase) {
    return { exitCode: 1, output: { success: false, error: `rollback 目标必须 < 当前 Phase ${currentPhase}（收到 ${targetPhase}）`, storyId } }
  }

  const storyDir = getStoryDir(storyId)
  const archiveDir = path.join(storyDir, ARCHIVE_DIR)
  fs.mkdirSync(archiveDir, { recursive: true })
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const archivedFiles = []

  const archiveOne = (fileName) => {
    const src = path.join(storyDir, fileName)
    if (!fs.existsSync(src)) return
    const destName = `${fileName}.${ts}.archived`
    fs.renameSync(src, path.join(archiveDir, destName))
    archivedFiles.push(fileName)
  }

  for (let p = targetPhase + 1; p <= Math.min(currentPhase, MAX_PHASE - 1); p++) {
    const def = PHASE_ARTIFACTS[p]
    if (!def) continue
    for (const a of def.artifacts) {
      if (a.fileName) archiveOne(a.fileName)
    }
  }
  if (targetPhase <= 2) {
    archiveOne(ARTIFACT.FIX_REQUEST)
    archiveOne(ARTIFACT.FIX_VERIFICATION)
    archiveOne(ARTIFACT.SCOPE_AMENDMENTS)
  }

  const now = new Date().toISOString()
  for (let p = targetPhase + 1; p <= Math.min(currentPhase, MAX_PHASE); p++) {
    const k = `${p}_${PHASE_SLUGS[p]}`
    if (state.phases && state.phases[k]) state.phases[k].status = 'rolled_back'
  }
  const targetKey = `${targetPhase}_${PHASE_SLUGS[targetPhase]}`
  if (!state.phases) state.phases = {}
  state.phases[targetKey] = { status: 'running', restartedAt: now }
  state.phase = targetPhase
  state.status = 'running'
  delete state.completedAt
  state.updatedAt = now
  pushHistory(state, { event: 'rollback', from: currentPhase, to: targetPhase, archivedFiles })

  writeStateFile(storyId, state)
  writeActiveStory(storyId)

  return {
    exitCode: 0,
    output: {
      success: true,
      action: 'rollback',
      storyId,
      fromPhase: currentPhase,
      toPhase: targetPhase,
      toPhaseName: getPhaseName(targetPhase),
      archivedFiles
    }
  }
}

function runFixLoop (storyId) {
  storyId = stripStoryPrefix(storyId)
  const state = readStateFile(storyId)
  if (!state) {
    const rounds = listRoundNumbers(getStoryDir(storyId))
    const err = rounds.length > 0 ? 'Story 已归档，禁止 fix-loop，请先 restore' : 'e2e-state.json 不存在'
    return { exitCode: 1, output: { success: false, error: err, storyId } }
  }
  if (state._parseError) {
    return { exitCode: 1, output: { success: false, error: state._parseError, storyId } }
  }
  if (state.status === 'archived') {
    return { exitCode: 1, output: { success: false, error: 'Story 已归档，禁止 fix-loop', storyId } }
  }
  if (Number(state.phase) !== 3) {
    return { exitCode: 1, output: { success: false, error: `fix-loop 仅支持 Phase 3 代码审查（当前 Phase ${state.phase}）`, storyId } }
  }

  const cr = readJsonArtifact(storyId, ARTIFACT.CODE_REVIEW)
  const openBlockers = (cr && !cr._parseError && Array.isArray(cr.issues))
    ? cr.issues.filter(i => i.severity === 'BLOCKER' && i.status === 'open')
    : []
  if (openBlockers.length === 0) {
    return { exitCode: 1, output: { success: false, error: 'code-review.json 中未发现 open BLOCKER，无需 fix-loop', storyId } }
  }

  const storyDir = getStoryDir(storyId)
  const existingReq = readJsonArtifact(storyId, ARTIFACT.FIX_REQUEST)
  const currentRound = (existingReq && !existingReq._parseError && typeof existingReq.round === 'number') ? existingReq.round : 0
  const maxRounds = getMaxFixRounds(storyId)

  if (currentRound >= maxRounds) {
    return {
      exitCode: 1,
      output: {
        success: false,
        error: `修复回路已达到最大轮次 (${currentRound}/${maxRounds})，请人工介入`,
        escalateToHuman: true,
        storyId,
        round: currentRound,
        maxRounds,
        remainingBlockers: openBlockers.length
      }
    }
  }

  const nextRound = currentRound + 1
  const issues = openBlockers.map((b, idx) => ({
    id: b.id || `FIX-${String(idx + 1).padStart(2, '0')}`,
    severity: 'BLOCKER',
    file: b.file || '',
    line: b.line != null ? String(b.line) : '',
    description: b.title ? `${b.title}: ${b.description || ''}` : (b.description || ''),
    suggestion: b.suggestion || '',
    reason: b.reason || undefined,
    project: b.project || undefined,
    repoPath: b.repoPath || undefined
  }))

  const repos = loadRepos(storyId)
  const affectedFiles = [...new Set(issues.map(i => {
    if (!i.file) return ''
    return i.project && i.project !== repos.primary ? `${i.project}:${i.file}` : i.file
  }).filter(Boolean))]

  // 归档本轮 code-review.json 与旧 fix-verification.json
  const archiveDir = path.join(storyDir, ARCHIVE_DIR)
  fs.mkdirSync(archiveDir, { recursive: true })
  const crPath = path.join(storyDir, ARTIFACT.CODE_REVIEW)
  if (fs.existsSync(crPath)) {
    fs.renameSync(crPath, path.join(archiveDir, `code-review-round${nextRound}.archived`))
  }
  const fvPath = path.join(storyDir, ARTIFACT.FIX_VERIFICATION)
  if (fs.existsSync(fvPath)) {
    fs.renameSync(fvPath, path.join(archiveDir, `fix-verification-round${currentRound}.archived`))
  }

  const fixRequest = {
    storyId,
    round: nextRound,
    maxRounds,
    sourcePhase: 3,
    createdAt: new Date().toISOString(),
    issues,
    affectedFiles
  }
  fs.writeFileSync(path.join(storyDir, ARTIFACT.FIX_REQUEST), JSON.stringify(fixRequest, null, 2) + '\n', 'utf-8')

  const now = new Date().toISOString()
  if (!state.phases) state.phases = {}
  state.phases['3_code_review'] = { ...(state.phases['3_code_review'] || {}), status: 'rolled_back' }
  state.phases['2_development'] = { status: 'running', restartedAt: now, fixRound: nextRound }
  state.phase = 2
  state.status = 'running'
  state.updatedAt = now
  pushHistory(state, { event: 'fix_loop', round: nextRound, blockerCount: issues.length })
  writeStateFile(storyId, state)
  writeActiveStory(storyId)

  const spawnPrompt = promptBuilder.buildFixLoopSpawnPrompt({
    storyId,
    round: nextRound,
    maxRounds,
    issues,
    affectedFiles
  })

  return {
    exitCode: 0,
    output: {
      success: true,
      action: 'fix_loop',
      storyId,
      round: nextRound,
      maxRounds,
      issueCount: issues.length,
      affectedFiles,
      nextAgent: 'frontend-developer',
      spawnPrompt
    }
  }
}

// ─── 5. confirm（用户确认落账） ──────────────────────────────────

function confirmQuestion (storyId, opts = {}) {
  storyId = stripStoryPrefix(storyId)
  const { qid, answer, accept = false, acceptAll = false, force = false } = opts

  if (!storyId) return { ok: false, error: '缺少 storyId' }
  if (acceptAll && (qid || answer != null)) return { ok: false, error: '--accept-all 与 --qid/--answer 互斥' }
  if (!acceptAll && !qid) return { ok: false, error: '缺少 --qid <Q-N>（或使用 --accept-all）' }
  if (!acceptAll && !accept && answer == null) return { ok: false, error: '需指定 --answer "<用户原话>" 或 --accept' }
  if (answer != null && String(answer).trim().length === 0) return { ok: false, error: '--answer 不能为空' }

  const oqPath = path.join(getStoryDir(storyId), ARTIFACT.OPEN_QUESTIONS)
  if (!fs.existsSync(oqPath)) return { ok: false, error: `open-questions.json 不存在: ${oqPath}` }
  let data
  try { data = JSON.parse(fs.readFileSync(oqPath, 'utf-8')) } catch (e) { return { ok: false, error: `open-questions.json 解析失败: ${e.message}` } }
  if (!Array.isArray(data.questions)) return { ok: false, error: 'open-questions.json 缺少 questions 数组' }

  const makeConfirm = (ans, via, prev) => {
    const c = { answer: ans, confirmedVia: via, confirmedAt: new Date().toISOString() }
    if (prev) {
      c.history = [...(Array.isArray(prev.history) ? prev.history : []), prev]
        .map(h => ({ answer: h.answer, confirmedVia: h.confirmedVia, confirmedAt: h.confirmedAt }))
    }
    return c
  }

  const confirmed = []
  const skipped = []

  if (acceptAll) {
    for (const q of data.questions) {
      if (q.confirmation && q.confirmation.answer) {
        skipped.push({ qid: q.id, reason: '已有 confirmation' })
        continue
      }
      const prop = typeof q.resolution === 'string' ? q.resolution.trim() : ''
      if (!prop) {
        skipped.push({ qid: q.id, reason: '缺建议稿（resolution 为空）' })
        continue
      }
      q.confirmation = makeConfirm(prop, 'accept', null)
      confirmed.push({ qid: q.id, via: 'accept' })
    }
  } else {
    const q = data.questions.find(item => item.id === qid)
    if (!q) return { ok: false, error: `未找到问题 ${qid}` }
    const hasExisting = Boolean(q.confirmation && q.confirmation.answer)
    if (hasExisting && !force) {
      return { ok: false, error: `${qid} 已有 confirmation，改判请加 --force` }
    }
    const via = answer != null ? 'verbatim' : 'accept'
    const finalAns = answer != null ? String(answer).trim() : String(q.resolution || '').trim()
    if (!finalAns) return { ok: false, error: `${qid} 缺少可采纳的 resolution 建议稿` }
    q.confirmation = makeConfirm(finalAns, via, hasExisting ? q.confirmation : null)
    confirmed.push({ qid: q.id, via })
  }

  fs.writeFileSync(oqPath, JSON.stringify(data, null, 2) + '\n', 'utf-8')
  if (confirmed.length > 0) {
    syncDecisionsToRequirementDoc(storyId)
  }
  const pending = data.questions
    .filter(q => {
      const s = evaluateOpenQuestion(q).state
      return s === 'pending_confirmation' || s === 'no_proposal'
    })
    .map(q => q.id)

  return { ok: true, storyId, confirmed, skipped, pending }
}

// ─── 6. amend-scope（Phase 3 授权补齐 task-dag.json 的 files[]） ──

function amendScope (storyId, filesToAdd) {
  storyId = stripStoryPrefix(storyId)
  const cleanFiles = (filesToAdd || []).map(f => String(f).trim()).filter(Boolean)
  if (!storyId || cleanFiles.length === 0) {
    return { ok: false, error: '用法: harness.js amend-scope <storyId> <file1> [file2...]' }
  }
  const dagPath = path.join(getStoryDir(storyId), ARTIFACT.TASK_DAG_JSON)
  if (!fs.existsSync(dagPath)) return { ok: false, error: `task-dag.json 不存在: ${dagPath}` }
  let dag
  try { dag = JSON.parse(fs.readFileSync(dagPath, 'utf-8')) } catch (e) { return { ok: false, error: `task-dag.json 解析失败: ${e.message}` } }
  if (!Array.isArray(dag.tasks) || dag.tasks.length === 0) {
    return { ok: false, error: 'task-dag.json 缺少非空 tasks 数组' }
  }

  const repos = loadRepos(storyId)
  const added = []
  for (const raw of cleanFiles) {
    // 支持 repo:path 或纯 path
    let repoName = repos.primary
    let relPath = raw
    const colonIdx = raw.indexOf(':')
    if (colonIdx > 1 && repos.repos[raw.slice(0, colonIdx)]) {
      repoName = raw.slice(0, colonIdx)
      relPath = raw.slice(colonIdx + 1)
    }
    const targetTask = dag.tasks.find(t => (t.project || repos.primary) === repoName) || dag.tasks[dag.tasks.length - 1]
    if (!Array.isArray(targetTask.files)) targetTask.files = []
    if (!targetTask.files.includes(relPath)) {
      targetTask.files.push(relPath)
      added.push({ taskId: targetTask.id, file: relPath })
    }
  }

  fs.writeFileSync(dagPath, JSON.stringify(dag, null, 2) + '\n', 'utf-8')
  return { ok: true, storyId, added }
}

// ─── CLI 分发 ───────────────────────────────────────────────────

function runCli (argv) {
  const t0 = Date.now()
  const cmd = argv[0]
  const rest = argv.slice(1)

  const emit = (storyId, obj, code = 0) => {
    if (storyId) {
      debugLog.record(storyId, 'script_output', obj, {
        source: `harness.js ${cmd || ''}`.trim(),
        phase: obj && obj.toPhase != null ? obj.toPhase : (obj && obj.phase != null ? obj.phase : null),
        durationMs: Date.now() - t0
      })
    }
    console.log(JSON.stringify(obj, null, 2))
    process.exit(code)
  }

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(JSON.stringify({
      usage: 'node harness.js <start|resume|refresh-input|status|end|next|advance|rollback|fix-loop|confirm|amend-scope|archive|restore|list|archive-status> [args]'
    }, null, 2))
    process.exit(0)
  }

  if (cmd === 'start') {
    const inputFlag = takeFlagValue(rest, '--input')
    const modeFlag = takeFlagValue(inputFlag.rest, '--mode')
    const bypass = modeFlag.rest.includes('--bypass')
    const hasFigma = modeFlag.rest.includes('--figma')
    const positional = modeFlag.rest.filter(a => !a.startsWith('--'))
    const r = startWorkflow({
      storyId: positional[0],
      title: positional[1],
      mode: modeFlag.value || 'run',
      modeExplicit: modeFlag.value !== null,
      inputFile: inputFlag.value,
      bypass,
      hasFigma
    })
    return emit(r.storyId || positional[0], r, r.ok ? 0 : 1)
  }

  if (cmd === 'resume') {
    const r = resumeWorkflow(rest[0])
    return emit(r.storyId || stripStoryPrefix(rest[0]), r, r.ok ? 0 : 1)
  }

  if (cmd === 'refresh-input') {
    const inputFlag = takeFlagValue(rest, '--input')
    const appendTextFlag = takeFlagValue(inputFlag.rest, '--append-text')
    const modeFlag = takeFlagValue(appendTextFlag.rest, '--mode')
    const hasFigma = modeFlag.rest.includes('--figma')
    const positional = modeFlag.rest.filter(a => !a.startsWith('--'))
    const r = refreshStoryInput(positional[0], {
      hasFigma,
      inputFile: inputFlag.value,
      appendText: appendTextFlag.value,
      mode: modeFlag.value,
      modeExplicit: modeFlag.value !== null
    })
    return emit(r.storyId || positional[0], r, r.ok ? 0 : 1)
  }

  if (cmd === 'end') {
    const r = endWorkflow()
    return emit(r.storyId, r, 0)
  }

  if (cmd === 'status') {
    const r = getStatus()
    return emit(r.activeStoryId, r, 0)
  }

  if (cmd === 'next') {
    const storyId = stripStoryPrefix(rest[0])
    if (!storyId) return emit(null, { error: '用法: harness.js next <storyId>' }, 1)
    const r = nextStep(storyId)
    return emit(storyId, r, 0)
  }

  if (cmd === 'advance') {
    const lintFix = rest.includes('--lint-fix')
    const pos = rest.filter(a => !a.startsWith('--'))
    const storyId = stripStoryPrefix(pos[0])
    const targetPhase = pos[1] != null ? parseInt(pos[1], 10) : NaN
    if (!storyId || Number.isNaN(targetPhase)) {
      return emit(storyId, { success: false, error: '用法: harness.js advance <storyId> <targetPhase> [--lint-fix]' }, 1)
    }
    const r = advancePhase(storyId, targetPhase, { lintFix })
    return emit(storyId, r.output, r.exitCode)
  }

  if (cmd === 'rollback') {
    const pos = rest.filter(a => !a.startsWith('--'))
    const storyId = stripStoryPrefix(pos[0])
    const targetPhase = pos[1] != null ? parseInt(pos[1], 10) : NaN
    const r = rollbackPhase(storyId, targetPhase)
    return emit(storyId, r.output, r.exitCode)
  }

  if (cmd === 'fix-loop') {
    const storyId = stripStoryPrefix(rest[0])
    const r = runFixLoop(storyId)
    return emit(storyId, r.output, r.exitCode)
  }

  if (cmd === 'confirm') {
    const ansFlag = takeFlagValue(rest, '--answer')
    const qidFlag = takeFlagValue(ansFlag.rest, '--qid')
    const positional = qidFlag.rest.filter(a => !a.startsWith('--'))
    const storyId = stripStoryPrefix(positional[0])
    const r = confirmQuestion(storyId, {
      qid: qidFlag.value,
      answer: ansFlag.value,
      accept: rest.includes('--accept'),
      acceptAll: rest.includes('--accept-all'),
      force: rest.includes('--force')
    })
    return emit(storyId, r, r.ok ? 0 : 1)
  }

  if (cmd === 'amend-scope') {
    const storyId = stripStoryPrefix(rest[0])
    const r = amendScope(storyId, rest.slice(1))
    return emit(storyId, r, r.ok ? 0 : 1)
  }

  if (cmd === 'archive') {
    const roundFlag = takeFlagValue(rest, '--round')
    const pos = roundFlag.rest.filter(a => !a.startsWith('--'))
    const storyId = stripStoryPrefix(pos[0])
    const r = archiveStory(storyId, {
      dryRun: rest.includes('--dry-run'),
      force: rest.includes('--force'),
      round: roundFlag.value ? parseInt(roundFlag.value, 10) : null
    })
    return emit(storyId, r, r.ok ? 0 : 1)
  }

  if (cmd === 'restore') {
    const roundFlag = takeFlagValue(rest, '--round')
    const pos = roundFlag.rest.filter(a => !a.startsWith('--'))
    const storyId = stripStoryPrefix(pos[0])
    const r = restoreStory(storyId, {
      force: rest.includes('--force'),
      keepArchive: rest.includes('--keep-archive'),
      round: roundFlag.value ? parseInt(roundFlag.value, 10) : null
    })
    return emit(storyId, r, r.ok ? 0 : 1)
  }

  if (cmd === 'list') {
    const storyId = stripStoryPrefix(rest[0])
    return emit(storyId, listArchives(storyId), 0)
  }

  if (cmd === 'archive-status') {
    const storyId = stripStoryPrefix(rest[0])
    return emit(storyId, archiveStatus(storyId), 0)
  }

  return emit(null, { error: `未知子命令: ${cmd}` }, 1)
}

if (require.main === module) {
  runCli(process.argv.slice(2))
}

module.exports = {
  startWorkflow,
  resumeWorkflow,
  endWorkflow,
  getStatus,
  nextStep,
  advancePhase,
  rollbackPhase,
  runFixLoop,
  confirmQuestion,
  amendScope,
  archiveStory,
  restoreStory,
  listArchives,
  archiveStatus
}
