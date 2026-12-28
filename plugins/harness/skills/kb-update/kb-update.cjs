#!/usr/bin/env node
/**
 * kb-update.cjs — 知识库增量同步辅助脚本（仅负责确定性机械采集）
 *
 * 职责：
 *   1. 定位知识库根（优先 `.docs/llm-knowledge/kb.json`，降级兼容旧版 `[<platform>/]meta.yaml`）
 *   2. 采集 git 变更并集（committed + working-tree + untracked，utf-8 路径不转义）
 *   3. 分离知识库自身文档变更、检测配置文件漂移信号（configChanged）
 *   4. 按域声明路径匹配受影响域 + 域路径健康检查
 *   5. 扫描 `.codebuddy/plans/* /prototype-analysis.md` 待归档原型文档（自动去重）
 *
 * 文档内容更新、代码更改总结（changelog.md）与规则更新均由 AI 完成。
 */

const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const PROJECT_ROOT = process.cwd()
const errors = []
const warnings = []

const CONFIG_DRIFT_RE = /(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?|\.prettierrc(?:\.[^/]+)?|biome\.json|vite\.config\.[^/]+|webpack\.config\.[^/]+|nuxt\.config\.[^/]+|next\.config\.[^/]+|pom\.xml|build\.gradle(?:\.kts)?|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml)$/i
const STALE_FILE_RE = /^(?!.*[*?])\S+\/\S+\.[a-z0-9]{1,8}$/i
const UNMATCHED_NOISE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|\.gitignore|\.gitattributes|\.eslintignore|\.prettierignore|\.editorconfig)$|\.(?:svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|mp4|pdf|zip)$/i

function toPosix (p) {
  return String(p).replace(/\\/g, '/')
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
  const out = { commitHash: '', kbRoot: '', includeKbDocs: false, help: false }
  for (const arg of argv.slice(2)) {
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--include-kb-docs') out.includeKbDocs = true
    else if (arg.startsWith('--kb-root=')) out.kbRoot = arg.slice('--kb-root='.length).trim()
    else if (!arg.startsWith('--')) out.commitHash = arg.trim()
  }
  return out
}

function resolveKbRoot (overrideDir) {
  const docsRoot = path.join(PROJECT_ROOT, '.docs', 'llm-knowledge')
  const checked = []

  if (overrideDir) {
    const dir = path.resolve(PROJECT_ROOT, overrideDir)
    checked.push(dir)
    if (fs.existsSync(path.join(dir, 'kb.json'))) return { kbRoot: dir, indexPath: path.join(dir, 'kb.json'), format: 'v2', checked }
    if (fs.existsSync(path.join(dir, 'meta.yaml'))) return { kbRoot: dir, indexPath: path.join(dir, 'meta.yaml'), format: 'legacy', checked }
    return { kbRoot: dir, indexPath: null, format: 'none', checked }
  }

  // 1) 优先新版扁平布局 kb.json
  checked.push(docsRoot)
  if (fs.existsSync(path.join(docsRoot, 'kb.json'))) {
    return { kbRoot: docsRoot, indexPath: path.join(docsRoot, 'kb.json'), format: 'v2', checked }
  }

  // 2) 降级兼容旧版 meta.yaml（扁平或一层端层子目录）
  const legacyCandidates = [docsRoot]
  try {
    for (const ent of fs.readdirSync(docsRoot, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const sub = path.join(docsRoot, ent.name)
        checked.push(sub)
        legacyCandidates.push(sub)
      }
    }
  } catch (e) { /* 目录不存在 */ }

  const withMeta = legacyCandidates.filter(dir => fs.existsSync(path.join(dir, 'meta.yaml')))
  if (withMeta.length === 0) return { kbRoot: docsRoot, indexPath: null, format: 'none', checked }

  withMeta.sort((a, b) => {
    const score = d => (fs.existsSync(path.join(d, 'business')) ? 2 : 0) + (fs.existsSync(path.join(d, 'overview.md')) ? 1 : 0)
    return score(b) - score(a)
  })
  return { kbRoot: withMeta[0], indexPath: path.join(withMeta[0], 'meta.yaml'), format: 'legacy', checked }
}

