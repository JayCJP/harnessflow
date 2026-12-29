#!/usr/bin/env node
/**
 * kb-update.cjs — 按端层分目录的知识库增量同步采集脚本（仅负责确定性机械采集）
 *
 * 唯一规范布局（无旧版兼容）：
 *   .docs/llm-knowledge/<layer>/kb.json（典型 layer: frontend / backend）
 *
 * 职责：
 *   1. 自动探测 `.docs/llm-knowledge/<layer>/kb.json`（支持单端层与前后端多端层同仓，或用 --layer / --kb-root 精确指定）
 *   2. 采集 git 变更并集（committed + working-tree + untracked，utf-8 路径不转义）
 *   3. 分离知识库自身文档变更、检测配置文件漂移信号（configChanged）
 *   4. 按域声明路径匹配受影响域 + 域路径/域文档健康检查
 *   5. 扫描 `.codebuddy/plans/* /prototype-analysis.md` 待归档原型文档（自动去重 + 单命中域推荐）
 *
 * 文档内容更新、代码更改总结（changelog.md）与规则更新均由 AI 完成。
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const PROJECT_ROOT = process.cwd()
const LAYER_PRIORITY = { frontend: 0, backend: 1 }

const CONFIG_DRIFT_RE = /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?|\.prettierrc(?:\.[^/]+)?|biome\.json|vite\.config\.[^/]+|webpack\.config\.[^/]+|nuxt\.config\.[^/]+|next\.config\.[^/]+|pom\.xml|build\.gradle(?:\.kts)?|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml)$/i
const UNMATCHED_NOISE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|\.gitignore|\.gitattributes|\.eslintignore|\.prettierignore|\.editorconfig)$|\.(?:svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|mp4|pdf|zip)$/i

function toPosix (p) {
  return String(p).replace(/\\/g, '/')
}

function compareLayer (a, b) {
  const pa = Object.prototype.hasOwnProperty.call(LAYER_PRIORITY, a) ? LAYER_PRIORITY[a] : 100
  const pb = Object.prototype.hasOwnProperty.call(LAYER_PRIORITY, b) ? LAYER_PRIORITY[b] : 100
  if (pa !== pb) return pa - pb
  return a.localeCompare(b)
}

function git (args) {
  try {
    return execSync(`git -c core.quotepath=false ${args}`, {
      cwd: PROJECT_ROOT,
      encoding: 'utf-8',
      timeout: 15000
    }).trim()
  } catch (e) {
    return ''
  }
}

function normalizePath (raw) {
  let p = raw.trim()
  if (p.length > 1 && p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1)
    const hadOctal = /\\([0-7]{3})/.test(p)
    p = p.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
    if (hadOctal) {
      try { p = Buffer.from(p, 'latin1').toString('utf8') } catch (e) { /* 保留原值 */ }
    }
  }
  return toPosix(p)
}

function parseArgs (argv) {
  const out = { commitHash: '', layer: '', kbRoot: '', includeKbDocs: false, help: false }
  for (const arg of argv.slice(2)) {
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--include-kb-docs') out.includeKbDocs = true
    else if (arg.startsWith('--layer=')) out.layer = arg.slice('--layer='.length).trim()
    else if (arg.startsWith('--kb-root=')) out.kbRoot = arg.slice('--kb-root='.length).trim()
    else if (!arg.startsWith('--')) out.commitHash = arg.trim()
  }
  return out
}

