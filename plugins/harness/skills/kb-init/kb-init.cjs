#!/usr/bin/env node
/**
 * kb-init.cjs — 知识库初始化脚本（技术栈事实抽取 + 规范规则抽取 + 骨架直生成 + 块级合并）
 *
 * 自包含于 kb-init Skill 目录，仅依赖 node 内建模块，可从任意项目调用（零运行时依赖）。
 * 核心设计「脚本抽事实，AI 写解释」，common/stack.md 三层结构：
 *   SUMMARY 值层（脚本单写、可复现：版本 range / 命令原文 / 配置值原样，缺失维度显式成行、
 *   不写生成时间以保幂等）、ROLES 判断层（AI 维护：角色映射 / 必须 / 禁止 / 待确认，
 *   存在即保留、脚本只校验不重写）、CUSTOM 解释层（AI / 人工维护，重跑与 --force 不冲掉）。
 * 对外契约：区块标记 MARK_*（SUMMARY / SOURCES / DOMAINS / ROLES / CUSTOM）文案不可更改，
 * 读侧 scripts/lib/kb-profile.js 按标记抠摘要、以 800 字符预算注入 prompt（两侧有意重复，
 * 不新增共享模块）；stdout 只输出 JSON（人类可读日志走 stderr），退出码统一用
 * process.exitCode（管道下 exit 会截断 stdout JSON）。
 * 边界：只做纯 fs 静态扫描、不猜 —— 抽不到写「未能静态解析」，禁止写「未配置」；
 * scope=global 的全局规则只列出、不归纳（宿主已注入，写进项目库即第二信源）。
 * 用法: node kb-init.cjs [--dry-run] [--force] [--project-type <frontend|backend|plugin|library>]
 *       node kb-init.cjs --refresh-profile（重抽技术栈与规则，块级合并 + JSON 漂移回报）
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

// Skill 捆绑目录
const SKILL_DIR = __dirname
// 模板分套存放（common + 各 project_type）
const TMPL_COMMON = path.join(SKILL_DIR, 'templates', 'common')
const TMPL_BY_TYPE = path.join(SKILL_DIR, 'templates')
// 目标项目（调用时的 cwd）
const PROJECT_ROOT = process.cwd()
// 知识库根：前端项目带端层 frontend/（参照真实多端项目标杆），其它项目类型无端层
const LLM_KB_BASE = path.join(PROJECT_ROOT, '.docs', 'llm-knowledge')

// 统一区块标记（消费侧 kb-profile / kb-query 按 SUMMARY 标记正则抠摘要，文案不可更改）
const MARK_SUMMARY = ['<!-- SUMMARY:START -->', '<!-- SUMMARY:END -->']
const MARK_SOURCES = ['<!-- SOURCES:START -->', '<!-- SOURCES:END -->']
const MARK_DOMAINS = ['<!-- DOMAINS:START -->', '<!-- DOMAINS:END -->']
const MARK_ROLES = ['<!-- ROLES:START -->', '<!-- ROLES:END -->']
const MARK_CUSTOM = ['<!-- CUSTOM:START -->', '<!-- CUSTOM:END -->']

// 标记同步提醒（KB_STACK_EVIDENCE 方案 §4.2）：区块标记共四类位置需要同步 ——
// ①本处常量（写侧）②stripAllBlocks 的块名正则 ③scripts/lib/kb-profile.js 的读侧常量
// （与 skill 自包含要求形成**有意重复**，不新增共享模块）④SKILL.md 标记说明 + 测试字面量。
// 新增块名漏改任意一处会造成「误报块外正文 / 读不到块」的静默缺陷。

// ─── 基础工具 ──────────────────────────────────────────────────

/**
 * 路径统一前向斜杠（Windows 的 \ 在 YAML/Markdown 里有转义歧义）
 * @param {string} p - 任意路径
 * @returns {string} 前向斜杠路径
 */
function toSlash (p) {
  return p.replace(/\\/g, '/')
}

/**
 * 读取 JSON 文件，失败返回 null
 * @param {string} p - 文件路径
 * @returns {Object|null}
 */
function readJson (p) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8'))
  } catch (e) { /* 解析失败按不存在处理 */ }
  return null
}

/**
 * 剥除「行首注释」与「独占行的块注释」（JS 配置扫描与 JSON 宽松解析共用）
 *
 * 为什么只删行首 / 独占行形态：全局删 // 会打挂含 // 的字符串字面量
 * （如 .prettierrc 的 `"$schema": "https://json.schemastore.org/prettierrc"`）。
 * 被注释掉的 `// rules: { 'x': 'off' }` 若不先剥掉，
 * 会被后续的显式关闭抽取当成生效规则（假事实）。
 * @param {string} text - 原文
 * @returns {string} 剥注释后的文本
 */
function stripLineComments (text) {
  return text
    // 行首注释（前面只允许空白）—— 不会命中字符串内部的 //
    .replace(/^[ \t]*\/\/[^\n]*/gm, '')
    // 独占行的块注释（整行只有 /* ... */）—— 不命中字符串内的跨行内容
    .replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*$/gm, '')
}

/**
 * 读取「容忍注释与尾逗号」的 JSON（tsconfig / biome 等带注释配置）
 *
 * 只剥 UTF-8 BOM、行级注释（见 stripLineComments）、尾逗号 —— **不得全局删 //**：
 * 全局替换会打挂含 // 的字符串字面量，整份降级成「未能静态解析」。
 * 行尾注释（值后同一行的 //）不做处理，交给 JSON.parse 失败时降级。
 * @param {string} p - 文件路径
 * @returns {Object|null}
 */
function readJsonLoose (p) {
  try {
    if (!fs.existsSync(p)) return null
    let text = fs.readFileSync(p, 'utf-8')
    // 剥 UTF-8 BOM（Windows 编辑器常加，会导致 JSON.parse 直接失败）
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
    text = stripLineComments(text)
      // 尾逗号
      .replace(/,\s*([}\]])/g, '$1')
    return JSON.parse(text)
  } catch (e) { return null }
}

/**
 * 安全读文本文件，失败返回 null
 * @param {string} p - 文件路径
 * @returns {string|null}
 */
function safeRead (p) {
  try {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf-8')
  } catch (e) { /* 读取失败由调用方降级 */ }
  return null
}

/**
 * 取当前 HEAD（取不到返回空串，meta.yaml 里 hash 留空）
 * @returns {string} 40 位 commit hash 或 ''
 */
function gitHead () {
  try {
    return execSync('git rev-parse HEAD', { cwd: PROJECT_ROOT, encoding: 'utf-8', timeout: 5000 }).trim()
  } catch (e) { return '' }
}

/**
 * Markdown 表格单元转义（命令里可能含 |，会破坏表格）
 * @param {string} s - 原文
 * @returns {string} 转义后单元格
 */
function escapeCell (s) {
  return String(s).replace(/\|/g, '\\|')
}

// ─── 项目画像 ──────────────────────────────────────────────────

/**
 * 推断项目类型
 * 依据：目录结构 + 关键文件，按优先级探测
 * @returns {'frontend'|'plugin'|'backend'|'library'}
 */
function inferProjectType () {
  // 插件：存在 plugin.json / .claude-plugin / skills 目录
  if (fs.existsSync(path.join(PROJECT_ROOT, 'plugin.json')) ||
      fs.existsSync(path.join(PROJECT_ROOT, '.claude-plugin'))) return 'plugin'

  // 前端：存在 src/ + package.json 且含 vue/react 依赖
  const pkg = readJson(path.join(PROJECT_ROOT, 'package.json'))
  if (fs.existsSync(path.join(PROJECT_ROOT, 'src')) && pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
    if (deps.vue || deps.react) return 'frontend'
  }

  // 后端：有 server/ 或 src/ 含 service/controller（强信号，先于 library 判断）
  if (fs.existsSync(path.join(PROJECT_ROOT, 'server')) ||
      fs.existsSync(path.join(PROJECT_ROOT, 'src', 'service')) ||
      fs.existsSync(path.join(PROJECT_ROOT, 'src', 'controller'))) return 'backend'

  // 库：存在 src/ 但无前端框架，且 package.json 有 main/exports
  if (pkg && (pkg.main || pkg.exports) && !pkg.scripts?.dev) return 'library'

  // 兜底：有 src/ 就按 frontend 处理（兼容旧行为），否则 library
  return fs.existsSync(path.join(PROJECT_ROOT, 'src')) ? 'frontend' : 'library'
}

/**
 * 判断 cwd 自身是否就是插件根（plugin 自根修复）
 * 判据：cwd 有 plugin.json，或同时有 .claude-plugin/ 与 agents/
 * （只有 .claude-plugin 而无 agents/ 的市场仓根不成立，仍按 plugins/<子目录> 下探）
 * @returns {boolean}
 */
function isPluginSelfRoot () {
  return fs.existsSync(path.join(PROJECT_ROOT, 'plugin.json')) ||
    (fs.existsSync(path.join(PROJECT_ROOT, '.claude-plugin')) &&
      fs.existsSync(path.join(PROJECT_ROOT, 'agents')))
}

/**
 * 推断源码根目录
 * @param {string} projectType - 项目类型
 * @returns {string} 相对 PROJECT_ROOT 的源码根（统一前向斜杠，避免 YAML 转义问题）
 */
function inferSourceRoot (projectType) {
  let result
  switch (projectType) {
    case 'plugin': {
      // 自根修复：cwd 自身就是插件根（否则在插件根目录运行会误判 domains 为空）
      if (isPluginSelfRoot()) { result = '.'; break }
      // 插件：找 plugins/ 下的第一个子目录，或 .claude-plugin 所在目录
      const pluginsDir = path.join(PROJECT_ROOT, 'plugins')
      if (fs.existsSync(pluginsDir)) {
        const subs = fs.readdirSync(pluginsDir).filter(d => fs.statSync(path.join(pluginsDir, d)).isDirectory())
        if (subs.length > 0) { result = path.join('plugins', subs[0]); break }
      }
      result = 'plugins'
      break
    }
    case 'backend':
      result = fs.existsSync(path.join(PROJECT_ROOT, 'server')) ? 'server' : 'src'
      break
    case 'frontend':
    case 'library':
    default:
      result = 'src'
      break
  }
  // 统一前向斜杠（Windows path.join 会产生 \，YAML 里 \ 是转义符）
  return toSlash(result)
}

// ─── 域扫描 ──────────────────────────────────────────────────

/** 非知识域的目录名（第三方依赖/样式/纯规则等，不应作为检索域） */
const NON_DOMAIN_DIRS = new Set([
  'vendor', 'node_modules', 'dist', 'output-styles', 'rules',
  'assets', 'public', 'static', 'test', 'tests', '__tests__', 'coverage'
])

/**
 * 按项目类型扫描真实域（替代硬编码 DOMAINS）
 * @param {string} projectType - 项目类型
 * @param {string} sourceRoot - 源码根
 * @returns {string[]} 域 id 列表
 */
function discoverDomains (projectType, sourceRoot) {
  const root = path.join(PROJECT_ROOT, sourceRoot)

  // 通用：扫描一级子目录，过滤隐藏目录、非目录、噪音目录
  const scanSubDirs = (dir) => {
    if (!fs.existsSync(dir)) return []
    try {
      return fs.readdirSync(dir)
        .filter(d => !d.startsWith('.') && !d.startsWith('_'))
        .filter(d => !NON_DOMAIN_DIRS.has(d))
        .filter(d => fs.statSync(path.join(dir, d)).isDirectory())
    } catch (e) { return [] }
  }

  switch (projectType) {
    case 'plugin': {
      // 插件：功能模块 = 一级子目录（agents/commands/scripts/skills/hooks 等）
      const dirs = scanSubDirs(root)
      const result = []
      for (const d of dirs) {
        if (d === 'scripts') {
          // scripts 有子结构时拆分，但合并 lib+services 为 core，其余独立
          const sub = scanSubDirs(path.join(root, 'scripts'))
          if (sub.length > 0) {
            const coreParts = sub.filter(s => s === 'lib' || s === 'services')
            const others = sub.filter(s => s !== 'lib' && s !== 'services')
            if (coreParts.length > 0) result.push('scripts-core')
            for (const s of others) result.push(`scripts-${s}`)
          } else {
            result.push('scripts')
          }
        } else {
          result.push(d)
        }
      }
      return result.sort()
    }

    case 'backend': {
      // 后端：优先 service 下的二级目录（order/user/payment 等业务域）
      const serviceDirs = scanSubDirs(path.join(root, 'service'))
      if (serviceDirs.length > 0) return serviceDirs.sort()
      // 兜底：src 下的一级目录
      return scanSubDirs(root).sort()
    }

    case 'frontend': {
      // 前端：扫描 views/pages 下的一级目录 → 业务域
      for (const viewDir of ['views', 'pages']) {
        const dirs = scanSubDirs(path.join(root, viewDir))
        if (dirs.length > 0) return dirs.sort()
      }
      // 兜底：src 下的一级目录
      return scanSubDirs(root).sort()
    }

    case 'library': {
      // 库：扫描 src 下的一级目录（功能包）
      return scanSubDirs(root).sort()
    }

    default:
      return []
  }
}

/**
 * 按项目类型返回文档模板集（5 类通用切面 + 项目类型特有切面）
 * 运行时会对每个声明模板做文件存在性检查（缺失 → warning），保证宣称为真
 * @param {string} projectType - 项目类型
 * @returns {string[]} 模板名列表（不含 .template.md 后缀）
 */
function selectTemplates (projectType) {
  // 通用切面：所有项目类型共有
  const common = ['overview', 'architecture', 'config', 'conventions', 'pitfalls', 'log']

  // 项目类型特有切面
  const specific = {
    frontend: ['pages', 'api', 'store'],
    backend: ['routes', 'api', 'models'],
    plugin: ['entry-files', 'schemas', 'commands'],
    library: ['public-api', 'usage']
  }

  return [...common, ...(specific[projectType] || [])]
}

// ─── 技术栈事实抽取（纯 fs，零依赖，可复现） ──────────────────────

/**
 * SUMMARY 表格「缺失措辞」唯一信源
 *
 * 为什么文案集中在此：missing[] 只存维度 key（runtime / pkgManager / styles …），
 * 措辞在 formatStackSummary 渲染时按 key 映射 —— 避免措辞硬编码进抽取逻辑，
 * 也保证「没查到」与「不存在」在各维度措辞统一、每个缺失维度都显式成行（不整行消失）。
 */
