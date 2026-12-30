/**
 * story-state.js — e2e-state.json（单轮运行态）、.active-story（全局锁）与 story-info.json（静态身份与输入源档案）读写
 *
 * 职责划分:
 *   - .active-story: 全局激活指针 { storyId, activatedAt }
 *   - e2e-state.json: 当前轮运行时状态机（phase/status/mode/phases/history/gateChecks），跟随归档
 *   - story-info.json: Story 静态身份 + 输入源契约（sources）+ 归档历史台账（archiveHistory），不参与归档
 *
 * @module story-state
 */

const fs = require('fs')
const path = require('path')
const { PROJECT_ROOT, PLANS_DIR, getStoryDir, ensureStoryDir, listStoryDirs, toPosix } = require('./paths')
const { ARTIFACT, ACTIVE_STORY_FILE } = require('./artifacts')
const { TERMINAL_PHASE } = require('./phases')
const debugLog = require('./debug-log')

/** 默认最大审查修复轮次 */
const DEFAULT_MAX_REVIEW_FIX_ROUNDS = 2

// ─── e2e-state.json CRUD ────────────────────────────────────────

function readStateFile (storyId) {
  const filePath = path.join(getStoryDir(storyId), ARTIFACT.E2E_STATE)
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (e) {
    return { _parseError: e.message }
  }
}

function writeStateFile (storyId, state) {
  ensureStoryDir(storyId)
  const filePath = path.join(getStoryDir(storyId), ARTIFACT.E2E_STATE)

  // debug 载荷层：记录变更前后 diff + 变更后快照（静默失败不阻塞写入）
  let before = null
  try {
    if (fs.existsSync(filePath)) before = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (e) { before = null }
  const diff = {}
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(state || {})])
  for (const k of keys) {
    if (k === 'updatedAt') continue
    if (JSON.stringify(before ? before[k] : undefined) !== JSON.stringify(state ? state[k] : undefined)) {
      diff[k] = { from: before ? before[k] : undefined, to: state ? state[k] : undefined }
    }
  }
  debugLog.record(storyId, 'state_change', { diff, after: state }, {
    source: 'story-state.js',
    phase: state && typeof state.phase === 'number' ? state.phase : null
  })

  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf-8')
}

function findActiveWorkflows () {
  const dirs = listStoryDirs()
  const workflows = []
  for (const dir of dirs) {
    const state = readStateFile(dir)
    if (!state || state._parseError) continue
    if ((state.status === 'running' || state.status === 'paused') && !isWorkflowTerminal(state)) {
      workflows.push({ storyId: dir, state })
    }
  }
  return workflows
}

/**
 * 终态判定（唯一信源）:
 *   仅 status === 'completed' 或 phase 到达 TERMINAL_PHASE(5) 才算终态。
 *   避免刚进入 Phase 4（交付收尾，尚未提交 MR）就被误判为终态。
 */
function isWorkflowTerminal (state) {
  if (!state) return false
  return state.status === 'completed' || Number(state.phase) >= TERMINAL_PHASE
}

function getMaxFixRounds (storyId) {
  const state = readStateFile(storyId)
  if (state && typeof state.maxReviewFixRounds === 'number' && state.maxReviewFixRounds > 0) {
    return state.maxReviewFixRounds
  }
  return DEFAULT_MAX_REVIEW_FIX_ROUNDS
}

// ─── 极简全局激活指针（.active-story） ──────────────────────────
// 仅存 { storyId, activatedAt }：避免历史残留的 running e2e-state.json 锁死 src/，
// 同时主流程到达终态（Phase 5）或 /end 时自动清除。

function readActiveStory () {
  if (!fs.existsSync(ACTIVE_STORY_FILE)) return null
  try {
    const data = JSON.parse(fs.readFileSync(ACTIVE_STORY_FILE, 'utf-8'))
    if (data && typeof data.storyId === 'string' && data.storyId.trim()) {
      return { storyId: data.storyId.trim(), activatedAt: data.activatedAt || null }
    }
    return null
  } catch (e) {
    return null
  }
}

