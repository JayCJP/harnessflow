/**
 * contracts.js — 产出物存在性 + 原生 JS 底线契约校验
 *
 * 原则:
 *   - 全面允许额外字段（不设 additionalProperties: false），减少对 AI 的无谓返工
 *   - 严格校验下游脚本与工作流强依赖的必填字段、数组类型与交叉引用
 *   - 直接返回人类可读的中文错误信息与修复指引
 *
 * @module contracts
 */

const fs = require('fs')
const path = require('path')
const { getStoryDir } = require('./paths')
const { ARTIFACT } = require('./artifacts')
const { PHASE_ARTIFACTS } = require('./phases')
const { loadRepos } = require('./repos')
const { readStateFile, readStoryInfo } = require('./story-state')

const ACCEPTANCE_CRITERIA_FILE = ARTIFACT.ACCEPTANCE_CRITERIA
const OPEN_QUESTIONS_FILE = ARTIFACT.OPEN_QUESTIONS
const TASK_DAG_JSON_FILE = ARTIFACT.TASK_DAG_JSON
const FIGMA_FRAME_INVENTORY_FILE = ARTIFACT.FIGMA_FRAME_INVENTORY
const STORY_INFO_FILE = ARTIFACT.STORY_INFO

const VALID_BUG_CATEGORIES = ['frontend', 'backend', 'collab']
const VALID_WRITEBACK_KINDS = ['fixed', 'to_backend', 'to_collab', 'manual']
const VALID_REVIEW_SEVERITIES = ['BLOCKER', 'WARNING', 'SUGGESTION']
const VALID_REVIEW_STATUSES = ['open', 'fixed', 'skipped']
const VALID_FIX_STATUSES = ['fixed', 'partially', 'skipped']
const VALID_CONFIRM_VIA = ['verbatim', 'accept']

function isNonEmptyString (v) {
  return typeof v === 'string' && v.trim().length > 0
}

function readJsonArtifact (storyId, fileName) {
  const filePath = path.join(getStoryDir(storyId), fileName)
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (e) {
    return { _parseError: e.message }
  }
}

function pushIssue (result, type, message, resolution = '') {
  result.issues.push({ type, message, resolution })
  result.errors.push(message)
}

// ─── 1. Story 信息卡（输入源契约）校验与模式/来源推导 ──────────

/**
 * 校验 story-info.json（或 --input 文件）数据结构（下游强依赖数组类型，防静默关闭 Figma/原型门控）
 * @param {Object} data - 解析后的 JSON 对象
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateStoryInfoData (data) {
  const errors = []
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, errors: ['story-info.json 顶层必须是 JSON 对象'] }
  }

  if (data.mode !== 'run' && data.mode !== 'fixbugs') {
    errors.push(`mode 必须为 "run" 或 "fixbugs"（当前: ${JSON.stringify(data.mode)}）`)
  }

  if (!data.sources || typeof data.sources !== 'object' || Array.isArray(data.sources)) {
    errors.push('缺少 sources 对象')
    return { valid: false, errors }
  }

  const s = data.sources
  // 常见拼写错键显式提示（单复数拼错会导致门控静默关闭）
  const typoMap = {
    figmaUrl: 'figmaUrls（数组）',
    prototypeUrl: 'prototypeUrls（数组）',
    doc: 'docs（数组）'
  }
  for (const [bad, good] of Object.entries(typoMap)) {
    if (s[bad] !== undefined) {
      errors.push(`sources.${bad} 字段名有误，应使用 sources.${good}`)
    }
  }

  for (const arrKey of ['prototypeUrls', 'figmaUrls', 'docs']) {
    if (s[arrKey] !== undefined) {
      if (!Array.isArray(s[arrKey]) || s[arrKey].some(v => typeof v !== 'string')) {
        errors.push(`sources.${arrKey} 必须是字符串数组（string[]），否则原型/Figma 门控将失效`)
      }
    }
  }

  for (const strKey of ['tapdUrl', 'workspaceId', 'storyIdInTapd', 'owner', 'statusFilter', 'terminal', 'text']) {
    if (s[strKey] !== undefined && s[strKey] !== null && typeof s[strKey] !== 'string') {
      errors.push(`sources.${strKey} 必须是字符串`)
    }
  }

  return { valid: errors.length === 0, errors }
}

/**
 * 从任意路径读取并校验 story-info / --input JSON 文件（文件不存在即失败，供 start 使用）
 */
