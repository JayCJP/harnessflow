#!/usr/bin/env node
/**
 * kb-profile.js — 项目技术栈与编码规范摘要（知识库生成物的只读消费层）
 * 消费 stack.md 三层结构：SUMMARY 值层（脚本事实）与 ROLES 判断层（AI 判断）压缩注入，
 * CUSTOM 解释层不进 prompt（末尾指路行指回文件）。
 * 职责: resolveKbRoot 定位 KB root（打分择优，与 kb-update.cjs 同口径；同分扁平优先）、
 * extractSummaryBlock / extractRolesBlock 抠块正文、buildProjectProfileSection 按 Phase
 * 分级产出注入行（prompt-builder / context-refresh 共用出口）、clearProfileCache（测试用）。
 * 注入形态（勿改回表格形态）: Phase 2/3 = 值层紧凑列表（`- 类别: 事实`）+ 判断层紧凑
 * 列表（`- 角色: 选型` / 必须 / 禁止 / 待确认）；证据列与依据列只在落盘文件。实测紧凑
 * 视图 + ROLES ≈ 775 ≤ 800 全量进入；表格 + 证据列原样注入 ≈ 1000+，会把 ROLES 挤到
 * 只剩 1-2 条 —— 不要以「省 token / 信息更全」为由把依据列加回注入段。
 * 边界: 只读摘要、不做扫描（扫描只属于 kb-init，重复实现即第二信源）；skill 侧脚本的
 * KB root 定位是自包含要求的有意重复；预算 PROFILE_BUDGET=800 为整段预算（所有仓合计、
 * 截断标记计入）；未初始化的仓静默跳过，绝不抛错卡流程。
 * @module kb-profile
 */

const fs = require('fs')
const path = require('path')
const { loadRepos } = require('./repos')

/** SUMMARY 块边界标记（与 kb-init 的块级合并约定一致：脚本单写 SUMMARY 区，AI 只维护 CUSTOM 区） */
const SUMMARY_START = '<!-- SUMMARY:START -->'
const SUMMARY_END = '<!-- SUMMARY:END -->'

/**
 * ROLES 块边界标记（KB_STACK_EVIDENCE 方案 §4.2 第 3 类位置：读侧常量）。
 * 与 kb-init.cjs 的 MARK_* 是**有意的重复**——skill 侧自包含（要能单独复制到别的项目，
 * 不能 require 插件 lib/），不新增共享模块；文案两边必须逐字一致，改动时交叉核对两侧常量。
 */
const ROLES_START = '<!-- ROLES:START -->'
const ROLES_END = '<!-- ROLES:END -->'

/** Phase 2/3 摘要正文整段预算（字符）—— 所有仓合计，多仓每仓各 800 会线性放大（batch 级多次 spawn 不可控） */
const PROFILE_BUDGET = 800

/** 截断标记（计入 800 预算 —— 正文 + 标记合计不超预算，避免「800 正文 + 6 字标记」实际超支） */
const TRUNCATION_MARK = '…（已截断）'

/**
 * conventions 分界行: stack 正文与 conventions 正文**并存**时插入。
 *
 * **产品语义**: 注入段整体是一份无小标题的紧凑列表，conventions 摘要行紧跟 ROLES 条目
 * 会被读成「第 6 条判断」——分界行让 Agent 区分值层（技术栈）与规范层（conventions），
 * 不计入 ROLES 分组；作为普通行计入正文预算（used += body.length 口径不变）。
 * **为什么是标签不是路径**: 本模块注入的文件路径一律**绝对路径**（子 Agent cwd
 * 不确定，相对路径无法定位）——`common/conventions.md` 是 cwd 相关的伪路径，会把 Agent
 * 引向错误定位；真正指路的是段末的指路行（含绝对路径），分界行只做语义分组不做导航，
 * 因此不带 `.md` 后缀、不写成路径形态。
 * （该文案已被验收测试按字面断言，两侧改动需同步。）
 */
const CONVENTIONS_DIVIDER = '编码规范（common/conventions）：'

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
 * 选根口径与 skill 侧 `kb-update.cjs` 的自动探测**同源**: 按「更像真正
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
  // 输入校验：非字符串 repoRoot 会让 path.join 抛 TypeError；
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
 * 抠出文本中 ROLES 块的正文（与 extractSummaryBlock 同款边界匹配）
 *
 * ROLES 块是「判断层」（AI 写、脚本校验，KB_STACK_EVIDENCE 方案 §4.1）。
 * **旧库没有该块 → 返回 null 优雅降级**：调用方（buildStackInjectionBody）
 * 据此回退注入完整 SUMMARY，不抛错、不产出空段 —— 旧库不跑 --refresh-profile 也不会读崩。
 *
 * @param {string} text - stack.md 全文
 * @returns {string|null} 块正文（trim 后，可含多行）；无块 / 非字符串返回 null
 */