const STACK_MISSING_TEXT = {
  language: '未声明（无 tsconfig / jsconfig / package.json#type）',
  runtime: '未声明（无 engines / .nvmrc / tsconfig / jsconfig target）',
  pkgManager: '未发现锁文件（依赖不可复现）',
  styles: '未识别样式方案（依赖与配置文件均无命中）',
  prodDeps: '无 dependencies',
  devDeps: '无 devDependencies',
  commands: '无 scripts',
  env: '未检测到可静态解析的环境配置（无 vite.config.* / .env*.example）',
  targets: '未声明浏览器目标',
  aliases: '未配置别名'
}

/**
 * 合并 package.json 的 dependencies 与 devDependencies
 * @param {Object|null} pkg - package.json 对象
 * @returns {Object} 名 → 版本 range 的映射
 */
function listPkgDeps (pkg) {
  if (!pkg) return {}
  return { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
}

/**
 * 从 tsconfig / jsconfig 的 compilerOptions.paths 静态读取路径别名
 * @param {string} p - tsconfig.json / jsconfig.json 路径
 * @returns {string[]} 形如 "@ -> src (tsconfig.json)" 的别名事实行
 */
function extractAliasFromTsconfig (p) {
  const cfg = readJsonLoose(p)
  if (!cfg || !cfg.compilerOptions || !cfg.compilerOptions.paths) return []
  const out = []
  for (const [k, v] of Object.entries(cfg.compilerOptions.paths)) {
    const target = Array.isArray(v) ? v[0] : v
    if (typeof target !== 'string') continue
    // 通配星号与紧邻的尾斜杠一并去掉，渲染成方案 2.1 示例的「@ -> src」形态
    // （`"@/*": ["src/*"]` 只去掉 * 会得到「@/ -> src/」，可读性差且与示例不符）
    const from = k.replace(/\/?\*$/, '')
    const to = target.replace(/\/?\*$/, '').replace(/\/$/, '')
    out.push(`${from} -> ${to} (${path.basename(p)})`)
  }
  return out
}

/**
 * 从 vite.config.* 静态读取路径别名（读不到就不写，不猜）
 * 支持 `{ '@': path.resolve(__dirname, 'src') }` 与 `{ find: '@', replacement: ... }` 两种写法
 * @returns {string[]} 形如 "@ -> src (vite.config.js)" 的别名事实行
 */
function extractAliasFromViteConfig () {
  const out = []
  for (const name of ['vite.config.js', 'vite.config.ts', 'vite.config.mjs']) {
    const p = path.join(PROJECT_ROOT, name)
    const text = safeRead(p)
    if (text == null) continue
    // 只在 alias 块内做匹配，避免误伤配置其它部分的同形对象
    const blockMatch = text.match(/alias\s*:\s*[[{]([\s\S]*?)\n\s*[}\]]/)
    const block = blockMatch ? blockMatch[1] : ''
    if (!block) continue
    // 对象式: '@': path.resolve(__dirname, 'src') / '@': './src'
    const objRe = /['"]([\w$@/-]+)['"]\s*:\s*(?:path\.resolve\(\s*[^,()]+,\s*)?['"]([^'"]+)['"]/g
    let m
    while ((m = objRe.exec(block)) !== null) out.push(`${m[1]} -> ${m[2]} (${name})`)
    // 数组式: { find: '@', replacement: path.resolve(__dirname, 'src') }
    const findRe = /find\s*:\s*['"]([^'"]+)['"][\s\S]{0,120}?replacement\s*:\s*(?:path\.resolve\(\s*[^,()]+,\s*)?['"]([^'"]+)['"]/g
    while ((m = findRe.exec(block)) !== null) out.push(`${m[1]} -> ${m[2]} (${name})`)
  }
  return out
}

/**
 * 为 package.json 脚本命令追加语义标注
 *
 * 规则（方案 §5.2 #3）：`test*` 含 vite build/webpack/rollup → 「构建，非测试」；
 * 含 vitest/jest/node --test/playwright → 「测试」；`lint*` 含 lint-staged → 「仅暂存区」
 * 并给出全仓命令（找 lint:all，否则给 eslint .）。
 *
 * 为什么标注只加在后缀括号里：命令原文是脚本事实（SUMMARY 层），改写原文会让
 * 行级 diff 失效；语义标注是判断，必须括起以与原文区分（原文照抄、可复制执行）。
 *
 * @param {string} name - 脚本名（如 test / test:unit / lint）
 * @param {string} cmd - 脚本命令原文
 * @param {Object} [scripts] - package.json 的 scripts 全表（用于找全仓 lint 命令）
 * @returns {string} 形如 `（构建，非测试）` 的标注串；无需标注返回 ''
 */
function annotateCommand (name, cmd, scripts) {
  const notes = []
  // test* 命令里跑的其实是构建器 → 点破「名为 test 实为构建」（防 Agent 拿它当测试命令）
  if (/^test/.test(name) && /vite build|webpack|rollup/.test(cmd)) {
    notes.push('构建，非测试')
  } else if (/vitest|jest|node --test|playwright/.test(cmd)) {
    // 真正的测试运行器（不限 test* 命名，如 unit: node --test 也要认）
    notes.push('测试')
  }
  // lint 只查暂存区 → 附全仓脚本名，避免「lint 通过」只是查了暂存文件的错觉。
  // 只给脚本名不展开命令原文 —— scripts 全量行里已单列 lint:all，展开会同一命令出现两次
  if (/^lint/.test(name) && cmd.includes('lint-staged')) {
    notes.push(scripts && scripts['lint:all'] ? '仅暂存区；全仓: lint:all' : '仅暂存区')
  }
  return notes.length ? `（${notes.join('；')}）` : ''
}

/**
 * 抽取「环境与配置」维度（纯 fs 静态扫描）
 *
 * 只抽**可静态解析**项：vite.config.* 的 envDir / server.proxy 的 key / build.outDir、
 * package.json scripts 里的 --mode 全集、.env*.example 的 key。
 * 表达式类（`sourcemap: !isProd`、`legacy({...})` 条件挂载）**明确归为不可静态解析**，
 * 写进 unparsed（渲染成「未能静态解析（<原文片段>）」）—— 不承诺抽取、也不写「未配置」。
 *
 * proxy key 的抽取方式：在 `proxy: { … }` 块内按「字符串 key + 花括号深度 == 0」位置感知匹配
 * （配引号感知的花括号配平），兼容单行 / 多行两种写法；
 * 嵌套对象里的 target / changeOrigin 在 depth>=1，天然不会被误抽成代理前缀。
 *
 * @param {Object|null} scripts - package.json 的 scripts 表（无 package.json 时为 null）
 * @returns {{configFile: string, envDir: string, outDir: string, proxyPrefixes: string[],
 *   sourcemap: string, modes: string[], envExampleKeys: string[],
 *   unparsed: Array<{field: string, snippet: string}>}} 环境与配置事实
 */
function discoverEnvConfig (scripts) {
  const result = {
    configFile: '',
    envDir: '',
    outDir: '',
    proxyPrefixes: [],
    sourcemap: '',
    modes: [],
    envExampleKeys: [],
    unparsed: []
  }

  // 1) scripts 里的 --mode 全集（不依赖 vite.config，任何构建器都适用）
  if (scripts) {
    const seen = new Set()
    for (const cmd of Object.values(scripts)) {
      if (typeof cmd !== 'string') continue
      const re = /--mode[ =]([\w.-]+)/g
      let m
      while ((m = re.exec(cmd)) !== null) seen.add(m[1])
    }
    result.modes = [...seen]
  }

  // 2) .env*.example 的 key（存在即事实，多文件去重合并）
  let rootFiles = []
  try { rootFiles = fs.readdirSync(PROJECT_ROOT) } catch (e) { rootFiles = [] }
  for (const f of rootFiles) {
    if (!/^\.env[^/]*\.example$/.test(f)) continue
    const text = safeRead(path.join(PROJECT_ROOT, f))
    if (text == null) continue
    for (const line of text.split(/\r?\n/)) {
      const kv = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)
      if (kv && !result.envExampleKeys.includes(kv[1])) result.envExampleKeys.push(kv[1])
    }
  }

  // 3) vite.config.* 的可静态解析字段（同族只取第一个命中的配置文件；先剥行注释防假事实）
  for (const name of ['vite.config.js', 'vite.config.ts', 'vite.config.mjs']) {
    const raw = safeRead(path.join(PROJECT_ROOT, name))
    if (raw == null) continue
    const text = stripLineComments(raw)
    result.configFile = name
    const envDir = text.match(/envDir\s*:\s*['"]([^'"]+)['"]/)
    if (envDir) result.envDir = envDir[1]
    const outDir = text.match(/outDir\s*:\s*['"]([^'"]+)['"]/)
    if (outDir) result.outDir = outDir[1]
    // sourcemap：字面量（true/false/'inline'）可解析；表达式（如 !isProd）明确不可
    const sm = text.match(/sourcemap\s*:\s*([^,\n}]+)/)
    if (sm) {
      const val = sm[1].trim()
      if (/^(?:true|false|['"][^'"]+['"])$/.test(val)) result.sourcemap = val.replace(/^['"]|['"]$/g, '')
      else result.unparsed.push({ field: 'sourcemap', snippet: val })
    }
    // legacy(...) 的 targets 通常挂在条件表达式上（needLegacy && legacy({targets})），一律不可静态解析
    if (/\blegacy\s*\(/.test(text)) result.unparsed.push({ field: 'legacy', snippet: '条件表达式' })
    // proxy key：块内 depth-0 的字符串 key（嵌套的 target/changeOrigin 在 depth>=1，不收）
    const pm = text.match(/\bproxy\s*:\s*\{/)
    if (pm) {
      // 引号感知的花括号配平：跨过字符串字面量里的 { }，找到 proxy 块边界
      let i = pm.index + pm[0].length
      let depth = 1
      let quote = null
      while (i < text.length && depth > 0) {
        const ch = text[i]
        if (quote) {
          if (ch === '\\') { i += 2; continue }
          if (ch === quote) quote = null
        } else if (ch === '\'' || ch === '"' || ch === '`') {
          quote = ch
        } else if (ch === '{') {
          depth++
        } else if (ch === '}') {
          depth--
        }
        i++
      }
      const block = depth === 0 ? text.slice(pm.index + pm[0].length, i - 1) : ''
      // 块内逐字符扫深度 + 引号字符串：depth-0 处「字符串后紧跟 :」即代理前缀 key
      // （用位置深度而非行首匹配 —— 单行写法 `{'/a': {...}, '/b': {...}}` 的第二个 key 也能抽到；
      //   嵌套对象内的 'target'/'changeOrigin' 在 depth>=1，天然不收）
      let d = 0
      let k = 0
      while (k < block.length) {
        const ch = block[k]
        if (ch === '{') { d++; k++; continue }
        if (ch === '}') { d--; k++; continue }
        if (ch === '\'' || ch === '"') {
          // 扫到字符串结尾（处理转义）
          let j = k + 1
          while (j < block.length && block[j] !== ch) {
            if (block[j] === '\\') j++
            j++
          }
          // depth-0 且字符串后紧跟 : → 是 key；值字符串（后面不是 :）不收
          if (d === 0 && /^\s*:/.test(block.slice(j + 1, j + 8))) {
            const key = block.slice(k + 1, j)
            if (!result.proxyPrefixes.includes(key)) result.proxyPrefixes.push(key)
          }
          k = j + 1
          continue
        }
        k++
      }
    } else {
      // proxy 字段**存在但不是字面量块**（如 vite 官方写法 `proxy: proxyConf` 引外部变量）
      // → 归「不可静态解析」，**不是「未配置」**（formatEnvCell 不得再叠加 代理=未配置）
      const pv = text.match(/\bproxy\s*:\s*([^\s,}]+)/)
      if (pv) result.unparsed.push({ field: '代理', snippet: '非字面量' })
    }
    break
  }
  return result
}

/**
 * 抽取 requirements.txt 的依赖行（非 JS 生态，全量、去注释与选项行）
 * @returns {string[]} `name 版本约束` 形式（无约束时只有 name）
 */
function extractRequirementDeps () {
  const text = safeRead(path.join(PROJECT_ROOT, 'requirements.txt'))
  if (text == null) return []
  const out = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    // # 注释、-r/-e 等选项行不是依赖
    if (!line || line.startsWith('#') || line.startsWith('-')) continue
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*([=<>~!].*)?$/)
    if (m) out.push(m[2] ? `${m[1]} ${m[2]}` : m[1])
  }
  return out
}

/**
 * 抽取 pom.xml 的全部 artifactId（非 JS 生态，全量）
 * @returns {string[]} artifactId 列表
 */
function extractPomDeps () {
  const text = safeRead(path.join(PROJECT_ROOT, 'pom.xml'))
  if (text == null) return []
  const out = []
  const re = /<artifactId>([^<]+)<\/artifactId>/g
  let m
  while ((m = re.exec(text)) !== null) out.push(m[1])
  return out
}

/**
 * 抽取项目技术栈事实（三类依赖全量导出，不猜角色）
 *
 * 设计原则（方案 §三）：脚本产事实全集、不产归类 —— 依赖按 dependencies /
 * devDependencies / optionalDependencies 全量进摘要（白名单必然漏抽 vant 这类高影响依赖），
 * 归类判断归 ROLES（AI 写、脚本校验）。每个维度缺失时 missing[] 记维度 key，
 * 措辞由 STACK_MISSING_TEXT 在渲染时映射（缺失必须显式，禁止整行消失）。
 *
 * 取值维度：language（package.json#type + tsconfig/jsconfig 存在性）、
 * runtime（engines / .nvmrc / .node-version / tsconfig+jsconfig target / pyproject / go.mod）、
 * pkgManager（锁文件优先级 pnpm > yarn > bun > npm > go.sum > poetry）、
 * prodDeps / devDeps / optionalDeps（全量，机制型包前置）、styles（依赖名命中）、
 * commands（scripts 全量 + annotateCommand 语义标注）、env（discoverEnvConfig）、
 * aliases（tsconfig/jsconfig/vite 静态可读）、targets（browserslist）。
 *
 * @returns {{language: string, runtime: string[], pkgManager: string, prodDeps: string[],
 *   devDeps: string[], optionalDeps: string[], styles: string[], commands: string[],
 *   env: Object, aliases: string[], targets: string, missing: string[], evidence: Object}}
 *   技术栈事实；evidence 为各维度证据文件映射（供表格「证据」列）
 */
function discoverTechStack () {
  const pkg = readJson(path.join(PROJECT_ROOT, 'package.json'))
  const deps = listPkgDeps(pkg)
  const facts = {
    language: '',
    runtime: [],
    pkgManager: '',
    prodDeps: [],
    devDeps: [],
    optionalDeps: [],
    styles: [],
    commands: [],
    env: null,
    aliases: [],
    targets: '',
    missing: [],
    evidence: {}
  }

  // 1) 语言 / 模块（package.json#type + TypeScript 三源判定；jsconfig 不参与语言判定）
  // 为什么 jsconfig 不算 TypeScript 信号：它是 **JS 项目**的 TS 语法配置（只贡献别名 / target），
  // 写成「TypeScript」是假事实 —— 下游 Agent 会据此写 .ts 文件（假事实比缺失更危险）。
  // TypeScript 三源：依赖含 typescript > 存在 tsconfig.json > src 下有 .ts/.tsx 源文件（取第一个命中）。
  const langParts = []
  const langEvi = []
  if (pkg) {
    langParts.push(pkg.type ? `JavaScript (type=${pkg.type})` : 'JavaScript（package.json 未声明 type）')
    langEvi.push('package.json#type')
  }
  let hasTsSource = false
  if (fs.existsSync(path.join(PROJECT_ROOT, 'src'))) {
    try {
      hasTsSource = fs.readdirSync(path.join(PROJECT_ROOT, 'src')).some(f => /\.tsx?$/.test(f))
    } catch (e) { /* 目录不可读按无 TS 源处理 */ }
  }
  const hasTsconfig = fs.existsSync(path.join(PROJECT_ROOT, 'tsconfig.json'))
  if (deps.typescript || hasTsconfig || hasTsSource) {
    langParts.push('TypeScript')
    langEvi.push(deps.typescript ? 'package.json#typescript' : (hasTsconfig ? 'tsconfig.json' : 'src 下 .ts/.tsx 文件'))
  } else if (pkg && fs.existsSync(path.join(PROJECT_ROOT, 'jsconfig.json'))) {
    // 纯 JS + jsconfig：语言仍是 JavaScript，jsconfig 只作为「别名 / target」事实列出
    langParts.push('jsconfig.json（别名 / target）')
    langEvi.push('jsconfig.json')
  }
  if (langParts.length > 0) {
    facts.language = langParts.join(' · ')
    facts.evidence.language = langEvi.join(' · ')
  } else {
    facts.missing.push('language')
  }

  // 2) 运行时（jsconfig.target 纳入 —— 实测项目 jsconfig 有 target 却抽不到，漏的是数据源）
  let nodeDeclared = false
  const runtimeEvi = []
  if (pkg && pkg.engines && pkg.engines.node) {
    facts.runtime.push(`Node ${pkg.engines.node} (package.json#engines)`)
    runtimeEvi.push('package.json#engines')
    nodeDeclared = true
  }
  const nvmrc = safeRead(path.join(PROJECT_ROOT, '.nvmrc')) || safeRead(path.join(PROJECT_ROOT, '.node-version'))
  if (nvmrc && nvmrc.trim()) {
    facts.runtime.push(`Node ${nvmrc.trim()} (.nvmrc)`)
    runtimeEvi.push('.nvmrc')
    nodeDeclared = true
  }
  if (deps.typescript) {
    facts.runtime.push(`TypeScript ${deps.typescript}`)
    runtimeEvi.push('package.json')
  }
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const cfg = readJsonLoose(path.join(PROJECT_ROOT, name))
    if (cfg && cfg.compilerOptions && cfg.compilerOptions.target) {
      // tsconfig → TS target；jsconfig 是 **JS 项目**的 TS 语法配置 → JS target，
      // 与语言行的判定口径一致（纯 JS 项目出现「TS target=」是假事实，会让下游写 .ts）
      const prefix = name === 'tsconfig.json' ? 'TS' : 'JS'
      facts.runtime.push(`${prefix} target=${cfg.compilerOptions.target} (${name})`)
      runtimeEvi.push(name)
    }
  }
  const pyproject = safeRead(path.join(PROJECT_ROOT, 'pyproject.toml'))
  if (pyproject) {
    const m = pyproject.match(/requires-python\s*=\s*["']([^"']+)["']/)
    if (m) {
      facts.runtime.push(`Python ${m[1]} (pyproject.toml)`)
      runtimeEvi.push('pyproject.toml')
    }
  }
  const goMod = safeRead(path.join(PROJECT_ROOT, 'go.mod'))
  if (goMod) {
    const m = goMod.match(/^go\s+(\d+(?:\.\d+)+)/m)
    if (m) {
      facts.runtime.push(`Go ${m[1]} (go.mod)`)
      runtimeEvi.push('go.mod')
    }
  }
  if (facts.runtime.length === 0) {
    facts.missing.push('runtime')
  } else {
    // JS 项目有其它运行时事实但 Node 版本无任何声明源 → 显式「Node 未声明」，不静默省略
    if (pkg && !nodeDeclared) facts.runtime.push('Node 未声明')
    facts.evidence.runtime = runtimeEvi.join(' · ')
  }

  // 3) 包管理器（锁文件优先级：pnpm > yarn > bun > npm > go.sum > poetry，同生态就近）
  let pkgManagerEvi = ''
  for (const [file, label] of [
    ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'],
    ['package-lock.json', 'npm'], ['go.sum', 'go modules'], ['poetry.lock', 'poetry']
  ]) {
    if (fs.existsSync(path.join(PROJECT_ROOT, file))) {
      facts.pkgManager = `${label} (${file})`
      pkgManagerEvi = file
      break
    }
  }
  if (!facts.pkgManager && pkg && pkg.packageManager) {
    facts.pkgManager = `${pkg.packageManager} (package.json#packageManager)`
    pkgManagerEvi = 'package.json#packageManager'
  }
  if (facts.pkgManager) facts.evidence.pkgManager = pkgManagerEvi
  else facts.missing.push('pkgManager')

  // 4) 样式方案（依赖名命中；只写「依赖名 + 版本」，方案判断归 ROLES —— 拿不准就不写归类）
  if (pkg) {
    const isStyleDep = (name) => {
      if (['tailwindcss', 'windicss', 'unocss', 'less', 'sass', 'node-sass', 'styled-components', 'autoprefixer'].includes(name)) return true
      return name.startsWith('sass-') || name.startsWith('less-') ||
        name.startsWith('postcss-') || name.startsWith('styled-components-') ||
        name.startsWith('@styled-components/')
    }
    for (const [name, ver] of Object.entries(deps)) {
      if (isStyleDep(name)) facts.styles.push(`${name} ${ver}`)
    }
    // 证据列在 pkg 存在时就要设置（含无命中场景）—— 否则缺失行会被渲染层整行跳过
    facts.evidence.styles = 'package.json'
    if (facts.styles.length === 0) facts.missing.push('styles')
  }

  // 5) 依赖全量导出（白名单必然漏抽，全量 + ROLES 角色表补偿信息密度）
  const depEntries = (obj) => Object.entries(obj || {}).map(([n, v]) => `${n} ${v}`)
  if (pkg) {
    facts.prodDeps = depEntries(pkg.dependencies)
    facts.devDeps = depEntries(pkg.devDependencies)
    facts.optionalDeps = depEntries(pkg.optionalDependencies)
    facts.evidence.devDeps = 'package.json#devDependencies'
    if (facts.optionalDeps.length > 0) facts.evidence.optionalDeps = 'package.json#optionalDependencies'
    if (facts.devDeps.length === 0) facts.missing.push('devDeps')
    // 机制型包（unplugin-* / plugin-* / @vitejs/*）在开发依赖里前置 ——
    // 它们决定「怎么写代码」（auto-import / 按需引入），是写码前必须知道的依赖
    if (facts.devDeps.length > 0) {
      const isMechanism = (entry) => /^unplugin-|^plugin-|^@vitejs\//.test(entry.split(' ')[0])
      facts.devDeps = [
        ...facts.devDeps.filter(isMechanism),
        ...facts.devDeps.filter(e => !isMechanism(e))
      ]
    }
  }
  // 非 JS 生态的依赖清单（requirements.txt / pom.xml）同样全量进生产依赖维度，不筛白名单
  const reqDeps = extractRequirementDeps()
  const pomDeps = extractPomDeps()
  facts.prodDeps.push(...reqDeps, ...pomDeps)
  if (pkg && facts.prodDeps.length === 0) facts.missing.push('prodDeps')
  // 证据列只写**真实读到条目**的来源文件（requirements.txt / pom.xml 可能只有一个存在）
  const prodEvi = []
  if (pkg) prodEvi.push('package.json#dependencies')
  if (reqDeps.length > 0) prodEvi.push('requirements.txt')
  if (pomDeps.length > 0) prodEvi.push('pom.xml')
  if (prodEvi.length > 0) facts.evidence.prodDeps = prodEvi.join(' · ')

  // 6) 关键命令（scripts 全量原文 + 语义标注；原文照抄禁止改写）
  if (pkg) {
    facts.evidence.commands = 'package.json#scripts'
    const scripts = pkg.scripts || {}
    for (const [name, cmd] of Object.entries(scripts)) {
      if (typeof cmd !== 'string') continue
      facts.commands.push(`${name}=${cmd}${annotateCommand(name, cmd, scripts)}`)
    }
    if (facts.commands.length === 0) facts.missing.push('commands')
  }

  // 7) 环境与配置（只收可静态解析项；表达式类由 discoverEnvConfig 标「未能静态解析」）
  facts.env = discoverEnvConfig(pkg ? pkg.scripts : null)
  if (facts.env.configFile || facts.env.modes.length > 0 || facts.env.envExampleKeys.length > 0) {
    facts.evidence.env = [
      ...(facts.env.configFile ? [facts.env.configFile] : []),
      ...(facts.env.modes.length > 0 ? ['package.json#scripts --mode'] : []),
      ...(facts.env.envExampleKeys.length > 0 ? ['.env*.example'] : [])
    ].join(' · ')
  } else {
    facts.missing.push('env')
  }

  // 8) 路径别名（只收静态可读的，读不到不写）
  facts.aliases.push(
    ...extractAliasFromTsconfig(path.join(PROJECT_ROOT, 'tsconfig.json')),
    ...extractAliasFromTsconfig(path.join(PROJECT_ROOT, 'jsconfig.json')),
    ...extractAliasFromViteConfig()
  )
  if (facts.aliases.length === 0) facts.missing.push('aliases')

  // 9) 兼容目标（browserslist：package.json 或 .browserslistrc）
  const bRc = safeRead(path.join(PROJECT_ROOT, '.browserslistrc'))
  if (pkg && pkg.browserslist) {
    facts.targets = typeof pkg.browserslist === 'string'
      ? pkg.browserslist
      : Object.entries(pkg.browserslist).map(([env, v]) => `${env}: ${Array.isArray(v) ? v.join(' ') : v}`).join('; ')
    facts.evidence.targets = 'package.json#browserslist'
  } else if (bRc != null) {
    facts.targets = bRc.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).join(' ')
    facts.evidence.targets = '.browserslistrc'
  } else {
    facts.missing.push('targets')
  }

  return facts
}

/**
 * 渲染「环境与配置」单元格
 *
 * 字段级措辞分三档（维度行输出时字段不得静默消失）：
 *   - 字面量命中 → 原值（envDir=env / 代理 /live/ / outDir=dist）
 *   - 字段未配置 → 「未配置（+ 构建器默认值）」——「没配置」是事实，不是「解析失败」
 *   - 有值但解析不了（表达式 sourcemap: !isProd / proxy 引外部变量 / legacy 条件挂载）
 *     → 「未能静态解析（<原因/片段>）」
 * 无构建器配置文件但维度有内容（--mode / env 示例键）时，三个字段统一写
 * 「未能静态解析（无 vite/webpack 配置）」—— 不确定 ≠ 没配置。
 *
 * @param {Object} env - discoverEnvConfig() 的返回值
 * @returns {string} 单元格文案（` · ` 连接的字段串）
 */
function formatEnvCell (env) {
  const parts = []
  if (env.configFile) {
    parts.push(env.envDir ? `envDir=${env.envDir}` : 'envDir=未配置（默认项目根）')
    if (env.proxyPrefixes.length) {
      parts.push(`代理 ${env.proxyPrefixes.join(' ')}`)
    } else if (!env.unparsed.some(u => u.field === '代理')) {
      // proxy 归入 unparsed（引外部变量等）时不叠加「代理=未配置」（假事实）
      parts.push('代理=未配置')
    }
    parts.push(env.outDir ? `outDir=${env.outDir}` : 'outDir=未配置（默认 dist）')
    if (env.sourcemap) parts.push(`sourcemap=${env.sourcemap}`)
  } else {
    parts.push('envDir=未能静态解析（无 vite/webpack 配置）')
    parts.push('代理=未能静态解析（无 vite/webpack 配置）')
    parts.push('outDir=未能静态解析（无 vite/webpack 配置）')
  }
  for (const u of env.unparsed) parts.push(`${u.field}: 未能静态解析（${u.snippet}）`)
  if (env.modes.length) parts.push(`mode: ${env.modes.join('/')}`)
  if (env.envExampleKeys.length) parts.push(`env 示例键: ${env.envExampleKeys.join(' ')}`)
  return parts.join(' · ')
}

/**
 * 把技术栈事实渲染为 stack.md 的 SUMMARY 块（表格「类别 / 事实 / 证据」）
 *
 * 每个维度的缺失都必须显式成行（措辞唯一信源 STACK_MISSING_TEXT，missing[] 只存维度 key）；
 * **SUMMARY 不写生成时间** —— 日期每天变会让「无漂移不落盘」的幂等失效
 * （连续两次 refresh 必产生 diff），新鲜度由 meta.yaml 的 freshness 口径承载。
 *
 * @param {Object} stack - discoverTechStack() 的返回值
 * @returns {string[]} SUMMARY 行（Markdown 表格行）
 *
 * **跨模块耦合（勿单独改文案）**：读侧 `scripts/lib/kb-profile.js` 的
 * `compressStackSummary` 靠类别标签「生产依赖 / 开发依赖」丢弃依赖明细行 ——
 * 本函数的表格类别标签改文案时必须同步 kb-profile.js（方案 §4.2 有意重复，不新增共享模块）。
 */
function formatStackSummary (stack) {
  const evi = stack.evidence || {}
  const row = (cat, fact, evidence) => `| ${cat} | ${escapeCell(fact)} | ${evidence || '—'} |`
  // 缺失维度渲染 STACK_MISSING_TEXT 的显式措辞，证据列无命中时为 —
  const miss = (key) => STACK_MISSING_TEXT[key] || '未声明'
  const has = (key) => !stack.missing.includes(key)
  const lines = [
    '| 类别 | 事实 | 证据 |',
    '|------|------|------|'
  ]
  lines.push(row('语言 / 模块', has('language') ? stack.language : miss('language'), evi.language))
  lines.push(row('运行时', has('runtime') ? stack.runtime.join(' · ') : miss('runtime'), evi.runtime))
  lines.push(row('包管理器', has('pkgManager') ? stack.pkgManager : miss('pkgManager'), evi.pkgManager))
  // 样式 / 生产 / 开发依赖是 JS 生态维度（无 package.json 的非 JS 项目不适用，不渲染空行）
  if (evi.styles) lines.push(row('样式', has('styles') ? stack.styles.join(' · ') : miss('styles'), evi.styles))
  if (evi.prodDeps) lines.push(row('生产依赖', has('prodDeps') ? stack.prodDeps.join(' · ') : miss('prodDeps'), evi.prodDeps))
  if (evi.devDeps) lines.push(row('开发依赖', has('devDeps') ? stack.devDeps.join(' · ') : miss('devDeps'), evi.devDeps))
  if (stack.optionalDeps.length) lines.push(row('可选依赖', stack.optionalDeps.join(' · '), evi.optionalDeps))
  if (evi.commands) lines.push(row('命令（原文）', has('commands') ? stack.commands.join(' · ') : miss('commands'), evi.commands))
  lines.push(row('环境与配置', has('env') ? formatEnvCell(stack.env) : miss('env'), evi.env))
  lines.push(row('兼容目标', has('targets') ? stack.targets : miss('targets'), evi.targets))
  // 路径别名的证据从各别名串自带的 (来源文件) 后缀归并
  const aliasEvi = [...new Set(stack.aliases.map(a => (a.match(/\(([^)]+)\)\s*$/) || [])[1]).filter(Boolean))].join(' · ')
  lines.push(row('路径别名', has('aliases') ? stack.aliases.join(' · ') : miss('aliases'), aliasEvi))
  return lines
}