function validateStoryInfoFile (filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, errors: [`输入文件不存在: ${filePath}`], data: null }
  }
  let data
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch (e) {
    return { valid: false, errors: [`JSON 解析失败: ${e.message}`], data: null }
  }
  const check = validateStoryInfoData(data)
  return { valid: check.valid, errors: check.errors, data }
}

function getStoryMode (storyId) {
  const state = readStateFile(storyId)
  if (state && !state._parseError && (state.mode === 'run' || state.mode === 'fixbugs')) {
    return state.mode
  }
  const info = readStoryInfo(storyId)
  if (info && !info._parseError && (info.mode === 'run' || info.mode === 'fixbugs')) {
    return info.mode
  }
  return 'run'
}

function detectFigmaSource (storyId) {
  const info = readStoryInfo(storyId)
  if (!info || info._parseError) {
    return { hasFigma: false, urls: [], reason: `${STORY_INFO_FILE} 不存在或解析失败` }
  }
  const urls = Array.isArray(info.sources?.figmaUrls)
    ? info.sources.figmaUrls.filter(isNonEmptyString)
    : []
  return {
    hasFigma: urls.length > 0,
    urls,
    reason: urls.length > 0
      ? `${STORY_INFO_FILE} 提供了 ${urls.length} 个 Figma 链接`
      : `${STORY_INFO_FILE} 未提供 Figma 链接`
  }
}

function isPrototypeRequired (storyId) {
  const info = readStoryInfo(storyId)
  if (!info || info._parseError) {
    return { required: false, reason: `${STORY_INFO_FILE} 不存在或解析失败，未检测到原型链接` }
  }
  if (info.mode === 'fixbugs') {
    return { required: false, reason: 'fixbugs 模式，Bug 修复无原型依赖' }
  }
  const sources = info.sources || {}
  const protoCount = Array.isArray(sources.prototypeUrls) ? sources.prototypeUrls.filter(isNonEmptyString).length : 0
  const figmaCount = Array.isArray(sources.figmaUrls) ? sources.figmaUrls.filter(isNonEmptyString).length : 0
  if (protoCount > 0) {
    return { required: true, reason: `提供了 ${protoCount} 个原型链接` }
  }
  if (figmaCount > 0) {
    return { required: false, reason: `仅提供了 ${figmaCount} 个 Figma 链接（由 Phase 1 处理），未提供原型链接` }
  }
  return { required: false, reason: '未提供原型链接' }
}

function isPrototypeGateRequired (state) {
  return state?.gateChecks?.prototypeRequired === true
}

function findBugAnalysisReports (storyId) {
  const dir = getStoryDir(storyId)
  if (!fs.existsSync(dir)) return { exists: false, files: [], paths: [] }
  let names
  try { names = fs.readdirSync(dir) } catch (e) { return { exists: false, files: [], paths: [] } }
  const files = names.filter(n => /bug分析报告\.md$/.test(n)).sort()
  return { exists: files.length > 0, files, paths: files.map(f => path.join(dir, f)) }
}

function hasFigmaDesign (state) {
  return state?.hasFigmaDesign === true
}

// ─── 2. 产出物存在性检查 ────────────────────────────────────────

function checkPhaseArtifact (storyId, phaseNum, state) {
  const phaseDef = PHASE_ARTIFACTS[phaseNum]
  if (!phaseDef || !phaseDef.artifacts) {
    return { exists: true, missing: [], description: '无' }
  }
  const required = phaseDef.artifacts.filter(a => {
    if (!a.fileName) return false
    if (!a.optional) return true
    if (!state) return false
    if (a.requiredWhen === 'hasFigmaDesign') return hasFigmaDesign(state)
    if (a.requiredWhen === 'prototypeRequired') return isPrototypeGateRequired(state)
    return false
  })
  const missing = []
  for (const artifact of required) {
    const filePath = path.join(getStoryDir(storyId), artifact.fileName)
    if (!fs.existsSync(filePath)) {
      missing.push({ path: filePath, description: artifact.description, fileName: artifact.fileName })
    }
  }
  return {
    exists: missing.length === 0,
    missing,
    description: required.map(a => a.description).join(', ')
  }
}

