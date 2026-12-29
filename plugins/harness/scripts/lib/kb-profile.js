#!/usr/bin/env node
/**
 * kb-profile.js — 项目规则与技术栈摘要读取层（只读消费）
 *
 * 优先级：
 *   1. 新版扁平布局: `.docs/llm-knowledge/kb.json` + `.docs/llm-knowledge/rules.md`
 *      直接注入 `rules.md` 正文（≤800 字符），零表格反解析。
 *   2. 遗留布局兼容: `.docs/llm-knowledge/[<platform>/]meta.yaml` + `common/stack.md` (+ `common/conventions.md`)
 *      提取 SUMMARY / ROLES 块摘要并做紧凑注入，保证未迁移旧库平滑工作。
 *
 * 整段预算 PROFILE_BUDGET = 800 字符（所有仓合计，截断标记计入）；未初始化仓静默跳过。
 * @module kb-profile
 */

const fs = require('fs')
const path = require('path')
const { loadRepos } = require('./repos')

const SUMMARY_START = '<!-- SUMMARY:START -->'
const SUMMARY_END = '<!-- SUMMARY:END -->'
const ROLES_START = '<!-- ROLES:START -->'
const ROLES_END = '<!-- ROLES:END -->'
const PROFILE_BUDGET = 800
const TRUNCATION_MARK = '…（已截断）'
const CONVENTIONS_DIVIDER = '编码规范（common/conventions）：'

/**
 * 在预算上限内优先按整行边界截断，避免把词条从单词中间劈开；
 * 若单行本身超限（无换行或首行已超预算），再退化为按字符截断。
 * 返回字符串长度严格 ≤ maxLen。
 */
function truncateWithinBudget (text, maxLen, mark = TRUNCATION_MARK) {
  if (typeof text !== 'string' || text.length <= maxLen) return text
  if (maxLen <= mark.length) return mark.slice(0, Math.max(0, maxLen))

  const lineBudget = maxLen - mark.length - 1 // 预留 '\n' + mark
  if (lineBudget > 0 && text.includes('\n')) {
    const cutIdx = text.lastIndexOf('\n', lineBudget)
    if (cutIdx > 0) {
      return `${text.slice(0, cutIdx)}\n${mark}`
    }
  }

  return text.slice(0, maxLen - mark.length) + mark
}

const profileCache = new Map()

function toPosix (p) {
  return String(p).replace(/\\/g, '/')
}

function escapeRegExp (s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractBlock (text, startMark, endMark) {
  if (typeof text !== 'string') return null
  const re = new RegExp(
    escapeRegExp(startMark) + '\\s*\\n?([\\s\\S]*?)\\n?\\s*' + escapeRegExp(endMark)
  )
  const m = text.match(re)
  return m ? m[1].trim() : null
}

function extractSummaryBlock (text) {
  return extractBlock(text, SUMMARY_START, SUMMARY_END)
}

function extractRolesBlock (text) {
  return extractBlock(text, ROLES_START, ROLES_END)
}

function kbRootScore (dir) {
  let score = 0
  try {
    if (fs.existsSync(path.join(dir, 'kb.json'))) score += 4
    if (fs.existsSync(path.join(dir, 'domains')) && fs.statSync(path.join(dir, 'domains')).isDirectory()) score += 2
    if (fs.existsSync(path.join(dir, 'business')) && fs.statSync(path.join(dir, 'business')).isDirectory()) score += 2
    if (fs.existsSync(path.join(dir, 'overview.md'))) score += 1
  } catch (e) { /* 忽略 */ }
  return score
}

/**
 * 定位知识库根（KB root）
 * 默认优先命中新版 `.docs/llm-knowledge/kb.json`，否则降级按遗留 `meta.yaml` 打分择优。
 * 显式传入 markers 时严格按 markers 探测。
 *
 * @param {string} repoRoot
 * @param {string[]} [markers]
 * @returns {string|null}
 */
function resolveKbRoot (repoRoot, markers) {
  if (typeof repoRoot !== 'string' || !repoRoot) return null
  const kbBase = path.join(repoRoot, '.docs', 'llm-knowledge')

  const customMarkers = Array.isArray(markers) && markers.length > 0 ? markers : null
  if (!customMarkers && fs.existsSync(path.join(kbBase, 'kb.json'))) {
    return kbBase
  }

  const targetMarkers = customMarkers || ['meta.yaml']
  const allPresent = dir => targetMarkers.every(m => fs.existsSync(path.join(dir, m)))
  const candidates = []
  if (allPresent(kbBase)) candidates.push(kbBase)

  try {
    const subDirs = fs.readdirSync(kbBase, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort()
    for (const dir of subDirs) {
      const candidate = path.join(kbBase, dir)
      if (allPresent(candidate)) candidates.push(candidate)
    }
  } catch (e) { /* 未初始化 */ }

  if (candidates.length === 0) return null
  let best = null
  let bestScore = -1
  for (const dir of candidates) {
    const score = kbRootScore(dir)
    if (score > bestScore) {
      best = dir
      bestScore = score
    }
  }
  return best
}

function readTextSafe (filePath) {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8').trim() : null
  } catch (e) {
    return null
  }
}

const TABLE_ROW_RE = /^\|.+\|$/
const TABLE_SEP_RE = /^\|[-\s|:]+\|$/
const DEP_NOISE_ROW_RE = /^(?:\|\s*(?:生产依赖|开发依赖|可选依赖|兼容目标)\s*\||-\s*(?:生产依赖|开发依赖|可选依赖)\s*[:：])/
const ROLES_PRIORITY_RE = /^-\s*(?:必须|禁止)\s*[:：]/
const ROLES_PENDING_RE = /^-\s*待确认\s*[:：]/

function compactTableRow (row) {
  const cells = row.split(/(?<!\\)\|/).map(c => c.trim())
  const body = cells.slice(1, -1)
  if (body.length < 2 || !body[0]) return row
  const facts = body.length >= 3 ? body.slice(1, -1) : body.slice(1)
  return `- ${body[0]}: ${facts.join(' · ').replace(/\\\|/g, '|')}`
}

function compactLegacySummary (summary, dropDeps) {
  const lines = summary.split('\n').map(l => l.trim()).filter(Boolean)
  const sepIdx = lines.findIndex(l => TABLE_SEP_RE.test(l))
  const headerIdx = sepIdx > 0 && TABLE_ROW_RE.test(lines[sepIdx - 1]) ? sepIdx - 1 : -1
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (i === headerIdx || TABLE_SEP_RE.test(line)) continue
    if (dropDeps && DEP_NOISE_ROW_RE.test(line)) continue
    out.push(TABLE_ROW_RE.test(line) ? compactTableRow(line) : line)
  }
  return out.join('\n')
}

