/**
 * artifacts.js — Story 目录下产出物文件名与归档路径唯一信源
 *
 * 只依赖 ./paths 与 node 内建，保持在循环依赖之外。
 *
 * @module artifacts
 */

const path = require('path')
const { PLANS_DIR, getStoryDir } = require('./paths')

const ARTIFACT = {
  // ── 契约 JSON ──
  STORY_INPUT: 'story-input.json',
  ACCEPTANCE_CRITERIA: 'acceptance-criteria.json',
  OPEN_QUESTIONS: 'open-questions.json',
  TASK_DAG_JSON: 'task-dag.json',
  FIGMA_FRAME_INVENTORY: 'figma-frame-inventory.json',
  CODE_REVIEW: 'code-review.json',
  GIT_SUBMIT: 'git-submit.json',
  FIX_REQUEST: 'fix-request.json',
  FIX_VERIFICATION: 'fix-verification.json',
  BUG_LIST: 'bug-list.json',

  // ── 文档（md）──
  REQUIREMENT_ANALYSIS: 'requirement-analysis.md',
  PROTOTYPE_ANALYSIS: 'prototype-analysis.md',
  TASK_DAG_DOC: 'task-dag.md',

  // ── 状态与元数据（仅授权脚本可写）──
  E2E_STATE: 'e2e-state.json',
  REPOS: 'repos.json',
  STORY_INFO: 'story-info.json',
  SCOPE_AMENDMENTS: 'scope-amendments.json',

  // ── 调试日志（载荷层，保留）──
  DEBUG: 'debug.jsonl'
}

/** 极简全局激活指针，只存 { storyId, activatedAt }，位于 PLANS_DIR 根 */
const ACTIVE_STORY_FILE = path.join(PLANS_DIR, '.active-story')

/** 归档子目录名 */
const ARCHIVE_DIR = 'archive'

function archiveRoundDir (storyId, round) {
  return path.join(getStoryDir(storyId), ARCHIVE_DIR, `round-${round}`)
}

function artifactPath (storyId, fileName, round) {
  if (round != null) return path.join(archiveRoundDir(storyId, round), fileName)
  return path.join(getStoryDir(storyId), fileName)
}

module.exports = {
  ARTIFACT,
  ACTIVE_STORY_FILE,
  ARCHIVE_DIR,
  archiveRoundDir,
  artifactPath
}
