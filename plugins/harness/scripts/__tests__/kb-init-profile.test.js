#!/usr/bin/env node
/**
 * kb-init-profile.test.js — kb-init v3 行为回归测试
 *
 * 覆盖（对应 KB_TECH_STACK 方案 3.x / 五）：
 *   1. plugin 自根修复：在插件根自身跑 --dry-run，source_root="." 且域非空
 *   2. 前端项目完整初始化：五件套骨架落盘、SUMMARY 含脚本事实、退出码 0
 *   3. --force 块级合并：SUMMARY 重写、CUSTOM 区内容保留（缺陷修复回归）
 *   4. 旧版 v2 conventions.md 迁移：CUSTOM 内容迁移保留
 *   5. 0 域不阻断（R6）：warnings + 退出码 0
 *   6. meta.yaml 骨架兼容 kb-update.cjs / gen-docs.cjs 的行级正则（正则原样复制自消费方）
 *   7. --refresh-profile：依赖变更后 changed/unchanged 结构与行级 diff、CUSTOM 保留
 *   8. --refresh-profile 未初始化：退出码 1
 *   9. 模板缺失 warning（克隆 Skill 删模板后触发）+ backend/library 模板落盘
 *  10. 收尾自检：.docs 是文件时写入全失败 → 非零退出 + missing[]
 *  11. --refresh-profile 无漂移：内容与 mtime 均不变（m-17）
 *  12. CRLF 文件块级合并：CUSTOM 保留且幂等（m-17）
 *  13. 多个 CUSTOM 块：全部拼接保留 + warning（m-04）
 *  14. BOM + 含 // 字符串：tsconfig 别名与 prettier 规则可抽取（m-02）
 *  15. 新增业务域重跑补进 overview/meta.yaml，已有域 entry_files 不动（M-01）
 *  16. refresh：缺 .profile.yaml 照常刷新（m-10）+ 写入失败 errors 字段（m-01）
 *
 * kb-init.cjs 是一次性 CLI：统一用 child_process.spawnSync(process.execPath, ...) 在
 * 独立临时目录（cwd = 沙箱根）里跑，断言落盘产物与退出码。每个用例独立临时目录，结束统一清理。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execSync } = require('child_process')

const { ok, section, summarize } = require('./_helpers')

const KB_INIT = path.join(__dirname, '..', '..', 'skills', 'kb-init', 'kb-init.cjs')
const SKILL_DIR = path.join(__dirname, '..', '..', 'skills', 'kb-init')

/** 各用例的临时目录，结束时统一清理 */
const tempRoots = []

/**
 * 创建独立临时目录（登记进 tempRoots 以便统一清理）
 * @param {string} [prefix] - 目录名前缀
 * @returns {string} 临时目录绝对路径
 */
function mkTemp (prefix = 'kb-init-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(root)
  return root
}

/**
 * 在指定 cwd 里跑 kb-init.cjs
 * @param {string} cwd - 目标项目根（即 kb-init 的 PROJECT_ROOT）
 * @param {string[]} [args] - CLI 参数
 * @returns {{ status: number, stdout: string, stderr: string }} spawnSync 结果
 */
function runKbInit (cwd, args = []) {
  return spawnSync(process.execPath, [KB_INIT, ...args], { cwd, encoding: 'utf-8', timeout: 60000 })
}

/**
 * 从「横幅 + JSON（+ 尾注）」混合 stdout 中抠出 JSON 对象
 * @param {string} stdout - 进程 stdout
 * @returns {Object|null} 解析失败返回 null
 */
function parseJsonFromStdout (stdout) {
  const text = stdout.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(text.slice(start, end + 1)) } catch (e) { return null }
}

/**
 * 搭建最小前端项目沙箱（vue + views 两域 + .editorconfig 规则）
 * @param {string} root - 项目根
 * @returns {void}
 */
function setupFrontendProject (root) {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'demo-app',
    scripts: { dev: 'vite', build: 'vite build', lint: 'eslint .', test: 'vitest run' },
    dependencies: { vue: '^3.4.21', pinia: '^2.1.0' },
    devDependencies: { vite: '^5.1.0', vitest: '^1.6.0' }
  }, null, 2))
  for (const d of ['src/views/order', 'src/views/user', 'src/api', 'src/store']) {
    fs.mkdirSync(path.join(root, ...d.split('/')), { recursive: true })
  }
  fs.writeFileSync(path.join(root, '.editorconfig'), 'root = true\n\n[*]\nindent_style = space\nindent_size = 2\nmax_line_length = 120\n')
}

/**
 * 把文件里第一个 <TODO> 占位替换为标记文本（模拟 AI 填写 CUSTOM 区）
 * @param {string} filePath - 文件路径
 * @param {string} marker - 标记文本
 * @returns {void}
 */
function replaceFirstTodo (filePath, marker) {
  const content = fs.readFileSync(filePath, 'utf-8')
  fs.writeFileSync(filePath, content.replace('<TODO>', marker), 'utf-8')
}

// ─── 1. plugin 自根 dry-run ──────────────────────────────────

section('1. plugin 自根修复：--dry-run 域非空且不落盘')
{
  const root = mkTemp()
  fs.writeFileSync(path.join(root, 'plugin.json'), '{}')
  for (const d of ['agents', 'skills', 'scripts/lib', 'scripts/services']) {
    fs.mkdirSync(path.join(root, ...d.split('/')), { recursive: true })
  }
  const r = runKbInit(root, ['--dry-run'])
  const out = parseJsonFromStdout(r.stdout)
  ok('退出码 0', r.status === 0)
  ok('sourceRoot 为 "."（自根）', out && out.sourceRoot === '.')
  ok('domains 非空且含 agents', out && Array.isArray(out.domains) && out.domains.includes('agents'))
  ok('scripts 拆分出 scripts-core', out && out.domains.includes('scripts-core'))
  ok('dry-run 未落盘 .docs', !fs.existsSync(path.join(root, '.docs')))
}