// ─── 3. Phase 0 契约校验（AC / open-questions / bug-list） ──────

function checkAcceptanceCriteria (storyId) {
  const result = { exists: false, valid: false, count: 0, issues: [], errors: [] }
  const data = readJsonArtifact(storyId, ACCEPTANCE_CRITERIA_FILE)
  if (!data) {
    pushIssue(result, 'artifact_missing', `${ACCEPTANCE_CRITERIA_FILE} 不存在`, '请先产出 acceptance-criteria.json')
    return result
  }
  if (data._parseError) {
    pushIssue(result, 'json_parse_error', `acceptance-criteria.json JSON 解析失败: ${data._parseError}`, '请修正 JSON 语法')
    return result
  }
  result.exists = true

  if (!Array.isArray(data.criteria) || data.criteria.length === 0) {
    pushIssue(result, 'ac_empty_criteria', 'acceptance-criteria.json 的 criteria 必须是非空数组', '至少提供 1 条含 id 与 description 的验收标准')
    return result
  }

  result.count = data.criteria.length
  const seen = new Set()
  for (let i = 0; i < data.criteria.length; i++) {
    const ac = data.criteria[i]
    if (!ac || typeof ac !== 'object') {
      pushIssue(result, 'ac_format_error', `AC[${i}] 必须是对象`, '修正 criteria 元素结构')
      continue
    }
    if (!isNonEmptyString(ac.id)) {
      pushIssue(result, 'ac_missing_id', `AC[${i}] 缺少非空 id`, '为每条 AC 添加唯一 id（如 "AC-1"）')
    } else if (seen.has(ac.id)) {
      pushIssue(result, 'ac_duplicate_id', `重复的 AC ID: ${ac.id}`, '保证每条 AC 的 id 唯一')
    } else {
      seen.add(ac.id)
    }
    if (!isNonEmptyString(ac.description)) {
      pushIssue(result, 'ac_missing_description', `AC[${ac.id || i}] 缺少非空 description`, '为每条 AC 添加清晰的验收描述')
    }
  }

  result.valid = result.errors.length === 0
  return result
}

function evaluateOpenQuestion (q) {
  if (!q || typeof q !== 'object') {
    return { state: 'no_proposal', reason: '条目为空或非法' }
  }
  const c = q.confirmation
  const hasAnswer = !!(c && isNonEmptyString(c.answer))
  if (hasAnswer) {
    const informal = !c.confirmedVia || !c.confirmedAt || !VALID_CONFIRM_VIA.includes(c.confirmedVia)
    return informal
      ? { state: 'confirmed_informal', reason: 'confirmation 缺 confirmedVia/confirmedAt，疑似未经 harness.js confirm 写入' }
      : { state: 'confirmed', reason: '用户已确认' }
  }
  const hasProposal = isNonEmptyString(q.resolution)
  if (q.blocking === false && hasProposal) {
    return { state: 'assumed_proposal', reason: '非阻塞问题（blocking=false），默认按 resolution 建议稿推进，不阻塞门控' }
  }
  return hasProposal
    ? { state: 'pending_confirmation', reason: '建议稿已就位，待用户确认' }
    : { state: 'no_proposal', reason: '缺少建议稿（resolution 为空）' }
}

function checkOpenQuestions (storyId) {
  const result = {
    exists: false,
    allResolved: false,
    unresolved: [],
    confirmed: [],
    confirmedInformal: [],
    assumedProposal: [],
    pendingConfirmation: [],
    noProposal: [],
    errors: []
  }
  const data = readJsonArtifact(storyId, OPEN_QUESTIONS_FILE)
  if (!data) {
    result.errors.push(`${OPEN_QUESTIONS_FILE} 不存在`)
    return result
  }
  if (data._parseError) {
    result.errors.push(`open-questions.json JSON 解析失败: ${data._parseError}`)
    return result
  }
  result.exists = true

  if (!Array.isArray(data.questions)) {
    result.errors.push('open-questions.json 缺少 questions 数组')
    return result
  }

  for (let i = 0; i < data.questions.length; i++) {
    const q = data.questions[i]
    if (!q || typeof q !== 'object' || !isNonEmptyString(q.id) || !isNonEmptyString(q.question)) {
      result.errors.push(`open-questions.json 第 ${i + 1} 项缺少非空 id 或 question`)
    }
    const { state } = evaluateOpenQuestion(q)
    if (state === 'confirmed') result.confirmed.push(q)
    else if (state === 'confirmed_informal') result.confirmedInformal.push(q)
    else if (state === 'assumed_proposal') result.assumedProposal.push(q)
    else if (state === 'pending_confirmation') result.pendingConfirmation.push(q)
    else result.noProposal.push(q)
  }

  result.unresolved = [...result.pendingConfirmation, ...result.noProposal]
  result.allResolved = result.unresolved.length === 0 && result.errors.length === 0
  if (result.unresolved.length > 0) {
    result.errors.push(`${result.unresolved.length} 项待确认问题未完成用户确认`)
  }
  return result
}