function extractRolesBlock (text) {
  if (typeof text !== 'string') return null
  const re = new RegExp(
    escapeRegExp(ROLES_START) + '\\s*\\n?([\\s\\S]*?)\\n?\\s*' + escapeRegExp(ROLES_END)
  )
  const m = text.match(re)
  return m ? m[1].trim() : null
}

/**
 * 依赖明细行匹配（压缩视图要丢弃的行）。
 * 兼容两种形态：表格行（`| 生产依赖 | … | 证据 |`）与旧库 bullet 行（`- 生产依赖: …`）。
 * ⚠ 契约耦合：行名「生产依赖 / 开发依赖」来自 kb-init.cjs 的 formatStackSummary 产出，
 * 写侧改维度行名需同步此处（交叉核对见 KB_STACK_EVIDENCE 方案 §4.2）。
 */
const DEP_DETAIL_LINE_RE = /^(?:\|\s*(?:生产依赖|开发依赖)\s*\||-\s*(?:生产依赖|开发依赖)\s*[:：])/

/** markdown 表格分隔行（`|---|---|`）—— 与单元格文案解耦的表格结构识别锚点 */
const TABLE_SEPARATOR_RE = /^\|[-\s|:]+\|$/

/** markdown 表格行（表头 / 数据行，`| a | b | c |`；事实内 `\|` 为 kb-init escapeCell 的转义竖线） */
const TABLE_ROW_RE = /^\|.+\|$/

/**
 * 定位表头行下标: 首个分隔行的紧邻前一行（markdown 表格结构约定）。
 *
 * 为什么不锚定表头文案（`| 类别 |` / `| 角色 |`）: 表头文案由 kb-init.cjs 的
 * formatStackSummary / buildRolesBlock 产出，写侧改文案不应让读侧识别失效 ——
 * 结构约定（分隔行前一行是表头）比文案稳定得多。
 *
 * @param {string[]} lines - 已 trim 的行数组
 * @returns {number} 表头行下标；无分隔行 / 前一行不是表格行返回 -1
 */
function tableHeaderIndex (lines) {
  const sepIdx = lines.findIndex(l => TABLE_SEPARATOR_RE.test(l))
  if (sepIdx <= 0) return -1
  return TABLE_ROW_RE.test(lines[sepIdx - 1]) ? sepIdx - 1 : -1
}

/**
 * 单个表格行转紧凑列表行: `| 类别 | 事实 | 证据 |` → `- 类别: 事实`
 *
 * 末列视为证据列丢弃（注入与落盘分形态: 证据列是给人核对用的，
 * 落盘文件里有、注入段末尾有路径指路；带证据列的表格正文 ≈ 700 字符，会把 ROLES 挤出 800 预算）。
 * 事实内容逐字保留（版本串 / 命令原文 / 语义标注都在）；`\|` 是事实内的转义竖线，分割时跳过。
 *
 * @param {string} row - 表格数据行
 * @returns {string} `- 类别: 事实` 形态；解析不出两列以上内容时原样返回（不丢信息）
 */
function tableRowToCompact (row) {
  // 只按未转义竖线分列（`\|` 是 kb-init.cjs escapeCell 转义的竖线，属于事实内容）
  const cells = row.split(/(?<!\\)\|/).map(c => c.trim())
  const body = cells.slice(1, -1)
  if (body.length < 2 || !body[0]) return row
  // ≥3 列时末列是证据列（丢弃）；2 列表格无证据列，全保留
  const facts = body.length >= 3 ? body.slice(1, -1) : body.slice(1)
  // 读到的是 Markdown 表格转义（`\|`，写侧 escapeCell 产出），注入到纯列表
  // **必须还原成 `|`** —— 不还原时 Agent 复制命令会多带一个反斜杠
  return `- ${body[0]}: ${facts.join(' · ').replace(/\\\|/g, '|')}`
}

