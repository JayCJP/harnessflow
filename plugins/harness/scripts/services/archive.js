/**
 * archive.js — Story 归档、复档、归档列表与状态查询服务
 *
 * 归档规则：
 *   - 根目录固定保留 `story-info.json`（静态身份与输入源档案）与 `debug.jsonl`
 *   - `e2e-state.json`（当轮运行态）与业务产出物一并移入 `archive/round-{N}/`
 *   - 同时复制一份 `debug.jsonl` 快照进 `archive/round-{N}/`，保证 `debug-replay.js --round N` 可读
 *   - 若当前归档的 Story 正在 `.active-story` 激活态，自动清除指针解锁 `src/`
 *
 * @module archive
 */

const fs = require('fs')
const path = require('path')
const { getStoryDir, toPosix } = require('../lib/paths')
const { ARTIFACT, ARCHIVE_DIR, archiveRoundDir } = require('../lib/artifacts')
const { getPhaseName } = require('../lib/phases')
const {
  readStateFile,
  writeStateFile,
  isWorkflowTerminal,
  readActiveStory,
  clearActiveStory,
  readStoryInfo,
  getStoryTitle,
  recordStoryInfoArchive
} = require('../lib/story-state')

const PRESERVE_ON_ARCHIVE = [ARTIFACT.STORY_INFO, ARTIFACT.DEBUG]

function stripStoryPrefix (s) {
  return s ? String(s).replace(/^(plans\/|\.codebuddy\/plans\/)/i, '') : null
}

function listRoundNumbers (storyDir) {
  const dir = path.join(storyDir, ARCHIVE_DIR)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && /^round-(\d+)$/.test(e.name))
    .map(e => parseInt(e.name.replace('round-', ''), 10))
    .sort((a, b) => a - b)
}

function isArchivedRoot (storyDir) {
  if (!fs.existsSync(storyDir)) return false
  const rounds = listRoundNumbers(storyDir)
  if (rounds.length === 0) return false
  return !fs.readdirSync(storyDir, { withFileTypes: true })
    .some(e => e.isFile() && !PRESERVE_ON_ARCHIVE.includes(e.name))
}

function collectFiles (dir, excludeTop = [], prefix = '') {
  const out = []
  const excl = new Set(excludeTop)
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!prefix && e.isDirectory() && excl.has(e.name)) continue
    const full = path.join(dir, e.name)
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isFile()) out.push({ name: e.name, src: full, relative: rel })
    else if (e.isDirectory()) out.push(...collectFiles(full, [], rel))
  }
  return out
}

function archiveStory (storyId, opts = {}) {
  storyId = stripStoryPrefix(storyId)
  const storyDir = getStoryDir(storyId)
  if (!fs.existsSync(storyDir)) return { ok: false, error: `Story 目录不存在: ${storyDir}` }
  if (isArchivedRoot(storyDir)) return { ok: false, error: 'Story 已归档（root 无待归档文件）' }

  const state = readStateFile(storyId)
  if (state && !state._parseError && !isWorkflowTerminal(state) && !opts.force) {
    return {
      ok: false,
      error: `主流程未完成 (Phase ${state.phase} ${getPhaseName(state.phase)}, status=${state.status})，如需强制归档请加 --force`
    }
  }

  const rounds = listRoundNumbers(storyDir)
  const round = opts.round || (rounds.length > 0 ? rounds[rounds.length - 1] + 1 : 1)
  const targetDir = archiveRoundDir(storyId, round)
  const files = collectFiles(storyDir, [ARCHIVE_DIR]).filter(f => !PRESERVE_ON_ARCHIVE.includes(f.relative))

  if (opts.dryRun) {
    return { ok: true, dryRun: true, storyId, round, targetDir: toPosix(targetDir), files: files.map(f => f.relative) }
  }

  const now = new Date().toISOString()
  const phaseReached = state && !state._parseError ? state.phase : null
  const mode = state && !state._parseError ? state.mode : undefined
  if (state && !state._parseError) {
    state.status = 'archived'
    state.archivedAt = now
    state.archiveRound = round
    state.archiveDir = toPosix(targetDir)
    state.updatedAt = now
    writeStateFile(storyId, state)
  }

  fs.mkdirSync(targetDir, { recursive: true })
  // 复制一份 debug.jsonl 快照到归档目录，保证 debug-replay.js --round N 可读
  const rootDebug = path.join(storyDir, ARTIFACT.DEBUG)
  if (fs.existsSync(rootDebug)) {
    try { fs.copyFileSync(rootDebug, path.join(targetDir, ARTIFACT.DEBUG)) } catch (e) { /* 忽略 */ }
  }

  for (const f of files) {
    const dest = path.join(targetDir, f.relative)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.renameSync(f.src, dest)
  }

  // 清理根目录空子目录
  for (const e of fs.readdirSync(storyDir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== ARCHIVE_DIR) {
      try { fs.rmSync(path.join(storyDir, e.name), { recursive: true, force: true }) } catch (err) { /* 忽略 */ }
    }
  }

  recordStoryInfoArchive(storyId, {
    archivedAt: now,
    archiveRound: round,
    archiveDir: toPosix(targetDir),
    phaseReached,
    mode
  })

  const active = readActiveStory()
  if (active && active.storyId === storyId) clearActiveStory()

  return {
    ok: true,
    action: 'archive',
    storyId,
    round,
    archivedCount: files.length,
    targetDir: toPosix(targetDir)
  }
}