// ─── 2. 前端完整初始化 ────────────────────────────────────────

section('2. 前端项目完整初始化：五件套骨架 + 脚本事实 SUMMARY')
{
  const root = mkTemp('kb-init-frontend-')
  setupFrontendProject(root)
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  ok('退出码 0', r.status === 0)
  ok('conventionRules 含 .editorconfig 规则', out && out.conventionRules &&
    out.conventionRules.some(x => x.source === '.editorconfig' && x.key === 'indent_style' && x.value === 'space'))
  ok('conventionSources 带 scope 字段', out && out.conventionSources.every(s => s.scope === 'project' || s.scope === 'global'))
  ok('dry/正式 JSON 输出含 warnings 字段（只增字段）', out && Array.isArray(out.warnings) && out.warnings.length === 0)
  for (const f of ['.profile.yaml', 'overview.md', 'meta.yaml', 'common/stack.md', 'common/conventions.md', 'common/README.md']) {
    ok(`骨架存在: ${f}`, fs.existsSync(path.join(kb, ...f.split('/'))))
  }
  ok('前端特有模板落盘: pages/api/store', ['pages', 'api', 'store'].every(n =>
    fs.existsSync(path.join(kb, 'templates', `${n}.template.md`))))

  const stackMd = fs.readFileSync(path.join(kb, 'common', 'stack.md'), 'utf-8')
  ok('stack.md 有 SUMMARY 区块标记', stackMd.includes('<!-- SUMMARY:START -->') && stackMd.includes('<!-- SUMMARY:END -->'))
  // v3.1：SUMMARY 从 bullet 改为「类别 / 事实 / 证据」表格，缺失维度显式
  ok('SUMMARY 为表格形态（类别/事实/证据）', stackMd.includes('| 类别 | 事实 | 证据 |'))
  ok('依赖进表格行（生产/开发依赖全量）', stackMd.includes('| 生产依赖 |') && stackMd.includes('| 开发依赖 |'))
  ok('缺失维度显式（无锁文件 → 未发现锁文件）', stackMd.includes('未发现锁文件（依赖不可复现）'))
  ok('命令带语义标注（test=vitest run（测试））', stackMd.includes('test=vitest run（测试）'))
  ok('SUMMARY 含版本 range 原样: vue ^3.4.21', stackMd.includes('vue ^3.4.21'))
  ok('SUMMARY 含命令原文: dev=vite', stackMd.includes('dev=vite'))
  ok('stack.md 含 ROLES 骨架块（v3.1 判断层）', stackMd.includes('<!-- ROLES:START -->') &&
    stackMd.includes('| 角色 | 选型 | 依据 |') && stackMd.includes('- 必须：[TODO]'))
  ok('stack.md 含 CUSTOM 区', stackMd.includes('<!-- CUSTOM:START -->'))

  const conventionsMd = fs.readFileSync(path.join(kb, 'common', 'conventions.md'), 'utf-8')
  ok('conventions.md 有 SUMMARY/SOURCES/CUSTOM 三层区块', conventionsMd.includes('<!-- SUMMARY:START -->') &&
    conventionsMd.includes('<!-- SOURCES:START -->') && conventionsMd.includes('<!-- CUSTOM:START -->'))
  ok('SUMMARY 含可机读规则: indent_style=space', conventionsMd.includes('indent_style=space'))
  ok('SOURCES 表含 scope 列', conventionsMd.includes('| 来源 | 类型 | scope | 抽取到什么 |'))

  const overviewMd = fs.readFileSync(path.join(kb, 'overview.md'), 'utf-8')
  ok('overview.md 有 DOMAINS 域地图块', overviewMd.includes('<!-- DOMAINS:START -->') &&
    overviewMd.includes('| order |') && overviewMd.includes('| user |'))
  ok('overview.md 指向 common/stack.md（不复制内容）', /common\/stack\.md/.test(overviewMd) && !overviewMd.includes('vue ^3.4.21'))

  const meta = fs.readFileSync(path.join(kb, 'meta.yaml'), 'utf-8')
  ok('meta.yaml 域 path 为 KB 相对（business/order，new-01 裁决）', meta.includes('path: "business/order"'))
  ok('gen-docs 的 custom 探测目录真实存在（KB_ROOT/business/order/custom）', fs.existsSync(path.join(kb, 'business', 'order', 'custom')))
  ok('meta.yaml 含 entry_files 空骨架', meta.includes('entry_files: []'))
}

// ─── 3. --force 块级合并保 CUSTOM ────────────────────────────