// ─── ROLES 判断层（AI 写、脚本校验不重写，方案 §4.1 / §5.3） ────

/**
 * ROLES 块默认骨架（2 行角色占位 + 必须/禁止/待确认 5 条 [TODO]，首次生成 / 旧库迁移时填入）
 *
 * **跨模块耦合（勿单独改文案）**：读侧 `scripts/lib/kb-profile.js` 的
 * `isRolesEffective` 靠表头 `| 角色 |` 锚定表格结构行、靠 `[TODO`/`<TODO` 占位判定骨架，
 * `orderRolesForInjection` 靠行首 `- 必须：` / `- 禁止：` / `- 待确认：`（中文全角冒号）
 * 做注入优先级重排 —— 本骨架的表头 / 清单行前缀 / 占位形态改文案时必须同步 kb-profile.js。
 */
const ROLES_SKELETON = [
  '| 角色 | 选型 | 依据 |',
  '|------|------|------|',
  '| [TODO: 角色] | [TODO: 依赖与版本] | [TODO: 文件 标识符] |',
  '| [TODO: 角色] | [TODO: 依赖与版本] | [TODO: 文件 标识符] |',
  '',
  '- 必须：[TODO]',
  '- 必须：[TODO]',
  '- 禁止：[TODO]',
  '- 禁止：[TODO]',
  '- 待确认：[TODO]'
].join('\n')