function restoreStory (storyId, opts = {}) {
  storyId = stripStoryPrefix(storyId)
  const storyDir = getStoryDir(storyId)
  const rounds = listRoundNumbers(storyDir)
  if (rounds.length === 0) return { ok: false, error: `无可用归档轮次: ${storyId}` }

  const round = opts.round || rounds[rounds.length - 1]
  const srcDir = archiveRoundDir(storyId, round)
  if (!fs.existsSync(srcDir)) return { ok: false, error: `归档目录不存在: round-${round}` }

  const files = collectFiles(srcDir)
  const conflicts = files
    .filter(f => f.relative !== ARTIFACT.DEBUG && fs.existsSync(path.join(storyDir, f.relative)))
    .map(f => f.relative)
  if (conflicts.length > 0 && !opts.force) {
    return { ok: false, error: `root 存在同名文件冲突（加 --force 覆盖）: ${conflicts.join(', ')}` }
  }

  for (const f of files) {
    const dest = path.join(storyDir, f.relative)
    // root 已有 debug.jsonl 时保留最新根日志，避免被旧快照覆盖
    if (f.relative === ARTIFACT.DEBUG && fs.existsSync(dest)) continue
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    if (opts.keepArchive) fs.copyFileSync(f.src, dest)
    else fs.renameSync(f.src, dest)
  }
  if (!opts.keepArchive) {
    fs.rmSync(srcDir, { recursive: true, force: true })
  }

  const now = new Date().toISOString()
  const state = readStateFile(storyId)
  if (state && !state._parseError) {
    state.status = 'running'
    state.restoredAt = now
    state.restoredFromRound = round
    delete state.archivedAt
    delete state.archiveRound
    delete state.archiveDir
    state.updatedAt = now
    writeStateFile(storyId, state)
  }

  return { ok: true, action: 'restore', storyId, round, restoredCount: files.length }
}

function listArchives (storyId) {
  storyId = stripStoryPrefix(storyId)
  const storyDir = getStoryDir(storyId)
  const title = getStoryTitle(storyId) || null
  const rounds = listRoundNumbers(storyDir).map(r => {
    const dir = archiveRoundDir(storyId, r)
    const files = collectFiles(dir)
    let state = null
    try { state = JSON.parse(fs.readFileSync(path.join(dir, ARTIFACT.E2E_STATE), 'utf-8')) } catch (e) { /* 忽略 */ }
    return {
      round: r,
      fileCount: files.length,
      phaseReached: state ? state.phase : null,
      mode: state ? state.mode : null,
      title,
      archivedAt: state ? state.archivedAt : null
    }
  })
  return { ok: true, storyId, rounds }
}

function archiveStatus (storyId) {
  storyId = stripStoryPrefix(storyId)
  const storyDir = getStoryDir(storyId)
  const info = readStoryInfo(storyId)
  const state = readStateFile(storyId)
  const rounds = listRoundNumbers(storyDir)
  return {
    ok: true,
    storyId,
    exists: fs.existsSync(storyDir),
    archived: isArchivedRoot(storyDir),
    rounds,
    phase: state && !state._parseError ? state.phase : null,
    status: state && !state._parseError ? state.status : (rounds.length > 0 ? 'archived' : null),
    storyInfo: info && !info._parseError ? info : null
  }
}

module.exports = {
  listRoundNumbers,
  archiveStory,
  restoreStory,
  listArchives,
  archiveStatus
}