section('3. --force 块级合并：SUMMARY 重写、CUSTOM 保留')
{
  const root = mkTemp('kb-init-force-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  const conventionsMd = path.join(kb, 'common', 'conventions.md')
  replaceFirstTodo(stackMd, 'FORCE-KEEP-STACK')
  replaceFirstTodo(conventionsMd, 'FORCE-KEEP-CONV')
  // 修改依赖版本，验证 --force 重写 SUMMARY 后旧事实行被替换
  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.vue = '^3.5.13'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

  const r = runKbInit(root, ['--force'])
  ok('--force 退出码 0', r.status === 0)
  const newStack = fs.readFileSync(stackMd, 'utf-8')
  ok('CUSTOM 区内容保留（FORCE-KEEP-STACK）', newStack.includes('FORCE-KEEP-STACK'))
  ok('SUMMARY 被重写为新事实（vue ^3.5.13）', newStack.includes('vue ^3.5.13'))
  ok('旧 SUMMARY 事实行已移除（不再含 ^3.4.21）', !newStack.includes('^3.4.21'))
  const newConv = fs.readFileSync(conventionsMd, 'utf-8')
  ok('conventions CUSTOM 区内容保留（FORCE-KEEP-CONV）', newConv.includes('FORCE-KEEP-CONV'))
  ok('conventions SUMMARY/SOURCES 标记仍在', newConv.includes('<!-- SUMMARY:START -->') && newConv.includes('<!-- SOURCES:START -->'))
  ok('meta.yaml 未被 --force 覆盖（含空 entry_files 骨架）', fs.readFileSync(path.join(kb, 'meta.yaml'), 'utf-8').includes('entry_files: []'))
}

// ─── 4. 旧版 v2 conventions.md 迁移 ─────────────────────────

section('4. 旧版 v2 conventions.md：CUSTOM 内容迁移保留')
{
  const root = mkTemp('kb-init-v2-')
  setupFrontendProject(root)
  runKbInit(root)
  const conventionsMd = path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'conventions.md')
  // 模拟 v2 旧格式：无 SUMMARY/SOURCES 标记，只有「规范来源表 + 编码规范清单(CUSTOM)」
  fs.writeFileSync(conventionsMd, [
    '# 编码规范',
    '',
    '> 本文档由 kb-init 初始化时生成骨架（v2 旧格式）。',
    '',
    '## 规范来源',
    '',
    '| 来源 | 类型 | 说明 |',
    '|------|------|------|',
    '| .editorconfig | editor | |',
    '',
    '## 编码规范清单',
    '',
    '<!-- CUSTOM:START -->',
    '### 命名规范',
    'V2-KEEP-ME',
    '',
    '### 代码风格',
    '<TODO>',
    '<!-- CUSTOM:END -->',
    ''
  ].join('\n'), 'utf-8')

  const r = runKbInit(root, ['--force'])
  ok('--force 迁移旧版文件退出码 0', r.status === 0)
  const migrated = fs.readFileSync(conventionsMd, 'utf-8')
  ok('v2 CUSTOM 内容迁移保留（V2-KEEP-ME）', migrated.includes('V2-KEEP-ME'))
  ok('迁移后含 SUMMARY 与 SOURCES 区块', migrated.includes('<!-- SUMMARY:START -->') && migrated.includes('<!-- SOURCES:START -->'))
}

// ─── 5. 0 域不阻断 ──────────────────────────────────────────

section('5. 0 域不阻断（R6）：warnings + 退出码 0')
{
  const root = mkTemp('kb-init-empty-')
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('0 域退出码 0（不阻断）', r.status === 0)
  ok('JSON 含 warnings 且非空', out && out.warnings.length > 0)
  ok('stderr 提示 --project-type', r.stderr.includes('--project-type'))
  ok('空项目骨架仍完整（common/stack.md 存在）', fs.existsSync(path.join(root, '.docs', 'llm-knowledge', 'common', 'stack.md')))
  ok('空项目 missing 为空（自检通过）', out && Array.isArray(out.missing) && out.missing.length === 0)
}

// ─── 6. meta.yaml 兼容消费方正则 ─────────────────────────────

section('6. meta.yaml 骨架可被 kb-update.cjs / gen-docs.cjs 的行级正则解析')
{
  const root = mkTemp('kb-init-git-')
  setupFrontendProject(root)
  execSync('git init', { cwd: root, stdio: 'ignore' })
  execSync('git add -A', { cwd: root, stdio: 'ignore' })
  execSync('git -c user.name=test -c user.email=test@test commit -m init', { cwd: root, stdio: 'ignore' })
  const r = runKbInit(root)
  ok('git 仓库内初始化退出码 0', r.status === 0)
  const meta = fs.readFileSync(path.join(root, '.docs', 'llm-knowledge', 'frontend', 'meta.yaml'), 'utf-8')

  // 以下正则原样复制自 skills/kb-update/kb-update.cjs（parseMetaYaml）
  const gitBlock = meta.match(/git:\s*\n([\s\S]*?)(?=\n\S|$)/)
  ok('kb-update 的 git 块正则命中', !!gitBlock)
  const hashMatch = gitBlock && gitBlock[1].match(/hash:\s*"([^"]+)"/)
  ok('git.hash 为 40 位 hex（真实 HEAD）', !!hashMatch && /^[0-9a-f]{40}$/.test(hashMatch[1]))

  const domainsBlock = meta.match(/domains:\s*\n([\s\S]*?)(?=\n\S|$)/)
  ok('kb-update 的 domains 块正则命中', !!domainsBlock)
  const ids = []
  if (domainsBlock) {
    const idRe = /^ {2}- id:\s*"([^"]+)"/gm
    let m
    while ((m = idRe.exec(domainsBlock[1])) !== null) ids.push(m[1])
  }
  ok('域 id 解析出 order/user', ids.includes('order') && ids.includes('user'))
  for (const id of ids) {
    const pathRe = new RegExp(String.raw`  - id:\s*"` + id + String.raw`"[\s\S]*?path:\s*"([^"]+)"`)
    const pathMatch = domainsBlock[1].match(pathRe)
    ok(`域 ${id} 的 path 被 kb-update 正则解析`, !!pathMatch)
  }

  // 以下正则原样复制自 skills/gen-project-docs/gen-docs.cjs（parseMetaYaml）
  const domainRegex = /\n {2}- id:\s*"([^"]+)"([\s\S]*?)(?=\n {2}- id:\s*"|\n\S|$)/g
  let gm
  const genDomains = []
  while ((gm = domainRegex.exec(meta)) !== null) {
    const pm = gm[2].match(/path:\s*"([^"]+)"/)
    if (gm[1] && pm) genDomains.push({ id: gm[1], path: pm[1], hasEntry: /entry_files/.test(gm[2]) })
  }
  ok('gen-docs 域块正则解析出 2 个域（id+path）', genDomains.length === 2)
  ok('每个域块含 entry_files 字段', genDomains.every(d => d.hasEntry))
}

// ─── 7. --refresh-profile 漂移回报 ───────────────────────────