function validateBugWriteback (wb, label = 'writeback') {
  const errors = []
  if (!wb || typeof wb !== 'object' || Array.isArray(wb)) {
    return [`${label} 必须是对象`]
  }
  if (!isNonEmptyString(wb.commentedAt)) errors.push(`${label} 缺少非空 commentedAt`)
  if (!VALID_WRITEBACK_KINDS.includes(wb.commentKind)) {
    errors.push(`${label}.commentKind 非法（允许: ${VALID_WRITEBACK_KINDS.join('/')}）`)
  }
  return errors
}

function checkBugListData (data) {
  const result = { valid: false, empty: false, bugs: [], issues: [], errors: [], warnings: [] }
  if (!data || typeof data !== 'object' || !Array.isArray(data.bugs)) {
    pushIssue(result, 'bug_list_format_error', 'bug-list.json 缺少 bugs 数组', '请按 { "bugs": [...] } 格式输出')
    return result
  }
  result.bugs = data.bugs
  if (data.bugs.length === 0) {
    result.empty = true
    pushIssue(result, 'bug_list_empty', 'bug-list.json 的 bugs 数组为空', '若 TAPD 确实 0 条命中，next 会自动结束流程')
    return result
  }
  for (let i = 0; i < data.bugs.length; i++) {
    const b = data.bugs[i]
    const tag = `Bug[${b?.bugId || i}]`
    if (!b || typeof b !== 'object') {
      pushIssue(result, 'bug_list_format_error', `${tag} 必须是对象`, '修正 bugs 数组元素')
      continue
    }
    if (!isNonEmptyString(String(b.bugId || ''))) {
      pushIssue(result, 'bug_list_format_error', `${tag} 缺少 bugId`, '补充 TAPD 缺陷 ID')
    }
    if (!isNonEmptyString(b.title)) {
      pushIssue(result, 'bug_list_format_error', `${tag} 缺少 title`, '照抄缺陷标题')
    }
    if (typeof b.status !== 'string') {
      pushIssue(result, 'bug_list_format_error', `${tag} 缺少 status（TAPD 原始状态 key）`, '补充 TAPD 状态字符串')
    }
    if (!VALID_BUG_CATEGORIES.includes(b.category)) {
      pushIssue(
        result,
        'bug_list_missing_category',
        `${tag} 分诊 category 非法或缺失（允许: ${VALID_BUG_CATEGORIES.join('/')}）`,
        '为每个缺陷补充合法 category'
      )
    }
    if (b.writeback !== undefined) {
      for (const e of validateBugWriteback(b.writeback, `${tag}.writeback`)) {
        pushIssue(result, 'bug_list_format_error', e, '回写凭证应由 tapd-writeback.js --record 写入')
      }
    }
    if (!(b.commentCount > 0) && !isNonEmptyString(b.commentDigest)) {
      result.warnings.push(`${tag} 无评论条数及评论摘要（如确无评论可忽略，否则请确认已读 get_comments）`)
    }
  }
  result.valid = result.errors.length === 0
  return result
}

// ─── 4. Phase 1 契约校验（task-dag / AC交叉引用 / Figma） ────────

