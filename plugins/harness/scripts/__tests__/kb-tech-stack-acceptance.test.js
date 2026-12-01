#!/usr/bin/env node
/**
 * kb-tech-stack-acceptance.test.js — KB_TECH_STACK 技术栈链路黑盒验收
 *
 * 站在下游用户角度做端到端与跨模块契约验证，与既有两个开发自测文件互补：
 *   - kb-init-profile.test.js 已覆盖 kb-init 单脚本细粒度行为（含 library 模板缺失 / 正则比对）
 *   - kb-profile.test.js 已覆盖 lib 层单元行为（resolveKbRoot / 缓存 / evidenceKbRefresh）
 * 本文件聚焦：真实项目形状的端到端主链路（A）、跨脚本契约（kb-init ↔ gen-docs/kb-update ↔
 * prompt-builder）、用户裁决项（裁决 1/2）、以及「整段 ≤800 截断」口径。
 *
 * 验收项映射（K 文档一致性为人工核验，不入自动化）：
 *   A. Vue 前端项目 dry-run → 正式初始化 → AI 填充 → --force 块级合并
 *   B. JS 配置（eslint.config.js）共享基座/显式关闭 + 插件自根 dry-run（真实仓库，只读）
 *   C. backend 模板缺失 → warning + 收尾自检非零退出
 *   D. 空目录初始化不阻断
 *   E. SUMMARY 无判断性措辞
 *   F. meta.yaml 骨架被 gen-docs.cjs / kb-update.cjs 实际解析（跑消费方脚本本体）
 *   G. --refresh-profile：漂移回报 / 无漂移不落盘（mtime 不变）/ .profile.yaml 删除退出码 1
 *   H. buildAgentPrompt 分级注入 + 多仓整段 ≤800 截断口径 + 无 KB 不抛错 + 同 Story 缓存一致
 *   J. scope=global 全局来源只列出不归纳（裁决 2）
 *   R-1..R-8. 独立复验固化（kb-tester-2）：对照 code-review.json 修复项构造的黑盒回归
 *     （重跑刷新全链路 / refresh 三态 / 解析器与规则闸门 / 块级合并边界 / 管道输出 /
 *      路径绝对性与 800 硬预算 / lib 输入校验与择根 / fix-loop 注入）
 *   V-1..V-7. 分层契约固化（kb-tester-3，KB_STACK_EVIDENCE）：
 *     依赖全量导出 / 缺失维度显式化 / 命令语义标注 / 环境维度静态解析 /
 *     不可静态解析显式 / Phase 2 注入压缩形态 / ROLES 判断层（生成不误报 + 已填不重写）
 *
 * 每个用例独立临时目录（spawnSync 子进程 cwd），结束统一清理；
 * 真实仓库只在 plugins/harness/ 跑 --dry-run（只读，不落盘）。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execSync } = require('child_process')

const { makeSandbox, ok, section, summarize } = require('./_helpers')

const KB_INIT = path.join(__dirname, '..', '..', 'skills', 'kb-init', 'kb-init.cjs')
const SKILL_DIR = path.join(__dirname, '..', '..', 'skills', 'kb-init')
const GEN_DOCS = path.join(__dirname, '..', '..', 'skills', 'gen-project-docs', 'gen-docs.cjs')
const KB_UPDATE = path.join(__dirname, '..', '..', 'skills', 'kb-update', 'kb-update.cjs')
const HARNESS_ROOT = path.join(__dirname, '..', '..')

/** 各用例的临时目录（含沙箱外目录），结束时统一清理 */
const tempRoots = []

/**
 * 创建独立临时目录并登记（结束统一清理）
 * @param {string} [prefix] - 目录名前缀
 * @returns {string} 临时目录绝对路径
 */
function mkTemp (prefix = 'kbta-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(root)
  return root
}

/**
 * 在指定 cwd 里跑 kb-init.cjs（可选环境变量覆盖，用于伪造全局 HOME）
 * @param {string} cwd - 目标项目根
 * @param {string[]} [args] - CLI 参数
 * @param {Object} [envOverride] - 追加/覆盖的环境变量（如伪造 HOME）
 * @returns {{ status: number, stdout: string, stderr: string }} spawnSync 结果
 */
function runKbInit (cwd, args = [], envOverride = {}) {
  return spawnSync(process.execPath, [KB_INIT, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 60000,
    env: { ...process.env, ...envOverride }
  })
}

/**
 * 从「横幅 + JSON（+ 尾注）」混合 stdout 中抠出 JSON 对象（init 主命令用）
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
 * 抠出文档中指定脚本块的正文（SUMMARY / SOURCES / DOMAINS）
 * @param {string} filePath - 文档路径
 * @param {string} block - 块名
 * @returns {string} 块正文（无块返回空串）
 */
function readBlock (filePath, block) {
  const c = fs.readFileSync(filePath, 'utf-8')
  const m = c.match(new RegExp(`<!-- ${block}:START -->\\r?\\n([\\s\\S]*?)<!-- ${block}:END -->`))
  return m ? m[1] : ''
}

/**
 * 把文件里第一个 <TODO> 占位替换为标记文本（模拟 AI 填写 CUSTOM 区）
 * @param {string} filePath - 文件路径
 * @param {string} marker - 标记文本
 * @returns {void}
 */
function replaceFirstTodo (filePath, marker) {
  const c = fs.readFileSync(filePath, 'utf-8')
  fs.writeFileSync(filePath, c.replace('<TODO>', marker), 'utf-8')
}

/**
 * 临时 git 仓库初始化并提交全部文件（meta.yaml 的 git.hash 需要真实 HEAD）
 * @param {string} root - 项目根
 * @returns {void}
 */
function gitInitAndCommit (root) {
  execSync('git init', { cwd: root, stdio: 'ignore' })
  execSync('git add -A', { cwd: root, stdio: 'ignore' })
  execSync('git -c user.name=kbta -c user.email=kbta@test commit -m init', { cwd: root, stdio: 'ignore' })
}

/**
 * 搭建「真实形状」的 Vue 前端项目（vue/vue-router/pinia/vitest、pnpm-lock、
 * .editorconfig、.eslintrc.json、tsconfig strict+paths、.nvmrc）
 * @param {string} root - 项目根
 * @returns {void}
 */
function setupVueProject (root) {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'accept-vue-app',
    engines: { node: '>=20' },
    scripts: { dev: 'vite', build: 'vite build', lint: 'eslint .', test: 'vitest run' },
    dependencies: { vue: '^3.4.21', 'vue-router': '^4.2.0', pinia: '^2.1.0' },
    devDependencies: { vite: '^5.1.0', vitest: '^1.6.0' }
  }, null, 2))
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), '# lockfile placeholder\n')
  fs.writeFileSync(path.join(root, '.nvmrc'), '20.11.0\n')
  fs.writeFileSync(path.join(root, '.editorconfig'), 'root = true\n\n[*]\nindent_style = space\nindent_size = 2\nmax_line_length = 120\n')
  fs.writeFileSync(path.join(root, '.eslintrc.json'), JSON.stringify({
    root: true,
    rules: {
      indent: ['error', 2],
      quotes: ['error', 'single'],
      semi: ['error', 'never'],
      'max-len': ['error', { code: 120 }]
    }
  }, null, 2))
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { target: 'ES2020', strict: true, paths: { '@/*': ['src/*'] } }
  }, null, 2))
  for (const d of ['src/views/order', 'src/views/user', 'src/api', 'src/store']) {
    fs.mkdirSync(path.join(root, ...d.split('/')), { recursive: true })
  }
}

/**
 * 在指定仓根下造一份知识库（meta.yaml + common/stack.md + conventions.md）
 * @param {string} repoRoot - 仓库根
 * @param {string} stackSummary - stack.md 的 SUMMARY 块正文
 * @param {string} [convSummary] - conventions.md 的 SUMMARY 块正文（缺省不生成）
 * @returns {void}
 */
function makeKb (repoRoot, stackSummary, convSummary) {
  const kbRoot = path.join(repoRoot, '.docs', 'llm-knowledge')
  fs.mkdirSync(path.join(kbRoot, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbRoot, 'meta.yaml'), 'git:\n  hash: "abc123def0"\n')
  fs.writeFileSync(path.join(kbRoot, 'common', 'stack.md'),
    '# 技术栈\n\n<!-- SUMMARY:START -->\n' + stackSummary + '\n<!-- SUMMARY:END -->\n')
  if (convSummary !== undefined) {
    fs.writeFileSync(path.join(kbRoot, 'common', 'conventions.md'),
      '# 编码规范\n\n<!-- SUMMARY:START -->\n' + convSummary + '\n<!-- SUMMARY:END -->\n')
  }
}

/**
 * 写指定 Story 的 repos.json
 * @param {string} plansDir - .codebuddy/plans 目录
 * @param {string} id - Story ID
 * @param {Object} repos - { primary, repos } 配置
 * @returns {void}
 */
function writeRepos (plansDir, id, repos) {
  const dir = path.join(plansDir, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'repos.json'), JSON.stringify(repos))
}

/**
 * 从 agentPrompt 中抠「项目技术栈与编码规范」段（含小标题，止于「## 约束」）
 * @param {string} prompt - agentPrompt 全文
 * @returns {string|null} 段落文本；无该段返回 null
 */
function profileSectionOf (prompt) {
  const start = prompt.indexOf('## 项目技术栈与编码规范（知识库摘要）')
  if (start < 0) return null
  const end = prompt.indexOf('\n## 约束', start)
  return prompt.slice(start, end < 0 ? undefined : end)
}

/**
 * 统计注入摘要正文的字符量（与 kb-profile.test.js 的多仓预算用例同款口径）
 *
 * 只数 SUMMARY 正文：剔除小标题、CUSTOM 指路行、「<仓名>: 摘要超出预算，见 <绝对路径>」
 * 这类**路径提示行**与整段截断标记。路径提示行含绝对路径，长度随机器（用户名 / TEMP 目录）
 * 漂移 —— 计入「摘要正文」会让预算断言机器相关。
 * 截断标记是否计入 800 预算由实现层保证（单仓截断行恰 800 的断言），测量层统一剔除。
 * @param {string[]} lines - buildProjectProfileSection 返回的行
 * @returns {number} 正文总字符数
 */
function profileBodyLength (lines) {
  return lines
    .filter(l => l && !l.startsWith('###') && !l.includes('CUSTOM 区') && !l.includes('摘要超出预算'))
    .filter(l => l !== '…（已截断）')
    .reduce((n, l) => n + l.length, 0)
}

// 沙箱必须在 require 被测 lib/services 模块之前建好（PLANS_DIR 是模块加载期求值的）
const sandbox = makeSandbox('harness-kbta-')
const promptBuilder = require(path.join(__dirname, '..', 'services', 'prompt-builder'))
const kbProfile = require(path.join(__dirname, '..', 'lib', 'kb-profile'))
const contextRefresh = require(path.join(__dirname, '..', 'services', 'context-refresh'))

// ════════════════════════════════════════════════════════════
section('A. 端到端主链路：Vue 前端项目 dry-run → 初始化 → AI 填充 → --force')

const projA = mkTemp('kbta-vue-')
setupVueProject(projA)
gitInitAndCommit(projA)
const kbA = path.join(projA, '.docs', 'llm-knowledge', 'frontend')