/**
 * 抽出既有 stack.md 的 ROLES 块正文（AI 判断层，存在即保留）
 *
 * 与 kb-profile.js 的 extractRolesBlock 是**有意的重复**（skill 自包含要求，
 * 见 MARK_* 处的同步提醒）：文案必须逐字一致，改动时交叉引用方案 §4.2。
 *
 * @param {string|null} content - 既有 stack.md 内容
 * @returns {string|null} 块正文；无块返回 null
 */
function extractRolesBlock (content) {
  if (content == null) return null
  const m = content.match(/<!-- ROLES:START -->\r?\n([\s\S]*?)<!-- ROLES:END -->/)
  return m ? m[1].replace(/\r?\n$/, '') : null
}

/**
 * 生成 / 保留 stack.md 的 ROLES 块（存在即原样保留，骨架只在缺失时生成）
 *
 * 为什么存在即保留：ROLES 是 AI 判断层，脚本重写会冲掉 AI 刚填的角色映射；
 * 校验（validateRoles）只出 warning，不改内容。
 *
 * **跨模块耦合（勿单独改文案）**：骨架形态（表头 / `- 必须：` 等清单行 / `[TODO]` 占位）
 * 与读侧 `scripts/lib/kb-profile.js` 的 `isRolesEffective` / `orderRolesForInjection`
 * 耦合，改文案需同步 kb-profile.js（见 ROLES_SKELETON 处的详细说明）。
 *
 * @param {string|null} oldContent - 既有 stack.md 内容
 * @returns {string} ROLES 块正文
 */
function buildRolesBlock (oldContent) {
  const existing = extractRolesBlock(oldContent)
  return existing != null ? existing : ROLES_SKELETON
}

/**
 * 校验单条 ROLES「依据」（支持含空格路径，不无脑按首个空格切分）
 *
 * 匹配顺序：① 整串先当路径试（存在即通过 —— Windows 含空格路径常见）；
 * ② 失败再按**最后一个**空格切 `<文件> <标识符>`（保留文件名完整性）；
 * ③ 绝对路径不做切分（切了必假）。
 * @param {string} p - 单条依据原文（已 trim）
 * @returns {string|null} 校验失败的 issue 文案；通过返回 null
 */
function checkRoleEvidence (p) {
  const lastSp = p.lastIndexOf(' ')
  // 单 token 或绝对路径：整串当路径
  if (lastSp === -1 || path.isAbsolute(p)) {
    const abs = path.isAbsolute(p) ? p : path.join(PROJECT_ROOT, p)
    return fs.existsSync(abs) ? null : `依据目录不存在: ${p}`
  }
  // 先整串当相对路径试（含空格路径），存在即通过
  if (fs.existsSync(path.join(PROJECT_ROOT, p))) return null
  // 再按最后一个空格切 `<文件> <标识符>`，校验文件存在且全文含标识符
  const file = p.slice(0, lastSp).trim()
  const ident = p.slice(lastSp + 1).trim()
  const text = safeRead(path.join(PROJECT_ROOT, file))
  if (text == null || !text.includes(ident)) return `依据未在文件中找到: ${p}`
  return null
}

/**
 * 校验 ROLES 块的判断是否锚定在文件事实上（方案 §5.3，只 warning 不阻断）
 *
 * 六条规则：
 *   ① 角色表「选型」列 / 必须/禁止行里出现的依赖名必须存在于依赖集
 *     （大小写不敏感、可省版本；精确匹配为主，另允许两种**受控**宽松 ——
 *      token 是依赖名的段（以 - 或 / 分隔，auto-import ↔ unplugin-auto-import）、
 *      scoped 包省略 scope（core ↔ @vueuse/core））
 *   ② 「依据」形如 `<文件> <标识符>` → 文件存在且全文含该标识符
 *   ③ 「依据」是目录路径 → 目录存在
 *   ④ 必须 / 禁止条数为 0
 *   ⑤ 仍有 `<TODO>` 占位（非失败，供 SKILL 提示补写）
 *   ⑥ ROLES 块缺失（旧库提示跑 --refresh-profile）
 *
 * 前三条是「AI 写、AI 读」自证循环的**唯一独立锚点**：ROLES 的每条判断都要能
 * 指到一个真实存在的依赖 / 文件 / 标识符 / 目录。校验失败不阻断（warning + JSON 字段）。
 *
 * @param {string} stackDocContent - 构建后的完整 stack.md 内容
 * @param {string[]} depNames - 当前依赖全集（package.json 四段 + requirements / pom）
 * @returns {{issues: string[], stale: string[]}} issues 为 warning 文案；
 *   stale 为 ROLES 引用但已不在依赖集的依赖名（--refresh-profile 的 staleRoles 数据源）
 */