/**
 * SUMMARY 压缩视图（KB_STACK_EVIDENCE 方案 §6.1: 紧凑列表形态）
 *
 * 表格形态（写侧 formatStackSummary 产出）渲染为 `- 类别: 事实` 紧凑列表:
 * 丢表头行、分隔行、证据列；同时丢弃「生产依赖 / 开发依赖」明细行（角色归属由 ROLES 角色表承担）。
 * bullet 形态（旧库）已是 `- 类别: 事实`，仅丢依赖明细行。
 * 事实内容逐字保留 —— 版本串 / 命令原文 / 语义标注都在。
 *
 * @param {string} summary - SUMMARY 块正文
 * @returns {string} 紧凑列表正文（按原行序）
 */
function compressStackSummary (summary) {
  const lines = summary.split('\n').map(l => l.trim())
  const headerIdx = tableHeaderIndex(lines)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    // 表头 / 分隔行 / 依赖明细行不入紧凑视图
    if (i === headerIdx || TABLE_SEPARATOR_RE.test(line) || DEP_DETAIL_LINE_RE.test(line)) continue
    out.push(TABLE_ROW_RE.test(line) ? tableRowToCompact(line) : line)
  }
  return out.join('\n')
}

/**
 * TODO 占位标记（**包含匹配，不是精确等于**）: `[TODO]` 与 `<TODO>` / `<TODO: …>`
 * （kb-init ROLES_SKELETON 用 `<TODO: …>`）都认，两种风格混用同样命中 ——
 * 骨架判定只看「内容行是否全部含 TODO 占位」，与占位符风格无关，混用不会误判「已填写」。
 */