{
  // A-1 dry-run：只读预览
  const r = runKbInit(projA, ['--dry-run'])
  const out = parseJsonFromStdout(r.stdout)
  ok('A: dry-run 退出码 0', r.status === 0)
  ok('A: dry-run 不落盘 .docs', !fs.existsSync(path.join(projA, '.docs')))
  ok('A: dry-run 画像 projectType=frontend / kbRoot 带 frontend 端层',
    out && out.projectType === 'frontend' && out.kbRoot === '.docs/llm-knowledge/frontend',
    JSON.stringify(out && { t: out.projectType, k: out.kbRoot }))
  ok('A: dry-run 域识别 order/user', out && out.domains.includes('order') && out.domains.includes('user'))
  // 契约：techStack 三类依赖全量导出到 prodDeps / devDeps（无框架白名单字段）；
  // 「抽到 vue-router 版本」的语义由 prodDeps 断言承载
  // 别名格式：渲染成「@ -> src」形态（剥通配 * 与尾斜杠，带来源文件）
  ok('A: dry-run techStack 抽到 vue-router（依赖全量导出）',
    out && out.techStack.prodDeps.some(f => f.includes('vue-router ^4.2.0')),
    JSON.stringify(out && out.techStack.prodDeps))
  ok('A: dry-run techStack 包管理器与路径别名',
    out && out.techStack.pkgManager === 'pnpm (pnpm-lock.yaml)' &&
    out.techStack.aliases.some(a => /^@ -> src \(tsconfig\.json\)$/.test(a)),
    JSON.stringify(out && [out.techStack.pkgManager, ...out.techStack.aliases]))
  ok('A: dry-run warnings 为空（域非零、模板齐全）', out && Array.isArray(out.warnings) && out.warnings.length === 0)

  // A-2 正式初始化：五件套骨架
  const r2 = runKbInit(projA)
  const out2 = parseJsonFromStdout(r2.stdout)
  ok('A: 正式初始化退出码 0 且 missing 为空', r2.status === 0 && out2 && out2.missing.length === 0)
  for (const f of ['.profile.yaml', 'overview.md', 'meta.yaml', 'common/stack.md', 'common/conventions.md', 'common/README.md']) {
    ok(`A: 骨架存在 ${f}`, fs.existsSync(path.join(kbA, ...f.split('/'))))
  }

  // A-3 SUMMARY 只含脚本事实（版本 range / 命令原文 / 配置值 / 锁文件 / 别名）；
  // SUMMARY 为「类别 / 事实 / 证据」表格形态
  const stackA = path.join(kbA, 'common', 'stack.md')
  const stackSummaryA = readBlock(stackA, 'SUMMARY')
  for (const fact of ['vue ^3.4.21', 'vue-router ^4.2.0', 'pinia ^2.1.0', 'vitest ^1.6.0',
    'pnpm (pnpm-lock.yaml)', 'Node 20.11.0 (.nvmrc)', 'Node >=20 (package.json#engines)',
    'dev=vite', 'lint=eslint .', '@ -> src (tsconfig.json)', 'TS target=ES2020']) {
    ok(`A: stack SUMMARY 含事实 ${fact}`, stackSummaryA.includes(fact), stackSummaryA.slice(0, 300))
  }
  // 表格形态断言：表头 + 行类别 + 命令语义标注（原文照抄 + 后缀括号标注）
  ok('A: SUMMARY 为「类别/事实/证据」表格（表头）',
    stackSummaryA.includes('| 类别 | 事实 | 证据 |'), stackSummaryA.slice(0, 200))
  ok('A: SUMMARY 含「| 生产依赖 |」行类别且证据列指向 package.json#dependencies',
    stackSummaryA.includes('| 生产依赖 |') && stackSummaryA.includes('package.json#dependencies'))
  ok('A: SUMMARY 命令行含 test=vitest run 且带「（测试）」语义标注（annotateCommand）',
    stackSummaryA.includes('test=vitest run（测试）'), stackSummaryA)
  const convA = path.join(kbA, 'common', 'conventions.md')
  const convSummaryA = readBlock(convA, 'SUMMARY')
  const convSourcesA = readBlock(convA, 'SOURCES')
  for (const fact of ['indent=2', 'quotes=single', 'semi=never', 'max-len=120',
    'indent_style=space', 'strict=true', 'paths=@']) {
    ok(`A: conventions SUMMARY 含规则 ${fact}`, convSummaryA.includes(fact), convSummaryA)
  }
  ok('A: conventions 不出现「未配置」字样', !fs.readFileSync(convA, 'utf-8').includes('未配置'))
  ok('A: SOURCES 表含 .eslintrc.json / .editorconfig / tsconfig.json',
    ['.eslintrc.json', '.editorconfig', 'tsconfig.json'].every(s => convSourcesA.includes(s)))

  // A-4 裁决 1：overview 只放链接不复制技术栈
  const overviewA = path.join(kbA, 'overview.md')
  const overviewTextA = fs.readFileSync(overviewA, 'utf-8')
  ok('A: overview DOMAINS 块含 order/user 域', readBlock(overviewA, 'DOMAINS').includes('| order |') &&
    readBlock(overviewA, 'DOMAINS').includes('| user |'))
  ok('A: overview 指向 common/stack.md 且不复制技术栈内容',
    /common\/stack\.md/.test(overviewTextA) && !overviewTextA.includes('vue ^3.4.21'))
  ok('A: meta.yaml 含 40 位真实 HEAD 与空 entry_files 骨架',
    /hash: "[0-9a-f]{40}"/.test(fs.readFileSync(path.join(kbA, 'meta.yaml'), 'utf-8')) &&
    fs.readFileSync(path.join(kbA, 'meta.yaml'), 'utf-8').includes('entry_files: []'))

  // A-5 模拟 AI 填充：三个文档 CUSTOM 区 + overview 关键词列
  replaceFirstTodo(stackA, 'CUSTOM-KEEP-STACK')
  replaceFirstTodo(convA, 'CUSTOM-KEEP-CONV')
  replaceFirstTodo(overviewA, 'CUSTOM-KEEP-OVERVIEW')
  fs.writeFileSync(overviewA, fs.readFileSync(overviewA, 'utf-8')
    .replace('| <TODO: AI 填关键词> |', '| KW-ORDER-KEEP |'), 'utf-8')
  // 依赖升级后 --force：SUMMARY 重写、CUSTOM 与关键词列逐字保留
  const pkgPath = path.join(projA, 'package.json')
  const pkgA = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkgA.dependencies.vue = '^3.5.13'
  fs.writeFileSync(pkgPath, JSON.stringify(pkgA, null, 2))
  const r3 = runKbInit(projA, ['--force'])
  ok('A: --force 退出码 0', r3.status === 0)
  ok('A: --force 后 stack CUSTOM 保留（CUSTOM-KEEP-STACK）',
    fs.readFileSync(stackA, 'utf-8').includes('CUSTOM-KEEP-STACK'))
  ok('A: --force 后 conventions CUSTOM 保留（CUSTOM-KEEP-CONV）',
    fs.readFileSync(convA, 'utf-8').includes('CUSTOM-KEEP-CONV'))
  ok('A: --force 后 overview CUSTOM 保留（CUSTOM-KEEP-OVERVIEW）',
    fs.readFileSync(overviewA, 'utf-8').includes('CUSTOM-KEEP-OVERVIEW'))
  const domainsAfter = readBlock(overviewA, 'DOMAINS')
  ok('A: --force 后已填关键词列逐字保留（KW-ORDER-KEEP）', domainsAfter.includes('| order | KW-ORDER-KEEP |'),
    domainsAfter)
  ok('A: --force 后未填行仍留占位（user 行）', domainsAfter.includes('| user | <TODO: AI 填关键词> |'))
  ok('A: --force 后 SUMMARY 重写为新事实（vue ^3.5.13，旧值移除）',
    readBlock(stackA, 'SUMMARY').includes('vue ^3.5.13') && !readBlock(stackA, 'SUMMARY').includes('^3.4.21'))
  ok('A: --force 不覆盖 meta.yaml（仍为空 entry_files 骨架）',
    fs.readFileSync(path.join(kbA, 'meta.yaml'), 'utf-8').includes('entry_files: []'))

  // A-6: SUMMARY 无判断性措辞
  const judgementRe = /为主|建议|推荐|倾向|优先选用/
  ok('A: stack SUMMARY 无判断性措辞', !judgementRe.test(stackSummaryA) && !judgementRe.test(readBlock(stackA, 'SUMMARY')))
  ok('A: conventions SUMMARY 无判断性措辞', !judgementRe.test(convSummaryA) && !judgementRe.test(readBlock(convA, 'SUMMARY')))
}

// ════════════════════════════════════════════════════════════
section('B. JS 配置事实抽取（eslint.config.js）+ 插件自根 dry-run')

{
  // B-1 Node 插件项目：eslint.config.js = 共享基座 + 显式关闭
  const root = mkTemp('kbta-plugin-')
  fs.writeFileSync(path.join(root, 'plugin.json'), '{}')
  for (const d of ['agents', 'skills']) {
    fs.mkdirSync(path.join(root, d), { recursive: true })
  }
  fs.writeFileSync(path.join(root, 'eslint.config.js'),
    "const neostandard = require('neostandard')\nmodule.exports = [...neostandard(), { rules: { 'x/y': 'off' } }]\n")
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('B: 插件项目初始化退出码 0', r.status === 0)
  ok('B: conventionRules 记录显式关闭规则 x/y',
    out && out.conventionRules.some(x => x.source === 'eslint.config.js' && x.key === '显式关闭规则' && x.value === 'x/y'),
    JSON.stringify(out && out.conventionRules))
  const conv = fs.readFileSync(path.join(root, '.docs', 'llm-knowledge', 'common', 'conventions.md'), 'utf-8')
  ok('B: conventions.md 记录共享基座 neostandard', conv.includes('共享基座: neostandard'), conv.slice(0, 400))
  ok('B: conventions.md 记录显式关闭 x/y', conv.includes('x/y'))
  ok('B: conventions.md 不出现「未配置」', !conv.includes('未配置'))
  ok('B: 插件项目 KB root 无端层（.docs/llm-knowledge/common/...）',
    fs.existsSync(path.join(root, '.docs', 'llm-knowledge', 'common', 'conventions.md')))

  // B-2 本仓库插件根（真实仓库，只跑 --dry-run）
  const rSelf = runKbInit(HARNESS_ROOT, ['--dry-run'])
  const outSelf = parseJsonFromStdout(rSelf.stdout)
  ok('B: 本仓库 plugins/harness dry-run 退出码 0', rSelf.status === 0)
  ok('B: source_root 为 "."（自根）', outSelf && outSelf.sourceRoot === '.')
  ok('B: domains 非空且含 scripts-core', outSelf && outSelf.domains.includes('scripts-core'),
    JSON.stringify(outSelf && outSelf.domains))
  ok('B: dry-run 后真实仓库未落盘 .docs', !fs.existsSync(path.join(HARNESS_ROOT, '.docs')))
}

// ════════════════════════════════════════════════════════════
section('C. 收尾自检：backend 声明模板缺失 → warning + 非零退出')