section('7. --refresh-profile：依赖变更后 changed/unchanged 与 CUSTOM 保留')
{
  const root = mkTemp('kb-init-refresh-')
  setupFrontendProject(root)
  runKbInit(root)
  const stackMd = path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md')
  replaceFirstTodo(stackMd, 'REFRESH-KEEP-STACK')
  // 依赖变更：vue 升版本 + 新增路由库（只改 package.json，不动规范来源）
  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.vue = '^3.5.0'
  pkg.dependencies['vue-router'] = '^4.2.0'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

  const r = runKbInit(root, ['--refresh-profile'])
  ok('--refresh-profile 退出码 0', r.status === 0)
  // stdout 仅含最终 JSON（人类日志走 stderr），可直接 JSON.parse
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { data = null }
  ok('stdout 可直接 JSON.parse', data != null)
  // v3.1：JSON 只增字段 —— changed/unchanged 仍在，另增 stackMissing/rolesIssues/staleRoles
  ok('JSON 顶层含 changed/unchanged + v3.1 三个只增字段', data &&
    Array.isArray(data.changed) && Array.isArray(data.unchanged) &&
    Array.isArray(data.stackMissing) && Array.isArray(data.rolesIssues) && Array.isArray(data.staleRoles))
  const stackChange = data && data.changed.find(c => c.file === 'common/stack.md')
  ok('changed 含 common/stack.md', !!stackChange)
  ok('removed 含旧版本行 vue ^3.4.21', !!stackChange && stackChange.removed.some(l => l.includes('vue ^3.4.21')))
  ok('added 含新版本行 vue ^3.5.0 与 vue-router', !!stackChange &&
    stackChange.added.some(l => l.includes('vue ^3.5.0')) && stackChange.added.some(l => l.includes('vue-router')))
  ok('unchanged 含 common/conventions.md（规范来源未变）', data && data.unchanged.includes('common/conventions.md'))
  ok('人类可读日志走 stderr', r.stderr.includes('refresh-profile'))
  const after = fs.readFileSync(stackMd, 'utf-8')
  ok('刷新后 SUMMARY 为新事实', after.includes('vue ^3.5.0') && !after.includes('^3.4.21'))
  ok('刷新后 CUSTOM 区保留（REFRESH-KEEP-STACK）', after.includes('REFRESH-KEEP-STACK'))
}

// ─── 8. --refresh-profile 未初始化 ──────────────────────────

section('8. --refresh-profile 未初始化：退出码 1')
{
  const root = mkTemp('kb-init-norefresh-')
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  const r = runKbInit(root, ['--refresh-profile'])
  ok('未初始化退出码 1', r.status === 1)
  const data = parseJsonFromStdout(r.stdout)
  ok('stdout JSON 如实回报 error', data != null && typeof data.error === 'string' && data.error.length > 0)
  ok('stderr 说明 meta.yaml 缺失（m-10：判定 marker 与消费侧一致）', r.stderr.includes('meta.yaml'))
}

// ─── 9. 模板缺失 warning + backend/library 模板落盘 ─────────

section('9. backend/library 模板落盘 + 声明模板缺失 warning')
{
  // backend：src/service 子目录 → 域；三套模板落盘
  const backendRoot = mkTemp('kb-init-backend-')
  fs.writeFileSync(path.join(backendRoot, 'package.json'), JSON.stringify({
    name: 'demo-api',
    scripts: { dev: 'node server.js', test: 'jest' },
    dependencies: { express: '^4.18.0' }
  }, null, 2))
  for (const d of ['src/service/order', 'src/service/user']) {
    fs.mkdirSync(path.join(backendRoot, ...d.split('/')), { recursive: true })
  }
  const rBackend = runKbInit(backendRoot)
  ok('backend 初始化退出码 0', rBackend.status === 0)
  ok('backend 域从 service 下扫描', fs.existsSync(path.join(backendRoot, '.docs', 'llm-knowledge', 'business', 'order')))
  ok('backend 三套模板落盘: routes/api/models', ['routes', 'api', 'models'].every(n =>
    fs.existsSync(path.join(backendRoot, '.docs', 'llm-knowledge', 'templates', `${n}.template.md`))))
  const backendMeta = fs.readFileSync(path.join(backendRoot, '.docs', 'llm-knowledge', 'meta.yaml'), 'utf-8')
  ok('backend 域 path 为 KB 相对（business/order）', backendMeta.includes('path: "business/order"'))

  // library：克隆 Skill 并删掉一个声明模板 → 触发缺失 warning
  const skillClone = mkTemp('kb-init-skillclone-')
  fs.cpSync(SKILL_DIR, skillClone, { recursive: true })
  const libraryRoot = mkTemp('kb-init-library-')
  fs.mkdirSync(path.join(libraryRoot, 'src', 'utils'), { recursive: true })
  fs.mkdirSync(path.join(libraryRoot, 'src', 'core'), { recursive: true })
  fs.writeFileSync(path.join(libraryRoot, 'package.json'), JSON.stringify({
    name: 'demo-lib', main: 'src/index.js', dependencies: {}
  }, null, 2))
  const rLib = spawnSync(process.execPath, [path.join(skillClone, 'kb-init.cjs'), '--project-type', 'library'],
    { cwd: libraryRoot, encoding: 'utf-8', timeout: 60000 })
  const outLib = parseJsonFromStdout(rLib.stdout)
  ok('library 初始化退出码 0（模板齐全时无缺失 warning）', rLib.status === 0 &&
    outLib && !outLib.warnings.some(w => w.includes('public-api')))
  ok('library 两套模板落盘: public-api/usage', ['public-api', 'usage'].every(n =>
    fs.existsSync(path.join(libraryRoot, '.docs', 'llm-knowledge', 'templates', `${n}.template.md`))))

  fs.rmSync(path.join(skillClone, 'templates', 'library', 'public-api.template.md'))
  const libraryRoot2 = mkTemp('kb-init-library2-')
  fs.mkdirSync(path.join(libraryRoot2, 'src', 'utils'), { recursive: true })
  fs.writeFileSync(path.join(libraryRoot2, 'package.json'), JSON.stringify({
    name: 'demo-lib2', main: 'src/index.js', dependencies: {}
  }, null, 2))
  const rLib2 = spawnSync(process.execPath, [path.join(skillClone, 'kb-init.cjs'), '--project-type', 'library'],
    { cwd: libraryRoot2, encoding: 'utf-8', timeout: 60000 })
  const outLib2 = parseJsonFromStdout(rLib2.stdout)
  ok('删除声明模板后触发缺失 warning（R：warning + 自检缺件）', outLib2 != null &&
    outLib2.warnings.some(w => w.includes('public-api.template.md') && w.includes('不存在')))
  ok('声明模板缺失 → 收尾自检非零退出', rLib2.status !== 0)
  ok('模板缺失时收尾自检仍报 missing（声明模板未落盘）', outLib2 && outLib2.missing.some(m => m.includes('public-api.template.md')))
}