const TODO_MARK_RE = /[<[]TODO/

/** 必须/禁止条目行（ROLES 内注入优先级最高）—— `\b` 在中文后无词边界，用显式冒号锚定 */
const ROLES_MUST_FORBID_RE = /^-\s*(?:必须|禁止)\s*[:：]/

/** 待确认条目行（ROLES 内注入优先级最低） */
const ROLES_PENDING_RE = /^-\s*待确认\s*[:：]/

/**
 * 判断某行是否为 ROLES 角色表表头（`| 角色 | 选型 | 依据 |`）
 *
 * 为什么不只看结构: `tableHeaderIndex` 依赖「分隔行紧邻表头」的 markdown 约定，
 * 人工删掉 `|---|---|---|` 后识别失败，表头行会被 `tableRowToCompact` 压成
 * `- 角色: 选型` 噪声泄入注入段（实测）。
 *
 * 为什么不只看首列: 只看「首列是角色」会误伤角色名恰好叫「角色」的**合法数据行**
 * （`| 角色 | admin 权限服务 | 依据 |` 会被整条丢弃）。因此要求
 * **首列 = 角色 且 次列 = 选型** —— 表头必有的两列，数据行很难同时满足。
 *
 * 表头识别必须两侧共用: 判定层（isRolesEffective）与渲染层（orderRolesForInjection）
 * 共用同一个表头识别（见 stripRolesHeader），口径分叉会让「缺分隔行的骨架」被判有效、
 * 把 `<TODO>` 占位泄进 prompt。
 *
 * @param {string} line - 已 trim 的一行
 * @returns {boolean} 是表头返回 true
 */
function isRolesHeaderLine (line) {
  if (!TABLE_ROW_RE.test(line)) return false
  const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
  return cells[0] === '角色' && cells[1] === '选型'
}

/**
 * 剔除 ROLES 内的表头行与表格分隔行（判定层与渲染层共用的唯一口径）
 *
 * @param {string[]} lines - 已 trim、已去空行的行数组
 * @returns {string[]} 去掉表头与分隔行后的行
 */
function stripRolesHeader (lines) {
  const headerIdx = tableHeaderIndex(lines)
  return lines.filter((l, i) => i !== headerIdx && !TABLE_SEPARATOR_RE.test(l) && !isRolesHeaderLine(l))
}

/**
 * 判断 ROLES 正文是否为「有效判断层」（而非待填骨架）
 *
 * ⚠ 契约耦合：骨架形态来自 kb-init.cjs 的 buildRolesBlock / ROLES_SKELETON
 * （2 行角色占位 + 必须/禁止/待确认 5 条 `<TODO>`），写侧改骨架需同步此处。
 *
 * 判定规则: 剔除表头（结构识别，见 tableHeaderIndex）/ 分隔行后，
 * **存在任一非 TODO 占位的内容行**（表数据行 / `- 必须：` / `- 禁止：` / `- 待确认：`）
 * 即有效；内容行为空、或全部含 TODO 占位 → 视为待填骨架。
 *
 * 不设「非表格行」门槛 —— 角色表被删空 / 结构残缺（如无表头的分隔行 + 数据行）、
 * 只剩人工判断行时，表格行门槛会把整块判成骨架 → **人工判断在注入段整块丢失**
 * （比丢依赖明细更重）。反向误判（换文案的表头被当成内容行 → 骨架被判有效）时，
 * 被丢的依赖明细可见性由依赖补充行按包名兜底，代价可承受。
 *
 * @param {string|null} roles - ROLES 块正文（extractRolesBlock 的返回值，可为 null）
 * @returns {boolean} 有效返回 true
 */
function isRolesEffective (roles) {
  if (typeof roles !== 'string' || !roles.trim()) return false
  const lines = roles.split('\n').map(l => l.trim()).filter(Boolean)
  // 与渲染层共用 stripRolesHeader：缺分隔行的骨架表头也必须被剔除，
  // 否则 `<TODO>` 占位会被当成「内容行」判有效、原样泄进 prompt
  const contentLines = stripRolesHeader(lines)
  if (contentLines.length === 0) return false
  return contentLines.some(l => !TODO_MARK_RE.test(l))
}

/**
 * 按注入优先级重排并紧凑化 ROLES 正文: 必须/禁止 → 角色表行（紧凑形态）→ 其它行 → 待确认
 *
 * 为什么重排: 正文 + 截断标记 ≤ 800 是硬预算，且截断只砍尾部 ——
 * 高优先级排前面，预算吃紧时「必须/禁止」约束自然存活（方案 §6.1「ROLES 优先保必须/禁止」）。
 *
 * 角色表行同样转 `- 角色: 选型` 紧凑形态（去表头/分隔/依据列）—— 依据列与 SUMMARY 证据列
 * 同性质（给人核对用，落盘文件里有、注入段末尾有指路），不紧凑时 800 预算会让第二条
 * 角色表行被截，达不成「必须/禁止 + 角色表主行都能进来」的裁决目标。
 *
 * @param {string} roles - ROLES 块正文
 * @returns {string} 重排后的正文
 */
function orderRolesForInjection (roles) {
  const mustForbid = []
  const table = []
  const other = []
  const pending = []
  for (const raw of roles.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (ROLES_MUST_FORBID_RE.test(line)) mustForbid.push(line)
    else if (ROLES_PENDING_RE.test(line)) pending.push(line)
    // 表头行（含缺失分隔行的残缺表格）直接丢弃，避免压成 `- 角色: 选型` 噪声
    // 与判定层共用 isRolesHeaderLine（两侧口径必须一致）
    else if (isRolesHeaderLine(line)) continue
    else if (TABLE_ROW_RE.test(line)) table.push(line)
    else other.push(line)
  }
  // 角色表整表紧凑化: 表头/分隔行丢弃，数据行转 `- 角色: 选型`
  const headerIdx = tableHeaderIndex(table)
  const compactTable = table
    .filter((l, i) => i !== headerIdx && !TABLE_SEPARATOR_RE.test(l))
    .map(l => tableRowToCompact(l))
  return [...mustForbid, ...compactTable, ...other, ...pending].join('\n')
}

/**
 * 构造 stack.md 的 Phase 2/3 注入正文（KB_STACK_EVIDENCE 方案 §6.1）
 *
 * 三种形态:
 *   - ROLES 有效: SUMMARY 紧凑视图（丢表头/分隔/证据列 + 生产/开发依赖明细行）
 *     + '\n\n' + 按优先级重排紧凑化的 ROLES（usedFallback = false）
 *   - ROLES 无效（块缺失 / 空 / 全 TODO 骨架 / 紧凑后无正文）: **回退完整 SUMMARY**（usedFallback = true）——
 *     回退是硬约束，ROLES 无效时丢依赖明细会让净信息量低于旧实现（静默变差）
 *   - SUMMARY 缺块: body = null —— 判断层没有值层锚点，不单独注入 ROLES，也不产出半截摘要
 *
 * @param {string|null} summary - SUMMARY 块正文（null = 文件无 SUMMARY 块）
 * @param {string|null} roles - ROLES 块正文（null = 旧库无该块）
 * @returns {{body: string|null, usedFallback: boolean}} body: 注入正文（SUMMARY 缺失为 null）；
 *   usedFallback: 是否走了回退 —— **依赖补充行只认这个状态量，不扫输出文本**：
 *   「输出文本里有没有依赖明细行」与「是否走了回退」是两个命题，文本判定在回退形态的
 *   依赖明细为 bullet/两列表格时会与真实状态分叉，状态判定永不分叉
 */
function buildStackInjectionBody (summary, roles) {
  if (summary === null || summary === undefined) return { body: null, usedFallback: false }
  if (!isRolesEffective(roles)) return { body: summary, usedFallback: true }
  const compressed = compressStackSummary(summary)
  // 紧凑化后无正文（SUMMARY 只有依赖明细行）→ 回退完整形态，避免「只剩 ROLES 没有 SUMMARY」的半截注入
  if (!compressed.trim()) return { body: summary, usedFallback: true }
  return { body: compressed + '\n\n' + orderRolesForInjection(roles), usedFallback: false }
}

/**
 * 从 SUMMARY 的依赖明细行解析包名清单（预算感知补充的数据源，**只解析、不注入原文**）
 *
 * 依赖明细行在紧凑视图中被丢弃（角色归属归 ROLES 角色表），包名清单在预算允许时
 * 补回一行「只列名称」的紧凑清单。生产依赖在前、开发依赖在后（不依赖写侧行序，
 * 按「生产/开发」行名分桶），跨行去重；名称取事实列每个 `·`/`;` 分隔项的首个
 * token（丢弃版本号与修饰），并跳过缺失措辞（`无 dependencies` / `—`）。
 *
 * @param {string|null} summary - SUMMARY 块正文（表格或 bullet 形态）；null 返回空数组
 * @returns {string[]} 去重后的包名清单（生产在前）；无依赖明细行返回空数组
 */
function parseDepNames (summary) {
  if (!summary) return []
  const prod = []
  const dev = []
  const seen = new Set()
  for (const raw of summary.split('\n')) {
    const line = raw.trim()
    if (!DEP_DETAIL_LINE_RE.test(line)) continue
    // 表格行取事实列（第 2 列）；bullet 行取冒号后正文；还原表格转义后再分词
    const facts = TABLE_ROW_RE.test(line)
      ? (line.split(/(?<!\\)\|/).map(c => c.trim())[2] || '')
      : line.replace(/^-\s*(?:生产依赖|开发依赖)\s*[:：]\s*/, '')
    const items = facts.replace(/\\\|/g, '|').split(/[·;；、]/)
    for (const item of items) {
      const name = item.trim().split(/\s+/)[0]
      // 「无 dependencies」等缺失措辞不是包名，跳过（名称以 无/— 开头的包实际不存在）
      if (name && !/^[无—]/.test(name) && !seen.has(name)) {
        seen.add(name)
        ;(line.includes('生产依赖') ? prod : dev).push(name)
      }
    }
  }
  return [...prod, ...dev]
}

/** 依赖补充行前缀: 只列包名不带版本 —— 版本串由 ROLES 角色表携带，双份是纯耗预算 */
const DEP_LINE_PREFIX = '- 依赖: '

/**
 * 追加依赖补充行的最小剩余预算（字符，团队裁决阈值）——
 * 低于此值连「- 依赖: a · b · …」都放不稳，宁可不加也不出半行噪声
 */
const DEP_LINE_MIN_REMAINING = 60

/**
 * 构造预算感知的依赖补充行（净信息量不下降是硬约束，方案 §十）
 *
 * ROLES 有效时紧凑视图丢弃了依赖明细行；若该仓预算仍有剩余（≥ DEP_LINE_MIN_REMAINING），
 * 追加一行只列包名的清单：全部放得下就整行输出；放不下则从尾部摘名并加 `…`
 * （阈值兜底：一个名都放不下则不追加）；剩余不足阈值则不追加。
 *
 * @param {string[]} depNames - 包名清单（生产在前，已去重）
 * @param {number} remaining - 该行可用的剩余预算（字符）
 * @returns {string|null} 补充行；不追加返回 null
 */
function buildDepSupplementLine (depNames, remaining) {
  if (depNames.length === 0 || remaining < DEP_LINE_MIN_REMAINING) return null
  const full = DEP_LINE_PREFIX + depNames.join(' · ')
  if (full.length <= remaining) return full
  let fit = depNames.length - 1
  while (fit > 0) {
    const line = DEP_LINE_PREFIX + depNames.slice(0, fit).join(' · ') + '…'
    if (line.length <= remaining) return line
    fit--
  }
  return null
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
 * 读取 stack.md 并一次抠出 SUMMARY / ROLES 两个块正文（单次读盘，两块共用全文）
 * @param {string} filePath - stack.md 绝对路径
 * @returns {{summary: string|null, roles: string|null}|null} 两块正文；文件不存在 / 读失败返回 null
 */
function readStackBlocks (filePath) {
  try {
    if (!fs.existsSync(filePath)) return null
    const text = fs.readFileSync(filePath, 'utf-8')
    return { summary: extractSummaryBlock(text), roles: extractRolesBlock(text) }
  } catch (e) {
    return null
  }
}

/**
 * 加载指定 Story 各仓的知识库摘要数据（带单进程缓存）
 *
 * 多仓口径: 各仓读各自知识库 —— 各仓技术栈与规范本就不同，
 * 不做「stack.md 按仓分节」的合并读取。
 *
 * @param {string} storyId - Story ID（定位 repos.json）
 * @returns {Array<{name: string, singleRepo: boolean,
 *   stackPath: string, conventionsPath: string,
 *   stack: string|null, roles: string|null, conventions: string|null}>} 有知识库且含 SUMMARY 块的仓列表
 *   （stackPath / conventionsPath 为正斜杠绝对路径 —— 子 Agent cwd 不确定，仓相对路径无法定位；
 *   roles 一并缓存 —— 缓存键仍为 storyId，ROLES 属同一份 stack.md 的读盘产物）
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
        // stack.md 一次读盘同时抠 SUMMARY / ROLES；conventions 仍只抠 SUMMARY（其结构未分层，方案 §4.3）
        const stackBlocks = readStackBlocks(path.join(kbRoot, 'common', 'stack.md'))
        const stack = stackBlocks ? stackBlocks.summary : null
        const roles = stackBlocks ? stackBlocks.roles : null
        const conventions = readSummaryFile(path.join(kbRoot, 'common', 'conventions.md'))
        // 两份都无 SUMMARY 块 → 视为知识库未初始化/不完整，静默跳过
        if (stack === null && conventions === null) continue
        profiles.push({
          name,
          singleRepo,
          // 注入 prompt 的路径一律正斜杠**绝对路径** —— 子 Agent cwd 不确定，
          // 仓相对路径无法定位；多仓时绝对路径天然带仓根可辨识，不再只靠（仓: name）区分
          stackPath: toPosix(path.join(kbRoot, 'common', 'stack.md')),
          conventionsPath: toPosix(path.join(kbRoot, 'common', 'conventions.md')),
          stack,
          roles,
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
 * | 2 / 3 | stack = SUMMARY 紧凑视图 + ROLES（ROLES 无效回退完整 SUMMARY）+ 预算允许时的 |
 * |       | 依赖包名补充行、conventions = SUMMARY 全文（开发与审查拿同一份规范）， |
 * |       | **所有仓摘要正文合计**硬截断 ≤ 800 字符 |
 * | 4+ / 其它 | 空数组（这些 Phase 用不上摘要） |
 *
 * 段落小标题（`## 项目技术栈与编码规范（知识库摘要）`）由 prompt-builder 添加，
 * 本函数只产出正文行 —— 信源分层: 本模块管数据，prompt-builder 管呈现。
 *
 * @param {string} storyId - Story ID（定位 repos.json，各仓读各自知识库）
 * @param {number} phase - 目标 Phase
 * @returns {string[]} 注入行；无知识库或 Phase 4/5/6 及其它时返回空数组
 */
function buildProjectProfileSection (storyId, phase) {
  // Phase 归一 —— 上游（JSON 来源）可能传字符串数字（'2'），先 Number() 归一，
  // 否则 includes 严格比较会静默返回空数组
  const ph = Number(phase)
  // null/undefined/''（Number() 后是 0）与布尔值属无效输入，与 4+ 一样不注入
  if (phase === null || phase === undefined || phase === '' || typeof phase === 'boolean') return []
  if (!Number.isInteger(ph) || ![0, 1, 2, 3].includes(ph)) return []

  const profiles = loadStoryProfiles(storyId)
  if (profiles.length === 0) return []

  // Phase 0/1: 只给路径行（绝对路径；多仓时带仓名，单仓不加噪音）
  if (ph === 0 || ph === 1) {
    return profiles.map(p =>
      `- 项目技术栈与规范见 ${p.stackPath}${p.singleRepo ? '' : `（仓: ${p.name}）`}`
    )
  }

  // Phase 2/3: 注入 stack.md 的「SUMMARY 压缩视图 + ROLES」（ROLES 无效时回退完整 SUMMARY）
  // 与 conventions.md 的 SUMMARY 全文 —— **整段预算**: 所有仓摘要正文合计硬截断 ≤ PROFILE_BUDGET 字符。
  // 为什么按整段而非每仓各 800: 多仓时每仓各 800 会线性放大，Phase 2 是 batch 级多次 spawn，
  // 每批 prompt 都带这一段，预算不可控（方案 4.3: 800 是整段预算）。
  // 小标题与 CUSTOM 指路行不计入预算，只约束摘要正文（含截断标记 —— 标记计入预算）。
  const lines = []
  let used = 0
  let boundaryCut = false
  for (const p of profiles) {
    // 分层（方案 §6.1）: stack 注入形态 = SUMMARY 紧凑视图 + ROLES（有效时），
    // ROLES 无效（块缺失/空/全 TODO 骨架）→ 回退含依赖明细的完整 SUMMARY，净信息量不下降
    const stackInjection = buildStackInjectionBody(p.stack, p.roles)
    const stackBody = stackInjection.body
    const convBody = p.conventions
    const remaining = PROFILE_BUDGET - used
    // 预算感知依赖补充: 仅在**未走回退**（紧凑视图确实丢掉了依赖明细行——被丢的行与
    // parseDepNames 读的行是同一批 DEP_DETAIL_LINE_RE 命中行，1:1 对应不会同物两处）
    // 且预算仍有剩时，在 ROLES 之后追加一行只列包名的紧凑清单
    // （净信息量不下降是硬约束，方案 §十；只补名称，版本归 ROLES）。
    // 守卫用 usedFallback **状态量**，不扫输出文本——「输出里有没有依赖明细行」
    // 与「是否走了回退」是两个命题，文本判定在回退形态的明细为 bullet/两列表格时
    // 会与真实状态分叉
    let depLine = null
    if (stackBody && !stackInjection.usedFallback) {
      const depNames = parseDepNames(p.stack)
      if (depNames.length > 0) {
        // 补充行的预算份额 = 剩余预算 - 其它段（stackBody + 分界行 + conventions + 段间换行 + 本行换行）
        const baseLength = stackBody.length +
          (convBody ? CONVENTIONS_DIVIDER.length + convBody.length + 2 : 0)
        depLine = buildDepSupplementLine(depNames, remaining - baseLength - 1)
      }
    }
    // 组合顺序（裁决）: 值层紧凑行 → ROLES → 依赖补充行 → 分界行 → conventions
    const body = depLine
      ? (convBody
          ? [stackBody, depLine, CONVENTIONS_DIVIDER, convBody].join('\n')
          : [stackBody, depLine].join('\n'))
      : (stackBody && convBody
          ? [stackBody, CONVENTIONS_DIVIDER, convBody].join('\n')
          : [stackBody, convBody].filter(Boolean).join('\n'))

    // SUMMARY 块存在但正文为空 → 不产出「只有小标题的空段」，只给路径行让 Agent 有入口
    if (!body) {
      lines.push(`- 项目技术栈与规范见 ${p.stackPath}${p.singleRepo ? '' : `（仓: ${p.name}）`}`)
      continue
    }
    const heading = `### ${p.singleRepo ? '技术栈与编码规范摘要' : `技术栈与编码规范摘要（仓: ${p.name}）`}`
    // 指路行同时指 ROLES（判断层）与 CUSTOM（解释层）——
    // 紧凑视图已丢证据列/依据列，核对锚点全靠这行指路（本行不计入预算）
    const customHint = `完整说明与选型背景见 ${p.stackPath} 的 ROLES / CUSTOM 区，编码规范见 ${p.conventionsPath}`

    if (body.length <= remaining) {
      // 完整放下
      lines.push(heading, body, '', customHint, '')
      used += body.length
    } else if (used === 0) {
      // 首仓即超预算（含单仓场景）: 沿用既有行为，截断到预算内 —— 保证至少一个仓的摘要可用，
      // 首仓全丢比截断更糟；截断标记计入预算（正文 + 标记 = 剩余预算，不多占）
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
  extractRolesBlock,
  buildProjectProfileSection,
  clearProfileCache
}