function checkTaskDagJson (storyId) {
  const result = { exists: false, valid: false, tasks: [], issues: [], errors: [], warnings: [] }
  const data = readJsonArtifact(storyId, TASK_DAG_JSON_FILE)
  const repos = loadRepos(storyId)

  if (!data) {
    pushIssue(result, 'artifact_missing', `${TASK_DAG_JSON_FILE} 不存在`, '请先产出 task-dag.json')
    return result
  }
  if (data._parseError) {
    pushIssue(result, 'json_parse_error', `task-dag.json JSON 解析失败: ${data._parseError}`, '请修正 JSON 语法')
    return result
  }
  result.exists = true

  if (!Array.isArray(data.tasks) || data.tasks.length === 0) {
    pushIssue(result, 'task_empty', 'task-dag.json 的 tasks 必须是非空数组', '至少拆解 1 个开发任务')
    return result
  }
  result.tasks = data.tasks

  const taskIds = new Set()
  for (let i = 0; i < data.tasks.length; i++) {
    const t = data.tasks[i]
    const prefix = `Task[${t?.id || i}]`
    if (!t || typeof t !== 'object') {
      pushIssue(result, 'task_format_error', `${prefix} 必须是对象`, '修正 tasks 元素结构')
      continue
    }
    if (!isNonEmptyString(t.id)) {
      pushIssue(result, 'task_missing_id', `${prefix} 缺少非空 id`, '为每个 task 添加唯一 id（如 "task-01"）')
    } else if (taskIds.has(t.id)) {
      pushIssue(result, 'task_duplicate_id', `重复的 Task ID: ${t.id}`, '保证 Task ID 唯一')
    } else {
      taskIds.add(t.id)
    }

    if (!isNonEmptyString(t.title)) {
      pushIssue(result, 'task_missing_title', `${prefix} 缺少非空 title`, '为每个 task 添加 title 字段（勿用 name）')
    }
    if (!Array.isArray(t.files) || t.files.length === 0 || t.files.some(f => !isNonEmptyString(f))) {
      pushIssue(result, 'task_missing_files', `${prefix} 缺少非空字符串数组 files[]`, '在 files[] 列出该任务涉及的文件或目录路径')
    }
    if (!Array.isArray(t.acceptanceCriteria) || t.acceptanceCriteria.length === 0 || t.acceptanceCriteria.some(a => !isNonEmptyString(a))) {
      pushIssue(result, 'empty_ac_ref', `${prefix} 缺少非空字符串数组 acceptanceCriteria[]`, '每个 task 至少引用 1 条 AC ID')
    }

    if (t.project && t.project !== repos.primary && !isNonEmptyString(t.repoPath)) {
      pushIssue(result, 'task_missing_repo_path', `${prefix} 跨项目 task (project=${t.project}) 必须指定 repoPath`, '补充跨仓绝对路径 repoPath')
    }

    if (t.figmaRefs !== undefined) {
      if (!Array.isArray(t.figmaRefs)) {
        pushIssue(result, 'invalid_figma_ref', `${prefix}.figmaRefs 必须是数组`, '按 [{ nodeId, name, link }] 格式填写')
      } else {
        for (let j = 0; j < t.figmaRefs.length; j++) {
          const ref = t.figmaRefs[j]
          if (!ref || !isNonEmptyString(ref.nodeId) || !isNonEmptyString(ref.link)) {
            pushIssue(result, 'invalid_figma_ref', `${prefix}.figmaRefs[${j}] 必须含非空 nodeId 与 link`, '补全 Figma 节点 nodeId 与完整链接')
          }
        }
      }
    }
  }

  // batches 校验（存在时确保下游多批并发不崩溃）
  if (data.batches !== undefined) {
    if (!Array.isArray(data.batches)) {
      pushIssue(result, 'task_batch_error', 'task-dag.json 的 batches 必须是数组', '按 [{ batchId, taskIds }] 格式填写')
    } else {
      for (let i = 0; i < data.batches.length; i++) {
        const b = data.batches[i]
        if (!b || b.batchId == null || !Array.isArray(b.taskIds) || b.taskIds.length === 0) {
          pushIssue(result, 'task_batch_error', `batches[${i}] 必须含 batchId 和非空 taskIds 数组`, '修正批次配置')
          continue
        }
        const unknown = b.taskIds.filter(id => !taskIds.has(id))
        if (unknown.length > 0) {
          pushIssue(result, 'task_batch_error', `batches[${i}] 引用了不存在的 taskId: ${unknown.join(', ')}`, '确保 taskIds 均在 tasks[] 中定义')
        }
      }
    }
  }

  result.valid = result.errors.length === 0
  return result
}

