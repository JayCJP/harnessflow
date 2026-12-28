/**
 * paths.js — 项目路径解析与 Story 目录（零依赖底座）
 *
 * 约束:
 *   - 只依赖 node 内建 fs / path，不得 require 本仓库其他模块（避免与 story-state / debug-log 循环依赖）
 *   - PROJECT_ROOT / PLANS_DIR 在模块加载期求值（优先 CODEBUDDY_PROJECT_DIR → CLAUDE_PROJECT_DIR → cwd）
 *
 * @module paths
 */

const fs = require('fs')
const path = require('path')

/**
 * 归一化项目根路径，兼容 Windows Git Bash / MSYS 风格路径（如 "/d/workfile/xxx" → "d:/workfile/xxx"）
 * @param {string} p
 * @returns {string}
 */
function normalizeProjectRoot (p) {
  if (!p) return p
  if (process.platform === 'win32') {
    const m = /^\/([a-zA-Z])\/(.*)$/.exec(p)
    if (m) return `${m[1]}:/${m[2]}`
  }
  return p
}

const PROJECT_ROOT = normalizeProjectRoot(
  process.env.CODEBUDDY_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
)

const PLANS_DIR = path.join(PROJECT_ROOT, '.codebuddy', 'plans')

function getStoryDir (storyId) {
  return path.join(PLANS_DIR, storyId)
}

function ensureStoryDir (storyId) {
  const dir = getStoryDir(storyId)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
}

function listStoryDirs () {
  if (!fs.existsSync(PLANS_DIR)) return []
  return fs.readdirSync(PLANS_DIR).filter(d => {
    try {
      return fs.statSync(path.join(PLANS_DIR, d)).isDirectory()
    } catch (_) {
      return false
    }
  })
}

function toPosix (p) {
  return String(p || '').replace(/\\/g, '/')
}

/**
 * 生成插件内命令脚本的绝对调用形式（正斜杠，兼容所有 shell 与 markdown 渲染）
 * @param {string} scriptName - scripts/commands/ 下的脚本文件名
 * @returns {string}
 */
function commandPath (scriptName) {
  return `node "${toPosix(path.resolve(__dirname, '..', 'commands', scriptName))}"`
}

const HARNESS_CMD = commandPath('harness.js')
const ADVANCE_CMD = `${HARNESS_CMD} advance`

module.exports = {
  normalizeProjectRoot,
  PROJECT_ROOT,
  PLANS_DIR,
  getStoryDir,
  ensureStoryDir,
  listStoryDirs,
  toPosix,
  commandPath,
  HARNESS_CMD,
  ADVANCE_CMD
}