function validateRoles (stackDocContent, depNames) {
  const issues = []
  const stale = []
  const block = extractRolesBlock(stackDocContent)
  if (block == null) {
    issues.push('未生成 ROLES 块（旧库请跑 --refresh-profile）')
    return { issues, stale }
  }
  const depSet = new Set(depNames.map(d => String(d).toLowerCase()))
  // 依赖「存在」的判定（精确匹配依赖名，宽松只保留两种受控形态 ——
  // 子串匹配会把 preact 当成 react 存在的证据，让漏报蒙混过关）：
  //   ① token 出现在依赖名的段边界上（以 - 或 / 分隔，如 auto-import ↔ unplugin-auto-import）
  //   ② scoped 包省略 scope（@vueuse/core ↔ core）
  const atBoundary = (d, s) => {
    if (d === s) return true
    let i = d.indexOf(s)
    while (i !== -1) {
      const beforeOk = i === 0 || d[i - 1] === '-' || d[i - 1] === '/'
      const after = i + s.length
      const afterOk = after === d.length || d[after] === '-' || d[after] === '/'
      if (beforeOk && afterOk) return true
      i = d.indexOf(s, i + 1)
    }
    return false
  }
  const depExists = (t) => {
    const s = t.toLowerCase()
    if (depSet.has(s)) return true
    // token 自身是 scoped 名时，也用其裸名试（@vueuse/core ↔ 依赖集里的 core）
    const bare = s.startsWith('@') && s.includes('/') ? s.slice(s.indexOf('/') + 1) : null
    if (bare && depSet.has(bare)) return true
    for (const d of depSet) {
      if (atBoundary(d, s)) return true
      if (bare && atBoundary(d, bare)) return true
    }
    return false
  }
  // 路径 / 文件形态的 token 不算依赖引用（src/api、vite.config.js 等）
  const looksLikePath = (t) => t.includes('\\') ||
    /^(\.{1,2}\/|src\/|tests?\/|node_modules\/)/.test(t) ||
    /\.(js|ts|mjs|cjs|jsx|tsx|vue|json|ya?ml|md)$/.test(t)
  const checkToken = (token) => {
    if (/^todo$/i.test(token)) return
    if (token.length < 2 || looksLikePath(token) || depExists(token)) return
    issues.push(`引用了不存在的依赖: ${token}`)
    if (!stale.includes(token)) stale.push(token)
  }

  // ① 角色表：选型列的依赖名 + 依据列的「文件 + 标识符」/ 目录路径
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line.startsWith('|')) continue
    const cells = line.slice(1, -1).split('|').map(c => c.trim())
    if (cells.length < 3 || cells[0] === '角色' || /^-{2,}$/.test(cells[0])) continue
    // 选型列含 TODO 占位时是骨架行，不做依赖校验
    if (!cells[1].includes('TODO')) {
      for (const m of cells[1].matchAll(/[a-z@][a-z0-9@/._-]*/gi)) checkToken(m[0])
    }
    // 依据列：`<文件> <标识符>`、目录路径或含空格路径；多依据用 ;/； 分隔逐一校验
    const evidence = cells[2]
    if (!evidence || evidence.includes('TODO')) continue
    for (const part of evidence.split(/[;；]/)) {
      const p = part.trim()
      if (!p || p.includes('TODO')) continue
      const issue = checkRoleEvidence(p)
      if (issue) issues.push(issue)
    }
  }
  // ② 必须/禁止行：反引号项 + 连字符/scoped 形态的裸依赖名
  let mustForbidCount = 0
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^-\s*(?:必须|禁止)\s*[:：]/.test(line)) continue
    mustForbidCount++
    const candidates = [...line.matchAll(/`([^`]+)`/g)].map(m => m[1].trim())
    for (const m of line.matchAll(/@[a-z0-9-]+\/[a-z0-9._-]+|[a-z][a-z0-9]*(?:-[a-z0-9._]+)+/gi)) candidates.push(m[0])
    for (const c of candidates) checkToken(c)
  }
  if (mustForbidCount === 0) issues.push('未填写必须/禁止清单')
  // ③ TODO 占位计数（非失败，供 SKILL Step 3.5 提示补写）；兼容 `[TODO]` 与 `<TODO>` 两种占位
  const todoCount = (block.match(/\[TODO[^\]]*\]|<TODO[^>]*>/g) || []).length
  if (todoCount > 0) issues.push(`仍有 ${todoCount} 处 TODO 未填`)
  return { issues, stale }
}

/**
 * 汇总当前项目的依赖全集（validateRoles 的依赖集数据源）
 *
 * @returns {string[]} 依赖名（package.json 四段 + requirements.txt + pom.xml，
 *   与 prodDeps 的口径一致 —— 非 JS 生态也进依赖集，供 ROLES 校验引用）
 */
function collectAllDepNames () {
  const pkg = readJson(path.join(PROJECT_ROOT, 'package.json'))
  const names = []
  if (pkg) {
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const n of Object.keys(pkg[key] || {})) names.push(n)
    }
  }
  for (const line of extractRequirementDeps()) {
    const name = line.split(/\s+/)[0]
    if (name) names.push(name)
  }
  for (const art of extractPomDeps()) names.push(art)
  return names
}

// ─── 规范来源扫描 + 规则抽取 ──────────────────────────────────

/** node 内建模块名（JS 配置里 require 这些不算「共享基座」） */
const NODE_BUILTINS = new Set([
  'fs', 'path', 'os', 'url', 'util', 'crypto', 'events', 'stream', 'http', 'https',
  'zlib', 'assert', 'child_process', 'worker_threads', 'node:fs', 'node:path',
  'node:os', 'node:url', 'node:util', 'node:child_process', 'node:module',
  'node:crypto', 'node:process', 'node:assert', 'node:events'
])

/**
 * 极简 INI 解析（.editorconfig 用），返回扁平的 {section, key, value} 列表
 * @param {string} text - INI 文本
 * @returns {Array<{section: string, key: string, value: string}>}
 */
function parseIni (text) {
  const out = []
  let section = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = line.match(/^\[(.+)\]$/)
    if (sec) { section = sec[1]; continue }
    const kv = line.match(/^([^=]+?)\s*=\s*(.*)$/)
    if (kv) out.push({ section, key: kv[1].trim(), value: kv[2].trim() })
  }
  return out
}

/**
 * 归一化 eslint 风格的规则值为可读字符串
 * 'never' / ['error','never'] / ['error',2] / ['error',{code:120}] → 'never' / '2' / '120'
 * @param {*} val - 规则值（string 或数组）
 * @returns {string|null} null 表示无法归一化（规则不存在）
 */
function eslintRuleValue (val) {
  if (val == null) return null
  if (typeof val === 'string') return val
  if (Array.isArray(val) && val.length > 1) {
    const opt = val[1]
    if (opt != null && typeof opt === 'object') {
      if (opt.code != null) return String(opt.code) // max-len 的行宽在 code 字段
      return JSON.stringify(opt)
    }
    return String(opt)
  }
  return null
}

/**
 * 从 JSON 形式的配置中抽取跟踪的规则键（只解析 JSON）
 * @param {'eslint'|'oxlint'|'prettier'|'tsconfig'|'biome'} kind - 配置家族
 * @param {Object} cfg - 已解析的配置对象
 * @param {string} displayPath - 展示用来源名（进 rules 的 source 字段）
 * @returns {Array<{source: string, key: string, value: string}>} 抽到的规则
 */
function extractTrackedRules (kind, cfg, displayPath) {
  const out = []
  const push = (key, value) => {
    if (value != null) out.push({ source: displayPath, key, value: String(value) })
  }
  if (kind === 'eslint' || kind === 'oxlint') {
    const rules = (cfg && cfg.rules) || {}
    for (const key of ['indent', 'quotes', 'semi', 'max-len']) {
      push(key, eslintRuleValue(rules[key]))
    }
  } else if (kind === 'prettier') {
    for (const key of ['semi', 'singleQuote', 'printWidth']) {
      if (cfg && cfg[key] !== undefined) push(key, cfg[key])
    }
  } else if (kind === 'tsconfig') {
    const co = (cfg && cfg.compilerOptions) || {}
    if (co.strict !== undefined) push('strict', co.strict)
    if (co.paths) push('paths', Object.keys(co.paths).join(', '))
  } else if (kind === 'biome') {
    const fmt = (cfg && cfg.formatter) || {}
    if (fmt.indentWidth !== undefined) push('indentWidth', fmt.indentWidth)
    if (fmt.lineWidth !== undefined) push('lineWidth', fmt.lineWidth)
    const jsFmt = (cfg && cfg.javascript && cfg.javascript.formatter) || {}
    if (jsFmt.quoteStyle !== undefined) push('quoteStyle', jsFmt.quoteStyle)
    if (jsFmt.semicolons !== undefined) push('semicolons', jsFmt.semicolons)
  }
  return out
}

/**
 * 抽取 JS 配置里所有 `rules: { ... }` 块的内部文本（花括号配平，正确跨过嵌套的选项对象）
 *
 * 为什么不用正则直接截到第一个 `}`：规则值常是数组+对象（如 `['error', { args: 'none' }]`），
 * 懒惰匹配会停在内层 `}` 上，把后面的规则整段漏掉。
 * @param {string} text - 配置文件全文
 * @returns {string[]} rules 块内部文本（可能多个，flat config 每个对象都可带 rules）
 */
function extractRuleBlocks (text) {
  const blocks = []
  const kwRe = /\brules\s*:\s*\{/g
  let m
  while ((m = kwRe.exec(text)) !== null) {
    let depth = 1
    let i = m.index + m[0].length
    let quote = null
    while (i < text.length && depth > 0) {
      const ch = text[i]
      if (quote) {
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) quote = null
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        quote = ch
      } else if (ch === '{') {
        depth++
      } else if (ch === '}') {
        depth--
      }
      i++
    }
    if (depth === 0) blocks.push(text.slice(m.index + m[0].length, i - 1))
    kwRe.lastIndex = i
  }
  return blocks
}

/**
 * 对 JS 形式的配置文件抽取两项确定性事实（规则值无法静态求值）
 *   1. 引用了哪个共享基座（require/import 的配置包名）
 *   2. 显式关闭了哪些规则（只在 rules: {...} 块内匹配，'off' / 0 语义无歧义）
 *
 * 「显式关闭」的两道防误报闸门：
 *   - 范围限定在 rules 块内 —— 块外任意 `key: 0`（如 maxWarnings: 0）不算规则
 *   - 无 `/` 的裸键（如 camelcase）只认 'off'，不认 0 —— 裸键在 rules 块外同名属性太常见
 * @param {string} absPath - JS 配置文件绝对路径
 * @returns {{bases: string[], disabled: string[]}}
 */
function extractJsConfigFacts (absPath) {
  const facts = { bases: [], disabled: [] }
  const raw = safeRead(absPath)
  if (raw == null) return facts
  // 先剥行级注释再扫描 —— 否则被注释掉的 `// rules: { 'x': 'off' }`
  // 会被当成生效的显式关闭规则（假事实）
  const text = stripLineComments(raw)
  // require('x') / import ... from 'x' → 候选共享基座
  const pkgRe = /(?:require\(\s*|from\s+)['"]([^'"]+)['"]/g
  let m
  while ((m = pkgRe.exec(text)) !== null) {
    const name = m[1]
    if (NODE_BUILTINS.has(name) || name.startsWith('.') || name.startsWith('node:')) continue
    if (!facts.bases.includes(name)) facts.bases.push(name)
  }
  // 显式关闭：只在 rules: { ... } 块内匹配
  for (const block of extractRuleBlocks(text)) {
    // 带 / 的规则名（scoped rule，如 '@stylistic/max-len'）：'off' 或 0
    const scopedRe = /['"]([^'"\n:]+\/[^'"\n:]+)['"]\s*:\s*(?:['"]off['"]|0(?![.\w]))/g
    while ((m = scopedRe.exec(block)) !== null) {
      if (!facts.disabled.includes(m[1])) facts.disabled.push(m[1])
    }
    // 无 / 的裸键（如 camelcase）：只认 'off'（'rule': 0 形态对裸键误报率高，不收）。
    // 键必须「整键带引号」或「整键裸写」且前面不是引号/字符：否则会命中 'x/y' 内部的 y'，
    // 把同一个规则的尾巴当成第二个键（误报）
    const plainRe = /(?:['"]([\w-]+)['"]|(?<!['"\w-])([\w-]+))\s*:\s*['"]off['"]/g
    while ((m = plainRe.exec(block)) !== null) {
      const key = m[1] || m[2]
      if (key && !facts.disabled.includes(key)) facts.disabled.push(key)
    }
  }
  return facts
}

/**
 * 渲染 JSON/INI 规则抽取结果的来源表单元格文案
 * @param {Array<{key: string, value: string}>} rules - 该来源抽到的规则
 * @param {boolean} parsedOk - 配置文件是否解析成功（false → 未能静态解析）
 * @returns {string} 「抽取到什么」列的文案
 */
function labelExtracted (rules, parsedOk) {
  if (!parsedOk) return '未能静态解析'
  if (rules.length === 0) return '未能静态抽取到跟踪的规则键（indent/quotes/semi/max-len 等）'
  return rules.map(r => `${r.key}=${r.value}`).join('; ')
}

/**
 * 扫描项目编码规范来源 + 抽取可机读规则（升级为 { sources, rules }）
 *
 * sources: 每条 { path, type, scope, extracted }，scope 区分 project / global
 * （scope=global 的来源只如实列出、不抽规则 —— 全局规则由宿主自动注入，
 *  归纳进项目知识库会形成第二信源）。
 * rules: 仅来自 scope='project' 的 JSON/INI 来源；JS 配置只记「共享基座 + 显式关闭」。
 *
 * @returns {{sources: Array<{path: string, type: string, scope: string, extracted: string}>,
 *   rules: Array<{source: string, key: string, value: string}>}}
 */