function validateContractReferences (storyId) {
  const result = { valid: false, orphanACs: [], invalidRefs: [], issues: [], errors: [], warnings: [] }
  const acData = readJsonArtifact(storyId, ACCEPTANCE_CRITERIA_FILE)
  const taskData = readJsonArtifact(storyId, TASK_DAG_JSON_FILE)

  if (!acData || acData._parseError || !Array.isArray(acData.criteria)) {
    pushIssue(result, 'invalid_ac_ref', 'acceptance-criteria.json 缺失或不可读，无法校验 AC↔Task 交叉引用', '请先修复 acceptance-criteria.json')
    return result
  }

  const allACIds = acData.criteria.map(c => c.id).filter(Boolean)
  const referenced = new Set()
  const formatDrifts = []

  if (taskData && !taskData._parseError && Array.isArray(taskData.tasks)) {
    for (const task of taskData.tasks) {
      if (!Array.isArray(task.acceptanceCriteria)) continue
      for (const rawId of task.acceptanceCriteria) {
        const norm = typeof rawId === 'string' ? rawId.split(':')[0].trim() : String(rawId)
        if (norm !== rawId) formatDrifts.push({ taskId: task.id, rawValue: rawId, normalizedId: norm })
        referenced.add(norm)
        if (!allACIds.includes(norm)) {
          result.invalidRefs.push({ taskId: task.id, referencedAC: rawId })
        }
      }
    }
  }

  if (formatDrifts.length > 0) {
    pushIssue(
      result,
      'ac_ref_format_drift',
      `检测到 ${formatDrifts.length} 处 AC 引用格式漂移（示例: "${formatDrifts[0].rawValue}" → 应为 "${formatDrifts[0].normalizedId}"）`,
      'acceptanceCriteria 必须写纯 AC ID（如 "AC-1"）'
    )
  }

  result.orphanACs = allACIds.filter(id => !referenced.has(id))
  if (result.orphanACs.length > 0) {
    pushIssue(result, 'orphan_ac', `${result.orphanACs.length} 条验收标准未被任何 Task 引用: ${result.orphanACs.join(', ')}`, '确保每条 AC 至少被 1 个 Task 引用')
  }
  for (const r of result.invalidRefs) {
    pushIssue(result, 'invalid_ac_ref', `Task ${r.taskId} 引用了不存在的 AC: ${r.referencedAC}`, '检查 task-dag.json 的 acceptanceCriteria')
  }

  result.valid = result.errors.length === 0
  return result
}

function checkFigmaFrameInventory (storyId) {
  const result = { exists: false, valid: false, frames: [], errors: [] }
  const data = readJsonArtifact(storyId, FIGMA_FRAME_INVENTORY_FILE)
  if (!data) {
    result.errors.push(`${FIGMA_FRAME_INVENTORY_FILE} 不存在`)
    return result
  }
  if (data._parseError) {
    result.errors.push(`figma-frame-inventory.json JSON 解析失败: ${data._parseError}`)
    return result
  }
  result.exists = true
  if (!Array.isArray(data.frames) || data.frames.length === 0) {
    result.errors.push('figma-frame-inventory.json 的 frames 必须是非空数组')
    return result
  }
  result.frames = data.frames
  for (let i = 0; i < data.frames.length; i++) {
    const f = data.frames[i]
    if (!f || !isNonEmptyString(f.id)) result.errors.push(`Frame[${i}] 缺少 id`)
    if (!f || !isNonEmptyString(f.name)) result.errors.push(`Frame[${i}] 缺少 name`)
    if (!f || !isNonEmptyString(f.link)) result.errors.push(`Frame[${i}] 缺少 link`)
    if (!f || !isNonEmptyString(f.type)) result.errors.push(`Frame[${i}] 缺少 type`)
  }
  result.valid = result.errors.length === 0
  return result
}

function extractTaskFigmaNodeIds (task) {
  if (Array.isArray(task.figmaRefs)) return task.figmaRefs.map(r => r && r.nodeId).filter(isNonEmptyString)
  if (Array.isArray(task.figmaNodeId)) return task.figmaNodeId.filter(isNonEmptyString)
  if (isNonEmptyString(task.figmaNodeId)) return [task.figmaNodeId.trim()]
  return []
}