{
  const skillClone = mkTemp('kbta-skillclone-')
  fs.cpSync(SKILL_DIR, skillClone, { recursive: true })
  fs.rmSync(path.join(skillClone, 'templates', 'backend', 'api.template.md'))
  const backendRoot = mkTemp('kbta-backend-')
  fs.writeFileSync(path.join(backendRoot, 'package.json'), JSON.stringify({
    name: 'accept-api', scripts: { dev: 'node server.js' }, dependencies: { express: '^4.18.0' }
  }, null, 2))
  for (const d of ['src/service/order', 'src/service/user']) {
    fs.mkdirSync(path.join(backendRoot, ...d.split('/')), { recursive: true })
  }
  const r = spawnSync(process.execPath, [path.join(skillClone, 'kb-init.cjs'), '--project-type', 'backend'],
    { cwd: backendRoot, encoding: 'utf-8', timeout: 60000 })
  const out = parseJsonFromStdout(r.stdout)
  ok('C: 缺失声明模板退出码 1（收尾自检非零）', r.status === 1, String(r.status))
  ok('C: warnings 指出 api.template.md 不存在',
    out && out.warnings.some(w => w.includes('api.template.md') && w.includes('不存在')),
    JSON.stringify(out && out.warnings))
  ok('C: missing[] 含未落盘的 api.template.md',
    out && out.missing.some(m => m.includes('api.template.md')), JSON.stringify(out && out.missing))
  ok('C: 缺的是声明模板，其余骨架仍落盘（stack.md 存在）',
    fs.existsSync(path.join(backendRoot, '.docs', 'llm-knowledge', 'common', 'stack.md')))
}

// ════════════════════════════════════════════════════════════
section('D. 空目录初始化不阻断')

{
  const root = mkTemp('kbta-empty-')
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('D: 空目录退出码 0（不阻断）', r.status === 0)
  ok('D: JSON warnings 非空', out && Array.isArray(out.warnings) && out.warnings.length > 0)
  ok('D: stderr 提示 --project-type', r.stderr.includes('--project-type'))
  ok('D: 空项目骨架仍完整且 missing 为空',
    fs.existsSync(path.join(root, '.docs', 'llm-knowledge', 'common', 'stack.md')) &&
    out && out.missing.length === 0)
}

// ════════════════════════════════════════════════════════════
section('F. meta.yaml 骨架可被消费方脚本本体解析（gen-docs / kb-update）')

{
  // 回归护栏：手工文档写入 business/order/custom/manual.md 后实跑 gen-docs，
  // hasCustom 必须为 true —— meta path 语义为 KB 相对（business/<域 id>），
  // 手工文档探测（KB_ROOT/path/custom）不得失效；gen-docs 同时兼容旧源码相对写法（双候选）
  fs.writeFileSync(path.join(kbA, 'business', 'order', 'custom', 'manual.md'),
    '# 手工文档\n\nMANUAL-DOC-CONTENT\n', 'utf-8')
  // 在 A 项目（已 git 提交 + KB 已生成）上跑两个消费方脚本的真实进程
  const rGen = spawnSync(process.execPath, [GEN_DOCS, '--all'], { cwd: projA, encoding: 'utf-8', timeout: 60000 })
  let genOut = null
  try { genOut = JSON.parse(rGen.stdout) } catch (e) { genOut = null }
  ok('F: gen-docs --all 退出码 0', rGen.status === 0)
  ok('F: gen-docs stdout 可整体 JSON.parse', genOut != null)
  ok('F: gen-docs 解析出 2 个域（id + KB 相对 path）',
    genOut && Array.isArray(genOut.domains) && genOut.domains.length === 2 &&
    genOut.domains.every(d => d.id && d.path && d.path.startsWith('business/')),
    JSON.stringify(genOut && genOut.domains))
  ok('F: manual.md 写入 business/order/custom/ 后 gen-docs hasCustom 为 true（KB 相对 path 回归护栏）',
    genOut && genOut.domains.some(d => d.id === 'order' && d.hasCustom === true),
    JSON.stringify(genOut && genOut.domains))
  // 占位 custom/README.md 不算手工文档，否则 hasCustom 对任何 kb-init 库恒为 true
  ok('F: 只有占位 README 的 user 域 hasCustom 为 false',
    genOut && genOut.domains.some(d => d.id === 'user' && d.hasCustom === false),
    JSON.stringify(genOut && genOut.domains))

  const rUpd = spawnSync(process.execPath, [KB_UPDATE], { cwd: projA, encoding: 'utf-8', timeout: 60000 })
  let updOut = null
  try { updOut = JSON.parse(rUpd.stdout) } catch (e) { updOut = null }
  ok('F: kb-update 退出码 0', rUpd.status === 0)
  ok('F: kb-update stdout 可整体 JSON.parse', updOut != null)
  ok('F: kb-update 探测到端层 meta.yaml',
    updOut && String(updOut.metaPath).includes('llm-knowledge') && String(updOut.metaPath).includes('meta.yaml'),
    String(updOut && updOut.metaPath))
  ok('F: kb-update lastHash 取自 meta.yaml 记录值', updOut && typeof updOut.lastHash === 'string' && updOut.lastHash.length > 0)
  ok('F: kb-update errors 为空（git 可用）', updOut && Array.isArray(updOut.errors) && updOut.errors.length === 0,
    JSON.stringify(updOut && updOut.errors))
  ok('F: kb-update 知识库文件分离到 kbDocFiles（不混入 changedFiles）',
    updOut && Array.isArray(updOut.kbDocFiles) && updOut.changedFiles.every(f => !f.startsWith('.docs/')))
}

// ════════════════════════════════════════════════════════════
section('G. --refresh-profile：漂移 / 无漂移不落盘 / 未初始化退出码 1')