function compactLegacyRoles (roles) {
  const mustForbid = []
  const roleRows = []
  const other = []
  const pending = []
  const lines = roles.split('\n').map(l => l.trim()).filter(Boolean)
  const sepIdx = lines.findIndex(l => TABLE_SEP_RE.test(l))
  const headerIdx = sepIdx > 0 && TABLE_ROW_RE.test(lines[sepIdx - 1]) ? sepIdx - 1 : -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (i === headerIdx || TABLE_SEP_RE.test(line) || /^\|\s*角色\s*\|\s*选型/.test(line)) continue
    if (ROLES_PRIORITY_RE.test(line)) mustForbid.push(line)
    else if (ROLES_PENDING_RE.test(line)) pending.push(line)
    else if (TABLE_ROW_RE.test(line)) roleRows.push(compactTableRow(line))
    else other.push(line)
  }
  return [...mustForbid, ...roleRows, ...other, ...pending].join('\n')
}

/** 遗留布局降级摘要提取：压缩 Markdown 表格与依赖噪声，优先保 Must/Forbid + 角色表 + 规范 */
function buildLegacyBody (stackText, convText) {
  const summary = extractSummaryBlock(stackText)
  const roles = extractRolesBlock(stackText)
  const conv = extractSummaryBlock(convText)
  const hasEffectiveRoles = Boolean(
    roles && roles.split('\n').some(l => {
      const t = l.trim()
      return t && !TABLE_SEP_RE.test(t) && !/^\|\s*角色\s*\|\s*选型/.test(t) && !/[<[]TODO/.test(t)
    })
  )
  let stackBody = null
  if (summary && hasEffectiveRoles) {
    const rolesCompact = compactLegacyRoles(roles)
    const summaryCompact = compactLegacySummary(summary, true)
    // 优先把 Must/Forbid + 角色选型放前面，避免长命令/环境行把约束挤出 800 字符预算
    stackBody = summaryCompact ? `${rolesCompact}\n${summaryCompact}` : rolesCompact
  } else if (summary) {
    stackBody = compactLegacySummary(summary, false)
  } else if (hasEffectiveRoles) {
    stackBody = compactLegacyRoles(roles)
  }
  if (stackBody && conv) return `${stackBody}\n${CONVENTIONS_DIVIDER}\n${conv}`
  return stackBody || conv || null
}

function clearProfileCache () {
  profileCache.clear()
}

function loadStoryProfiles (storyId) {
  if (profileCache.has(storyId)) return profileCache.get(storyId)

  const profiles = []
  try {
    const repos = loadRepos(storyId)
    const names = Object.keys(repos.repos || {})
    const singleRepo = names.length === 1

    for (const name of names) {
      try {
        const root = repos.repos[name]
        if (!root || !fs.existsSync(root)) continue
        const kbRoot = resolveKbRoot(root)
        if (!kbRoot) continue

        // 1) 新版布局：优先直读 rules.md
        const rulesPath = path.join(kbRoot, 'rules.md')
        const kbJsonPath = path.join(kbRoot, 'kb.json')
        const glossaryPath = path.join(kbRoot, 'glossary.md')
        const rulesText = readTextSafe(rulesPath)
        if (rulesText !== null || fs.existsSync(kbJsonPath)) {
          profiles.push({
            name,
            singleRepo,
            mode: 'v2',
            body: rulesText || '',
            primaryPath: toPosix(rulesPath),
            indexPath: toPosix(kbJsonPath),
            glossaryPath: fs.existsSync(glossaryPath) ? toPosix(glossaryPath) : null
          })
          continue
        }

        // 2) 遗留布局降级：common/stack.md + common/conventions.md
        const stackPath = path.join(kbRoot, 'common', 'stack.md')
        const convPath = path.join(kbRoot, 'common', 'conventions.md')
        const body = buildLegacyBody(readTextSafe(stackPath), readTextSafe(convPath))
        if (body === null) continue
        profiles.push({
          name,
          singleRepo,
          mode: 'legacy',
          body,
          primaryPath: toPosix(stackPath),
          indexPath: toPosix(convPath)
        })
      } catch (e) { /* 单仓失败跳过 */ }
    }
  } catch (e) {
    return []
  }

  profileCache.set(storyId, profiles)
  return profiles
}

/**
 * 构造「项目技术栈与编码规范」注入行（按 Phase 分级）：
 *   - Phase 0 / 1: 路径提示行（不塞正文，分析/规划按需自查）
 *   - Phase 2 / 3: 注入 rules.md（或遗留摘要），所有仓合计硬截断 ≤ 800 字符
 *   - Phase 4+ / 无效值: 空数组
 *
 * @param {string} storyId
 * @param {number} phase
 * @returns {string[]}
 */
function buildProjectProfileSection (storyId, phase) {
  if (phase === null || phase === undefined || phase === '' || typeof phase === 'boolean') return []
  const ph = Number(phase)
  if (!Number.isInteger(ph) || ![0, 1, 2, 3].includes(ph)) return []

  const profiles = loadStoryProfiles(storyId)
  if (profiles.length === 0) return []

  if (ph === 0 || ph === 1) {
    return profiles.map(p => {
      const suffix = p.singleRepo ? '' : `（仓: ${p.name}）`
      if (p.mode === 'v2') {
        const glossaryHint = p.glossaryPath ? `，业务术语表见 ${p.glossaryPath}` : ''
        return `- 项目规则见 ${p.primaryPath}，知识库索引见 ${p.indexPath}${glossaryHint}${suffix}`
      }
      return `- 项目技术栈与规范见 ${p.primaryPath}${suffix}`
    })
  }

  const lines = []
  let used = 0
  let boundaryCut = false

  for (const p of profiles) {
    const suffix = p.singleRepo ? '' : `（仓: ${p.name}）`
    const body = p.body
    if (!body) {
      lines.push(`- 项目技术栈与规范见 ${p.primaryPath}${suffix}`)
      continue
    }

    const heading = `### 技术栈与编码规范摘要${suffix}`
    const hint = p.mode === 'v2'
      ? `完整规则见 ${p.primaryPath}，业务域索引见 ${p.indexPath}`
      : `完整说明见 ${p.primaryPath}，编码规范见 ${p.indexPath}`
    const remaining = PROFILE_BUDGET - used

    if (body.length <= remaining) {
      lines.push(heading, body, '', hint, '')
      used += body.length
    } else if (used === 0) {
      lines.push(heading, truncateWithinBudget(body, remaining, TRUNCATION_MARK), '', hint, '')
      used = PROFILE_BUDGET
    } else {
      lines.push(heading, `${p.name}: 摘要超出预算，见 ${p.primaryPath}`, '', hint, '')
      boundaryCut = true
    }
  }

  if (boundaryCut) lines.push(TRUNCATION_MARK)
  return lines
}

module.exports = {
  resolveKbRoot,
  extractSummaryBlock,
  extractRolesBlock,
  buildProjectProfileSection,
  clearProfileCache
}