function discoverKbTargets ({ kbRoot, layer }) {
  const docsRoot = path.join(PROJECT_ROOT, '.docs', 'llm-knowledge')
  const checked = []

  if (kbRoot) {
    const dir = path.resolve(PROJECT_ROOT, kbRoot)
    const idx = path.join(dir, 'kb.json')
    checked.push(dir)
    if (!fs.existsSync(idx)) return { targets: [], checked }
    let detectedLayer = layer || path.basename(dir)
    try {
      const parsed = JSON.parse(fs.readFileSync(idx, 'utf-8'))
      if (!layer && parsed.layer) detectedLayer = String(parsed.layer)
    } catch (e) { /* 解析错误交由主流程告警 */ }
    return { targets: [{ layer: detectedLayer, kbRoot: dir, indexPath: idx }], checked }
  }

  if (layer) {
    const dir = path.join(docsRoot, layer)
    const idx = path.join(dir, 'kb.json')
    checked.push(dir)
    if (!fs.existsSync(idx)) return { targets: [], checked }
    return { targets: [{ layer, kbRoot: dir, indexPath: idx }], checked }
  }

  checked.push(docsRoot)
  if (!fs.existsSync(docsRoot)) return { targets: [], checked }

  let subDirs = []
  try {
    subDirs = fs.readdirSync(docsRoot, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
      .sort(compareLayer)
  } catch (e) {
    return { targets: [], checked }
  }

  const targets = []
  for (const sub of subDirs) {
    const dir = path.join(docsRoot, sub)
    const idx = path.join(dir, 'kb.json')
    checked.push(dir)
    if (fs.existsSync(idx)) {
      targets.push({ layer: sub, kbRoot: dir, indexPath: idx })
    }
  }
  return { targets, checked }
}

/**
 * 标准仓库相对路径 glob / 前缀匹配（零依赖）：
 *   - 支持 `** /`（0 层或多层目录）、`/**`、`*`、`?`
 *   - 无通配符时精确匹配文件或目录前缀
 */
function matchPattern (file, pattern) {
  if (!pattern) return false
  const pat = toPosix(pattern).replace(/^\.\//, '')
  if (!pat) return false

  if (/[*?]/.test(pat)) {
    const regexStr = '^' + pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\/\*\*\//g, '::SLASH_GLOBSTAR_SLASH::')
      .replace(/^\*\*\//g, '::HEAD_GLOBSTAR::')
      .replace(/\/\*\*$/g, '::TAIL_GLOBSTAR::')
      .replace(/\*\*/g, '::GLOBSTAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::SLASH_GLOBSTAR_SLASH::/g, '(?:/.*)?/')
      .replace(/::HEAD_GLOBSTAR::/g, '(?:.*/)?')
      .replace(/::TAIL_GLOBSTAR::/g, '(?:/.*)?')
      .replace(/::GLOBSTAR::/g, '.*') + '$'
    return new RegExp(regexStr).test(file)
  }

  const clean = pat.replace(/\/$/, '')
  return file === clean || file.startsWith(clean + '/')
}

function loadIndex (indexPath) {
  const data = JSON.parse(fs.readFileSync(indexPath, 'utf-8'))
  const domains = (Array.isArray(data.domains) ? data.domains : []).map(d => ({
    id: d.id,
    name: d.name || d.id,
    doc: d.doc || `domains/${d.id}.md`,
    paths: [...new Set([...(d.paths || []), ...(d.entryFiles || [])])]
  }))
  const designStoryIds = (Array.isArray(data.designDocs) ? data.designDocs : [])
    .map(d => d.storyId)
    .filter(Boolean)
  const rawSourceRoot = data.project?.sourceRoot
    ? toPosix(data.project.sourceRoot).replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '')
    : ''
  const sourceRoot = rawSourceRoot === '.' ? '' : rawSourceRoot
  return {
    layer: data.layer || '',
    sourceRoot,
    lastHash: data.git?.hash || '',
    domains,
    designStoryIds
  }
}

function scanDesignDocs (kbRoot, domains, designStoryIds, affectedDomains, warnings) {
  const plansDir = path.join(PROJECT_ROOT, '.codebuddy', 'plans')
  const designDocs = []
  const skippedDesignStories = []
  if (!fs.existsSync(plansDir)) return { designDocs, skippedDesignStories }

  const singleAffected = affectedDomains.length === 1 ? affectedDomains[0].id : null

  for (const ent of fs.readdirSync(plansDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue
    const storyId = ent.name
    const protoPath = path.join(plansDir, storyId, 'prototype-analysis.md')
    if (!fs.existsSync(protoPath)) continue

    if (designStoryIds.includes(storyId)) {
      skippedDesignStories.push(storyId)
      continue
    }

    const content = fs.readFileSync(protoPath, 'utf-8')
    const title = content.match(/^#\s+(.+)/m)?.[1]?.trim() || storyId
    const prototypeUrl = (content.match(/prototype_url:\s*(.+)/) || content.match(/原型链接.*?(https?:\/\/[^\s)`]+)/))?.[1]?.trim() || ''

    let targetDomain = null
    const statePath = path.join(plansDir, storyId, 'e2e-state.json')
    if (fs.existsSync(statePath)) {
      try {
        const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
        if (st.domain && domains.some(d => d.id === st.domain)) targetDomain = st.domain
      } catch (e) { /* 忽略 */ }
    }

    if (!targetDomain) {
      const hint = singleAffected ? `（建议域: ${singleAffected}）` : ''
      warnings.push(`原型文档 "${storyId}" 未匹配到目标域（e2e-state.json 无有效 domain），targetDomain 置 null${hint}`)
    }

    const fileName = title.replace(/[^\w\u4e00-\u9fff-]/g, '-').replace(/-+/g, '-').toLowerCase() + '.md'
    const relTarget = targetDomain ? `design/${targetDomain}/${fileName}` : null

    designDocs.push({
      storyId,
      title,
      prototypeUrl,
      sourcePath: toPosix(protoPath),
      targetDomain,
      suggestedDomain: targetDomain || singleAffected,
      targetPath: relTarget,
      targetDir: relTarget ? toPosix(path.dirname(path.join(kbRoot, relTarget))) : null,
      fileName
    })
  }
  return { designDocs, skippedDesignStories }
}

function collectLayerReport (target, { cli, currentHash, wtFiles, untrackedFiles }) {
  const warnings = []
  let index = { layer: target.layer, sourceRoot: '', lastHash: '', domains: [], designStoryIds: [] }
  try {
    index = loadIndex(target.indexPath)
  } catch (e) {
    warnings.push(`索引解析失败（${toPosix(target.indexPath)}）：${e.message}`)
  }

  const lastHash = cli.commitHash || index.lastHash || currentHash

  // 域路径与域文档健康检查
  for (const d of index.domains) {
    if (d.paths.length === 0) {
      warnings.push(`域 "${d.id}" 未声明任何路径，将无法自动匹配变更`)
    } else {
      const stale = d.paths.filter(p => {
        if (/[*?]/.test(p)) return false
        const clean = toPosix(p).replace(/^\.\//, '')
        return !fs.existsSync(path.join(PROJECT_ROOT, clean))
      })
      if (stale.length > 0) warnings.push(`域 "${d.id}" 存在已失效路径：${stale.join(', ')}`)
    }
    const docAbs = path.join(target.kbRoot, d.doc)
    if (!fs.existsSync(docAbs)) {
      warnings.push(`域 "${d.id}" 声明的域文档不存在：${d.doc}`)
    }
  }

  // 变更文件并集
  const changedSet = new Set()
  const diffSources = []
  if (lastHash && currentHash && lastHash !== currentHash) {
    const out = git(`diff --name-only ${lastHash}..${currentHash}`)
    const committed = out ? out.split('\n').map(normalizePath).filter(Boolean) : []
    if (committed.length > 0) {
      committed.forEach(f => changedSet.add(f))
      diffSources.push(`committed:${lastHash.slice(0, 8)}..${currentHash.slice(0, 8)}`)
    }
  }
  if (wtFiles.length > 0) {
    wtFiles.forEach(f => changedSet.add(f))
    diffSources.push('working-tree')
  }
  if (untrackedFiles.length > 0) {
    untrackedFiles.forEach(f => changedSet.add(f))
    diffSources.push('untracked')
  }
  if (diffSources.length === 0) diffSources.push('none')

  // 分离知识库自身文档
  const kbPrefixes = ['.docs/llm-knowledge/']
  const kbRel = toPosix(path.relative(PROJECT_ROOT, target.kbRoot))
  if (kbRel && !kbRel.startsWith('..') && !kbPrefixes.includes(kbRel + '/')) kbPrefixes.push(kbRel + '/')

  const allChanged = [...changedSet]
  const kbDocFiles = allChanged.filter(f => kbPrefixes.some(p => f.startsWith(p)))
  const changedFiles = cli.includeKbDocs ? allChanged : allChanged.filter(f => !kbDocFiles.includes(f))
  const configChanged = changedFiles.filter(f => CONFIG_DRIFT_RE.test(f))

  if (allChanged.length === 0) warnings.push('未采集到任何变更文件（已提交区间为空且工作区干净）')

  const affectedDomains = []
  const matchedSet = new Set()
  for (const d of index.domains) {
    const matched = changedFiles.filter(f => d.paths.some(p => matchPattern(f, p)))
    if (matched.length > 0) {
      matched.forEach(f => matchedSet.add(f))
      affectedDomains.push({ id: d.id, name: d.name, doc: d.doc, matchedFiles: matched })
    }
  }

  // 多端层同仓时，若声明了 sourceRoot，则 unmatchedFiles 聚焦于本端层源码根（避免把后端文件算成前端未归属）
  const scopePrefix = index.sourceRoot ? `${index.sourceRoot}/` : ''
  const rawUnmatched = changedFiles.filter(f => {
    if (matchedSet.has(f)) return false
    if (scopePrefix && !f.startsWith(scopePrefix) && !CONFIG_DRIFT_RE.test(f)) return false
    return true
  })
  const unmatchedFiles = rawUnmatched.filter(f => !UNMATCHED_NOISE_RE.test(f))
  const ignoredUnmatchedCount = rawUnmatched.length - unmatchedFiles.length

  const { designDocs, skippedDesignStories } = scanDesignDocs(
    target.kbRoot,
    index.domains,
    index.designStoryIds,
    affectedDomains,
    warnings
  )

  return {
    layer: index.layer || target.layer,
    kbRoot: toPosix(target.kbRoot),
    indexPath: toPosix(target.indexPath),
    lastHash,
    currentHash,
    diffSource: diffSources.join('+'),
    changedFiles,
    unmatchedFiles,
    ignoredUnmatchedCount,
    configChanged,
    kbDocFiles,
    affectedDomains,
    designDocs,
    skippedDesignStories,
    warnings
  }
}

// ─── 主逻辑 ──────────────────────────────────────────────────

const cli = parseArgs(process.argv)
if (cli.help) {
  console.log([
    'kb-update.cjs — 按端层分目录的知识库增量同步采集（git diff + 域匹配 + 配置漂移 + 原型扫描）',
    '用法:',
    '  node kb-update.cjs [commitHash] [--layer=<frontend|backend|...>] [--kb-root=<path>] [--include-kb-docs]'
  ].join('\n'))
  process.exit(0)
}

const errors = []
const currentHash = git('rev-parse HEAD')
if (!currentHash) errors.push('git rev-parse HEAD 失败（不在 git 仓库或 git 不可用）')

const wtOut = git('diff --name-only HEAD')
const wtFiles = wtOut ? wtOut.split('\n').map(normalizePath).filter(Boolean) : []
const untrackedOut = git('ls-files --others --exclude-standard')
const untrackedFiles = untrackedOut ? untrackedOut.split('\n').map(normalizePath).filter(Boolean) : []

const { targets, checked } = discoverKbTargets({
  kbRoot: cli.kbRoot || process.env.KB_ROOT || '',
  layer: cli.layer || process.env.KB_LAYER || ''
})

if (targets.length === 0) {
  console.log(JSON.stringify({
    mode: 'none',
    layer: cli.layer || null,
    kbRoot: null,
    indexPath: null,
    lastHash: '',
    currentHash,
    diffSource: 'none',
    changedFiles: [],
    unmatchedFiles: [],
    ignoredUnmatchedCount: 0,
    configChanged: [],
    kbDocFiles: [],
    affectedDomains: [],
    designDocs: [],
    skippedDesignStories: [],
    warnings: [`未找到端层知识库索引 .docs/llm-knowledge/<layer>/kb.json（已探测：${checked.map(toPosix).join(', ')}）`],
    errors
  }, null, 2))
  process.exit(0)
}

const ctx = { cli, currentHash, wtFiles, untrackedFiles }
if (targets.length === 1) {
  const report = collectLayerReport(targets[0], ctx)
  console.log(JSON.stringify({ mode: 'single', ...report, errors }, null, 2))
} else {
  const layers = targets.map(t => collectLayerReport(t, ctx))
  console.log(JSON.stringify({ mode: 'multi', currentHash, layers, warnings: [], errors }, null, 2))
}
