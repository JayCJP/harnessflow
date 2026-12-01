#!/usr/bin/env node
/**
 * kb-profile.js — 项目技术栈与编码规范摘要（知识库生成物的只读消费层）
 *
 * 职责:
 *   - resolveKbRoot: KB root 定位共享函数（打分择优，与 kb-update.cjs 同口径；同分扁平优先）
 *   - extractSummaryBlock: 抠出 stack.md / conventions.md 的 SUMMARY 块正文（脚本单写区）
 *   - buildProjectProfileSection: 遍历 repos.json 各仓，逐仓读各自知识库的
 *     stack.md / conventions.md SUMMARY 块，按 Phase 分级返回注入行数组
 *   - clearProfileCache: 清空单进程摘要缓存（测试用）
 *
 * 用法:
 *   const { resolveKbRoot, extractSummaryBlock, buildProjectProfileSection } = require('./kb-profile')
 *
 * 使用场景:
 *   - services/prompt-builder.js: buildAgentPrompt 注入「项目技术栈与编码规范」段
 *     （Phase 0/1 只给路径行，Phase 2/3 给 SUMMARY 全文）
 *   - services/context-refresh.js: evidenceKbRefresh 的 KB root 定位收敛到本模块
 *
 * 边界（KB_TECH_STACK 方案 R5 修正）:
 *   - **只读摘要，不做任何扫描** —— 扫描（discoverTechStack / 规则抽取）只属于 kb-init，
 *     此处再实现一份扫描只会形成第二份探测实现
 *   - skill 侧（kb-update.cjs / gen-docs.cjs）各有独立的 KB root 定位，它们是自包含脚本
 *     （要能单独复制到别的项目），不能 require 插件 lib/，那份重复无法消除；
 *     lib 侧只有本模块这一份（context-refresh 与 prompt-builder 共用），且选根打分口径
 *     与 kb-update.cjs 的自动探测保持同源（business/ +2、overview.md +1），读写同一根
 *   - 依赖方向: 本模块 require lib/repos.js（loadRepos）与 node 内建模块；
 *     paths.js / repos.js 不得反向 require 本模块（避免循环依赖）
 *   - 未初始化知识库的仓静默跳过（找不到文件 / 无 SUMMARY 块），绝不能抛错卡流程
 *
 * @module kb-profile
 */

const fs = require('fs')
const path = require('path')
const { loadRepos } = require('./repos')

/** SUMMARY 块边界标记（与 kb-init 的块级合并约定一致：脚本单写 SUMMARY 区，AI 只维护 CUSTOM 区） */
const SUMMARY_START = '<!-- SUMMARY:START -->'
const SUMMARY_END = '<!-- SUMMARY:END -->'

/** Phase 2/3 摘要正文整段预算（字符）—— 所有仓合计，多仓每仓各 800 会线性放大（batch 级多次 spawn 不可控） */
const PROFILE_BUDGET = 800

/** 截断标记（m-07: 计入 800 预算 —— 正文 + 标记合计不超预算，不再「800 正文 + 6 字标记」） */
const TRUNCATION_MARK = '…（已截断）'

/**
 * 把反斜杠路径转正斜杠（注入给人看的路径统一正斜杠，
 * 规避 markdown 渲染层把 `\.` 当转义序列吃掉）
 * @param {string} p - 任意路径
 * @returns {string} 正斜杠形式的路径
 */
function toPosix (p) {
  return String(p).replace(/\\/g, '/')
}

/**
 * 转义正则元字符（SUMMARY 边界标记含 `<!-- -->`，直接拼进 RegExp 会报错）
 * @param {string} s - 原始字符串
 * @returns {string} 可安全拼进正则的字面量
 */