/** 轻量 glob/前缀匹配（支持 * / **，零依赖） */
function matchPattern (file, pattern) {
  if (!pattern) return false
  const pat = toPosix(pattern).replace(/^\.\//, '')
  if (!pat) return false
  if (pat.includes('*')) {
    const regexStr = '^' + pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::GLOBSTAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/::GLOBSTAR::/g, '.*') + '$'
    if (new RegExp(regexStr).test(file)) return true
    const prefix = pat.split('*')[0]
    return Boolean(prefix) && file.startsWith(prefix)
  }
  const clean = pat.replace(/\/$/, '')
  return file === clean || file.startsWith(clean + '/') || (!clean.includes('/') && file.includes(clean))
}

function loadV2Index (indexPath) {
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
  return {
    lastHash: data.git?.hash || '',
    domains,
    designStoryIds
  }
}

/** 遗留 meta.yaml 最小只读解析 */
function loadLegacyIndex (indexPath) {
  const content = fs.readFileSync(indexPath, 'utf-8')
  const gitBlock = content.match(/git:\s*\n([\s\S]*?)(?=\n\S|$)/)
  const lastHash = gitBlock?.[1]?.match(/hash:\s*"([^"]+)"/)?.[1] || ''
  const designStoryIds = [...new Set([...content.matchAll(/story_id:\s*"([^"]+)"/g)].map(m => m[1]))]
  const domains = []
  const domainsBlock = content.match(/domains:\s*\n([\s\S]*?)(?=\n\S|$)/)?.[1] || ''
  const blocks = domainsBlock.split(/\r?\n(?= {2}- id:)/)

  for (const block of blocks) {
    const id = block.match(/^\s*- id:\s*"([^"]+)"/)?.[1]
    if (!id) continue
    const docPath = block.match(/path:\s*"([^"]+)"/)?.[1] || `business/${id}/`
    const files = []
    const fieldRe = /\b\w*(?:files|stores|apis|components|entries)\s*:\s*(\[[\s\S]*?\]|\r?\n[ \t]*- "[\s\S]*?(?=\r?\n[ \t]*(?:\w|#|- id:)|\r?\n[ \t]*$|$))/g
    let m
    while ((m = fieldRe.exec(block)) !== null) {
      for (const q of m[1].match(/"([^"]+)"/g) || []) files.push(q.slice(1, -1))
    }
    domains.push({ id, name: id, doc: docPath, paths: [...new Set(files)] })
  }
  return { lastHash, domains, designStoryIds }
}

function scanDesignDocs (kbRoot, format, domains, designStoryIds) {
  const plansDir = path.join(PROJECT_ROOT, '.codebuddy', 'plans')
  const designDocs = []
  const skippedDesignStories = []
  if (!fs.existsSync(plansDir)) return { designDocs, skippedDesignStories }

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
    const prototypeUrl = (content.match(/prototype_url:\s*(.+)/) || content.match(/原型链接.*?(https?:\/\/[^\s)]+)/))?.[1]?.trim() || ''

    let targetDomain = null
    const statePath = path.join(plansDir, storyId, 'e2e-state.json')
    if (fs.existsSync(statePath)) {
      try {
        const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
        if (st.domain && domains.some(d => d.id === st.domain)) targetDomain = st.domain
      } catch (e) { /* 忽略 */ }
    }

    if (!targetDomain) {
      warnings.push(`原型文档 "${storyId}" 未匹配到目标域（e2e-state.json 无有效 domain），targetDomain 置 null`)
    }

    const fileName = title.replace(/[^\w\u4e00-\u9fff-]/g, '-').replace(/-+/g, '-').toLowerCase() + '.md'
    const relTarget = targetDomain
      ? (format === 'legacy' ? `business/${targetDomain}/design/${fileName}` : `design/${targetDomain}/${fileName}`)
      : null

    designDocs.push({
      storyId,
      title,
      prototypeUrl,
      sourcePath: toPosix(protoPath),
      targetDomain,
      targetPath: relTarget,
      targetDir: relTarget ? toPosix(path.dirname(path.join(kbRoot, relTarget))) : null,
      fileName
    })
  }
  return { designDocs, skippedDesignStories }
}

