#!/usr/bin/env node
/**
 * kb-profile.js — 按端层分目录的知识库规则只读消费层
 *
 * 唯一规范布局（无旧版兼容）：
 *   .docs/llm-knowledge/<layer>/
 *     ├── kb.json        # 端层唯一索引（layer: frontend | backend | ...）
 *     ├── rules.md       # 端层全局工程规则（≤80 行，Phase 2/3 直读注入）
 *     └── glossary.md    # 端层业务术语与核心状态机（可选）
 *
 * 整段预算 PROFILE_BUDGET = 800 字符（所有仓与端层合计，截断标记计入）；未初始化仓静默跳过。
 * @module kb-profile
 */

const fs = require('fs')
const path = require('path')
const { loadRepos } = require('./repos')

const LAYER_PRIORITY = { frontend: 0, backend: 1 }
const PROFILE_BUDGET = 800
const TRUNCATION_MARK = '…（已截断）'

const profileCache = new Map()

function toPosix (p) {
  return String(p).replace(/\\/g, '/')
}

function readTextSafe (filePath) {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8').trim() : null
  } catch (e) {
    return null
  }
}

function compareLayer (a, b) {
  const pa = Object.prototype.hasOwnProperty.call(LAYER_PRIORITY, a) ? LAYER_PRIORITY[a] : 100
  const pb = Object.prototype.hasOwnProperty.call(LAYER_PRIORITY, b) ? LAYER_PRIORITY[b] : 100
  if (pa !== pb) return pa - pb
  return a.localeCompare(b)
}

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

function buildLayerEntry (kbRoot, layer) {
  const kbJsonPath = path.join(kbRoot, 'kb.json')
  const rulesPath = path.join(kbRoot, 'rules.md')
  const glossaryPath = path.join(kbRoot, 'glossary.md')
  return {
    layer,
    kbRoot,
    kbJsonPath,
    rulesPath,
    glossaryPath: fs.existsSync(glossaryPath) ? glossaryPath : null
  }
}

/**
 * 发现仓库下的全部端层知识库（`.docs/llm-knowledge/<layer>/kb.json`）。
 * 排序规则：frontend 优先、backend 其次、其余端层按字母序。
 *
 * @param {string} repoRoot
 * @param {{ layer?: string }} [opts]
 * @returns {Array<{ layer: string, kbRoot: string, kbJsonPath: string, rulesPath: string, glossaryPath: string|null }>}
 */
function resolveKbRoots (repoRoot, opts = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot) return []
  const kbBase = path.join(repoRoot, '.docs', 'llm-knowledge')
  if (!fs.existsSync(kbBase)) return []

  const filterLayer = typeof opts.layer === 'string' && opts.layer.trim() ? opts.layer.trim() : null
  if (filterLayer) {
    const candidate = path.join(kbBase, filterLayer)
    if (fs.existsSync(path.join(candidate, 'kb.json'))) {
      return [buildLayerEntry(candidate, filterLayer)]
    }
    return []
  }

  let subDirs = []
  try {
    subDirs = fs.readdirSync(kbBase, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
      .sort(compareLayer)
  } catch (e) {
    return []
  }

  const results = []
  for (const layer of subDirs) {
    const candidate = path.join(kbBase, layer)
    if (fs.existsSync(path.join(candidate, 'kb.json'))) {
      results.push(buildLayerEntry(candidate, layer))
    }
  }
  return results
}

/**
 * 返回仓库的首个端层知识库根路径（可按 layer 精确筛选），未初始化返回 null。
 *
 * @param {string} repoRoot
 * @param {string} [layer]
 * @returns {string|null}
 */
function resolveKbRoot (repoRoot, layer) {
  const entries = resolveKbRoots(repoRoot, layer ? { layer } : {})
  return entries.length > 0 ? entries[0].kbRoot : null
}

function clearProfileCache () {
  profileCache.clear()
}

function formatScopeLabel (repoName, layer, singleRepo, singleLayerInRepo) {
  if (singleRepo && singleLayerInRepo) return ''
  if (singleRepo) return layer
  if (singleLayerInRepo) return `仓: ${repoName}`
  return `仓: ${repoName} / ${layer}`
}

function loadStoryProfiles (storyId) {
  if (profileCache.has(storyId)) return profileCache.get(storyId)

  const profiles = []
  try {
    const repos = loadRepos(storyId)
    const names = Object.keys(repos.repos || {})
    const singleRepo = names.length === 1

    for (const repoName of names) {
      try {
        const root = repos.repos[repoName]
        if (!root || !fs.existsSync(root)) continue
        const entries = resolveKbRoots(root)
        const singleLayerInRepo = entries.length === 1

        for (const entry of entries) {
          const rulesText = readTextSafe(entry.rulesPath)
          profiles.push({
            repoName,
            layer: entry.layer,
            label: formatScopeLabel(repoName, entry.layer, singleRepo, singleLayerInRepo),
            body: rulesText || '',
            rulesPath: toPosix(entry.rulesPath),
            indexPath: toPosix(entry.kbJsonPath),
            glossaryPath: entry.glossaryPath ? toPosix(entry.glossaryPath) : null
          })
        }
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
 *   - Phase 2 / 3: 直注各端层 rules.md，所有仓与端层合计硬截断 ≤ 800 字符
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
      const suffix = p.label ? `（${p.label}）` : ''
      const glossaryHint = p.glossaryPath ? `，业务术语表见 ${p.glossaryPath}` : ''
      return `- 项目规则见 ${p.rulesPath}，知识库索引见 ${p.indexPath}${glossaryHint}${suffix}`
    })
  }

  const lines = []
  let used = 0
  let boundaryCut = false

  for (const p of profiles) {
    const suffix = p.label ? `（${p.label}）` : ''
    const hint = `完整规则见 ${p.rulesPath}，业务域索引见 ${p.indexPath}`
    if (!p.body) {
      lines.push(`- 项目规则见 ${p.rulesPath}，业务域索引见 ${p.indexPath}${suffix}`)
      continue
    }

    const heading = `### 技术栈与编码规范摘要${suffix}`
    const remaining = PROFILE_BUDGET - used

    if (p.body.length <= remaining) {
      lines.push(heading, p.body, '', hint, '')
      used += p.body.length
    } else if (used === 0) {
      lines.push(heading, truncateWithinBudget(p.body, remaining, TRUNCATION_MARK), '', hint, '')
      used = PROFILE_BUDGET
    } else {
      const scopeName = p.label || p.layer
      lines.push(heading, `${scopeName}: 摘要超出预算，见 ${p.rulesPath}`, '', hint, '')
      boundaryCut = true
    }
  }

  if (boundaryCut) lines.push(TRUNCATION_MARK)
  return lines
}

module.exports = {
  resolveKbRoots,
  resolveKbRoot,
  buildProjectProfileSection,
  clearProfileCache,
  truncateWithinBudget
}