{
  // G-1 依赖版本 + tsconfig strict 变化 → 漂移回报
  const pkgPath = path.join(projA, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.pinia = '^2.2.0'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  const tsPath = path.join(projA, 'tsconfig.json')
  const ts = JSON.parse(fs.readFileSync(tsPath, 'utf-8'))
  ts.compilerOptions.strict = false
  fs.writeFileSync(tsPath, JSON.stringify(ts, null, 2))

  const r = runKbInit(projA, ['--refresh-profile'])
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { data = null }
  ok('G: refresh 退出码 0', r.status === 0)
  ok('G: stdout 可直接整体 JSON.parse（人读日志走 stderr）', data != null, r.stdout.slice(0, 200))
  const stackChange = data && data.changed.find(c => c.file === 'common/stack.md')
  ok('G: changed 含 common/stack.md 且 removed/added 正确',
    !!stackChange && stackChange.removed.some(l => l.includes('pinia ^2.1.0')) &&
    stackChange.added.some(l => l.includes('pinia ^2.2.0')),
    JSON.stringify(stackChange))
  // 漂移行是整条表格行（「| 生产依赖 | … |」），不是 bullet 片段
  ok('G: 漂移行保持表格行形态（| 生产依赖 | 行整行 diff）',
    !!stackChange && stackChange.added.some(l => l.startsWith('| 生产依赖 |') && l.includes('pinia ^2.2.0')),
    JSON.stringify(stackChange && stackChange.added))
  ok('G: refresh JSON 带 stackMissing / rolesIssues / staleRoles（只增字段）',
    data && Array.isArray(data.stackMissing) && Array.isArray(data.rolesIssues) && Array.isArray(data.staleRoles),
    JSON.stringify(data && { m: data.stackMissing, r: data.rolesIssues, s: data.staleRoles }))
  const convChange = data && data.changed.find(c => c.file === 'common/conventions.md')
  ok('G: changed 含 common/conventions.md（strict 漂移）',
    !!convChange && convChange.removed.some(l => l.includes('strict=true')) &&
    convChange.added.some(l => l.includes('strict=false')),
    JSON.stringify(convChange))
  ok('G: 刷新后 CUSTOM 区保留',
    fs.readFileSync(path.join(kbA, 'common', 'stack.md'), 'utf-8').includes('CUSTOM-KEEP-STACK'))
  ok('G: 刷新后文件落盘为新事实', fs.readFileSync(path.join(kbA, 'common', 'stack.md'), 'utf-8').includes('pinia ^2.2.0'))

  // G-2 无漂移：changed 为空、文件 mtime 不变（不产生 git 噪音）
  const stackAbs = path.join(kbA, 'common', 'stack.md')
  const mtimeBefore = fs.statSync(stackAbs).mtimeMs
  const r2 = runKbInit(projA, ['--refresh-profile'])
  let data2 = null
  try { data2 = JSON.parse(r2.stdout) } catch (e) { data2 = null }
  ok('G: 无漂移退出码 0', r2.status === 0)
  ok('G: 无漂移 changed 为空数组', data2 && Array.isArray(data2.changed) && data2.changed.length === 0,
    JSON.stringify(data2))
  ok('G: 无漂移 unchanged 含两份文档',
    data2 && data2.unchanged.includes('common/stack.md') && data2.unchanged.includes('common/conventions.md'))
  ok('G: 无漂移不落盘（mtime 不变）', fs.statSync(stackAbs).mtimeMs === mtimeBefore)

  // G-3 「已初始化」的判定 marker 是 meta.yaml（与消费侧 kb-profile 同口径）：
  // 缺 .profile.yaml 仍应刷新并给 warning（exit 0）；缺 meta.yaml 才算未初始化（exit 1 + { error }）
  fs.rmSync(path.join(kbA, '.profile.yaml'))
  const r3 = runKbInit(projA, ['--refresh-profile'])
  let data3 = null
  try { data3 = JSON.parse(r3.stdout) } catch (e) { data3 = null }
  ok('G: 缺 .profile.yaml 但有 meta.yaml → 退出码 0（照常刷新）', r3.status === 0, String(r3.status))
  ok('G: 缺 .profile.yaml 时 warnings 如实提示',
    data3 != null && (data3.warnings || []).some(w => w.includes('.profile.yaml')),
    JSON.stringify(data3 && data3.warnings))
  ok('G: 缺 .profile.yaml 时 stdout 不含 error 字段', data3 != null && data3.error === undefined)

  // 缺 meta.yaml → 未初始化，退出码 1 且 stdout 如实回报 error
  fs.rmSync(path.join(kbA, 'meta.yaml'))
  const r4 = runKbInit(projA, ['--refresh-profile'])
  let data4 = null
  try { data4 = JSON.parse(r4.stdout) } catch (e) { data4 = null }
  ok('G: 缺 meta.yaml（未初始化）退出码 1', r4.status === 1, String(r4.status))
  ok('G: stdout JSON 如实回报 error', data4 != null && typeof data4.error === 'string' && data4.error.length > 0)
  ok('G: stderr 说明知识库未初始化', /meta\.yaml/.test(r4.stderr), r4.stderr.slice(0, 200))
}

// ════════════════════════════════════════════════════════════
section('H. buildAgentPrompt 分级注入（Phase 0-6 / 多仓 / 整段截断 / 无 KB / 缓存）')

{
  // 两仓多仓：各自带 stack + conventions 摘要（marker 可判归属）
  const repoFront = path.join(sandbox.root, 'h-front')
  const repoApi = path.join(sandbox.root, 'h-api')
  fs.mkdirSync(repoFront, { recursive: true })
  fs.mkdirSync(repoApi, { recursive: true })
  makeKb(repoFront, '- 框架: Vue 3.4（front）', '- 缩进: 2 空格（front）')
  makeKb(repoApi, '- 框架: Express 4（api）', '- 缩进: 4 空格（api）')
  writeRepos(sandbox.plansDir, 'KBTA-MR', { primary: 'front', repos: { front: repoFront, api: repoApi } })

  // Phase 0/1：只有路径行，正斜杠、无反斜杠
  for (const ph of [0, 1]) {
    const p = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-MR', targetPhase: ph, summaryPhase: ph - 1 })
    const sec = profileSectionOf(p.agentPrompt)
    ok(`H: Phase ${ph} 含路径段`, sec != null)
    const pathLines = sec ? sec.split('\n').filter(l => l.startsWith('- 项目技术栈与规范见')) : []
    ok(`H: Phase ${ph} 每仓一行路径（多仓带仓名）`,
      pathLines.length === 2 && pathLines.every(l => /（仓: (front|api)）/.test(l)),
      JSON.stringify(pathLines))
    ok(`H: Phase ${ph} 路径行无反斜杠且不内联摘要`,
      pathLines.every(l => !l.includes('\\')) && !sec.includes('Vue 3.4') && !sec.includes('Express'),
      sec || '')
  }

  // Phase 2/3：注入 SUMMARY 全文（stack + conventions 都在）
  const p2 = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-MR', targetPhase: 2, summaryPhase: 1 })
  const p3 = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-MR', targetPhase: 3, summaryPhase: 2 })
  ok('H: Phase 2 注入 stack 与 conventions 摘要（两仓都在）',
    p2.agentPrompt.includes('Vue 3.4（front）') && p2.agentPrompt.includes('- 缩进: 2 空格（front）') &&
    p2.agentPrompt.includes('Express 4（api）') && p2.agentPrompt.includes('- 缩进: 4 空格（api）'))
  ok('H: Phase 2 与 3 注入同一份摘要', profileSectionOf(p2.agentPrompt) === profileSectionOf(p3.agentPrompt))
  ok('H: 摘要段排在「## 约束」之前',
    p2.agentPrompt.indexOf('## 项目技术栈与编码规范') < p2.agentPrompt.indexOf('## 约束'))

  // Phase 4/5/6：不注入
  for (const ph of [4, 5, 6]) {
    const p = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-MR', targetPhase: ph, summaryPhase: ph - 1 })
    ok(`H: Phase ${ph} 不含技术栈摘要段`, !p.agentPrompt.includes('## 项目技术栈与编码规范'))
  }

  // 增量修复（scope=incremental）Phase 2 仍注入
  const pInc = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-MR', targetPhase: 2, summaryPhase: 1, scope: 'incremental' })
  ok('H: scope=incremental 在 Phase 2 仍注入摘要段',
    pInc.agentPrompt.includes('## 项目技术栈与编码规范（知识库摘要）'))

  // 多仓整段 ≤ 800 截断口径（多仓摘要合计不超预算，而非各仓各 800）
  const repoLongA = path.join(sandbox.root, 'h-long-a')
  const repoLongB = path.join(sandbox.root, 'h-long-b')
  fs.mkdirSync(repoLongA, { recursive: true })
  fs.mkdirSync(repoLongB, { recursive: true })
  makeKb(repoLongA, 'A'.repeat(700))
  makeKb(repoLongB, 'B'.repeat(700))
  writeRepos(sandbox.plansDir, 'KBTA-LONG', { primary: 'la', repos: { la: repoLongA, lb: repoLongB } })
  // 摘要正文口径：路径提示行（「<仓名>: 摘要超出预算，见 <绝对路径>」）不计入摘要正文
  // 预算 —— 绝对路径长度随机器漂移，计入会让断言机器相关。
  // 过滤路径提示行与截断标记后按 800 无容差断言；标记计入预算由 R-6 的「截断行恰 800」在实现层保证
  const rLongBodyChars = profileBodyLength(kbProfile.buildProjectProfileSection('KBTA-LONG', 2))
  ok('H: 多仓摘要正文合计 ≤ 800（路径提示行不计入）', rLongBodyChars <= 800,
    String(rLongBodyChars))

  // 无 KB：各 Phase 不抛错且无摘要段
  const repoNoKb = path.join(sandbox.root, 'h-nokb')
  fs.mkdirSync(repoNoKb, { recursive: true })
  writeRepos(sandbox.plansDir, 'KBTA-NO', { primary: 'n', repos: { n: repoNoKb } })
  let noThrow = true
  let noSection = true
  for (const ph of [0, 1, 2, 3, 4, 5, 6]) {
    try {
      const p = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-NO', targetPhase: ph, summaryPhase: Math.max(ph - 1, 0) })
      if (p.agentPrompt.includes('## 项目技术栈与编码规范')) noSection = false
    } catch (e) { noThrow = false }
  }
  ok('H: 无 KB 各 Phase 不抛错', noThrow)
  ok('H: 无 KB 各 Phase 无摘要段', noSection)

  // 缓存：同一 Story 两次构建结果一致
  const c1 = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-MR', targetPhase: 2, summaryPhase: 1 })
  ok('H: 同一 Story 两次构建 agentPrompt 一致', c1.agentPrompt === p2.agentPrompt)

  // 附带核对：phase 过滤之外，非 0-3 的非法值也不抛错（模块层防御）
  ok('H: kb-profile 对非法 phase 返回空数组', kbProfile.buildProjectProfileSection('KBTA-MR', 99).length === 0)
}

// ════════════════════════════════════════════════════════════
section('J. 裁决 2：scope=global 全局来源只列出不归纳')

{
  // 伪造全局 HOME：放全局 CODEBUDDY.md 与全局 rules/*.md（内容含专属 marker）
  const fakeHome = mkTemp('kbta-home-')
  fs.mkdirSync(path.join(fakeHome, '.codebuddy', 'rules'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.codebuddy', 'CODEBUDDY.md'), 'GLOBAL-CODEBUDDY-MARKER 全局个人规则\n')
  fs.writeFileSync(path.join(fakeHome, '.codebuddy', 'rules', 'team-rule.md'), 'GLOBAL-SCOPE-RULE-MARKER 全局团队规则\n')

  const root = mkTemp('kbta-global-')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'global-scope-app', dependencies: { vue: '^3.4.21' }
  }, null, 2))
  fs.mkdirSync(path.join(root, 'src', 'views', 'order'), { recursive: true })

  const r = runKbInit(root, [], { HOME: fakeHome, USERPROFILE: fakeHome })
  const out = parseJsonFromStdout(r.stdout)
  ok('J: 伪造全局 HOME 下初始化退出码 0', r.status === 0)
  const kbRoot = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const conv = fs.readFileSync(path.join(kbRoot, 'common', 'conventions.md'), 'utf-8')
  const stack = fs.readFileSync(path.join(kbRoot, 'common', 'stack.md'), 'utf-8')

  ok('J: SOURCES 表列出全局 CODEBUDDY.md 且标 scope=global',
    conv.includes('~/.codebuddy/CODEBUDDY.md') && /~\/\.codebuddy\/CODEBUDDY\.md \| rules \| global \|/.test(conv),
    readBlock(path.join(kbRoot, 'common', 'conventions.md'), 'SOURCES'))
  ok('J: SOURCES 表列出全局 rules/team-rule.md 且标 scope=global',
    /~\/\.codebuddy\/rules\/team-rule\.md \| rules \| global \|/.test(conv))
  ok('J: SUMMARY 不含全局规则内容（marker 不出现）',
    !readBlock(path.join(kbRoot, 'common', 'conventions.md'), 'SUMMARY').includes('GLOBAL-') &&
    !readBlock(path.join(kbRoot, 'common', 'stack.md'), 'SUMMARY').includes('GLOBAL-'))
  ok('J: stack.md / conventions.md 全文均不含全局 marker',
    !conv.includes('GLOBAL-CODEBUDDY-MARKER') && !conv.includes('GLOBAL-SCOPE-RULE-MARKER') &&
    !stack.includes('GLOBAL-CODEBUDDY-MARKER') && !stack.includes('GLOBAL-SCOPE-RULE-MARKER'))
  ok('J: conventionRules 不含 global 来源（不抽全局规则）',
    out && out.conventionRules.every(x => !x.source.startsWith('~')),
    JSON.stringify(out && out.conventionRules))
  ok('J: conventionSources 如实带 scope 字段（global 来源存在）',
    out && out.conventionSources.some(s => s.scope === 'global' && s.path.includes('team-rule.md')))
}

// ════════════════════════════════════════════════════════════
// R 系列（kb-tester-2 独立复验固化）：对照 code-review.json 2 MAJOR + 17 MINOR 的
// 修复项逐条构造的黑盒回归，与开发自测文件互补（不信任自测结论，独立复现场景）。
// ════════════════════════════════════════════════════════════

/** R 系列共用的伪造 HOME（隔离宿主 ~/.codebuddy 全局规则，结论不随机器漂移） */
const rFakeHome = mkTemp('kbta-rhome-')
fs.mkdirSync(path.join(rFakeHome, '.codebuddy'), { recursive: true })

/**
 * 在伪造 HOME 下跑 kb-init.cjs（R 系列专用，全局规则目录为空 → 结果机器无关）
 * @param {string} cwd - 目标项目根
 * @param {string[]} [args] - CLI 参数
 * @returns {{ status: number, stdout: string, stderr: string }} spawnSync 结果
 */
function runKbInitIsolated (cwd, args = []) {
  return runKbInit(cwd, args, { HOME: rFakeHome, USERPROFILE: rFakeHome })
}

/**
 * 搭建只含 order 一个业务域的前端项目（R-1 用：验证「新增域」的增量路径）
 * @param {string} root - 项目根
 * @returns {void}
 */
function setupVueSingleDomain (root) {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'kbta-r1-app',
    engines: { node: '>=20' },
    scripts: { dev: 'vite', build: 'vite build', lint: 'eslint .', test: 'vitest run' },
    dependencies: { vue: '^3.4.21', pinia: '^2.1.0' },
    devDependencies: { vite: '^5.1.0', vitest: '^1.6.0' }
  }, null, 2))
  fs.writeFileSync(path.join(root, '.editorconfig'), 'root = true\n\n[*]\nindent_style = space\nindent_size = 2\nmax_line_length = 120\n')
  fs.mkdirSync(path.join(root, 'src', 'views', 'order'), { recursive: true })
}