function validateTaskFigmaReferences (storyId) {
  const result = { valid: false, unmatched: [], invalidRefs: [], errors: [] }
  const tdj = checkTaskDagJson(storyId)
  if (!tdj.exists) {
    result.errors.push('task-dag.json 不存在')
    return result
  }
  const figmaCheck = checkFigmaFrameInventory(storyId)
  const frameIds = new Set((figmaCheck.frames || []).map(f => f.id))

  for (const task of tdj.tasks) {
    const nodeIds = extractTaskFigmaNodeIds(task)
    if (nodeIds.length === 0) {
      if (Array.isArray(task.files) && task.files.some(f => f.includes('.vue'))) {
        result.unmatched.push({ taskId: task.id, title: task.title })
      }
    } else if (frameIds.size > 0) {
      for (const nid of nodeIds) {
        if (!frameIds.has(nid)) {
          result.invalidRefs.push({ taskId: task.id, figmaNodeId: nid, reason: `figmaNodeId "${nid}" 不在 figma-frame-inventory.json 中` })
        }
      }
    }
  }
  if (result.unmatched.length > 0) {
    result.errors.push(`${result.unmatched.length} 个含 .vue 文件的 Task 未绑定 figmaRefs/figmaNodeId`)
  }
  for (const r of result.invalidRefs) result.errors.push(r.reason)
  result.valid = result.errors.length === 0
  return result
}

function getTasksRequiringFigma (storyId) {
  const taskData = readJsonArtifact(storyId, TASK_DAG_JSON_FILE)
  if (!taskData || taskData._parseError || !Array.isArray(taskData.tasks)) return []
  const result = []
  for (const task of taskData.tasks) {
    const nodeIds = extractTaskFigmaNodeIds(task)
    if (nodeIds.length > 0) result.push({ id: task.id, title: task.title || task.id, figmaNodeIds: nodeIds })
  }
  return result
}

// ─── 5. Phase 3 / Phase 4 契约校验（code-review / fix-verification / git-submit） ──

function checkFixVerification (storyId) {
  const result = { exists: false, valid: true, skipped: [], errors: [] }
  const data = readJsonArtifact(storyId, ARTIFACT.FIX_VERIFICATION)
  if (!data) return result
  result.exists = true
  if (data._parseError) {
    result.valid = false
    result.errors.push(`fix-verification.json JSON 解析失败: ${data._parseError}`)
    return result
  }
  if (!Array.isArray(data.fixes)) {
    result.valid = false
    result.errors.push('fix-verification.json 缺少 fixes 数组（注意键名为 fixes 而非 issues）')
    return result
  }
  for (let i = 0; i < data.fixes.length; i++) {
    const f = data.fixes[i]
    if (!f || !isNonEmptyString(f.id) || !VALID_FIX_STATUSES.includes(f.status)) {
      result.valid = false
      result.errors.push(`fix-verification.json fixes[${i}] 需含非空 id 与合法 status (${VALID_FIX_STATUSES.join('/')})`)
    } else if (f.status === 'skipped') {
      result.skipped.push(f)
    }
  }
  return result
}

