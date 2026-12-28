/**
 * repos.js — 仓库注册表（repos.json，Story 级独立）
 *
 * @module repos
 */

const fs = require('fs')
const path = require('path')
const { PROJECT_ROOT, PLANS_DIR, getStoryDir } = require('./paths')
const { ARTIFACT } = require('./artifacts')

function getReposFilePath (storyId) {
  return path.join(PLANS_DIR, storyId, ARTIFACT.REPOS)
}

function getDefaultRepoName () {
  return path.basename(PROJECT_ROOT)
}

function normalizeRepos (data, source) {
  const where = source ? `[repos] (${source}) ` : '[repos] '
  if (!data || typeof data !== 'object') return null
  const repos = data.repos
  if (!repos || typeof repos !== 'object' || Object.keys(repos).length === 0) return null

  const names = Object.keys(repos)
  if (typeof data.primary === 'string' && Object.prototype.hasOwnProperty.call(repos, data.primary)) {
    return data
  }

  if (typeof data.primary === 'string') {
    const hit = names.find(n => path.resolve(repos[n]) === path.resolve(data.primary))
    if (hit) {
      console.warn(`${where}primary 写成了仓库路径而非仓库名，已自动纠正: "${data.primary}" → "${hit}"`)
      return { ...data, primary: hit }
    }
  }

  console.warn(`${where}primary "${data.primary}" 不是 repos 的键（现有: ${names.join(', ')}），已回退单仓默认`)
  return null
}

function loadRepos (storyId) {
  if (storyId) {
    const storyReposFile = getReposFilePath(storyId)
    if (fs.existsSync(storyReposFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(storyReposFile, 'utf-8'))
        const normalized = normalizeRepos(data, storyId)
        if (normalized) return normalized
      } catch (e) {
        console.warn(`[repos] (${storyId}) repos.json 解析失败，已回退单仓默认: ${e.message}`)
      }
    }
  }
  const name = getDefaultRepoName()
  return { primary: name, repos: { [name]: PROJECT_ROOT } }
}

function ensureReposJson (storyId, overrideConfig) {
  if (!storyId) throw new Error('ensureReposJson: storyId is required')
  const storyDir = getStoryDir(storyId)
  if (!fs.existsSync(storyDir)) {
    fs.mkdirSync(storyDir, { recursive: true })
  }
  const reposFile = getReposFilePath(storyId)
  if (overrideConfig && overrideConfig.primary && overrideConfig.repos) {
    const normalized = normalizeRepos(overrideConfig, storyId)
    if (!normalized) {
      throw new Error(
        `ensureReposJson: primary "${overrideConfig.primary}" 必须是 repos 的键之一` +
        `（现有: ${Object.keys(overrideConfig.repos).join(', ')}）`
      )
    }
    const config = { ...normalized, updatedAt: new Date().toISOString() }
    fs.writeFileSync(reposFile, JSON.stringify(config, null, 2), 'utf-8')
    return config
  }
  if (!fs.existsSync(reposFile)) {
    const name = getDefaultRepoName()
    const config = {
      primary: name,
      repos: { [name]: PROJECT_ROOT },
      updatedAt: new Date().toISOString()
    }
    fs.writeFileSync(reposFile, JSON.stringify(config, null, 2), 'utf-8')
    return config
  }
  return loadRepos(storyId)
}

function getRepoRoot (repoName, repos) {
  const r = repos || loadRepos()
  const name = repoName || r.primary
  return r.repos[name] || r.repos[r.primary] || PROJECT_ROOT
}

function getRepoForFile (absPath, reposOrStoryId) {
  let r
  if (typeof reposOrStoryId === 'string') {
    r = loadRepos(reposOrStoryId)
  } else if (reposOrStoryId && typeof reposOrStoryId === 'object') {
    r = reposOrStoryId
  } else {
    r = loadRepos()
  }
  if (!absPath) return null
  const norm = path.resolve(absPath).replace(/\\/g, '/')
  let bestMatch = null
  let bestLen = 0
  for (const [name, root] of Object.entries(r.repos)) {
    const rootNorm = path.resolve(root).replace(/\\/g, '/') + '/'
    if (norm.startsWith(rootNorm) && rootNorm.length > bestLen) {
      bestMatch = { name, root, relPath: norm.slice(rootNorm.length) }
      bestLen = rootNorm.length
    }
  }
  return bestMatch
}

/**
 * 检查文件路径是否落在受保护的 src/ 目录下
 *
 * @param {string} filePath - 文件路径（相对或绝对）
 * @param {string|Object} [reposOrStoryId] - storyId 或已加载的 repos（传入时准确识别多仓 src/）
 * @param {{ conservative?: boolean }} [opts] - conservative=true 时，即使路径不在已注册仓内（如多仓尚未建 repos.json），
 *   只要位于非 .codebuddy/ 下的 src/ 目录仍判定为 true（供 guard.js 保守拦截使用）
 * @returns {boolean}
 */
function isSrcFile (filePath, reposOrStoryId, opts = {}) {
  if (!filePath) return false
  const normalized = path.normalize(filePath).replace(/\\/g, '/')
  if (normalized.includes('/.codebuddy/') || normalized.startsWith('.codebuddy/')) return false
  if (!normalized.includes('/src/') && !normalized.startsWith('src/')) return false
  const repoInfo = getRepoForFile(filePath, reposOrStoryId)
  if (repoInfo !== null) return true
  return Boolean(opts && opts.conservative)
}

module.exports = {
  getReposFilePath,
  getDefaultRepoName,
  loadRepos,
  ensureReposJson,
  getRepoRoot,
  getRepoForFile,
  isSrcFile
}