section('R-1. 重跑刷新全链路：新域进图进 meta，AI 内容逐字保留且幂等')
{
  const root = mkTemp('kbta-r1-')
  setupVueSingleDomain(root)
  gitInitAndCommit(root)
  const r0 = runKbInitIsolated(root)
  ok('R-1: 初始初始化 exit 0', r0.status === 0)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  const convMd = path.join(kb, 'common', 'conventions.md')
  const overviewMd = path.join(kb, 'overview.md')
  const metaPath = path.join(kb, 'meta.yaml')
  // 模拟 AI 填充：三份文档 CUSTOM + overview 关键词 + meta 的 entry_files/description
  replaceFirstTodo(stackMd, 'R1-CUSTOM-STACK')
  replaceFirstTodo(convMd, 'R1-CUSTOM-CONV')
  replaceFirstTodo(overviewMd, 'R1-CUSTOM-OVERVIEW')
  fs.writeFileSync(overviewMd, fs.readFileSync(overviewMd, 'utf-8')
    .replace('| order | <TODO: AI 填关键词> |', '| order | 订单, 列表, 复购 |'), 'utf-8')
  let meta = fs.readFileSync(metaPath, 'utf-8')
  const hashBefore = (meta.match(/hash: "([^"]+)"/) || [])[1]
  meta = meta.replace('entry_files: []', 'entry_files: ["src/views/order/index.vue"]')
    .replace('description: ""', 'description: "订单域描述"')
  fs.writeFileSync(metaPath, meta, 'utf-8')
  // 新增两个业务域 → 不带 --force 重跑
  fs.mkdirSync(path.join(root, 'src', 'views', 'user'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src', 'views', 'pay'), { recursive: true })
  const r1 = runKbInitIsolated(root)
  const out1 = parseJsonFromStdout(r1.stdout)
  ok('R-1: 重跑（无 --force）exit 0', r1.status === 0, String(r1.status))
  ok('R-1: stdout domains 含 user/pay', out1 && out1.domains.includes('user') && out1.domains.includes('pay'))
  const dom = readBlock(overviewMd, 'DOMAINS')
  ok('R-1: overview 域地图新增 user/pay 行', dom.includes('| user |') && dom.includes('| pay |'), dom)
  ok('R-1: 原有域关键词逐字保留', dom.includes('| order | 订单, 列表, 复购 |'), dom)
  ok('R-1: 新域行关键词为占位', dom.includes('| user | <TODO: AI 填关键词> |') && dom.includes('| pay | <TODO: AI 填关键词> |'))
  ok('R-1: stack CUSTOM 逐字保留', fs.readFileSync(stackMd, 'utf-8').includes('R1-CUSTOM-STACK'))
  ok('R-1: conventions CUSTOM 逐字保留', fs.readFileSync(convMd, 'utf-8').includes('R1-CUSTOM-CONV'))
  ok('R-1: overview CUSTOM 逐字保留', fs.readFileSync(overviewMd, 'utf-8').includes('R1-CUSTOM-OVERVIEW'))
  const meta2 = fs.readFileSync(metaPath, 'utf-8')
  ok('R-1: meta 追加 user/pay 域', meta2.includes('- id: "user"') && meta2.includes('- id: "pay"'))
  ok('R-1: 已有域 entry_files 不被改动', meta2.includes('entry_files: ["src/views/order/index.vue"]'))
  ok('R-1: 已有域 description 不被改动', meta2.includes('description: "订单域描述"'))
  ok('R-1: git hash 不被改动', meta2.includes(`hash: "${hashBefore}"`))
  ok('R-1: 已有域 path 不被改动（business/order）', meta2.includes('path: "business/order"'))
  ok('R-1: 新域 path 为 KB 相对（business/user, business/pay）',
    meta2.includes('path: "business/user"') && meta2.includes('path: "business/pay"'))
  ok('R-1: 新域带空骨架', /- id: "user"[\s\S]*?entry_files: \[\]/.test(meta2) && /- id: "pay"[\s\S]*?entry_files: \[\]/.test(meta2))
  ok('R-1: 追加后共 3 个域（不重复）', [...meta2.matchAll(/^ {2}- id:/gm)].length === 3)
  runKbInitIsolated(root)
  const meta3 = fs.readFileSync(metaPath, 'utf-8')
  ok('R-1: 再跑一次不重复追加', [...meta3.matchAll(/^ {2}- id:/gm)].length === 3)
  ok('R-1: 二次重跑后 CUSTOM 仍保留', fs.readFileSync(stackMd, 'utf-8').includes('R1-CUSTOM-STACK'))
  const db = meta3.match(/domains:\s*\n([\s\S]*?)(?=\n\S|$)/)
  ok('R-1: 追加后 domains 块仍可被消费方正则解析出 3 域',
    db && [...db[1].matchAll(/^ {2}- id:\s*"([^"]+)"/gm)].length === 3)
}

section('R-2. refresh 三态：写入失败 errors / 未初始化 error / 缺 .profile.yaml warnings')
{
  const root = mkTemp('kbta-r2-')
  setupVueSingleDomain(root)
  runKbInitIsolated(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  // 制造漂移 + 把 stack.md 变成目录（写入必失败）
  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.vue = '^3.9.0'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  fs.rmSync(stackMd)
  fs.mkdirSync(stackMd)
  const r = runKbInitIsolated(root, ['--refresh-profile'])
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { data = null }
  ok('R-2: 写入失败 exit 1', r.status === 1, String(r.status))
  ok('R-2: stdout 可整体 JSON.parse', data != null, r.stdout.slice(0, 200))
  ok('R-2: errors[] 非空且指向 common/stack.md',
    data && Array.isArray(data.errors) && data.errors.some(e2 => e2.includes('common/stack.md')),
    JSON.stringify(data && data.errors))
  ok('R-2: changed/unchanged 结构仍在（只增字段）', data && Array.isArray(data.changed) && Array.isArray(data.unchanged))
  ok('R-2: conventions.md 仍完成刷新（单文件失败不连累）',
    fs.readFileSync(path.join(kb, 'common', 'conventions.md'), 'utf-8').includes('<!-- SOURCES:START -->'))
  // 未初始化（缺 meta.yaml）→ { error } + exit 1
  fs.rmSync(path.join(kb, 'meta.yaml'))
  const r2 = runKbInitIsolated(root, ['--refresh-profile'])
  let data2 = null
  try { data2 = JSON.parse(r2.stdout) } catch (e) { data2 = null }
  ok('R-2: 未初始化 exit 1', r2.status === 1, String(r2.status))
  ok('R-2: 未初始化 stdout 为 { error }', data2 != null && typeof data2.error === 'string', r2.stdout.slice(0, 200))
  // 缺 .profile.yaml 但有 meta.yaml → 照常刷新 + warnings + exit 0
  const root3 = mkTemp('kbta-r2b-')
  setupVueSingleDomain(root3)
  runKbInitIsolated(root3)
  fs.rmSync(path.join(root3, '.docs', 'llm-knowledge', 'frontend', '.profile.yaml'))
  const r3 = runKbInitIsolated(root3, ['--refresh-profile'])
  let data3 = null
  try { data3 = JSON.parse(r3.stdout) } catch (e) { data3 = null }
  ok('R-2: 缺 .profile.yaml（有 meta.yaml）exit 0', r3.status === 0, String(r3.status))
  ok('R-2: warnings 非空且提示 .profile.yaml',
    data3 != null && (data3.warnings || []).some(w => w.includes('.profile.yaml')),
    JSON.stringify(data3 && data3.warnings))
  ok('R-2: 照常完成刷新（changed/unchanged 在）',
    data3 != null && Array.isArray(data3.changed) && Array.isArray(data3.unchanged))
}

section('R-3. .prettierrc BOM+$schema 不打挂解析；显式关闭规则闸门')
{
  const root = mkTemp('kbta-r3-')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'kbta-r3', dependencies: { vue: '^3.4.0' } }, null, 2))
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, '.prettierrc'),
    '\uFEFF{\n  "$schema": "https://json.schemastore.org/prettierrc",\n  "semi": false,\n  "singleQuote": true,\n  "printWidth": 100\n}\n', 'utf-8')
  fs.writeFileSync(path.join(root, 'eslint.config.js'), [
    "const neostandard = require('neostandard')",
    'module.exports = [',
    '  ...neostandard(),',
    '  {',
    '    maxWarnings: 0,',
    '    languageOptions: { ecmaVersion: 2022 },',
    '    rules: {',
    "      'x/y': 'off',",
    "      'camelcase': 'off',",
    "      'still-on': 'error',",
    "      'max-len': ['error', { code: 120, ignoreUrls: true }],",
    "      'no-unused-vars': ['warn', { args: 'none' }]",
    '    }',
    '  }',
    ']'
  ].join('\n'), 'utf-8')
  const r = runKbInitIsolated(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('R-3: 初始化 exit 0', r.status === 0)
  const prettierRules = out && out.conventionRules.filter(x => x.source === '.prettierrc')
  for (const [k, v] of [['semi', 'false'], ['singleQuote', 'true'], ['printWidth', '100']]) {
    ok(`R-3: .prettierrc 抽到 ${k}=${v}（$schema 的 // 未截断字符串）`,
      prettierRules && prettierRules.some(x => x.key === k && x.value === v), JSON.stringify(prettierRules))
  }
  const convMd = path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'conventions.md')
  ok('R-3: SOURCES 表 .prettierrc 行不是「未能静态解析」',
    !readBlock(convMd, 'SOURCES').includes('未能静态解析'), readBlock(convMd, 'SOURCES'))
  const off = out && out.conventionRules.find(x => x.source === 'eslint.config.js' && x.key === '显式关闭规则')
  ok('R-3: 显式关闭恰为 x/y, camelcase', off && off.value === 'x/y, camelcase', off && off.value)
  ok('R-3: 不含 y（键尾巴误报）', off && !off.value.split(', ').includes('y'))
  ok('R-3: 不含 maxWarnings（rules 块外的 key: 0）', off && !off.value.includes('maxWarnings'))
  ok('R-3: 不含 still-on（error 不是 off）', off && !off.value.includes('still-on'))
  ok('R-3: 嵌套 options 不进关闭清单（no-unused-vars/args 不出现）',
    off && !off.value.includes('no-unused-vars') && !off.value.includes('args'))
  const src = out && out.conventionSources.find(s => s.path === 'eslint.config.js')
  ok('R-3: 共享基座记录 neostandard', src && src.extracted.includes('共享基座: neostandard'), src && src.extracted)
}