function checkCodeReview (storyId) {
  const result = { exists: false, valid: false, openBlockers: [], issues: [], errors: [] }
  const data = readJsonArtifact(storyId, ARTIFACT.CODE_REVIEW)
  if (!data) {
    pushIssue(result, 'artifact_missing', 'code-review.json 不存在', '请由代码审查师产出 code-review.json')
    return result
  }
  if (data._parseError) {
    pushIssue(result, 'json_parse_error', `code-review.json JSON 解析失败: ${data._parseError}`, '请修正 JSON 语法')
    return result
  }
  result.exists = true

  if (!Array.isArray(data.issues)) {
    pushIssue(result, 'code_review_format_error', 'code-review.json 缺少 issues 数组', '按 { "issues": [...] } 格式输出（无需手算 summary 计数）')
    return result
  }

  for (let i = 0; i < data.issues.length; i++) {
    const item = data.issues[i]
    const tag = `Issue[${item?.id || i}]`
    if (!item || typeof item !== 'object') {
      pushIssue(result, 'code_review_format_error', `${tag} 必须是对象`, '修正 issues 元素')
      continue
    }
    if (!isNonEmptyString(item.id)) pushIssue(result, 'code_review_format_error', `${tag} 缺少非空 id`, '补充问题编号（如 B1 / W1）')
    if (!isNonEmptyString(item.file)) pushIssue(result, 'code_review_format_error', `${tag} 缺少非空 file`, '补充问题所在文件路径（fix-loop 需要据此定位 affectedFiles）')
    if (!isNonEmptyString(item.title) && !isNonEmptyString(item.description)) {
      pushIssue(result, 'code_review_format_error', `${tag} 缺少 title 或 description`, '补充问题描述')
    }
    if (!VALID_REVIEW_SEVERITIES.includes(item.severity)) {
      pushIssue(result, 'code_review_format_error', `${tag} severity 非法（允许: ${VALID_REVIEW_SEVERITIES.join('/')}）`, '修正 severity')
    }
    if (!VALID_REVIEW_STATUSES.includes(item.status)) {
      pushIssue(result, 'code_review_format_error', `${tag} status 非法（允许: ${VALID_REVIEW_STATUSES.join('/')}）`, '修正 status')
    }
    if (item.severity === 'BLOCKER' && item.status === 'open') {
      result.openBlockers.push(item)
    }
  }

  result.valid = result.errors.length === 0
  return result
}

function isValidCommitRef (val) {
  if (isNonEmptyString(val)) return val.trim().length >= 7
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const vals = Object.values(val)
    return vals.length > 0 && vals.every(v => isNonEmptyString(v) && v.trim().length >= 7)
  }
  return false
}

function isValidMrUrlRef (val) {
  if (isNonEmptyString(val)) return true
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const vals = Object.values(val)
    return vals.length > 0 && vals.every(v => isNonEmptyString(v))
  }
  return false
}

function checkGitSubmit (storyId) {
  const result = { exists: false, valid: false, data: null, issues: [], errors: [] }
  const data = readJsonArtifact(storyId, ARTIFACT.GIT_SUBMIT)
  if (!data) {
    pushIssue(result, 'artifact_missing', 'git-submit.json 不存在', '请完成提交并创建 MR 后产出 git-submit.json')
    return result
  }
  if (data._parseError) {
    pushIssue(result, 'json_parse_error', `git-submit.json JSON 解析失败: ${data._parseError}`, '请修正 JSON 语法')
    return result
  }
  result.exists = true
  result.data = data

  if (!isNonEmptyString(data.storyId)) pushIssue(result, 'git_submit_incomplete', 'git-submit.json 缺少 storyId', '补充 storyId')
  if (!isValidCommitRef(data.commitHash)) {
    pushIssue(result, 'git_submit_incomplete', 'git-submit.json 缺少合法 commitHash（至少 7 位，或非空多仓映射）', '补充真实 git commit hash')
  }
  if (!isNonEmptyString(data.branch)) pushIssue(result, 'git_submit_incomplete', 'git-submit.json 缺少 branch', '补充已推送的开发分支名')
  if (!isValidMrUrlRef(data.mrUrl)) pushIssue(result, 'git_submit_incomplete', 'git-submit.json 缺少 mrUrl（MR 未创建）', '创建 MR 并写入真实 mrUrl')
  if (!isNonEmptyString(data.targetBranch)) pushIssue(result, 'git_submit_incomplete', 'git-submit.json 缺少 targetBranch', '补充 MR 目标分支（如 dev）')

  result.valid = result.errors.length === 0
  return result
}

module.exports = {
  TASK_DAG_JSON_FILE,
  readJsonArtifact,
  validateStoryInfoData,
  validateStoryInfoFile,
  getStoryMode,
  detectFigmaSource,
  isPrototypeRequired,
  isPrototypeGateRequired,
  findBugAnalysisReports,
  hasFigmaDesign,
  checkPhaseArtifact,
  checkAcceptanceCriteria,
  evaluateOpenQuestion,
  checkOpenQuestions,
  checkBugListData,
  checkTaskDagJson,
  validateContractReferences,
  checkFigmaFrameInventory,
  validateTaskFigmaReferences,
  getTasksRequiringFigma,
  checkFixVerification,
  checkCodeReview,
  checkGitSubmit
}