// ─── 10. 收尾自检：写入全失败 → 非零退出 ─────────────────────

section('10. 收尾自检：.docs 是文件 → 非零退出 + missing[]')
{
  const root = mkTemp('kb-init-selfcheck-')
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x"}')
  fs.writeFileSync(path.join(root, '.editorconfig'), 'root = true\n')
  // .docs 是普通文件：所有 mkdir/write 全部失败 → 收尾自检必须发现缺件
  fs.writeFileSync(path.join(root, '.docs'), 'not a directory')
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('写入失败时退出码非 0', r.status !== 0)
  ok('JSON 含 missing[] 且非空', out && Array.isArray(out.missing) && out.missing.length > 0)
  ok('missing 路径为前向斜杠相对路径', out && out.missing.every(m => !m.includes('\\')))
}

// ─── 11. 无漂移时 refresh 不落盘（m-17-1） ───────────────────

section('11. --refresh-profile 无漂移：内容与 mtime 均不变')
{
  const root = mkTemp('kb-init-nodrift-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  const conventionsMd = path.join(kb, 'common', 'conventions.md')
  const before = {
    stack: fs.readFileSync(stackMd, 'utf-8'),
    conv: fs.readFileSync(conventionsMd, 'utf-8'),
    stackMtime: fs.statSync(stackMd).mtimeMs,
    convMtime: fs.statSync(conventionsMd).mtimeMs
  }
  const r = runKbInit(root, ['--refresh-profile'])
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { data = null }
  ok('无漂移 refresh 退出码 0', r.status === 0)
  ok('changed 为空、两文件均报 unchanged', data && data.changed.length === 0 &&
    data.unchanged.includes('common/stack.md') && data.unchanged.includes('common/conventions.md'))
  ok('stack.md 内容不变', fs.readFileSync(stackMd, 'utf-8') === before.stack)
  ok('conventions.md 内容不变', fs.readFileSync(conventionsMd, 'utf-8') === before.conv)
  ok('stack.md mtime 不变（未写盘）', fs.statSync(stackMd).mtimeMs === before.stackMtime)
  ok('conventions.md mtime 不变（未写盘）', fs.statSync(conventionsMd).mtimeMs === before.convMtime)
}

// ─── 12. CRLF 文件块级合并（m-17-2） ────────────────────────

section('12. CRLF 文件块级合并：CUSTOM 保留且幂等')
{
  const root = mkTemp('kb-init-crlf-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const conventionsMd = path.join(kb, 'common', 'conventions.md')
  // 把生成的 LF 文件整体转成 CRLF，并在 CUSTOM 区里放入多行人工内容
  const crlf = fs.readFileSync(conventionsMd, 'utf-8')
    .replace(/<TODO>/, 'CRLF-KEEP-LINE1\r\nCRLF-KEEP-LINE2')
    .replace(/\r?\n/g, '\r\n')
  fs.writeFileSync(conventionsMd, crlf, 'utf-8')

  const r1 = runKbInit(root, ['--force'])
  ok('CRLF 文件 --force 合并退出码 0', r1.status === 0)
  const merged = fs.readFileSync(conventionsMd, 'utf-8')
  ok('CRLF CUSTOM 多行内容保留', merged.includes('CRLF-KEEP-LINE1') && merged.includes('CRLF-KEEP-LINE2'))
  ok('合并后仍有 SUMMARY/SOURCES 标记', merged.includes('<!-- SUMMARY:START -->') && merged.includes('<!-- SOURCES:START -->'))
  // 幂等：再跑一次内容与 mtime 都不变
  const mtimeBefore = fs.statSync(conventionsMd).mtimeMs
  const r2 = runKbInit(root, ['--force'])
  ok('二次 --force 退出码 0', r2.status === 0)
  ok('二次合并后内容幂等', fs.readFileSync(conventionsMd, 'utf-8') === merged)
  ok('二次合并后 mtime 不变（无写盘）', fs.statSync(conventionsMd).mtimeMs === mtimeBefore)
}

// ─── 13. 双 CUSTOM 块不丢内容（m-04 / m-17-3） ─────────────

section('13. 多个 CUSTOM 块：全部拼接保留 + warning')
{
  const root = mkTemp('kb-init-dupcustom-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  // 把单 CUSTOM 块拆成两个（第二个会被静默丢弃是修复前的缺陷）
  fs.writeFileSync(stackMd, [
    '# 技术栈',
    '',
    '<!-- SUMMARY:START -->',
    '- 框架: vue ^3.4.21',
    '<!-- SUMMARY:END -->',
    '',
    '<!-- CUSTOM:START -->',
    'DUP-ONE',
    '<!-- CUSTOM:END -->',
    '',
    '<!-- CUSTOM:START -->',
    'DUP-TWO',
    '<!-- CUSTOM:END -->',
    ''
  ].join('\n'), 'utf-8')

  const r = runKbInit(root) // 不加 --force：普通重跑同样块级合并
  const out = parseJsonFromStdout(r.stdout)
  const after = fs.readFileSync(stackMd, 'utf-8')
  ok('普通重跑也做块级合并（M-01）', r.status === 0)
  ok('两个 CUSTOM 块内容都在（不丢内容）', after.includes('DUP-ONE') && after.includes('DUP-TWO'))
  ok('SUMMARY 重写为当前事实', after.includes('vue ^3.4.21'))
  ok('warning 提示多 CUSTOM 块', out && out.warnings.some(w => w.includes('多个 CUSTOM')))
}

// ─── 14. BOM 的 JSON 配置能抽规则（m-02 / m-17-4） ─────────

section('14. BOM + 含 // 的字符串：tsconfig 别名与 prettier 规则可抽取')
{
  const root = mkTemp('kb-init-bom-')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'bom-app', dependencies: {} }, null, 2))
  // tsconfig 带 BOM + 注释（行首 //）：BOM 不剥会整份降级
  fs.writeFileSync(path.join(root, 'tsconfig.json'),
    '\uFEFF{\n  // 行首注释应被剥掉\n  "compilerOptions": { "paths": { "@/*": ["src/*"] } }\n}\n', 'utf-8')
  // .prettierrc 带 BOM + $schema URL（含 //，全局删注释会打挂 JSON）
  fs.writeFileSync(path.join(root, '.prettierrc'),
    '\uFEFF{\n  "$schema": "https://json.schemastore.org/prettierrc",\n  "semi": false,\n  "singleQuote": true,\n  "printWidth": 120\n}\n', 'utf-8')
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('BOM 项目初始化退出码 0', r.status === 0)
  ok('tsconfig 别名抽出（@ -> src）', out && out.techStack.aliases.some(a => a.includes('@ -> src')))
  ok('prettier 规则抽出（semi=false 不被 $schema 的 // 打挂）', out &&
    out.conventionRules.some(x => x.source === '.prettierrc' && x.key === 'semi' && x.value === 'false'))
}