function discoverConventionSources () {
  const sources = []
  const rules = []
  const add = (relPath, type, scope, extracted) => sources.push({ path: relPath, type, scope, extracted: extracted || '—' })
  const addRules = (rs) => { for (const r of rs) rules.push(r) }

  // 1) 编辑器配置（INI，可确定性解析）
  const editorPath = path.join(PROJECT_ROOT, '.editorconfig')
  if (fs.existsSync(editorPath)) {
    const text = safeRead(editorPath)
    const picked = []
    if (text != null) {
      const kvList = parseIni(text)
      const tracked = ['indent_style', 'indent_size', 'max_line_length']
      const seen = new Set()
      // 两轮：优先取 [*] 全局段，再补任意段的首次出现
      for (const preferGlobal of [true, false]) {
        for (const { section, key, value } of kvList) {
          if (!tracked.includes(key) || seen.has(key)) continue
          const globalish = section === '*' || section === ''
          if (globalish === preferGlobal) { seen.add(key); picked.push({ key, value }) }
        }
      }
    }
    addRules(picked.map(r => ({ source: '.editorconfig', key: r.key, value: r.value })))
    add('.editorconfig', 'editor', 'project', labelExtracted(picked, text != null))
  }

  // 2) ESLint / oxlint 配置（JSON 家族抽规则；JS 家族只记共享基座与显式关闭）
  const lintFamilies = [
    { names: ['.eslintrc.json', '.eslintrc'], kind: 'eslint', type: 'lint' },
    { names: ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', '.eslintrc.js', '.eslintrc.cjs'], kind: 'js', type: 'lint' },
    { names: ['.oxlintrc.json'], kind: 'oxlint', type: 'lint' }
  ]
  for (const family of lintFamilies) {
    for (const name of family.names) {
      if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
      if (family.kind === 'js') {
        const facts = extractJsConfigFacts(path.join(PROJECT_ROOT, name))
        const parts = []
        if (facts.bases.length) parts.push(`共享基座: ${facts.bases.join(', ')}`)
        if (facts.disabled.length) {
          parts.push(`显式关闭: ${facts.disabled.join(', ')}`)
          addRules([{ source: name, key: '显式关闭规则', value: facts.disabled.join(', ') }])
        }
        add(name, family.type, 'project', parts.length ? parts.join('；') : '未能静态解析（JS 配置仅记录共享基座与显式关闭规则）')
      } else {
        const cfg = readJsonLoose(path.join(PROJECT_ROOT, name))
        const rs = cfg ? extractTrackedRules(family.kind, cfg, name) : []
        addRules(rs)
        add(name, family.type, 'project', labelExtracted(rs, cfg != null))
      }
      break // 同族只取第一个命中的配置文件（保持既有行为）
    }
  }

  // 3) Prettier 配置（JSON 家族 + package.json#prettier）
  for (const name of ['.prettierrc', '.prettierrc.json']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    const cfg = readJsonLoose(path.join(PROJECT_ROOT, name))
    const rs = cfg ? extractTrackedRules('prettier', cfg, name) : []
    addRules(rs)
    add(name, 'format', 'project', labelExtracted(rs, cfg != null))
    break
  }
  for (const name of ['.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.yaml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    const facts = extractJsConfigFacts(path.join(PROJECT_ROOT, name))
    add(name, 'format', 'project', facts.bases.length ? `共享基座/插件: ${facts.bases.join(', ')}` : '未能静态解析（JS/YAML 配置）')
    break
  }
  const pkg = readJson(path.join(PROJECT_ROOT, 'package.json'))
  if (pkg && pkg.prettier && typeof pkg.prettier === 'object') {
    const rs = extractTrackedRules('prettier', pkg.prettier, 'package.json#prettier')
    addRules(rs)
    add('package.json#prettier', 'format', 'project', labelExtracted(rs, true))
  }

  // 4) Stylelint / commitlint / .gitmessage
  for (const name of ['.stylelintrc', '.stylelintrc.json', '.stylelintrc.js', 'stylelint.config.js']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    add(name, 'lint', 'project', '—')
    break
  }
  for (const name of ['commitlint.config.js', 'commitlint.config.cjs']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    const facts = extractJsConfigFacts(path.join(PROJECT_ROOT, name))
    add(name, 'commit', 'project', facts.bases.length ? `共享基座: ${facts.bases.join(', ')}` : '未能静态解析（JS 配置）')
    break
  }
  if (fs.existsSync(path.join(PROJECT_ROOT, '.gitmessage'))) add('.gitmessage', 'commit', 'project', '—')

  // 5) tsconfig / jsconfig / biome（build / lint 事实）
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    const cfg = readJsonLoose(path.join(PROJECT_ROOT, name))
    const rs = cfg ? extractTrackedRules('tsconfig', cfg, name) : []
    addRules(rs)
    add(name, 'build', 'project', labelExtracted(rs, cfg != null))
  }
  for (const name of ['biome.json', 'biome.jsonc']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    const cfg = readJsonLoose(path.join(PROJECT_ROOT, name))
    const rs = cfg ? extractTrackedRules('biome', cfg, name) : []
    addRules(rs)
    add(name, 'lint', 'project', labelExtracted(rs, cfg != null))
  }

  // 6) CODEBUDDY.md（项目根 + 全局；全局只列出、scope=global）
  if (fs.existsSync(path.join(PROJECT_ROOT, 'CODEBUDDY.md'))) {
    add('CODEBUDDY.md', 'rules', 'project', '由 AI 归纳（Markdown，不机读）')
  }
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const globalCodebuddy = home ? path.join(home, '.codebuddy', 'CODEBUDDY.md') : ''
  if (globalCodebuddy && fs.existsSync(globalCodebuddy)) {
    add('~/.codebuddy/CODEBUDDY.md', 'rules', 'global', '由宿主全局注入，不归纳进项目规范')
  }

  // 7) rules/ 目录（项目 rules + 项目 .codebuddy/rules + 全局 ~/.codebuddy/rules）
  const rulesDirs = [
    { dir: path.join(PROJECT_ROOT, 'rules'), scope: 'project' },
    { dir: path.join(PROJECT_ROOT, '.codebuddy', 'rules'), scope: 'project' },
    { dir: home ? path.join(home, '.codebuddy', 'rules') : '', scope: 'global' }
  ]
  for (const { dir, scope } of rulesDirs) {
    if (!dir || !fs.existsSync(dir)) continue
    try {
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.md') || f.endsWith('.mdc'))
      for (const f of files) {
        const display = scope === 'global'
          ? `~/.codebuddy/rules/${f}`
          : toSlash(path.relative(PROJECT_ROOT, path.join(dir, f)))
        add(display, 'rules', scope, scope === 'global' ? '由宿主全局注入，不归纳进项目规范' : '由 AI 归纳（Markdown/mdc，不机读）')
      }
    } catch (e) { /* 目录不可读则跳过 */ }
  }

  // 8) package.json 里的 lint 字段（间接信号）
  if (pkg && pkg.scripts && (pkg.scripts.lint || pkg.scripts['lint:fix'])) {
    add('package.json#scripts.lint', 'lint', 'project', '—')
  }

  // 9) monorepo 标记 + 子包下探一层
  let isMonorepo = false
  for (const name of ['pnpm-workspace.yaml', 'lerna.json', 'turbo.json']) {
    if (!fs.existsSync(path.join(PROJECT_ROOT, name))) continue
    isMonorepo = true
    const cfg = readJsonLoose(path.join(PROJECT_ROOT, name))
    const packages = cfg && Array.isArray(cfg.packages) ? cfg.packages.join(', ') : ''
    add(name, 'monorepo', 'project', packages ? `workspace: ${packages}` : '—')
  }
  if (isMonorepo) {
    for (const dirName of ['packages', 'apps']) {
      const dir = path.join(PROJECT_ROOT, dirName)
      if (!fs.existsSync(dir)) continue
      let subs = []
      try {
        subs = fs.readdirSync(dir).filter(d => { try { return fs.statSync(path.join(dir, d)).isDirectory() } catch (e) { return false } })
      } catch (e) { subs = [] }
      for (const sub of subs) {
        const subRoot = path.join(dir, sub)
        const rel = toSlash(path.relative(PROJECT_ROOT, subRoot))
        for (const name of ['.eslintrc.json', '.prettierrc', '.prettierrc.json', 'tsconfig.json']) {
          if (!fs.existsSync(path.join(subRoot, name))) continue
          const cfg = readJsonLoose(path.join(subRoot, name))
          const kind = name === 'tsconfig.json' ? 'tsconfig' : (name.includes('eslint') ? 'eslint' : 'prettier')
          const rs = cfg ? extractTrackedRules(kind, cfg, `${rel}/${name}`) : []
          addRules(rs)
          add(`${rel}/${name}`, 'lint', 'project', labelExtracted(rs, cfg != null))
        }
        const subPkg = readJson(path.join(subRoot, 'package.json'))
        if (subPkg && subPkg.scripts && subPkg.scripts.lint) {
          add(`${rel}/package.json#scripts.lint`, 'lint', 'project', '—')
        }
      }
    }
  }

  // 10) CI workflow（抽 lint / test 命令）
  const workflowsDir = path.join(PROJECT_ROOT, '.github', 'workflows')
  if (fs.existsSync(workflowsDir)) {
    let ymlFiles = []
    try { ymlFiles = fs.readdirSync(workflowsDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')) } catch (e) { ymlFiles = [] }
    for (const f of ymlFiles) {
      const text = safeRead(path.join(workflowsDir, f))
      if (text == null) continue
      const cmds = []
      for (const line of text.split(/\r?\n/)) {
        const runMatch = line.match(/^\s*(?:-\s+)?run:\s*(.+)$/)
        if (runMatch && /lint|test|eslint|vitest|jest/i.test(runMatch[1]) && !cmds.includes(runMatch[1].trim())) {
          cmds.push(runMatch[1].trim())
        }
      }
      add(`.github/workflows/${f}`, 'ci', 'project', cmds.length ? `lint/test 命令: ${escapeCell(cmds.slice(0, 5).join('; '))}` : '—')
    }
  }

  // 11) 非 JS 栈（只列来源，技术栈事实归 stack.md）
  for (const [name, type] of [['pyproject.toml', 'build'], ['pom.xml', 'build'], ['go.mod', 'build']]) {
    if (fs.existsSync(path.join(PROJECT_ROOT, name))) add(name, type, 'project', '—')
  }

  return { sources, rules }
}

/**
 * 把可机读规则渲染为 conventions.md 的 SUMMARY 块行（按来源分组）
 * @param {Array<{source: string, key: string, value: string}>} rules - 规则列表
 * @returns {string[]} SUMMARY 行
 */
function formatConventionSummary (rules) {
  if (rules.length === 0) {
    return ['- 未能静态解析出可机读规则（各来源的解析情况见下方规范来源表）']
  }
  const bySource = new Map()
  for (const r of rules) {
    if (!bySource.has(r.source)) bySource.set(r.source, [])
    bySource.get(r.source).push(`${r.key}=${r.value}`)
  }
  return [...bySource.entries()].map(([src, kvs]) => `- ${src}: ${kvs.join('; ')}`)
}

/**
 * 渲染规范来源表（SOURCES 块）行
 * @param {Array<{path: string, type: string, scope: string, extracted: string}>} sources - 来源清单
 * @returns {string[]} Markdown 表格行
 */
function formatSourcesTable (sources) {
  if (sources.length === 0) return ['| （未检测到规范来源文件，请人工补充） | — | — | — |']
  return [
    '| 来源 | 类型 | scope | 抽取到什么 |',
    '|------|------|-------|-----------|',
    ...sources.map(s => `| ${escapeCell(s.path)} | ${s.type} | ${s.scope} | ${escapeCell(s.extracted)} |`)
  ]
}

// ─── 骨架文档构建与块级合并 ──────────────────────────────────

/**
 * 从既有文档内容中抽取**全部** CUSTOM 区（AI / 人工维护区）
 *
 * 全局匹配而非只取第一个：文件有多个 CUSTOM 块时只取第一个会把第二个块的内容静默丢掉。
 * 多块场景由调用方（writeCollabDoc / runRefreshProfile）拼接保留并出 warning 提示人工确认。
 * @param {string|null} content - 既有文件内容（不存在为 null）
 * @returns {string[]} 每个 CUSTOM 块的正文（不含标记行、不含尾部换行），按出现顺序
 */
function extractCustomBlocks (content) {
  if (content == null) return []
  const out = []
  const re = /<!-- CUSTOM:START -->\r?\n([\s\S]*?)<!-- CUSTOM:END -->/g
  let m
  while ((m = re.exec(content)) !== null) out.push(m[1].replace(/\r?\n$/, ''))
  return out
}

/**
 * 旧版无标记文件整体迁移进 CUSTOM 区时的提示文案（按文件类型区分）
 * conventions 有「旧规范来源表/旧摘要」的第二信源问题要点名；overview / stack / README
 * 没有这些东西，用通用措辞（CUSTOM 之外的正文会被脚本重写）。
 */
const LEGACY_NOTES = {
  conventions: '> 以下为旧版 kb-init 生成的既有内容，整体迁移保留：\n' +
    '> 注意：其中的旧「规范来源」表 / 旧摘要与新 SUMMARY/SOURCES 块并存会形成第二信源，请删除或改写。\n',
  default: '> 以下为旧版 kb-init 生成的既有内容，整体迁移保留：\n' +
    '> 注意：CUSTOM 区之外的正文在重跑时会被脚本重写，手工内容请放入 CUSTOM 区维护。\n'
}

/**
 * 取 CUSTOM 区内容：优先抽取既有标记块（多块全部拼接保留）；旧文件无标记时整体迁移
 * （不冲掉 AI 生成内容，并按文件类型给迁移提示）；全新文件用默认骨架
 * @param {string|null} content - 既有文件内容
 * @param {string} defaultCustom - 默认 CUSTOM 骨架内容
 * @param {string} [kind] - 文件类型（'conventions' | 'overview' | 'stack' | 'readme'），
 *   决定旧版迁移提示文案
 * @returns {string} CUSTOM 区内容
 */
function extractCustomOrDefault (content, defaultCustom, kind) {
  const blocks = extractCustomBlocks(content)
  if (blocks.length > 0) return blocks.join('\n\n')
  if (content != null) {
    // 无区块标记的早期 AI 生成文件：剥掉一级标题后整体迁移进 CUSTOM 区
    const body = content.replace(/^#[^\n]*\n/, '').trim()
    if (body) return (LEGACY_NOTES[kind] || LEGACY_NOTES.default) + '\n' + body
  }
  return defaultCustom
}

/**
 * 抽掉所有区块标记块后的正文（用于检测 CUSTOM 之外的手工正文是否会被重写）
 *
 * 正则里的块名白名单是**硬编码**（方案 §4.2 第 2 类同步位置）：新增块名（如
 * ROLES）必须同步补进本正则，否则新块会被当成「块外正文」→ outsideBodyChanged
 * 误报「CUSTOM 区之外存在正文」warning（首次生成 / 旧库迁移时必现）。
 * @param {string|null} content - 文档内容
 * @returns {string} 去块后的正文
 */
function stripAllBlocks (content) {
  if (content == null) return ''
  return content.replace(/<!-- (SUMMARY|SOURCES|DOMAINS|CUSTOM|ROLES):START -->\r?\n?[\s\S]*?<!-- \1:END -->\r?\n?/g, '')
}

/**
 * 判断旧文件在「脚本块与 CUSTOM 之外」是否有会被重写的正文
 *
 * 归一化 CRLF 与空白后对比新旧去块正文。只提示不保内容：把任意正文塞进 CUSTOM
 * 会产生第二信源（脚本块照样会重写自己的区域）。无标记旧文件整体迁移进 CUSTOM
 * 时也会命中本检测 —— 提示语义一致（引导用户把手工内容放进 CUSTOM 区）。
 * @param {string|null} oldContent - 旧内容
 * @param {string} newContent - 新构建内容
 * @returns {boolean} true 表示旧文件存在块外正文且本次会被重写
 */
function outsideBodyChanged (oldContent, newContent) {
  if (oldContent == null) return false
  const norm = s => stripAllBlocks(s).replace(/\r\n/g, '\n').trim()
  return norm(oldContent) !== norm(newContent)
}

/**
 * 从既有 overview.md 的 DOMAINS 块抽取「域 → 关键词」映射（重跑时沿用旧表的关键词列）
 * @param {string|null} content - 既有文件内容
 * @returns {Map<string, string>} 域 id → 关键词单元格原文
 */
function extractDomainKeywords (content) {
  const map = new Map()
  if (content == null) return map
  const m = content.match(/<!-- DOMAINS:START -->\r?\n([\s\S]*?)<!-- DOMAINS:END -->/)
  if (!m) return map
  for (const line of m[1].split(/\r?\n/)) {
    const row = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|$/)
    if (!row) continue
    const domain = row[1].trim()
    // 跳过表头与分隔行
    if (domain === '域' || domain.startsWith('-') || domain.startsWith('（')) continue
    map.set(domain, row[2].trim())
  }
  return map
}

/** overview.md 的默认 CUSTOM 骨架 */
const OVERVIEW_CUSTOM_DEFAULT = [
  '### 项目定位',
  '<TODO>',
  '',
  '### 关键设计决策',
  '<TODO>'
].join('\n')

/** stack.md 的默认 CUSTOM 骨架 */
const STACK_CUSTOM_DEFAULT = [
  '### 选型原因',
  '<TODO>',
  '',
  '### 不可动的约束',
  '<TODO>',
  '',
  '### 升级注意事项',
  '<TODO>'
].join('\n')

/** conventions.md 的默认 CUSTOM 骨架 */
const CONVENTIONS_CUSTOM_DEFAULT = [
  '### 命名规范',
  '<TODO>',
  '',
  '### 代码风格（归纳）',
  '<TODO>',
  '',
  '### 注释规范',
  '<TODO>',
  '',
  '### 目录结构规范',
  '<TODO>',
  '',
  '### 提交与分支纪律',
  '<TODO>'
].join('\n')

/**
 * 构建顶层 overview.md（脚本生成骨架，域列按真实目录产出，关键词列留给 AI）
 * @param {string|null} pkgName - package.json#name（取不到为 null）
 * @param {string[]} domains - 域 id 列表
 * @param {string|null} oldContent - 既有 overview.md 内容（重跑时迁移 CUSTOM 与关键词列）
 * @returns {string} 完整文档内容
 */
function buildOverviewDoc (pkgName, domains, oldContent) {
  const keywords = extractDomainKeywords(oldContent)
  const custom = extractCustomOrDefault(oldContent, OVERVIEW_CUSTOM_DEFAULT, 'overview')
  const domainLines = domains.length > 0
    ? [
        '| 域 | 关键词 |',
        '|----|--------|',
        ...domains.map(d => `| ${d} | ${keywords.get(d) || '<TODO: AI 填关键词>'} |`)
      ]
    : ['（未扫描到业务域；空项目/空库是合法场景，可用 kb-init --project-type <type> 重新扫描）']
  return [
    `# ${pkgName || '项目'} — 项目总览`,
    '',
    '> 骨架由 kb-init 生成：DOMAINS 域地图由脚本维护（重跑时重写，沿用旧表关键词列）；',
    '> 关键词列与 CUSTOM 区（项目定位、关键设计决策）由 AI / 人工维护。',
    '> 技术栈事实不复制到本文件，统一见 common/stack.md。',
    '',
    MARK_DOMAINS[0],
    ...domainLines,
    MARK_DOMAINS[1],
    '',
    '## 技术栈',
    '',
    '技术栈事实（语言/框架/包管理器/命令/别名）见 [common/stack.md](common/stack.md)；编码规范见 [common/conventions.md](common/conventions.md)。',
    '',
    MARK_CUSTOM[0],
    custom,
    MARK_CUSTOM[1],
    ''
  ].join('\n')
}

/**
 * 构建 common/stack.md（三层：SUMMARY 值层 / ROLES 判断层 / CUSTOM 解释层）
 *
 * - SUMMARY：脚本单写（重跑与 --refresh-profile 时重写），值事实 + 证据列
 * - ROLES：AI 维护（角色映射 / 必须 / 禁止 / 待确认）—— buildRolesBlock 存在即保留，
 *   缺失时生成骨架；脚本只校验（validateRoles）不重写
 * - CUSTOM：仍走 extractCustomOrDefault（「存在即保留」语义不变）
 *
 * @param {Object} stack - discoverTechStack() 的返回值
 * @param {string|null} oldContent - 既有 stack.md 内容（ROLES 与 CUSTOM 迁移保留）
 * @returns {string} 完整文档内容
 */
function buildStackDoc (stack, oldContent) {
  return [
    '# 技术栈',
    '',
    '> SUMMARY 块由 kb-init 脚本单写（重跑与 --refresh-profile 时重写），请勿手工修改；',
    '> 事实行均为脚本原样抽取（版本 range、命令原文、配置值），不含判断性内容；',
    '> 缺失维度显式标注（未声明 / 未能静态解析），不代表项目未使用。',
    '> ROLES 块由 AI 维护（角色映射 / 必须 / 禁止 / 待确认，依据必须可查），脚本只校验不重写。',
    '> 选型原因、不可动约束等解释写在 CUSTOM 区。',
    '',
    MARK_SUMMARY[0],
    ...formatStackSummary(stack),
    MARK_SUMMARY[1],
    '',
    MARK_ROLES[0],
    buildRolesBlock(oldContent),
    MARK_ROLES[1],
    '',
    '## 详细说明',
    '',
    MARK_CUSTOM[0],
    extractCustomOrDefault(oldContent, STACK_CUSTOM_DEFAULT, 'stack'),
    MARK_CUSTOM[1],
    ''
  ].join('\n')
}

/**
 * 构建 common/conventions.md（SUMMARY = 可机读规则，SOURCES = 规范来源表，CUSTOM = 归纳规范）
 * @param {Array<{source: string, key: string, value: string}>} rules - 可机读规则
 * @param {Array<{path: string, type: string, scope: string, extracted: string}>} sources - 规范来源
 * @param {string|null} oldContent - 既有 conventions.md 内容（CUSTOM 迁移保留）
 * @returns {string} 完整文档内容
 */
function buildConventionsDoc (rules, sources, oldContent) {
  return [
    '# 编码规范',
    '',
    '> SUMMARY（可机读规则）与 SOURCES（规范来源表）由 kb-init 脚本单写，请勿手工修改。',
    '> scope=global 的来源（全局 CODEBUDDY / 全局 rules）只如实列出，不归纳进本文件',
    '> —— 全局规则由宿主自动注入，写进项目知识库会形成第二信源。',
    '> 归纳性规范（不可机读的部分）写在 CUSTOM 区。',
    '',
    MARK_SUMMARY[0],
    ...formatConventionSummary(rules),
    MARK_SUMMARY[1],
    '',
    '## 规范来源',
    '',
    MARK_SOURCES[0],
    ...formatSourcesTable(sources),
    MARK_SOURCES[1],
    '',
    '## 归纳规范（AI 补充不可机读的部分）',
    '',
    MARK_CUSTOM[0],
    extractCustomOrDefault(oldContent, CONVENTIONS_CUSTOM_DEFAULT, 'conventions'),
    MARK_CUSTOM[1],
    ''
  ].join('\n')
}

/**
 * 计算 meta.yaml 域项的 path 字段（**KB 相对路径**）
 *
 * 既有消费方都按 KB 相对解析：gen-docs.cjs 用 `path.join(KB_ROOT, domain.path, 'custom')`
 * 探测手工文档，kb-update / gen-project-docs 的 SKILL 约定同。源码位置不丢信息：
 * 由 `.profile.yaml` 的 source_root + 域 id（views/pages/service 启发式）可推。
 * @param {string} d - 域 id
 * @returns {string} KB 相对路径（`business/<域 id>`）
 */
function domainKbPath (d) {
  return `business/${d}`
}

/**
 * 构建 meta.yaml 骨架（仅不存在时生成；entry_files / description 由 AI 填充）
 *
 * 格式必须兼容两个行级正则消费方：
 *   - skills/kb-update/kb-update.cjs：git 块下 hash、2 空格缩进的 `- id: "x"`、
 *     域块内 path 与 entry_files（内联数组或 `- "..."` 列表）
 *   - skills/gen-project-docs/gen-docs.cjs：`\n {2}- id: "x"` 域块 + path + 文件类字段
 * @param {string[]} domains - 域 id 列表
 * @returns {string} meta.yaml 内容
 */
function buildMetaYaml (domains) {
  return [
    '# 项目知识库索引 — 骨架由 kb-init 生成，entry_files / description 由 AI 补充',
    '# 消费方 kb-update.cjs / gen-docs.cjs 按行级正则解析：请保持 2 空格缩进与引号格式',
    'git:',
    `  hash: "${gitHead()}"`,
    '',
    'domains:',
    ...domains.flatMap(d => [
      `  - id: "${d}"`,
      `    path: "${domainKbPath(d)}"`,
      '    description: ""',
      '    entry_files: []'
    ]),
    ''
  ].join('\n')
}

/**
 * meta.yaml 生成 / 追加式合并（新增业务域要能补进 meta.yaml）
 *
 * - 文件不存在 → 生成完整骨架（git.hash + 全部域）
 * - 文件已存在 → 只为「本次扫描新出现、文件里还没有」的域追加 domains 项；
 *   已有域的 entry_files / description / path 与 git.hash 一律不动（属 AI 维护，
 *   旧库即使还是源码相对 path 也交由 gen-docs 兼容，不改写）
 *
 * 追加位置用与 kb-update.cjs 同款的行级正则定位 domains 块末尾，保证追加结果仍可被消费方解析。
 * 判重用宽松缩进（`^\s*- id:`），旧 meta 的 4 空格缩进也不会重复追加同 id。
 * @param {string} metaPath - meta.yaml 路径
 * @param {string[]} domains - 本次扫描的域 id 列表
 * @returns {{content: string, old: string|null, addedIds: string[]}}
 *   content 与 old 相同表示无需写盘；addedIds 为本次追加的域
 */
function mergeMetaYaml (metaPath, domains) {
  const old = safeRead(metaPath)
  if (old == null) {
    return { content: buildMetaYaml(domains), old: null, addedIds: [...domains] }
  }
  // 读出已有域 id（宽松缩进判重，旧库 4 空格缩进也不重复追加）
  const existingIds = new Set()
  const idRe = /^\s*- id:\s*"([^"]+)"/gm
  let m
  while ((m = idRe.exec(old)) !== null) existingIds.add(m[1])
  const addedIds = domains.filter(d => !existingIds.has(d))
  if (addedIds.length === 0) return { content: old, old, addedIds: [] }

  const block = addedIds.map(d => [
    `  - id: "${d}"`,
    `    path: "${domainKbPath(d)}"`,
    '    description: ""',
    '    entry_files: []'
  ].join('\n')).join('\n')

  // 定位 domains 块末尾（前瞻 \n\S 或 EOF，与消费方正则一致）；无 domains 段则文末补一段
  const dm = old.match(/domains:\s*\n([\s\S]*?)(?=\n\S|$)/)
  if (!dm) {
    const sep = old.endsWith('\n') ? '' : '\n'
    return { content: `${old}${sep}\ndomains:\n${block}\n`, old, addedIds }
  }
  const insertAt = dm.index + dm[0].length
  const head = old.slice(0, insertAt)
  const sep = head.endsWith('\n') ? '' : '\n'
  return { content: `${head}${sep}${block}\n${old.slice(insertAt)}`, old, addedIds }
}

// ─── --refresh-profile 子命令 ──────────────────────────────────

/**
 * 探测已初始化的知识库根（判定 marker = meta.yaml，与消费侧 kb-profile / prompt 注入口径一致）
 *
 * 扁平布局优先，再扫一层端层目录；多候选都含 meta.yaml 时按 kb-update 同款打分择优
 * （含 business/ +2、含 overview.md +1）。缺 .profile.yaml 但有 meta.yaml 照常判定为已初始化。
 * @returns {{kbRoot: string|null, hasProfile: boolean}} kbRoot 为 null 表示未初始化
 */
function findKbRootByMeta () {
  const docsRoot = path.join(PROJECT_ROOT, '.docs', 'llm-knowledge')
  const candidates = [docsRoot]
  try {
    for (const ent of fs.readdirSync(docsRoot, { withFileTypes: true })) {
      if (ent.isDirectory()) candidates.push(path.join(docsRoot, ent.name))
    }
  } catch (e) { /* .docs/llm-knowledge 不存在 → 未初始化 */ }
  const withMeta = candidates.filter(dir => fs.existsSync(path.join(dir, 'meta.yaml')))
  if (withMeta.length === 0) return { kbRoot: null, hasProfile: false }
  const scored = withMeta.map(dir => {
    let score = 0
    if (fs.existsSync(path.join(dir, 'business'))) score += 2
    if (fs.existsSync(path.join(dir, 'overview.md'))) score += 1
    return { dir, score }
  })
  scored.sort((a, b) => b.score - a.score)
  const best = scored[0].dir
  return { kbRoot: best, hasProfile: fs.existsSync(path.join(best, '.profile.yaml')) }
}

/**
 * 收集文档中指定脚本块的行（refresh 的行级 diff 基线）
 * @param {string} content - 文档内容
 * @param {string[]} blockNames - 块名列表（如 ['SUMMARY', 'SOURCES']）
 * @returns {string[]} 块内行（保持文档顺序拼接）
 */
function collectBlockLines (content, blockNames) {
  const out = []
  for (const name of blockNames) {
    const m = content.match(new RegExp(`<!-- ${name}:START -->\\r?\\n([\\s\\S]*?)<!-- ${name}:END -->`))
    if (m) out.push(...m[1].split(/\r?\n/))
  }
  return out
}

/**
 * 行级集合 diff（旧 SUMMARY 本身就是基线，不需要第二份指纹记录）
 * @param {string[]} oldLines - 旧脚本块行
 * @param {string[]} newLines - 新脚本块行
 * @returns {{removed: string[], added: string[]}} 双向差集（忽略空行）
 */
function diffLineSets (oldLines, newLines) {
  const norm = lines => new Set(lines.map(l => l.trim()).filter(Boolean))
  const oldSet = norm(oldLines)
  const newSet = norm(newLines)
  return {
    removed: [...oldSet].filter(l => !newSet.has(l)),
    added: [...newSet].filter(l => !oldSet.has(l))
  }
}

/**
 * --refresh-profile 主流程：重抽技术栈与规则（扫描逻辑只在 kb-init 一处），
 * 对 stack.md / conventions.md 块级合并（重写 SUMMARY/SOURCES，CUSTOM 原样保留），
 * stdout 仅输出最终 JSON（人类可读日志走 stderr，消费方可直接 JSON.parse(stdout)）：
 *
 *   成功:           { changed: [{ file, removed, added }], unchanged: [file] }
 *   缺 .profile.yaml: 同上 + warnings: ["缺少 .profile.yaml，已按 meta.yaml 判定并刷新"]
 *   写入失败:       同上 + errors: ["写入失败: <file>: <msg>"]，退出码 1
 *   未初始化:       { error: "..." }，退出码 1
 *
 * 退出码用 process.exitCode（不 process.exit）：管道下 exit 会截断未 flush 的 stdout JSON
 * @returns {void}
 */
function runRefreshProfile () {
  console.error('kb-init --refresh-profile — 重抽技术栈与编码规范，块级合并 + 漂移回报')
  const warnings = []
  const { kbRoot, hasProfile } = findKbRootByMeta()
  if (!kbRoot) {
    console.error('[ERROR] 知识库未初始化：未找到 .docs/llm-knowledge[/<platform>]/meta.yaml，请先运行 kb-init 正式初始化')
    console.log(JSON.stringify({ error: '知识库未初始化（meta.yaml 不存在），请先运行 kb-init' }))
    process.exitCode = 1
    return
  }
  // 判定 marker 是 meta.yaml（与消费侧一致）；.profile.yaml 缺失只 warning，不阻断
  if (!hasProfile) {
    const msg = '缺少 .profile.yaml，已按 meta.yaml 判定并刷新'
    warnings.push(msg)
    console.error(`[WARN] ${msg}`)
  }
  console.error(`知识库根: ${toSlash(path.relative(PROJECT_ROOT, kbRoot))}`)

  const stack = discoverTechStack()
  const { sources, rules } = discoverConventionSources()
  // ROLES 校验的依赖全集（package.json 四段 + requirements / pom）
  const depNames = collectAllDepNames()

  const targets = [
    { file: 'common/stack.md', abs: path.join(kbRoot, 'common', 'stack.md'), blocks: ['SUMMARY'], build: old => buildStackDoc(stack, old) },
    { file: 'common/conventions.md', abs: path.join(kbRoot, 'common', 'conventions.md'), blocks: ['SUMMARY', 'SOURCES'], build: old => buildConventionsDoc(rules, sources, old) }
  ]

  const changed = []
  const unchanged = []
  const writeErrors = []
  // stack.md 构建后的完整内容（写入失败时也用于 ROLES 校验）
  let stackBuiltContent = null
  for (const t of targets) {
    const oldContent = safeRead(t.abs)
    const newContent = t.build(oldContent)
    if (t.file === 'common/stack.md') stackBuiltContent = newContent
    // 多个 CUSTOM 块：全部拼接保留（extractCustomOrDefault 已处理），另出 warning 请人工确认
    if (extractCustomBlocks(oldContent).length > 1) {
      const msg = `${t.file} 含多个 CUSTOM 区，已全部拼接保留，请人工确认合并结果`
      warnings.push(msg)
      console.error(`[WARN] ${msg}`)
    }
    const oldLines = oldContent != null ? collectBlockLines(oldContent, t.blocks) : []
    const newLines = collectBlockLines(newContent, t.blocks)
    const diff = diffLineSets(oldLines, newLines)
    if (diff.removed.length === 0 && diff.added.length === 0) {
      unchanged.push(t.file)
      console.error(`  = ${t.file} 无漂移（CUSTOM 区原样保留）`)
    } else {
      changed.push({ file: t.file, removed: diff.removed, added: diff.added })
      console.error(`  ± ${t.file} 检测到漂移: -${diff.removed.length} 行 / +${diff.added.length} 行`)
    }
    // 内容有变化才落盘（避免无漂移时产生 git 噪音）
    if (oldContent === newContent) continue
    // 块外正文会被重写时出 warning（不静默丢弃、不塞进 CUSTOM 避免第二信源）
    if (outsideBodyChanged(oldContent, newContent)) {
      const msg = `${t.file} 在 CUSTOM 区之外存在正文，重写时该部分会被脚本刷新；手工内容请放入 CUSTOM 区维护`
      warnings.push(msg)
      console.error(`[WARN] ${msg}`)
    }
    try {
      // KB 根可能缺 common/ 目录（遗留扁平库），写盘前兜底建目录，避免 ENOENT
      fs.mkdirSync(path.dirname(t.abs), { recursive: true })
      fs.writeFileSync(t.abs, newContent, 'utf-8')
    } catch (e) {
      writeErrors.push(`写入失败: ${t.file}: ${e.message}`)
      console.error(`  ❌ 写入失败: ${t.abs}: ${e.message}`)
    }
  }

  // 校验 stack.md 的 ROLES 判断层（锚点在文件事实上；只 warning 不阻断，见方案 §5.3）。
  // stack.md 的 blocks 集合仍只放 SUMMARY —— ROLES 由 build 回调原样保留（旧新两侧一致），
  // 纳进 diff 会把「AI 刚改完 ROLES」误报成脚本漂移
  const rolesResult = validateRoles(stackBuiltContent || '', depNames)
  // stdout 只有这一段 JSON；errors/warnings 只在非空时携带（只增字段，不破坏成功路径的结构）
  const result = {
    changed,
    unchanged,
    stackMissing: stack.missing,
    rolesIssues: rolesResult.issues,
    staleRoles: rolesResult.stale
  }
  if (writeErrors.length > 0) result.errors = writeErrors
  if (warnings.length > 0) result.warnings = warnings
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = writeErrors.length > 0 ? 1 : 0
}

// ─── 主逻辑 ──────────────────────────────────────────────────

/**
 * 主流程：画像 → 扫描 → 落盘骨架（块级合并保 CUSTOM）→ 收尾自检 → JSON 输出
 * @returns {void}
 */
function main () {
  const args = process.argv.slice(2)
  if (args.includes('--refresh-profile')) {
    runRefreshProfile()
    return
  }
  const force = args.includes('--force')
  const dryRun = args.includes('--dry-run')
  const typeIdx = args.indexOf('--project-type')
  const manualType = typeIdx >= 0 ? args[typeIdx + 1] : null

  // 1. 项目画像（支持手动覆盖）
  const projectType = manualType || inferProjectType()
  const sourceRoot = inferSourceRoot(projectType)
  const domainAxis = projectType === 'frontend' ? 'business' : 'feature'
  // 前端项目带端层 frontend/，其它项目类型无端层。
  // 先探测已有 KB 根（与 refresh / 消费侧同款 meta.yaml 打分），命中则沿用 ——
  // 「遗留扁平 KB + 新 frontend 类型」并存时不再按 projectType 硬拼出第二个根
  const { kbRoot: existingKbRoot } = findKbRootByMeta()
  const KB_ROOT = existingKbRoot || (projectType === 'frontend' ? path.join(LLM_KB_BASE, 'frontend') : LLM_KB_BASE)
  const PROFILE_PATH = path.join(KB_ROOT, '.profile.yaml')
  const platform = projectType === 'frontend' ? 'frontend' : null

  // 2. 扫描真实域 / 规范来源与规则 / 技术栈事实
  const domains = discoverDomains(projectType, sourceRoot)
  const { sources, rules } = discoverConventionSources()
  const stack = discoverTechStack()
  const pkg = readJson(path.join(PROJECT_ROOT, 'package.json'))

  const warnings = []
  const errors = []
  let created = 0
  let skipped = 0

  // 0 域不阻断（空项目/空库是合法场景），warning + stderr 提示手动指定类型
  if (domains.length === 0) {
    const msg = '未扫描到任何业务域（空项目/空库是合法场景，不阻断）；可用 --project-type <frontend|backend|plugin|library> 手动指定项目类型后重跑'
    warnings.push(msg)
    console.error(`[WARN] ${msg}`)
  }

  console.log('kb-init — 知识库初始化（项目画像 + 动态域扫描 + 技术栈与规范抽取）')
  console.log(`项目: ${PROJECT_ROOT}`)
  console.log(`画像: project_type=${projectType}, source_root=${sourceRoot}, domain_axis=${domainAxis}`)
  console.log(`识别到 ${domains.length} 个域: ${domains.join(', ') || '(空)'}`)
  console.log(`识别到 ${sources.length} 个编码规范来源: ${sources.map(s => s.path).join(', ') || '(无)'}`)
  console.log(`技术栈事实: SUMMARY 表 ${formatStackSummary(stack).length} 行（缺失维度 ${stack.missing.length} 个）\n`)

  // dry-run 模式：只输出候选清单，不落盘（供 AI/用户确认后正式初始化）
  if (dryRun) {
    console.log(JSON.stringify({
      projectType,
      sourceRoot,
      domainAxis,
      platform,
      domains,
      conventionSources: sources,
      conventionRules: rules,
      techStack: stack,
      warnings,
      templates: selectTemplates(projectType),
      kbRoot: toSlash(path.relative(PROJECT_ROOT, KB_ROOT))
    }, null, 2))
    console.log('\n[DRY-RUN] 未落盘。确认域清单后去掉 --dry-run 正式初始化。')
    // 用 exitCode 而非 exit：管道下 process.exit 会截断未 flush 的 stdout JSON
    process.exitCode = 0
    return
  }

  // 3. 创建目录
  const DIRS = [
    ...domains.map(d => path.join(KB_ROOT, 'business', d)),
    ...domains.map(d => path.join(KB_ROOT, 'business', d, 'custom')),
    path.join(KB_ROOT, 'common'),
    path.join(KB_ROOT, 'templates')
  ]
  for (const dir of DIRS) {
    if (fs.existsSync(dir)) { skipped++; continue }
    try {
      fs.mkdirSync(dir, { recursive: true })
      created++
      console.log(`  ✅ ${toSlash(path.relative(PROJECT_ROOT, dir))}`)
    } catch (e) { errors.push(`创建失败: ${dir}`) }
  }

  // 4. 写项目画像 .profile.yaml
  if (!fs.existsSync(PROFILE_PATH) || force) {
    const profileYaml = [
      '# 项目画像 — 知识库动态生成的输入',
      '# 由 kb-init 自动推断，可手动修改后重建',
      `project_type: "${projectType}"`,
      `source_root: "${sourceRoot}"`,
      `domain_axis: "${domainAxis}"`,
      ...(platform ? [`platform: "${platform}"`] : []),
      ''
    ].join('\n')
    try {
      fs.writeFileSync(PROFILE_PATH, profileYaml, 'utf-8')
      created++
      console.log('  ✅ .profile.yaml')
    } catch (e) { errors.push(`写入失败: ${PROFILE_PATH}`) }
  } else { skipped++ }

  // 5/6/7. AI 协作文档与 README：统一「总是构建 → 与旧内容比对 → 有差异才写」
  //    文件已存在 ≠ 永不重写：否则新增业务域永远进不了 overview 的域地图与 meta.yaml。
  //    CUSTOM 区由 extractCustomOrDefault 保留、关键词列由 extractDomainKeywords 沿用，
  //    脚本块重写不会冲掉 AI / 人工内容；--force 与普通重跑在此语义一致。
  //    README 的正文包在 CUSTOM 标记里，同样走块级合并（--force 不重置整文件）
  const writeCollabDoc = (absPath, displayName, build) => {
    const oldContent = safeRead(absPath)
    const newContent = build(oldContent)
    // 多个 CUSTOM 块：全部拼接保留（extractCustomOrDefault 已处理），另出 warning 请人工确认
    if (extractCustomBlocks(oldContent).length > 1) {
      const msg = `${displayName} 含多个 CUSTOM 区，已全部拼接保留，请人工确认合并结果`
      warnings.push(msg)
      console.error(`[WARN] ${msg}`)
    }
    if (oldContent === newContent) { skipped++; return }
    // CUSTOM 区之外的手工正文（如 AI 手加的章节）会被脚本重写 ——
    // 不静默丢弃、也不塞进 CUSTOM（第二信源），出 warning 指引放入 CUSTOM 区
    if (outsideBodyChanged(oldContent, newContent)) {
      const msg = `${displayName} 在 CUSTOM 区之外存在正文，重写时该部分会被脚本刷新；手工内容请放入 CUSTOM 区维护`
      warnings.push(msg)
      console.error(`[WARN] ${msg}`)
    }
    try {
      fs.writeFileSync(absPath, newContent, 'utf-8')
      created++
      console.log(`  ✅ ${displayName}${oldContent == null ? '' : '（块级合并，CUSTOM 区保留）'}`)
    } catch (e) { errors.push(`写入失败: ${absPath}`) }
  }
  for (const d of domains) {
    writeCollabDoc(
      path.join(KB_ROOT, 'business', d, 'custom', 'README.md'),
      `business/${d}/custom/README.md`,
      old => `# ${d} 域 — 手工文档索引\n\n<!-- CUSTOM:START -->\n${extractCustomOrDefault(old, '后续开发中由人工补充。', 'readme')}\n<!-- CUSTOM:END -->\n`
    )
  }
  writeCollabDoc(
    path.join(KB_ROOT, 'common', 'README.md'),
    'common/README.md',
    old => `# 通用知识\n\n<!-- CUSTOM:START -->\n${extractCustomOrDefault(old, '跨域共享的开发规范、常用库指南、技术专题。', 'readme')}\n<!-- CUSTOM:END -->\n`
  )
  writeCollabDoc(path.join(KB_ROOT, 'overview.md'), 'overview.md', old => buildOverviewDoc(pkg ? pkg.name : null, domains, old))
  // 预构建 stack.md 内容（writeCollabDoc 与 validateRoles 用同一份，避免双份构建）；
  // ROLES 存在即保留（buildRolesBlock），校验只出 warning（rolesIssues 供 Step 3.5 提示补写）
  const stackAbs = path.join(KB_ROOT, 'common', 'stack.md')
  const stackDocContent = buildStackDoc(stack, safeRead(stackAbs))
  writeCollabDoc(stackAbs, 'common/stack.md', () => stackDocContent)
  const rolesResult = validateRoles(stackDocContent, collectAllDepNames())
  writeCollabDoc(path.join(KB_ROOT, 'common', 'conventions.md'), 'common/conventions.md', old => buildConventionsDoc(rules, sources, old))

  // 8. meta.yaml：不存在时生成完整骨架；已存在时只为「本次扫描新出现的域」追加 domains 项
  //    （已有域的 entry_files / description 属 AI，任何情况下一律不动，禁止整文件重写）
  const metaPath = path.join(KB_ROOT, 'meta.yaml')
  const metaMerge = mergeMetaYaml(metaPath, domains)
  if (metaMerge.content === metaMerge.old) {
    skipped++
  } else {
    try {
      fs.writeFileSync(metaPath, metaMerge.content, 'utf-8')
      created++
      console.log(`  ✅ meta.yaml${metaMerge.old == null ? '（骨架；entry_files / description 由 AI 填充）' : `（追加新域: ${metaMerge.addedIds.join(', ')}）`}`)
    } catch (e) { errors.push(`写入失败: ${metaPath}`) }
  }

  // 9. 模板缺失 warning（selectTemplates 声明的每个模板检查 Skill 目录存在性，防假模板）
  const selectedTemplates = selectTemplates(projectType)
  for (const name of selectedTemplates) {
    const inCommon = fs.existsSync(path.join(TMPL_COMMON, `${name}.template.md`))
    const inType = fs.existsSync(path.join(TMPL_BY_TYPE, projectType, `${name}.template.md`))
    if (!inCommon && !inType) {
      const msg = `selectTemplates 声明了模板 ${name}.template.md，但 Skill 模板目录中不存在（声明与实际不一致）`
      warnings.push(msg)
      console.error(`[WARN] ${msg}`)
    }
  }

  // 10. 复制模板（common 通用模板 + 本项目类型的特有模板，Skill 捆绑 → 项目）
  if (fs.existsSync(TMPL_COMMON)) {
    for (const f of fs.readdirSync(TMPL_COMMON).filter(f => f.endsWith('.template.md'))) {
      const dst = path.join(KB_ROOT, 'templates', f)
      if (fs.existsSync(dst) && !force) { skipped++; continue }
      try {
        fs.copyFileSync(path.join(TMPL_COMMON, f), dst)
        created++
        console.log(`  ✅ templates/${f}`)
      } catch (e) { errors.push(`复制失败: ${f}`) }
    }
  }
  const typeTplDir = path.join(TMPL_BY_TYPE, projectType)
  if (fs.existsSync(typeTplDir)) {
    for (const f of fs.readdirSync(typeTplDir).filter(f => f.endsWith('.template.md'))) {
      const base = f.replace('.template.md', '')
      if (!selectedTemplates.includes(base)) continue
      const dst = path.join(KB_ROOT, 'templates', f)
      if (fs.existsSync(dst) && !force) { skipped++; continue }
      try {
        fs.copyFileSync(path.join(typeTplDir, f), dst)
        created++
        console.log(`  ✅ templates/${f}`)
      } catch (e) { errors.push(`复制失败: ${f}`) }
    }
  }

  // 11. 收尾自检：只校验脚本自身负责落盘的产物；
  //     缺件 = 写入失败 → 非零退出 + missing[]；不对 AI 之后填什么做事前校验
  const missing = []
  const expectedArtifacts = [
    PROFILE_PATH,
    path.join(KB_ROOT, 'overview.md'),
    path.join(KB_ROOT, 'meta.yaml'),
    path.join(KB_ROOT, 'common', 'stack.md'),
    path.join(KB_ROOT, 'common', 'conventions.md'),
    ...selectedTemplates.map(n => path.join(KB_ROOT, 'templates', `${n}.template.md`))
  ]
  for (const p of expectedArtifacts) {
    if (!fs.existsSync(p)) missing.push(toSlash(path.relative(PROJECT_ROOT, p)))
  }
  if (missing.length > 0) {
    errors.push(`收尾自检发现产物缺失: ${missing.join(', ')}`)
    missing.forEach(m => console.error(`  ❌ 缺失: ${m}`))
  }

  console.log(`\n完成: 创建 ${created}, 跳过 ${skipped}, 错误 ${errors.length}`)
  if (errors.length) errors.forEach(e => console.error(`  ❌ ${e}`))

  // 12. 输出 JSON 供 kb-init SKILL (AI) 消费（只增字段不破坏既有结构：
  //     stackMissing = 缺失维度 key 清单、rolesIssues = ROLES 校验 warning）
  console.log('\n' + JSON.stringify({
    projectType,
    sourceRoot,
    domainAxis,
    platform,
    domains,
    conventionSources: sources,
    conventionRules: rules,
    techStack: stack,
    stackMissing: stack.missing,
    rolesIssues: rolesResult.issues,
    templates: selectedTemplates,
    kbRoot: toSlash(path.relative(PROJECT_ROOT, KB_ROOT)),
    warnings,
    missing
  }, null, 2))
  // 用 exitCode 而非 exit：管道下 process.exit 会截断未 flush 的 stdout JSON，
  // 让事件循环自然排空后再退出，脚本→AI 的输出契约才稳
  process.exitCode = errors.length > 0 || missing.length > 0 ? 1 : 0
}

main()