section('R-4. 双 CUSTOM 块、README CUSTOM 保留、旧版迁移提示与块序')
{
  const root = mkTemp('kbta-r4-')
  setupVueSingleDomain(root)
  runKbInitIsolated(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  // 双 CUSTOM 块（第二个块不得被静默丢弃）
  fs.writeFileSync(stackMd, [
    '# 技术栈', '', '<!-- SUMMARY:START -->', '- 框架: vue ^3.4.21', '<!-- SUMMARY:END -->',
    '', '<!-- CUSTOM:START -->', 'R4-DUP-A', '<!-- CUSTOM:END -->',
    '', '<!-- CUSTOM:START -->', 'R4-DUP-B', '<!-- CUSTOM:END -->', ''
  ].join('\n'), 'utf-8')
  // README 人工内容（--force 不得整文件重置）
  const busiReadme = path.join(kb, 'business', 'order', 'custom', 'README.md')
  fs.writeFileSync(busiReadme, '# order 域 — 手工文档索引\n\n<!-- CUSTOM:START -->\nR4-BUSI-README\n<!-- CUSTOM:END -->\n', 'utf-8')
  const commonReadme = path.join(kb, 'common', 'README.md')
  fs.writeFileSync(commonReadme, '# 通用知识\n\n<!-- CUSTOM:START -->\nR4-COMMON-README\n<!-- CUSTOM:END -->\n', 'utf-8')
  const r = runKbInitIsolated(root, ['--force'])
  const out = parseJsonFromStdout(r.stdout)
  ok('R-4: --force exit 0', r.status === 0)
  const after = fs.readFileSync(stackMd, 'utf-8')
  ok('R-4: 双 CUSTOM 块内容都在', after.includes('R4-DUP-A') && after.includes('R4-DUP-B'))
  ok('R-4: 合并后 CUSTOM 块数为 1（拼接）', (after.match(/<!-- CUSTOM:START -->/g) || []).length === 1)
  ok('R-4: warning 提示多 CUSTOM 块', out && out.warnings.some(w => w.includes('多个 CUSTOM')), JSON.stringify(out && out.warnings))
  ok('R-4: business README CUSTOM 保留', fs.readFileSync(busiReadme, 'utf-8').includes('R4-BUSI-README'))
  ok('R-4: common README CUSTOM 保留', fs.readFileSync(commonReadme, 'utf-8').includes('R4-COMMON-README'))
  // 无标记旧文件迁移
  const convMd = path.join(kb, 'common', 'conventions.md')
  fs.writeFileSync(convMd, [
    '# 编码规范', '', '> v2 旧格式文件', '', '## 规范来源', '',
    '| 来源 | 类型 | 说明 |', '|------|------|------|', '| .editorconfig | editor | R4-旧表行 |', '',
    '## 编码规范清单', '', 'R4-V2-OLD-CONTENT 手写规范一条'
  ].join('\n'), 'utf-8')
  const r2 = runKbInitIsolated(root, ['--force'])
  ok('R-4: 旧格式迁移 --force exit 0', r2.status === 0)
  const conv = fs.readFileSync(convMd, 'utf-8')
  const customStart = conv.indexOf('<!-- CUSTOM:START -->')
  const sourcesStart = conv.indexOf('<!-- SOURCES:START -->')
  ok('R-4: 旧内容迁移进 CUSTOM（R4-V2-OLD-CONTENT 保留）', conv.includes('R4-V2-OLD-CONTENT'))
  ok('R-4: 迁移提示含「请删除或改写」', conv.includes('请删除或改写'))
  ok('R-4: 新 SOURCES 表位于 CUSTOM 之上', sourcesStart >= 0 && customStart > sourcesStart)
  ok('R-4: 旧来源表只出现在 CUSTOM 区内（脚本区无第二信源）',
    conv.indexOf('R4-旧表行') > customStart && (conv.match(/R4-旧表行/g) || []).length === 1,
    conv.slice(customStart, customStart + 300))
}

section('R-5. stdout 接管道不截断（dry-run / init / refresh 各 5 次不偶发）')
{
  const root = mkTemp('kbta-r5-')
  setupVueSingleDomain(root)
  // 管道消费方：全量读 stdin → 从首个 { 到末个 } 抠 JSON 并 parse（失败 exit 1）
  const pipeCheck = path.join(mkTemp('kbta-r5pc-'), 'pipe-check.cjs')
  fs.writeFileSync(pipeCheck, [
    "let d = ''",
    "process.stdin.setEncoding('utf-8')",
    "process.stdin.on('data', c => { d += c })",
    'process.stdin.on(\'end\', () => {',
    '  const t = d.trim()',
    "  const s = t.indexOf('{'); const e = t.lastIndexOf('}')",
    '  let good = false',
    '  try { JSON.parse(t.slice(s, e + 1)); good = true } catch (err) { good = false }',
    "  console.log(good ? 'PIPE-OK' : 'PIPE-FAIL len=' + d.length)",
    '  process.exitCode = good ? 0 : 1',
    '})'
  ].join('\n'), 'utf-8')
  const runPiped = (args) => spawnSync(
    `"${process.execPath}" "${KB_INIT}" ${args} | "${process.execPath}" "${pipeCheck}"`,
    { cwd: root, shell: true, encoding: 'utf-8', timeout: 60000 })
  for (const [label, args] of [['--dry-run', '--dry-run'], ['init', ''], ['--refresh-profile', '--refresh-profile']]) {
    let all = true
    for (let i = 0; i < 5; i++) {
      const r = runPiped(args)
      if (r.status !== 0 || !String(r.stdout).includes('PIPE-OK')) {
        all = false
        console.log(`    第${i + 1}次失败: status=${r.status} stdout=${String(r.stdout).slice(0, 120)}`)
      }
    }
    ok(`R-5: ${label} 管道输出 5 次均可完整 JSON.parse`, all)
  }
}

section('R-6. 注入路径绝对正斜杠两仓可区分；800 硬预算（含截断标记）')
{
  const pf = p => p.replace(/\\/g, '/')
  const repoFront = path.join(sandbox.root, 'r-front')
  const repoApi = path.join(sandbox.root, 'r-api')
  fs.mkdirSync(repoFront, { recursive: true })
  fs.mkdirSync(repoApi, { recursive: true })
  makeKb(repoFront, '- 框架: Vue 3.4（r-front）', '- 缩进: 2 空格（r-front）')
  makeKb(repoApi, '- 框架: Express 4（r-api）', '- 缩进: 4 空格（r-api）')
  writeRepos(sandbox.plansDir, 'KBTA-R-ABS', { primary: 'front', repos: { front: repoFront, api: repoApi } })
  for (const ph of [0, 1, 2, 3]) {
    const p = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-R-ABS', targetPhase: ph, summaryPhase: ph - 1 })
    const secIdx = p.agentPrompt.indexOf('## 项目技术栈与编码规范')
    ok(`R-6: Phase ${ph} 有摘要段`, secIdx >= 0)
    const secEnd = p.agentPrompt.indexOf('\n## 约束', secIdx)
    const sec = p.agentPrompt.slice(secIdx, secEnd < 0 ? undefined : secEnd)
    // 路径行识别：只认「含 /common/ 前导斜杠的绝对路径片段」的行
    // （/common/stack.md 或 /common/conventions.md）。不靠 includes('conventions.md')
    // 子串 —— conventions 分界行「编码规范（common/conventions）：」是相对路径
    // **标签行**（common/ 前是全角括号，无前导斜杠，且故意不带 .md），子串启发式会误捕它
    // 为「路径行」再要求含绝对路径 → 假红。前导 / 的 /common/ 锚点天然排除标签行。
    const pathLines = sec.split('\n').filter(l =>
      l.includes('/common/stack.md') || l.includes('/common/conventions.md'))
    ok(`R-6: Phase ${ph} 路径行绝对路径、两仓可区分、无反斜杠`,
      pathLines.length > 0 &&
      pathLines.every(l => !l.includes('\\') && (l.includes(pf(repoFront)) || l.includes(pf(repoApi)))) &&
      pathLines.some(l => l.includes(pf(repoFront))) && pathLines.some(l => l.includes(pf(repoApi))),
      JSON.stringify(pathLines))
    // ①分界行不误判为路径行：Phase 2/3 段内存在分界行（两段正文并存时插入），
    // 但 /common/ 锚点过滤后它不进 pathLines；③路径行仍逐一被路径行断言覆盖
    if (ph >= 2) {
      ok(`R-6: Phase ${ph} conventions 分界行存在且不被误判为路径行`,
        sec.includes('编码规范（common/conventions）：') &&
        !pathLines.some(l => l.includes('编码规范（common/conventions）')),
        JSON.stringify(pathLines))
    }
  }
  // 单仓超长：截断行恰 800 字符（截断标记计入预算）
  const repoLong = path.join(sandbox.root, 'r-long')
  fs.mkdirSync(repoLong, { recursive: true })
  makeKb(repoLong, 'X'.repeat(2000))
  writeRepos(sandbox.plansDir, 'KBTA-R-800', { primary: 'long', repos: { long: repoLong } })
  const sec = kbProfile.buildProjectProfileSection('KBTA-R-800', 2)
  const bodyLine = sec.find(l => l.startsWith('X'))
  ok('R-6: 单仓超长截断行含截断标记', bodyLine && bodyLine.includes('…（已截断）'))
  ok('R-6: 截断行恰 800 字符（正文+标记不超预算）', bodyLine && bodyLine.length === 800,
    bodyLine && String(bodyLine.length))
  // 多仓合计（含标记）≤ 800；放不下的仓给路径提示行
  const repoA = path.join(sandbox.root, 'r-la')
  const repoB = path.join(sandbox.root, 'r-lb')
  fs.mkdirSync(repoA, { recursive: true })
  fs.mkdirSync(repoB, { recursive: true })
  makeKb(repoA, 'A'.repeat(700))
  makeKb(repoB, 'B'.repeat(700))
  writeRepos(sandbox.plansDir, 'KBTA-R-OVR', { primary: 'la', repos: { la: repoA, lb: repoB } })
  const ovr = kbProfile.buildProjectProfileSection('KBTA-R-OVR', 2)
  ok('R-6: 多仓摘要正文合计 ≤ 800（路径提示行与截断标记不计入）',
    profileBodyLength(ovr) <= 800, String(profileBodyLength(ovr)))
  ok('R-6: 放不下的仓给路径提示行（含仓名与绝对路径）',
    ovr.some(l => l.includes('lb: 摘要超出预算') && l.includes(pf(repoB))))
}

section('R-7. lib 输入校验、Phase 归一、打分择优、evidenceKbRefresh')
{
  let noThrow = true
  let ret = null
  try { ret = kbProfile.resolveKbRoot(123) } catch (e) { noThrow = false }
  ok('R-7: resolveKbRoot(123) 不抛错返回 null', noThrow && ret === null)
  const repoFlat = path.join(sandbox.root, 'r-flat')
  fs.mkdirSync(repoFlat, { recursive: true })
  makeKb(repoFlat, '- 语言: Node 20（r-flat）')
  ok('R-7: resolveKbRoot(repo, []) 回退默认 marker',
    kbProfile.resolveKbRoot(repoFlat, []) === path.join(repoFlat, '.docs', 'llm-knowledge'))
  ok('R-7: resolveKbRoot(repo, 非数组) 回退默认',
    kbProfile.resolveKbRoot(repoFlat, 'meta.yaml') === path.join(repoFlat, '.docs', 'llm-knowledge'))
  writeRepos(sandbox.plansDir, 'KBTA-R-SG', { primary: 'f', repos: { f: repoFlat } })
  ok("R-7: phase 字符串 '2' 归一后正常注入",
    kbProfile.buildProjectProfileSection('KBTA-R-SG', '2').some(l => l.startsWith('### ')))
  ok('R-7: phase null 不注入', kbProfile.buildProjectProfileSection('KBTA-R-SG', null).length === 0)
  // 空 SUMMARY 块 → 只路径行，不产出空小标题段
  const repoEmpty = path.join(sandbox.root, 'r-empty')
  const kbE = path.join(repoEmpty, '.docs', 'llm-knowledge')
  fs.mkdirSync(path.join(kbE, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbE, 'meta.yaml'), 'git:\n  hash: "x"\n')
  fs.writeFileSync(path.join(kbE, 'common', 'stack.md'), '# 技术栈\n\n<!-- SUMMARY:START -->\n<!-- SUMMARY:END -->\n')
  writeRepos(sandbox.plansDir, 'KBTA-R-EMPTY', { primary: 'e', repos: { e: repoEmpty } })
  const es = kbProfile.buildProjectProfileSection('KBTA-R-EMPTY', 2)
  ok('R-7: 空 SUMMARY 块只出路径行（无空段）',
    es.length === 1 && es[0].startsWith('- 项目技术栈与规范见') && !es.join('\n').includes('### '),
    JSON.stringify(es))
  // 打分择优：端层含 business/+overview.md 胜出；打平则扁平优先
  const repoScore = path.join(sandbox.root, 'r-score')
  makeKb(repoScore, '- 扁平仓（r-score）')
  const kbF = path.join(repoScore, '.docs', 'llm-knowledge', 'frontend')
  fs.mkdirSync(path.join(kbF, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbF, 'meta.yaml'), 'git:\n  hash: "fedcba9876"\n')
  fs.writeFileSync(path.join(kbF, 'common', 'stack.md'), '# 技术栈\n\n<!-- SUMMARY:START -->\n- 端层仓\n<!-- SUMMARY:END -->\n')
  fs.mkdirSync(path.join(kbF, 'business'), { recursive: true })
  fs.writeFileSync(path.join(kbF, 'overview.md'), '# 总览\n')
  ok('R-7: 端层含 business/+overview.md 时胜出（打分择优）',
    kbProfile.resolveKbRoot(repoScore) === kbF, String(kbProfile.resolveKbRoot(repoScore)))
  const repoTie = path.join(sandbox.root, 'r-tie')
  makeKb(repoTie, '- 扁平仓（r-tie）')
  fs.mkdirSync(path.join(repoTie, '.docs', 'llm-knowledge', 'business'), { recursive: true })
  fs.writeFileSync(path.join(repoTie, '.docs', 'llm-knowledge', 'overview.md'), '# 总览\n')
  const kbF2 = path.join(repoTie, '.docs', 'llm-knowledge', 'frontend')
  fs.mkdirSync(path.join(kbF2, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbF2, 'meta.yaml'), 'git:\n  hash: "tie"\n')
  fs.mkdirSync(path.join(kbF2, 'business'), { recursive: true })
  fs.writeFileSync(path.join(kbF2, 'overview.md'), '# 总览\n')
  ok('R-7: 打平时扁平根优先（扁平优先兜底）',
    kbProfile.resolveKbRoot(repoTie) === path.join(repoTie, '.docs', 'llm-knowledge'))
  writeRepos(sandbox.plansDir, 'KBTA-R-EV1', { primary: 'f', repos: { f: repoFlat } })
  const ev1 = contextRefresh.getRuntimeEvidence('KBTA-R-EV1', 4)
  ok('R-7: evidenceKbRefresh 扁平布局取到 meta',
    ev1.some(l => l.includes('abc123de')) && !ev1.some(l => l.includes('未找到知识库')), JSON.stringify(ev1))
  writeRepos(sandbox.plansDir, 'KBTA-R-EV2', { primary: 's', repos: { s: repoScore } })
  const ev2 = contextRefresh.getRuntimeEvidence('KBTA-R-EV2', 4)
  ok('R-7: evidenceKbRefresh 端层布局取到 meta（择优同一根）',
    ev2.some(l => l.includes('fedcba98')) && !ev2.some(l => l.includes('未找到知识库')), JSON.stringify(ev2))
}

section('R-8. fix-loop spawn prompt 注入同一份规范（排在「### 约束」前）')
{
  const flp = promptBuilder.buildFixLoopSpawnPrompt({
    storyId: 'KBTA-R-SG',
    round: 1,
    maxRounds: 2,
    sourcePhase: 3,
    issues: [{ id: 'F-1', severity: 'MAJOR', file: 'src/a.vue', line: '3', description: 'd', suggestion: 's' }],
    affectedFiles: ['src/a.vue']
  })
  ok('R-8: fix-loop prompt 含规范段小标题', flp.includes('## 项目技术栈与编码规范（知识库摘要）'))
  ok('R-8: 含 SUMMARY 内容（- 语言: Node 20）', flp.includes('- 语言: Node 20（r-flat）'))
  ok('R-8: 规范段排在「### 约束」之前',
    flp.indexOf('项目技术栈与编码规范') >= 0 && flp.indexOf('项目技术栈与编码规范') < flp.indexOf('### 约束'))
  const repoNone = path.join(sandbox.root, 'r-nokb')
  fs.mkdirSync(repoNone, { recursive: true })
  writeRepos(sandbox.plansDir, 'KBTA-R-NO', { primary: 'n', repos: { n: repoNone } })
  const flp2 = promptBuilder.buildFixLoopSpawnPrompt({
    storyId: 'KBTA-R-NO',
    round: 1,
    maxRounds: 2,
    sourcePhase: 3,
    issues: [{ id: 'F-1', severity: 'MAJOR', file: 'src/a.vue', line: '3', description: 'd', suggestion: 's' }],
    affectedFiles: ['src/a.vue']
  })
  ok('R-8: 无 KB 时 fix-loop prompt 静默跳过规范段',
    !flp2.includes('## 项目技术栈与编码规范（知识库摘要）'))
}

// ════════════════════════════════════════════════════════════
// V 系列（kb-tester-3）：KB_STACK_EVIDENCE 分层契约固化 ——
//   V-1 依赖全量导出（白名单外的包也进 SUMMARY）
//   V-2 缺失维度显式化（无锁文件 / 无运行时声明 → 显式措辞，不整行消失）
//   V-3 命令语义标注（test 跑构建器 →「构建，非测试」；真测试运行器 →「测试」）
//   V-4 环境维度（envDir / 代理前缀；嵌套 target/changeOrigin 不误报）
//   V-5 不可静态解析项显式（sourcemap: !isProd →「未能静态解析」）
//   V-6 Phase 2 注入压缩形态（无表头 / 无证据列 / 依赖明细丢给 ROLES 承担 / ≤800）
//   V-7 ROLES 判断层（首次生成不误报块外正文；AI 已填后重跑逐字保留）
// ════════════════════════════════════════════════════════════

/**
 * 搭建「环境与命令语义」探测项目（V-3/V-4/V-5 共用基座：无 tsconfig、无锁文件，
 * 避免 vite.config 之外的信源干扰断言；scripts 与 vite.config 由各用例自行定制）
 * @param {string} root - 项目根
 * @param {Object} [scripts] - package.json scripts 表
 * @returns {void}
 */
function setupEnvProbeProject (root, scripts = {}) {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'kbta-env-probe',
    scripts,
    dependencies: { vue: '^3.4.21' },
    devDependencies: { vite: '^5.1.0' }
  }, null, 2))
  fs.mkdirSync(path.join(root, 'src', 'views', 'order'), { recursive: true })
}