// ─── 主逻辑 ──────────────────────────────────────────────────

const cli = parseArgs(process.argv)
if (cli.help) {
  console.log([
    'kb-update.cjs — 知识库增量同步采集（git diff + 域匹配 + 配置漂移 + 原型扫描）',
    '用法:',
    '  node kb-update.cjs [commitHash] [--kb-root=<path>] [--include-kb-docs]'
  ].join('\n'))
  process.exit(0)
}

const { kbRoot, indexPath, format, checked } = resolveKbRoot(cli.kbRoot || process.env.KB_ROOT || '')
if (!indexPath) {
  warnings.push(`未找到知识库索引 kb.json / meta.yaml（已探测：${checked.join(', ')}）`)
}

const currentHash = git('rev-parse HEAD')
if (!currentHash) errors.push('git rev-parse HEAD 失败（不在 git 仓库或 git 不可用）')

let index = { lastHash: '', domains: [], designStoryIds: [] }
if (indexPath) {
  try {
    index = format === 'v2' ? loadV2Index(indexPath) : loadLegacyIndex(indexPath)
  } catch (e) {
    warnings.push(`索引解析失败（${path.basename(indexPath)}）：${e.message}`)
  }
}

const lastHash = cli.commitHash || index.lastHash || currentHash

// 域路径健康检查（仅校验首段目录在仓库根存在的完整相对路径，避免把遗留子路径片段如 Components/Foo.vue 误报为失效）
for (const d of index.domains) {
  if (d.paths.length === 0) {
    warnings.push(`域 "${d.id}" 未声明任何路径，将无法自动匹配变更`)
    continue
  }
  const stale = d.paths.filter(p => {
    if (!STALE_FILE_RE.test(p)) return false
    const topDir = toPosix(p).replace(/^\.\//, '').split('/')[0]
    if (!topDir || !fs.existsSync(path.join(PROJECT_ROOT, topDir))) return false
    return !fs.existsSync(path.join(PROJECT_ROOT, p))
  })
  if (stale.length > 0) warnings.push(`域 "${d.id}" 存在已失效文件路径：${stale.join(', ')}`)
}

// 变更文件并集
const changedSet = new Set()
const addFiles = out => out.split('\n').map(normalizePath).filter(Boolean).forEach(f => changedSet.add(f))
const diffSources = []

if (lastHash && currentHash && lastHash !== currentHash) {
  const out = git(`diff --name-only ${lastHash}..${currentHash}`)
  if (out) { addFiles(out); diffSources.push(`committed:${lastHash.slice(0, 8)}..${currentHash.slice(0, 8)}`) }
}
const wtOut = git('diff --name-only HEAD')
if (wtOut) { addFiles(wtOut); diffSources.push('working-tree') }
const untrackedOut = git('ls-files --others --exclude-standard')
if (untrackedOut) { addFiles(untrackedOut); diffSources.push('untracked') }
if (diffSources.length === 0) diffSources.push('none')

// 分离知识库自身文档
const kbPrefixes = ['.docs/llm-knowledge/']
const kbRel = toPosix(path.relative(PROJECT_ROOT, kbRoot))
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
const rawUnmatched = changedFiles.filter(f => !matchedSet.has(f))
const unmatchedFiles = rawUnmatched.filter(f => !UNMATCHED_NOISE_RE.test(f))
const ignoredUnmatchedCount = rawUnmatched.length - unmatchedFiles.length

const { designDocs, skippedDesignStories } = scanDesignDocs(kbRoot, format, index.domains, index.designStoryIds)

console.log(JSON.stringify({
  kbRoot: toPosix(kbRoot),
  indexPath: indexPath ? toPosix(indexPath) : null,
  format,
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
  warnings,
  errors
}, null, 2))