function writeActiveStory (storyId) {
  if (!fs.existsSync(PLANS_DIR)) fs.mkdirSync(PLANS_DIR, { recursive: true })
  const payload = { storyId, activatedAt: new Date().toISOString() }
  fs.writeFileSync(ACTIVE_STORY_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf-8')
  return payload
}

function clearActiveStory () {
  if (fs.existsSync(ACTIVE_STORY_FILE)) {
    fs.unlinkSync(ACTIVE_STORY_FILE)
    return true
  }
  return false
}

// ─── story-info.json（静态身份 + 输入源 + 归档历史，不参与归档） ──

const SOURCE_KEYS = [
  'tapdUrl', 'workspaceId', 'storyIdInTapd', 'owner', 'statusFilter',
  'terminal', 'prototypeUrls', 'figmaUrls', 'docs', 'text'
]

function projectSources (sources) {
  if (!sources || typeof sources !== 'object') return {}
  const out = {}
  for (const k of SOURCE_KEYS) {
    const v = sources[k]
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out
}

function readStoryInfo (storyId) {
  const filePath = path.join(getStoryDir(storyId), ARTIFACT.STORY_INFO)
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (e) {
    return { _parseError: e.message }
  }
}

function writeStoryInfo (storyId, info) {
  ensureStoryDir(storyId)
  const filePath = path.join(getStoryDir(storyId), ARTIFACT.STORY_INFO)
  info.updatedAt = new Date().toISOString()
  fs.writeFileSync(filePath, JSON.stringify(info, null, 2) + '\n', 'utf-8')
  return info
}

function getStoryTitle (storyId) {
  const info = readStoryInfo(storyId)
  if (info && !info._parseError && typeof info.title === 'string' && info.title.trim()) {
    return info.title.trim()
  }
  return ''
}

/**
 * 写入或合并 story-info.json（建流 / 归档后同 ID 复跑时自动继承并覆盖 sources）
 * 不写入任何运行态字段（phase/status/gateChecks/repos 等）
 */
function upsertStoryInfo (storyId, opts = {}) {
  const existing = readStoryInfo(storyId)
  const base = (existing && !existing._parseError) ? existing : null
  const now = new Date().toISOString()
  const mergedSources = {
    ...(base ? projectSources(base.sources) : {}),
    ...projectSources(opts.sources)
  }
  const mode = opts.mode === 'fixbugs'
    ? 'fixbugs'
    : (opts.mode === 'run' ? 'run' : (base && base.mode === 'fixbugs' ? 'fixbugs' : 'run'))

  const next = {
    version: 2,
    storyId,
    title: opts.title || (base && base.title) || '待定',
    mode,
    workflowRoot: toPosix(PROJECT_ROOT),
    createdAt: (base && base.createdAt) || now,
    updatedAt: now,
    sources: mergedSources,
    archiveHistory: Array.isArray(base && base.archiveHistory) ? base.archiveHistory : []
  }
  return writeStoryInfo(storyId, next)
}

/**
 * 追加或刷新 story-info.json 的输入源与模式（供 harness.js refresh-input 调用）
 */
function updateStoryInfoSources (storyId, opts = {}) {
  const info = readStoryInfo(storyId)
  if (!info || info._parseError) return { updated: false, info: null }
  const nextSources = opts.replaceSources
    ? projectSources(opts.sources)
    : { ...projectSources(info.sources), ...projectSources(opts.sources) }
  if (typeof opts.appendText === 'string' && opts.appendText.trim()) {
    const prevText = typeof nextSources.text === 'string' ? nextSources.text.trim() : ''
    nextSources.text = prevText ? `${prevText}\n${opts.appendText.trim()}` : opts.appendText.trim()
  }
  const nextMode = (opts.mode === 'run' || opts.mode === 'fixbugs') ? opts.mode : info.mode
  const changed =
    JSON.stringify(info.sources || {}) !== JSON.stringify(nextSources) ||
    info.mode !== nextMode ||
    (opts.title && opts.title !== info.title)
  if (!changed) return { updated: false, info }

  info.version = 2
  info.mode = nextMode
  if (opts.title) info.title = opts.title
  info.sources = nextSources
  writeStoryInfo(storyId, info)
  return { updated: true, info }
}

/**
 * 归档时向 story-info.json 追加只读归档轮次索引（不镜像当前运行态 status/phase）
 */
function recordStoryInfoArchive (storyId, meta) {
  const info = readStoryInfo(storyId)
  if (!info || info._parseError) return false
  const history = Array.isArray(info.archiveHistory) ? info.archiveHistory.filter(h => h.round !== meta.archiveRound) : []
  history.push({
    round: meta.archiveRound,
    archivedAt: meta.archivedAt,
    archiveDir: meta.archiveDir,
    phaseReached: meta.phaseReached,
    mode: meta.mode || info.mode || 'run'
  })
  history.sort((a, b) => a.round - b.round)
  info.archiveHistory = history
  writeStoryInfo(storyId, info)
  return true
}

module.exports = {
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
  updateStoryInfoSources,
  recordStoryInfoArchive
}