// ─── 15. 新增域重跑进 overview / meta.yaml（M-01 / m-17-5） ─

section('15. 新增业务域重跑：补进域地图与 meta，已有域内容不动')
{
  const root = mkTemp('kb-init-newdomain-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const overviewMd = path.join(kb, 'overview.md')
  const metaPath = path.join(kb, 'meta.yaml')

  // 模拟 AI 填充：order 域的关键词 + entry_files
  fs.writeFileSync(overviewMd,
    fs.readFileSync(overviewMd, 'utf-8').replace('| order | <TODO: AI 填关键词> |', '| order | 订单, 列表 |'), 'utf-8')
  fs.mkdirSync(path.join(root, 'src', 'views', 'order'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'views', 'order', 'index.vue'), '<template/>')
  fs.writeFileSync(metaPath,
    fs.readFileSync(metaPath, 'utf-8').replace('entry_files: []', 'entry_files: ["src/views/order/index.vue"]'), 'utf-8')

  // 新增两个业务域后普通重跑（不加 --force）
  for (const d of ['pay', 'user2']) {
    fs.mkdirSync(path.join(root, 'src', 'views', d), { recursive: true })
  }
  const r = runKbInit(root)
  ok('新增域重跑退出码 0', r.status === 0)
  const overview = fs.readFileSync(overviewMd, 'utf-8')
  ok('新域 pay/user2 补进 overview 域地图', overview.includes('| pay |') && overview.includes('| user2 |'))
  ok('旧域关键词列沿用（订单, 列表）', overview.includes('| order | 订单, 列表 |'))
  const meta = fs.readFileSync(metaPath, 'utf-8')
  ok('新域 pay 补进 meta.yaml domains', meta.includes('- id: "pay"'))
  ok('新域 pay 带 entry_files 空骨架', /- id: "pay"[\s\S]*?entry_files: \[\]/.test(meta))
  ok('已有域 order 的 entry_files 原样保留（M-01：不整文件重写）',
    meta.includes('entry_files: ["src/views/order/index.vue"]'))
  ok('追加后 meta.yaml 仍被 kb-update 域正则解析出 4 个域', (() => {
    const domainsBlock = meta.match(/domains:\s*\n([\s\S]*?)(?=\n\S|$)/)
    if (!domainsBlock) return false
    const ids = [...domainsBlock[1].matchAll(/^ {2}- id:\s*"([^"]+)"/gm)].map(m => m[1])
    return ids.length === 4 && ids.includes('order') && ids.includes('pay')
  })())
  ok('meta.yaml 无重复追加（再跑一次域数量不变）', (() => {
    runKbInit(root)
    const again = fs.readFileSync(metaPath, 'utf-8')
    return [...again.matchAll(/^ {2}- id:/gm)].length === 4
  })())
}

// ─── 16. refresh：m-10 marker 口径 + m-01 写入失败 errors ────

section('16. refresh：缺 .profile.yaml 照常刷新；写入失败报 errors')
{
  // 16a. 有 meta.yaml、无 .profile.yaml → 照常刷新 + warning + exit 0（m-10）
  const root = mkTemp('kb-init-noprofile-')
  setupFrontendProject(root)
  runKbInit(root)
  fs.rmSync(path.join(root, '.docs', 'llm-knowledge', 'frontend', '.profile.yaml'))
  const rA = runKbInit(root, ['--refresh-profile'])
  let dataA = null
  try { dataA = JSON.parse(rA.stdout) } catch (e) { dataA = null }
  ok('缺 .profile.yaml 仍退出码 0（按 meta.yaml 判定）', rA.status === 0)
  ok('warnings 提示已按 meta.yaml 判定', dataA != null && Array.isArray(dataA.warnings) &&
    dataA.warnings.some(w => w.includes('.profile.yaml') && w.includes('meta.yaml')))
  ok('照常完成块级合并（changed/unchanged 结构在）', dataA != null && Array.isArray(dataA.changed) && Array.isArray(dataA.unchanged))

  // 16b. 写入失败 → errors 字段 + exit 1（m-01）
  const root2 = mkTemp('kb-init-wfail-')
  setupFrontendProject(root2)
  runKbInit(root2)
  const stackPath = path.join(root2, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md')
  // 依赖变更制造漂移，再把 stack.md 变成目录（写不进去）
  const pkgPath = path.join(root2, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.vue = '^3.9.0'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  fs.rmSync(stackPath)
  fs.mkdirSync(stackPath)
  const rB = runKbInit(root2, ['--refresh-profile'])
  let dataB = null
  try { dataB = JSON.parse(rB.stdout) } catch (e) { dataB = null }
  ok('写入失败退出码 1', rB.status === 1)
  ok('stdout JSON 含 errors 数组且提到 stack.md', dataB != null && Array.isArray(dataB.errors) &&
    dataB.errors.length > 0 && dataB.errors.some(e2 => e2.includes('写入失败') && e2.includes('common/stack.md')))
  ok('errors 之外 changed/unchanged 结构仍完整（只增字段）', dataB != null && Array.isArray(dataB.changed) && Array.isArray(dataB.unchanged))
  ok('人类可读日志走 stderr', rB.stderr.includes('写入失败'))
}

// ─── 17. m-03：显式关闭规则的误报闸门 ──────────────────────

section('17. JS 配置显式关闭：限定 rules 块内、不误报 key: 0 与键内尾巴')
{
  const root = mkTemp('kb-init-offgate-')
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"off-gate"}')
  fs.writeFileSync(path.join(root, 'eslint.config.js'), [
    "const neostandard = require('neostandard')",
    'module.exports = [',
    '  ...neostandard(),',
    '  {',
    '    maxWarnings: 0, // rules 块外的 key: 0 不是规则（m-03）',
    '    rules: {',
    "      'x/y': 'off',",
    "      'camelcase': 'off',",
    "      'quoted-bare': 'off',",
    "      'still-on': 'error'",
    '    }',
    '  }',
    ']'
  ].join('\n'), 'utf-8')
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  const offRule = out && out.conventionRules.find(x => x.source === 'eslint.config.js' && x.key === '显式关闭规则')
  ok('m-03 用例退出码 0', r.status === 0)
  ok('显式关闭抽到 3 个键（x/y + camelcase + quoted-bare）',
    offRule && offRule.value.split(', ').length === 3, offRule && offRule.value)
  ok('不误报 rules 块外的 maxWarnings: 0', offRule && !offRule.value.includes('maxWarnings'))
  ok('不把 x/y 的尾巴 y 当成第二个键', offRule && !offRule.value.split(', ').includes('y'))
  ok('仍开启的规则不算关闭', offRule && !offRule.value.includes('still-on'))
}

// ─── 18. new-02：注释掉的规则不算显式关闭 ──────────────────

section('18. 注释形态的 rules/require 不进事实')
{
  const root = mkTemp('kb-init-comment-')
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"comment-gate"}')
  fs.writeFileSync(path.join(root, 'eslint.config.js'), [
    "// const dead = require('dead-pkg')",
    "const neostandard = require('neostandard')",
    'module.exports = [',
    '  ...neostandard(),',
    '  {',
    "    // rules: { 'no-commented': 'off' }",
    '    rules: {',
    "      'real-off': 'off'",
    '    }',
    '  }',
    ']'
  ].join('\n'), 'utf-8')
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  const offRule = out && out.conventionRules.find(x => x.source === 'eslint.config.js' && x.key === '显式关闭规则')
  ok('new-02 用例退出码 0', r.status === 0)
  ok('注释掉的 no-commented 不进显式关闭', offRule && !offRule.value.includes('no-commented'), offRule && offRule.value)
  ok('生效的 real-off 正常抽出', offRule && offRule.value.split(', ').includes('real-off'))
  ok('注释掉的 require 不进共享基座', out && !out.conventionSources.some(s =>
    s.path === 'eslint.config.js' && s.extracted.includes('dead-pkg')))
}

// ─── 19. new-03：块外正文被重写时出 warning ─────────────────

section('19. CUSTOM 区之外的手工正文：重写并 warning（不静默丢弃）')
{
  const root = mkTemp('kb-init-outside-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const overviewMd = path.join(kb, 'overview.md')
  // 模拟 AI 在 CUSTOM 区之外手加一节（不属于任何区块）
  fs.appendFileSync(overviewMd, '\n## 人工手加章节\nOUTSIDE-BODY-MARKER\n', 'utf-8')

  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('块外正文重跑退出码 0（warning 不阻断）', r.status === 0)
  ok('warning 提示 CUSTOM 区之外的正文会被重写', out && out.warnings.some(w => w.includes('CUSTOM 区之外')))
  const after = fs.readFileSync(overviewMd, 'utf-8')
  ok('块外手工正文被脚本重写（OUTSIDE-BODY-MARKER 不在）', !after.includes('OUTSIDE-BODY-MARKER'))
  ok('区块结构完整（DOMAINS/CUSTOM 标记仍在）', after.includes('<!-- DOMAINS:START -->') && after.includes('<!-- CUSTOM:START -->'))

  // refresh 路径同样给出该 warning
  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.vue = '^3.6.0'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  fs.appendFileSync(path.join(kb, 'common', 'stack.md'), '\n## 块外手加\nSTACK-OUTSIDE\n', 'utf-8')
  const r2 = runKbInit(root, ['--refresh-profile'])
  let data2 = null
  try { data2 = JSON.parse(r2.stdout) } catch (e) { data2 = null }
  ok('refresh 对块外正文同样出 warning', data2 != null && Array.isArray(data2.warnings) &&
    data2.warnings.some(w => w.includes('CUSTOM 区之外')))
  ok('refresh 后块外正文被重写（STACK-OUTSIDE 不在）', !fs.readFileSync(path.join(kb, 'common', 'stack.md'), 'utf-8').includes('STACK-OUTSIDE'))
}

// ─── 20. new-04：主命令沿用已有 KB 根 + refresh mkdir 兜底 ───

section('20. 遗留扁平 KB 与 frontend 类型并存：沿用旧根，不拼第二个')
{
  const root = mkTemp('kb-init-legacy-')
  setupFrontendProject(root)
  const flatKb = path.join(root, '.docs', 'llm-knowledge')
  // 遗留扁平 KB（无端层、无 common/），含手工 custom 文档与真实 entry_files
  fs.mkdirSync(path.join(flatKb, 'business', 'order', 'custom'), { recursive: true })
  fs.writeFileSync(path.join(flatKb, 'meta.yaml'), [
    'git:',
    '  hash: "legacy123"',
    '',
    'domains:',
    '  - id: "order"',
    '    path: "business/order"',
    '    description: "旧域描述"',
    '    entry_files: ["src/views/order/index.vue"]',
    ''
  ].join('\n'))
  fs.writeFileSync(path.join(flatKb, 'business', 'order', 'custom', 'manual.md'), '# 手工文档\n')

  const r = runKbInit(root)
  ok('主命令沿用遗留扁平根（common/stack.md 落在扁平根）', r.status === 0 &&
    fs.existsSync(path.join(flatKb, 'common', 'stack.md')))
  ok('不再按 frontend 类型拼出端层根', !fs.existsSync(path.join(flatKb, 'frontend')))
  const legacyMeta = fs.readFileSync(path.join(flatKb, 'meta.yaml'), 'utf-8')
  ok('旧域 description/entry_files 不被改写', legacyMeta.includes('旧域描述') &&
    legacyMeta.includes('entry_files: ["src/views/order/index.vue"]'))
  ok('新域 user 追加进旧 meta（KB 相对 path）', legacyMeta.includes('- id: "user"') &&
    /- id: "user"[\s\S]*?path: "business\/user"/.test(legacyMeta))
  ok('手工 custom 文档保留', fs.existsSync(path.join(flatKb, 'business', 'order', 'custom', 'manual.md')))
  const rRefresh = runKbInit(root, ['--refresh-profile'])
  ok('refresh 在沿用根上正常工作（exit 0）', rRefresh.status === 0)

  // refresh mkdir 兜底：只有 meta.yaml、连 common/ 都没有的残缺库
  const root2 = mkTemp('kb-init-baremeta-')
  const bareKbRoot = path.join(root2, '.docs', 'llm-knowledge')
  fs.mkdirSync(bareKbRoot, { recursive: true })
  fs.writeFileSync(path.join(bareKbRoot, 'meta.yaml'), 'git:\n  hash: "x"\n\ndomains:\n  - id: "a"\n    path: "business/a"\n    entry_files: []\n')
  const r2 = runKbInit(root2, ['--refresh-profile'])
  ok('残缺库 refresh 不因缺 common/ 报 ENOENT（mkdir 兜底）', r2.status === 0 &&
    fs.existsSync(path.join(bareKbRoot, 'common', 'stack.md')))
}

// ─── 21. new-05：4 空格缩进旧 meta 不重复追加 ──────────────

section('21. 4 空格缩进的旧 meta.yaml：判重放宽、不重复追加')
{
  const root = mkTemp('kb-init-indent-')
  setupFrontendProject(root)
  runKbInit(root)
  const metaPath = path.join(root, '.docs', 'llm-knowledge', 'frontend', 'meta.yaml')
  // 模拟旧编辑器产出 4 空格缩进的 meta（严格 ^ {2}- id: 会判不出已有域 → 重复追加）
  fs.writeFileSync(metaPath, [
    'git:',
    '  hash: "h"',
    '',
    'domains:',
    '    - id: "order"',
    '      path: "business/order"',
    '      description: "旧"',
    '      entry_files: ["src/views/order/index.vue"]',
    '    - id: "user"',
    '      path: "business/user"',
    '      description: ""',
    '      entry_files: []',
    ''
  ].join('\n'))
  const r = runKbInit(root)
  const after = fs.readFileSync(metaPath, 'utf-8')
  ok('4 空格缩进用例退出码 0', r.status === 0)
  ok('order 不被重复追加（只出现一条）', (after.match(/- id: "order"/g) || []).length === 1)
  ok('user 不被重复追加（只出现一条）', (after.match(/- id: "user"/g) || []).length === 1)
  ok('4 空格旧项的 entry_files 原样保留', after.includes('entry_files: ["src/views/order/index.vue"]'))
  ok('重跑未追加任何新条目（域数仍为 2）', (after.match(/- id: "/g) || []).length === 2)
}

// ─── 22. new-07：迁移提示按文件类型区分 ─────────────────────

section('22. v2 无标记文件迁移：overview 用通用措辞、conventions 点名来源表')
{
  const root = mkTemp('kb-init-note-')
  setupFrontendProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const overviewMd = path.join(kb, 'overview.md')
  const conventionsMd = path.join(kb, 'common', 'conventions.md')
  fs.writeFileSync(overviewMd, '# 项目总览\n\n## 项目定位\nOVERVIEW-V2-BODY\n', 'utf-8')
  fs.writeFileSync(conventionsMd, [
    '# 编码规范',
    '',
    '## 规范来源',
    '',
    '| 来源 | 类型 |',
    '|------|------|',
    '| .editorconfig | editor |',
    '',
    'V2-CONV-BODY',
    ''
  ].join('\n'), 'utf-8')

  const r = runKbInit(root)
  ok('迁移用例退出码 0', r.status === 0)
  const newOverview = fs.readFileSync(overviewMd, 'utf-8')
  ok('overview 正文迁移保留', newOverview.includes('OVERVIEW-V2-BODY'))
  ok('overview 迁移提示用通用措辞（不含「规范来源」表字样）',
    newOverview.includes('CUSTOM 区之外') && !newOverview.includes('规范来源」表'))
  const newConv = fs.readFileSync(conventionsMd, 'utf-8')
  ok('conventions 正文迁移保留', newConv.includes('V2-CONV-BODY'))
  ok('conventions 迁移提示点名旧来源表（第二信源警示）', newConv.includes('规范来源」表'))
}

// ─── 清理并汇总 ─────────────────────────────────────────────

for (const root of tempRoots) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch (e) { /* 清理失败不影响结论 */ }
}
summarize()