function escapeRegExp (s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 定位知识库根（KB root）
 *
 * 选根口径与 skill 侧 `kb-update.cjs` 的自动探测**同源**（m-16）: 按「更像真正
 * 知识库根」打分择优 —— 含 `business/` 子目录 +2、含 `overview.md` +1；打分相同时
 * 扁平根优先（旧行为）。候选集 = 扁平根（`<repoRoot>/.docs/llm-knowledge/<marker>`，
 * plugin / backend / library 等无端层布局）+ 一层端层子目录（frontend / h5 /
 * miniprogram …，按目录名排序保证确定性），marker 全存在才算命中。
 * 全部未命中返回 null（= 知识库未初始化，调用方静默跳过）。
 *
 * @param {string} repoRoot - 仓库根目录绝对路径；非字符串 / 空串返回 null
 * @param {string[]} [markers] - 判定 KB root 的标志文件名清单（全部存在才算命中），
 *   非数组 / 空数组回退默认 ['meta.yaml']
 * @returns {string|null} KB root 绝对路径；未定位到返回 null
 */
function resolveKbRoot (repoRoot, markers = ['meta.yaml']) {
  // m-06: 输入校验 —— 非字符串 repoRoot 会让 path.join 抛 TypeError；
  // 空 markers 会让 every() 恒真、返回可能不存在的目录
  if (typeof repoRoot !== 'string' || !repoRoot) return null
  if (!Array.isArray(markers) || markers.length === 0) markers = ['meta.yaml']

  const kbBase = path.join(repoRoot, '.docs', 'llm-knowledge')
  const allMarkersPresent = dir => markers.every(m => fs.existsSync(path.join(dir, m)))

  // 候选集: 扁平根先入列表 —— 打分相同时取先入者，保持「扁平优先」旧行为
  const candidates = []
  if (allMarkersPresent(kbBase)) candidates.push(kbBase)
  // 再收一层端层目录（kbBase 不存在或不可读时 readdirSync 抛错 → 只剩扁平候选）
  try {
    const subDirs = fs.readdirSync(kbBase, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort()
    for (const dir of subDirs) {
      const candidate = path.join(kbBase, dir)
      if (allMarkersPresent(candidate)) candidates.push(candidate)
    }
  } catch (e) { /* .docs/llm-knowledge 不存在或不可读 → 未初始化 */ }
  if (candidates.length === 0) return null

  // 打分择优（与 kb-update.cjs 同口径，见 kbRootScore）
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

/**
 * KB root 候选打分（与 skill 侧 kb-update.cjs 的自动探测同口径）:
 * 含 business/ 子目录 +2、含 overview.md +1 —— 多端层副本并存时择更像真知识库根的那个，
 * 避免命中遗留的临时副本
 * @param {string} dir - 候选 KB root 目录
 * @returns {number} 得分（打分失败按 0 分处理）
 */
function kbRootScore (dir) {
  let score = 0
  try {
    const businessDir = path.join(dir, 'business')
    if (fs.existsSync(businessDir) && fs.statSync(businessDir).isDirectory()) score += 2
    if (fs.existsSync(path.join(dir, 'overview.md'))) score += 1
  } catch (e) { /* 打分失败按 0 分处理 */ }
  return score
}

/**
 * 抠出文本中 SUMMARY 块的正文
 *
 * @param {string} text - stack.md / conventions.md 全文
 * @returns {string|null} 块正文（trim 后，可含多行）；无块返回 null
 */
function extractSummaryBlock (text) {
  if (typeof text !== 'string') return null
  const re = new RegExp(
    escapeRegExp(SUMMARY_START) + '\\s*\\n?([\\s\\S]*?)\\n?\\s*' + escapeRegExp(SUMMARY_END)
  )
  const m = text.match(re)
  return m ? m[1].trim() : null
}

/**
 * 单仓摘要缓存: storyId → 各仓只读摘要数据数组
 *
 * 为什么按 storyId 缓存: Phase 2 是 batch 级多次 spawn（同一进程内 buildAgentPrompt
 * 被逐 batch 调用），不缓存时同一 Story 的 stack/conventions 会被逐批重读一遍盘。
 * 缓存失效口径: 每条命令（dispatch / advance-phase）是独立进程，跨命令必然重读；
 * 同一进程内知识库内容不会变（更新发生在 Phase 4 的另一进程），单进程缓存安全。
 * 测试需要改盘内容复测时调用 clearProfileCache()。
 */
const profileCache = new Map()

/**
 * 清空单进程摘要缓存（测试用，避免测试用例间串台）
 */
function clearProfileCache () {
  profileCache.clear()
}

/**
 * 读取单个 SUMMARY 文件并抠出块正文
 * @param {string} filePath - stack.md / conventions.md 绝对路径
 * @returns {string|null} SUMMARY 块正文；文件不存在 / 无块 / 读失败返回 null
 */
function readSummaryFile (filePath) {
  try {
    if (!fs.existsSync(filePath)) return null
    return extractSummaryBlock(fs.readFileSync(filePath, 'utf-8'))
  } catch (e) {
    return null
  }
}

/**
 * 加载指定 Story 各仓的知识库摘要数据（带单进程缓存）
 *
 * 多仓口径（R5 修正）: 各仓读各自知识库 —— 各仓技术栈与规范本就不同，
 * 不做「stack.md 按仓分节」的合并读取。
 *
 * @param {string} storyId - Story ID（定位 repos.json）
 * @returns {Array<{name: string, singleRepo: boolean,
 *   stackPath: string, conventionsPath: string,
 *   stack: string|null, conventions: string|null}>} 有知识库且含 SUMMARY 块的仓列表
 *   （stackPath / conventionsPath 为正斜杠绝对路径 —— M-02: 子 Agent cwd 不确定，仓相对路径无法定位）
 */
function loadStoryProfiles (storyId) {
  if (profileCache.has(storyId)) return profileCache.get(storyId)

  const profiles = []
  try {
    const repos = loadRepos(storyId)
    const names = Object.keys(repos.repos || {})
    const singleRepo = names.length === 1
    for (const name of names) {
      // 逐仓 try/catch: 单仓失败不连累其它仓（静默跳过，不卡流程）
      try {
        const root = repos.repos[name]
        if (!root || !fs.existsSync(root)) continue
        const kbRoot = resolveKbRoot(root)
        if (!kbRoot) continue
        const stack = readSummaryFile(path.join(kbRoot, 'common', 'stack.md'))
        const conventions = readSummaryFile(path.join(kbRoot, 'common', 'conventions.md'))
        // 两份都无 SUMMARY 块 → 视为知识库未初始化/不完整，静默跳过
        if (stack === null && conventions === null) continue
        profiles.push({
          name,
          singleRepo,
          // M-02: 注入 prompt 的路径一律正斜杠**绝对路径** —— 子 Agent cwd 不确定，
          // 仓相对路径无法定位；多仓时绝对路径天然带仓根可辨识，不再只靠（仓: name）区分
          stackPath: toPosix(path.join(kbRoot, 'common', 'stack.md')),
          conventionsPath: toPosix(path.join(kbRoot, 'common', 'conventions.md')),
          stack,
          conventions
        })
      } catch (e) { /* 单仓失败跳过 */ }
    }
  } catch (e) {
    // repos.json 不可读等异常 → 无可注入内容；不缓存，下次调用可能已修复
    return []
  }
  profileCache.set(storyId, profiles)
  return profiles
}

/**
 * 构造「项目技术栈与编码规范」注入行（Phase 分级）
 *
 * | Phase | 注入内容 |
 * |-------|---------|
 * | 0 / 1 | 每仓一行路径提示（分析/规划只需知道去哪读，摘要不进 prompt） |
 * | 2 / 3 | SUMMARY 全文（开发与审查拿同一份规范），**所有仓摘要正文合计**硬截断 ≤ 800 字符 |
 * | 4+ / 其它 | 空数组（v3 原则: 这个 Phase 用不用得上） |
 *
 * 段落小标题（`## 项目技术栈与编码规范（知识库摘要）`）由 prompt-builder 添加，
 * 本函数只产出正文行 —— 信源分层: 本模块管数据，prompt-builder 管呈现。
 *
 * @param {string} storyId - Story ID（定位 repos.json，各仓读各自知识库）
 * @param {number} phase - 目标 Phase
 * @returns {string[]} 注入行；无知识库或 Phase 4/5/6 及其它时返回空数组
 */
function buildProjectProfileSection (storyId, phase) {
  // m-06: Phase 归一 —— 上游（JSON 来源）可能传字符串数字（'2'），先 Number() 归一，
  // 否则 includes 严格比较会静默返回空数组
  const ph = Number(phase)
  // null/undefined/''（Number() 后是 0）与布尔值属无效输入，与 4+ 一样不注入
  if (phase === null || phase === undefined || phase === '' || typeof phase === 'boolean') return []
  if (!Number.isInteger(ph) || ![0, 1, 2, 3].includes(ph)) return []

  const profiles = loadStoryProfiles(storyId)
  if (profiles.length === 0) return []

  // Phase 0/1: 只给路径行（M-02: 绝对路径；多仓时带仓名，单仓不加噪音）
  if (ph === 0 || ph === 1) {
    return profiles.map(p =>
      `- 项目技术栈与规范见 ${p.stackPath}${p.singleRepo ? '' : `（仓: ${p.name}）`}`
    )
  }

  // Phase 2/3: 注入 SUMMARY 全文 —— **整段预算**: 所有仓摘要正文合计硬截断 ≤ PROFILE_BUDGET 字符。
  // 为什么按整段而非每仓各 800: 多仓时每仓各 800 会线性放大，Phase 2 是 batch 级多次 spawn，
  // 每批 prompt 都带这一段，预算不可控（方案 4.3: 800 是整段预算）。
  // 小标题与 CUSTOM 指路行不计入预算，只约束摘要正文（含截断标记 —— m-07: 标记计入预算）。
  const lines = []
  let used = 0
  let boundaryCut = false
  for (const p of profiles) {
    const body = [p.stack, p.conventions].filter(Boolean).join('\n')

    // m-07: SUMMARY 块存在但正文为空 → 不产出「只有小标题的空段」，只给路径行让 Agent 有入口
    if (!body) {
      lines.push(`- 项目技术栈与规范见 ${p.stackPath}${p.singleRepo ? '' : `（仓: ${p.name}）`}`)
      continue
    }

    const remaining = PROFILE_BUDGET - used
    const heading = `### ${p.singleRepo ? '技术栈与编码规范摘要' : `技术栈与编码规范摘要（仓: ${p.name}）`}`
    const customHint = `完整说明与选型背景见 ${p.stackPath} 与 ${p.conventionsPath} 的 CUSTOM 区`

    if (body.length <= remaining) {
      // 完整放下
      lines.push(heading, body, '', customHint, '')
      used += body.length
    } else if (used === 0) {
      // 首仓即超预算（含单仓场景）: 沿用既有行为，截断到预算内 —— 保证至少一个仓的摘要可用，
      // 首仓全丢比截断更糟；m-07: 截断标记计入预算（正文 + 标记 = 剩余预算，不多占）
      lines.push(heading, body.slice(0, Math.max(0, remaining - TRUNCATION_MARK.length)) + TRUNCATION_MARK, '', customHint, '')
      used = PROFILE_BUDGET
    } else {
      // 后续仓放不下: 在仓边界截断（不部分注入，避免半截摘要误导），
      // 给路径提示行让 Agent 仍有入口可查
      lines.push(heading, `${p.name}: 摘要超出预算，见 ${p.stackPath}`, '', customHint, '')
      boundaryCut = true
    }
  }
  // 仓边界发生过截断 → 末尾统一标注（首仓切片场景的截断标记已拼在正文行内）
  if (boundaryCut) lines.push(TRUNCATION_MARK)
  return lines
}

module.exports = {
  resolveKbRoot,
  extractSummaryBlock,
  buildProjectProfileSection,
  clearProfileCache
}