section('V-1. 依赖全量导出：白名单外的包（vant）也进 prodDeps 与 SUMMARY')
{
  const root = mkTemp('kbta-v1-')
  setupVueProject(root)
  // vant 是长尾依赖（不在任何常见框架/工具白名单里）—— 依赖全量导出必须能抽到
  const pkgPath = path.join(root, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  pkg.dependencies.vant = '^4.9.0'
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  const r = runKbInitIsolated(root, ['--dry-run'])
  const out = parseJsonFromStdout(r.stdout)
  ok('V-1: dry-run exit 0', r.status === 0, String(r.status))
  ok('V-1: 白名单外的 vant 进 techStack.prodDeps',
    out && out.techStack.prodDeps.some(d => d.startsWith('vant ')),
    JSON.stringify(out && out.techStack.prodDeps))
  ok('V-1: 依赖计数为全量（4 个生产依赖，含白名单外）',
    out && out.techStack.prodDeps.length === 4, JSON.stringify(out && out.techStack.prodDeps))
  runKbInitIsolated(root)
  const summary = readBlock(path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'SUMMARY')
  ok('V-1: SUMMARY 生产依赖行含 vant ^4.9.0', summary.includes('vant ^4.9.0'), summary)
}

section('V-2. 缺失维度显式化：无锁文件 / 无运行时声明 → 显式措辞而非整行消失')
{
  const root = mkTemp('kbta-v2-')
  // 无 engines / 无 .nvmrc / 无锁文件 / 无 tsconfig —— 各维度缺失都要显式成行
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'kbta-v2',
    scripts: { dev: 'vite' },
    dependencies: { vue: '^3.4.21' },
    devDependencies: { vite: '^5.1.0' }
  }, null, 2))
  fs.mkdirSync(path.join(root, 'src', 'views', 'order'), { recursive: true })
  const r = runKbInitIsolated(root)
  const out = parseJsonFromStdout(r.stdout)
  ok('V-2: 初始化 exit 0（缺失不阻断）', r.status === 0, String(r.status))
  ok('V-2: missing[] 含维度 key pkgManager / runtime',
    out && out.stackMissing.includes('pkgManager') && out.stackMissing.includes('runtime'),
    JSON.stringify(out && out.stackMissing))
  const summary = readBlock(path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'SUMMARY')
  ok('V-2: 无锁文件 → SUMMARY 显式「未发现锁文件」（措辞唯一信源 STACK_MISSING_TEXT）',
    summary.includes('未发现锁文件'), summary)
  ok('V-2: 包管理器行仍渲染（显式措辞成行，不整行消失）',
    summary.includes('| 包管理器 | 未发现锁文件'), summary)
  ok('V-2: 无运行时声明源 → 显式「未声明（无 engines」措辞成行',
    summary.includes('未声明（无 engines'), summary)
  ok('V-2: 缺失维度显式 ≠ 判断性措辞（判断性措辞口径不破坏）',
    !/为主|建议|推荐|倾向|优先选用/.test(summary))
}

section('V-3. 命令语义标注：test 跑构建器 vs 真测试运行器')
{
  const root = mkTemp('kbta-v3-')
  setupEnvProbeProject(root, {
    dev: 'vite',
    test: 'vite build --mode test',
    'test:unit': 'node --test'
  })
  const r = runKbInitIsolated(root, ['--dry-run'])
  const out = parseJsonFromStdout(r.stdout)
  ok('V-3: dry-run exit 0', r.status === 0, String(r.status))
  // 原文照抄 + 后缀括号标注（原文不得被改写，标注必须括起）
  ok('V-3: test=vite build --mode test 带「（构建，非测试）」标注',
    out && out.techStack.commands.some(c => c.startsWith('test=vite build --mode test（构建，非测试）')),
    JSON.stringify(out && out.techStack.commands))
  ok('V-3: test:unit=node --test 带「（测试）」标注',
    out && out.techStack.commands.some(c => c === 'test:unit=node --test（测试）'),
    JSON.stringify(out && out.techStack.commands))
  runKbInitIsolated(root)
  const summary = readBlock(path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'SUMMARY')
  ok('V-3: SUMMARY 命令行含两种标注（构建，非测试 / 测试）',
    summary.includes('test=vite build --mode test（构建，非测试）') &&
    summary.includes('test:unit=node --test（测试）'), summary)
  // --mode 全集归环境维度（scripts 不依赖 vite.config 也适用）
  ok('V-3: --mode test 进环境维度（mode: test）', summary.includes('mode: test'), summary)
}

section('V-4. 环境维度：envDir 与代理前缀；嵌套 target/changeOrigin 不误报')
{
  const root = mkTemp('kbta-v4-')
  setupEnvProbeProject(root, { dev: 'vite', build: 'vite build' })
  // 多行 proxy 块：'/live/' 与 '/api/' 是 depth-0 前缀 key；target/changeOrigin 在 depth>=1
  fs.writeFileSync(path.join(root, 'vite.config.js'), [
    'export default {',
    "  envDir: 'env',",
    '  server: {',
    '    proxy: {',
    "      '/live/': { target: 'ws://live.example.com', changeOrigin: true },",
    "      '/api/': { target: 'http://api.example.com', changeOrigin: false }",
    '    }',
    '  }',
    '}'
  ].join('\n'), 'utf-8')
  const r = runKbInitIsolated(root, ['--dry-run'])
  const out = parseJsonFromStdout(r.stdout)
  ok('V-4: dry-run exit 0', r.status === 0, String(r.status))
  ok('V-4: envDir 抽到 env', out && out.techStack.env.envDir === 'env',
    JSON.stringify(out && out.techStack.env))
  const prefixes = (out && out.techStack.env.proxyPrefixes) || []
  ok('V-4: 代理前缀恰为 /live/ 与 /api/（两个）',
    prefixes.length === 2 && prefixes.includes('/live/') && prefixes.includes('/api/'),
    JSON.stringify(prefixes))
  ok('V-4: target / changeOrigin 不被误当代理前缀（depth>=1 天然排除）',
    !prefixes.join(' ').toLowerCase().includes('target') &&
    !prefixes.join(' ').toLowerCase().includes('changeorigin'),
    JSON.stringify(prefixes))
  runKbInitIsolated(root)
  const summary = readBlock(path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'SUMMARY')
  ok('V-4: SUMMARY 环境行含 envDir=env 与两个代理前缀',
    summary.includes('envDir=env') && summary.includes('/live/') && summary.includes('/api/'), summary)
  // 环境行「代理」段只收 depth-0 前缀 key；嵌套的 target/changeOrigin 不得混进
  const envRow = (summary.split('\n').find(l => l.startsWith('| 环境与配置 |')) || '')
  ok('V-4: 环境行不含 target / changeOrigin（嵌套字段不误当代理前缀）',
    !envRow.toLowerCase().includes('target') && !envRow.toLowerCase().includes('changeorigin'), envRow)
}

section('V-5. 不可静态解析显式：sourcemap: !isProd →「未能静态解析」')
{
  const root = mkTemp('kbta-v5-')
  setupEnvProbeProject(root, { build: 'vite build' })
  fs.writeFileSync(path.join(root, 'vite.config.js'), [
    "const isProd = process.env.NODE_ENV === 'production'",
    'export default {',
    '  build: {',
    '    sourcemap: !isProd',
    '  }',
    '}'
  ].join('\n'), 'utf-8')
  const r = runKbInitIsolated(root, ['--dry-run'])
  const out = parseJsonFromStdout(r.stdout)
  ok('V-5: dry-run exit 0', r.status === 0, String(r.status))
  ok('V-5: sourcemap 表达式归 unparsed（不可静态解析）',
    out && out.techStack.env.unparsed.some(u => u.field === 'sourcemap'),
    JSON.stringify(out && out.techStack.env.unparsed))
  runKbInitIsolated(root)
  const summary = readBlock(path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'SUMMARY')
  // 环境维度缺失/不可解析的措辞契约（主 Agent 唯一口径）：
  //   ① 配置项不存在（走构建器默认值）→ 「未配置（默认 <值>）」——「没配置」是事实，不是解析失败
  //   ② 配置项存在但值不可静态求值 → 「未能静态解析（<原文片段>）」
  // 本夹具同时覆盖两类（envDir/代理/outDir 缺失 + sourcemap 表达式），两类措辞必须同时断言
  const envRow = summary.split('\n').find(l => l.startsWith('| 环境与配置 |')) || ''
  ok('V-5: 配置项不存在 →「未配置（默认 <值>）」措辞（envDir/代理/outDir 三字段）',
    envRow.includes('envDir=未配置（默认项目根）') &&
    envRow.includes('代理=未配置') &&
    envRow.includes('outDir=未配置（默认 dist）'), envRow)
  ok('V-5: 配置项存在但不可求值 →「未能静态解析（<原文片段>）」措辞（对偶断言）',
    envRow.includes('sourcemap: 未能静态解析（!isProd）'), envRow)
  ok('V-5: 两类措辞不串道（未配置只用于不存在，未能静态解析只用于表达式）',
    !envRow.includes('envDir=未能静态解析') && !/sourcemap[=:]未配置/.test(envRow), envRow)
  ok('V-5: SUMMARY 各字段显式成文而非省略字段',
    envRow.includes('envDir=') && envRow.includes('outDir=') && envRow.includes('sourcemap'), envRow)
}

section('V-6. Phase 2 注入压缩形态：无表头 / 无证据列 / 依赖明细归 ROLES / ≤800')
{
  // 手工构造表格形态的 KB（含证据列 marker + 依赖明细行 + 有效 ROLES 判断层），
  // 验证 kb-profile 注入侧的压缩契约（注入与落盘分形态）
  const repo = path.join(sandbox.root, 'v-inj')
  const kbV6 = path.join(repo, '.docs', 'llm-knowledge')
  fs.mkdirSync(path.join(kbV6, 'common'), { recursive: true })
  fs.writeFileSync(path.join(kbV6, 'meta.yaml'), 'git:\n  hash: "v6hash123"\n')
  fs.writeFileSync(path.join(kbV6, 'common', 'stack.md'), [
    '# 技术栈', '',
    '<!-- SUMMARY:START -->',
    '| 类别 | 事实 | 证据 |',
    '|------|------|------|',
    '| 语言 / 模块 | JavaScript | V6-EVIDENCE-LANG |',
    '| 包管理器 | pnpm (pnpm-lock.yaml) | V6-EVIDENCE-PM |',
    '| 生产依赖 | vue ^3.4.21 · vue-router ^4.2.0 | V6-EVIDENCE-DEPS |',
    '| 命令（原文） | test=vitest run（测试） | V6-EVIDENCE-CMD |',
    '<!-- SUMMARY:END -->', '',
    '<!-- ROLES:START -->',
    '| 角色 | 选型 | 依据 |',
    '|------|------|------|',
    '| UI 框架 | vue | V6-BASIS-MARKER |',
    '',
    '- 必须：新组件用组合式 API（V6-MUST-MARKER）',
    '- 禁止：直接改 node_modules（V6-FORBID-MARKER）',
    '<!-- ROLES:END -->', ''
  ].join('\n'), 'utf-8')
  fs.writeFileSync(path.join(kbV6, 'common', 'conventions.md'),
    '# 编码规范\n\n<!-- SUMMARY:START -->\n缩进=2 空格（v-inj）\n<!-- SUMMARY:END -->\n')
  writeRepos(sandbox.plansDir, 'KBTA-V-INJ', { primary: 'v', repos: { v: repo } })

  // lib 层：注入行数组口径
  const lines = kbProfile.buildProjectProfileSection('KBTA-V-INJ', 2)
  const joined = lines.join('\n')
  ok('V-6: 注入段无表格行（表头 / 分隔行 / 数据行全不进注入段）',
    lines.every(l => !l.trim().startsWith('|')), JSON.stringify(lines))
  ok('V-6: 注入段不含 SUMMARY 证据列文本（V6-EVIDENCE-* 全被丢弃）',
    !joined.includes('V6-EVIDENCE-LANG') && !joined.includes('V6-EVIDENCE-PM') &&
    !joined.includes('V6-EVIDENCE-DEPS') && !joined.includes('V6-EVIDENCE-CMD'), joined)
  ok('V-6: 注入段不含 ROLES 依据列文本（V6-BASIS-MARKER 被丢弃）',
    !joined.includes('V6-BASIS-MARKER'), joined)
  ok('V-6: 依赖明细行被丢弃（ROLES 有效时角色归属由 ROLES 承担，vue-router 版本串不进）',
    !joined.includes('vue-router ^4.2.0'), joined)
  ok('V-6: 值层事实逐字保留（紧凑列表形态 `- 类别: 事实`）',
    joined.includes('- 语言 / 模块: JavaScript') && joined.includes('- 包管理器: pnpm (pnpm-lock.yaml)') &&
    joined.includes('- 命令（原文）: test=vitest run（测试）'), joined)
  ok('V-6: ROLES 判断层注入（角色紧凑行 + 必须/禁止逐字保留）',
    joined.includes('- UI 框架: vue') &&
    joined.includes('- 必须：新组件用组合式 API（V6-MUST-MARKER）') &&
    joined.includes('- 禁止：直接改 node_modules（V6-FORBID-MARKER）'), joined)
  ok('V-6: 必须/禁止排在角色表行之前（注入优先级）',
    joined.indexOf('V6-MUST-MARKER') < joined.indexOf('- UI 框架: vue'), joined)
  ok('V-6: 注入摘要正文 ≤ 800（profileBodyLength 口径）',
    profileBodyLength(lines) <= 800, String(profileBodyLength(lines)))

  // prompt-builder 层：agentPrompt 摘要段同样不含表头与证据列文本
  const p = promptBuilder.buildAgentPrompt({ storyId: 'KBTA-V-INJ', targetPhase: 2, summaryPhase: 1 })
  const sec = profileSectionOf(p.agentPrompt)
  ok('V-6: agentPrompt 含摘要段', sec != null)
  ok('V-6: agentPrompt 摘要段不含 `| 类别 |` 表头与证据列文本',
    sec != null && !sec.includes('| 类别 |') && !sec.includes('V6-EVIDENCE-') && !sec.includes('V6-BASIS-MARKER'),
    sec || '')
  ok('V-6: conventions SUMMARY 全文注入（结构未分层，不压缩）',
    sec != null && sec.includes('缩进=2 空格（v-inj）'), sec || '')
}

section('V-7. ROLES 判断层：首次生成不误报块外正文；AI 已填后重跑逐字保留')
{
  const root = mkTemp('kbta-v7-')
  setupVueSingleDomain(root)
  gitInitAndCommit(root)
  const r0 = runKbInitIsolated(root)
  const out0 = parseJsonFromStdout(r0.stdout)
  ok('V-7: 初始初始化 exit 0', r0.status === 0, String(r0.status))
  // P1 契约：收尾 JSON 带 rolesIssues（数组；缺 ROLES 块 / TODO 未填等只 warning 不阻断）
  ok('V-7: 收尾 JSON 带 rolesIssues 字段（P1）',
    out0 && Array.isArray(out0.rolesIssues), JSON.stringify(out0 && out0.rolesIssues))
  ok('V-7: 首次生成 ROLES 骨架不触发「CUSTOM 区之外存在正文」warning',
    out0 && !(out0.warnings || []).some(w => w.includes('CUSTOM 区之外存在正文')),
    JSON.stringify(out0 && out0.warnings))
  ok('V-7: 骨架 ROLES 提示 TODO 未填（供 SKILL 提示补写，不阻断）',
    out0 && out0.rolesIssues.some(i => i.includes('TODO')), JSON.stringify(out0 && out0.rolesIssues))
  const stackMd = path.join(root, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md')
  ok('V-7: stack.md 落盘 ROLES 块（骨架）', fs.readFileSync(stackMd, 'utf-8').includes('<!-- ROLES:START -->'))

  // 模拟 AI 填写 ROLES（引用真实依赖与真实文件，满足 validateRoles 锚点校验）
  const rolesFilled = [
    '| 角色 | 选型 | 依据 |',
    '|------|------|------|',
    '| UI 框架 | vue ^3.4.21 | package.json |',
    '| 状态管理 | pinia ^2.1.0 | package.json |',
    '',
    '- 必须：新组件基于组合式 API 编写',
    '- 禁止：绕过 store 直改全局状态'
  ].join('\n')
  fs.writeFileSync(stackMd, fs.readFileSync(stackMd, 'utf-8')
    .replace(/(<!-- ROLES:START -->\r?\n)[\s\S]*?(\r?\n<!-- ROLES:END -->)/, `$1${rolesFilled}\n$2`), 'utf-8')
  const r1 = runKbInitIsolated(root, ['--force'])
  const out1 = parseJsonFromStdout(r1.stdout)
  ok('V-7: --force 重跑 exit 0', r1.status === 0, String(r1.status))
  ok('V-7: 重跑后 ROLES 逐字保留（AI 判断层不被脚本重写）',
    readBlock(stackMd, 'ROLES').trim() === rolesFilled, readBlock(stackMd, 'ROLES'))
  ok('V-7: 已填 ROLES 引用真实依赖 → 无「不存在的依赖」issue',
    !(out1.rolesIssues || []).some(i => i.includes('不存在的依赖')),
    JSON.stringify(out1 && out1.rolesIssues))
  ok('V-7: 已填必须/禁止 → 无「未填写必须/禁止清单」issue',
    !(out1.rolesIssues || []).some(i => i.includes('必须/禁止清单')),
    JSON.stringify(out1 && out1.rolesIssues))
  ok('V-7: ROLES 存在于既有文件 → 重跑不触发「CUSTOM 区之外存在正文」warning',
    !(out1.warnings || []).some(w => w.includes('CUSTOM 区之外存在正文')),
    JSON.stringify(out1 && out1.warnings))
  // --refresh-profile 同样不重写 ROLES，且 staleRoles 如实回报（空数组 = 无失效引用）
  const r2 = runKbInitIsolated(root, ['--refresh-profile'])
  let data2 = null
  try { data2 = JSON.parse(r2.stdout) } catch (e) { data2 = null }
  ok('V-7: --refresh-profile exit 0 且 ROLES 仍逐字保留',
    r2.status === 0 && readBlock(stackMd, 'ROLES').trim() === rolesFilled,
    readBlock(stackMd, 'ROLES'))
  ok('V-7: refresh JSON 带 staleRoles（空 = 引用全部有效）',
    data2 != null && Array.isArray(data2.staleRoles) && data2.staleRoles.length === 0,
    JSON.stringify(data2 && data2.staleRoles))
}

// ─── 清理并汇总 ─────────────────────────────────────────────
for (const root of tempRoots) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch (e) { /* 清理失败不影响结论 */ }
}
summarize(sandbox)
