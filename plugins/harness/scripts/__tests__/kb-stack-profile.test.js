#!/usr/bin/env node
/**
 * kb-stack-profile.test.js — kb-init 技术栈事实/判断分层回归测试
 *
 * 覆盖 KB_STACK_EVIDENCE 方案 §9.1 全部 14 条用例（黑盒，spawnSync 在临时目录跑脚本本体）：
 *   1.  无 engines / 无锁文件 / 纯 JS + jsconfig：未发现锁文件显式、jsconfig target 进运行时行、
 *       不出现「运行时未声明」（互斥断言，防误报）
 *   2.  vant 不在任何白名单也能抽到（依赖全量导出）
 *   3.  test=vite build --mode test 带「构建，非测试」；test:unit=node --test 带「测试」
 *   4.  lint=lint-staged 带「仅暂存区」并给出全仓命令
 *   5.  vite.config 的 envDir / 3 个 proxy key / --mode 全集进「环境与配置」行
 *   6.  sourcemap: !isProd 写「未能静态解析」且不省略该字段
 *   7.  ROLES 引用不存在的依赖 → rolesIssues[] 有条目、退出码仍 0
 *   8.  ROLES 依据为 <文件> <标识符> 但文件无该标识符 → 依据未在文件中找到
 *   9.  ROLES 依据目录不存在 → 依据目录不存在
 *  10.  ROLES 含 <TODO> → rolesIssues[] 提示但不算失败
 *  11.  旧库（无 ROLES 块）跑 refresh：自动补骨架、CUSTOM 逐字保留、读侧 null 降级
 *  12.  首次生成 ROLES 不触发「CUSTOM 区之外存在正文」warning（stripAllBlocks 补 ROLES 的回归护栏）
 *  13.  ROLES 为全 TODO 骨架 → 注入回退含依赖明细形态、正文 ≤ 800（依赖 kb-profile 读侧）
 *  14.  幂等：连续两次 --refresh-profile changed 为空、文件字节不变（SUMMARY 不含日期）
 *  15.（加测）ROLES 有效 → 注入压缩视图（丢依赖明细行、保必须/禁止）
 *
 * kb-init.cjs 是一次性 CLI：统一 spawnSync 在独立临时目录跑；§13/§15 走 lib 侧
 * kb-profile.js（注入行为），沙箱必须在 require 之前建好（PLANS_DIR 模块加载期求值）。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const { makeSandbox, ok, section, summarize } = require('./_helpers')

const KB_INIT = path.join(__dirname, '..', '..', 'skills', 'kb-init', 'kb-init.cjs')

/** 各用例的临时目录（含沙箱外目录），结束时统一清理 */
const tempRoots = []

/**
 * 创建独立临时目录并登记（结束统一清理）
 * @param {string} [prefix] - 目录名前缀
 * @returns {string} 临时目录绝对路径
 */
function mkTemp (prefix = 'kb-stack-test-') {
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
 * 从「横幅 + JSON」混合 stdout 中抠出 JSON 对象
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
 * 抠出文档中指定脚本块的正文
 * @param {string} filePath - 文档路径
 * @param {string} block - 块名（SUMMARY / ROLES / CUSTOM）
 * @returns {string} 块正文（无块返回空串）
 */
function readBlock (filePath, block) {
  const c = fs.readFileSync(filePath, 'utf-8')
  const m = c.match(new RegExp(`<!-- ${block}:START -->\\r?\\n([\\s\\S]*?)<!-- ${block}:END -->`))
  return m ? m[1] : ''
}

/**
 * 搭建「双端 PC/H5」形状的 Vue 项目沙箱（无 engines / 无锁文件 / jsconfig 有 target /
 * vite.config 有 envDir + 3 个 proxy 前缀 + 表达式 sourcemap/legacy / lint-staged）
 * @param {string} root - 项目根
 * @returns {void}
 */
function setupStackProject (root) {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'stack-evidence-app',
    scripts: {
      dev: 'vite',
      build: 'vite build --mode prod',
      'build:dev': 'vite build --mode dev',
      test: 'vite build --mode test',
      'test:unit': 'node --test "tests/*.test.js"',
      lint: 'lint-staged',
      'lint:all': 'eslint src/**/*.{js,vue} --fix'
    },
    dependencies: {
      vue: '^3.4.15',
      'vue-router': '^4.2.5',
      pinia: '^3.0.4',
      'element-plus': '^2.13.1',
      vant: '^4.9.22',
      axios: '^1.13.2',
      echarts: '^6.1.0'
    },
    devDependencies: {
      '@vitejs/plugin-legacy': '^5.4.3',
      'unplugin-auto-import': '^20.3.0',
      'unplugin-vue-components': '^30.0.0',
      vite: '^5.0.12',
      tailwindcss: '^3.4.1',
      'sass-embedded': '^1.97.2',
      'postcss-pxtorem': '^6.1.0'
    }
  }, null, 2))
  fs.writeFileSync(path.join(root, 'jsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ESNext',
      module: 'ESNext',
      paths: { '@/*': ['src/*'], '@api/*': ['src/api/*'] }
    }
  }, null, 2))
  // sourcemap 挂表达式（!isProd）、legacy 挂条件表达式 —— 都必须归「未能静态解析」
  fs.writeFileSync(path.join(root, 'vite.config.js'), [
    "import { defineConfig } from 'vite'",
    "import vue from '@vitejs/plugin-vue'",
    "import { VantResolver } from '@vant/auto-import-resolver'",
    "import legacy from '@vitejs/plugin-legacy'",
    "const isProd = process.env.NODE_ENV === 'production'",
    "const needLegacy = process.env.MODE === 'prod'",
    'export default defineConfig({',
    "  envDir: 'env',",
    '  server: {',
    '    proxy: {',
    "      '/live/': { target: 'ws://x', ws: true, changeOrigin: true },",
    "      '/liveajax/': { target: 'http://y', changeOrigin: true },",
    "      '/marketing/': { target: 'http://z', changeOrigin: true }, '/inline/': { target: 'http://i', changeOrigin: true }",
    '    }',
    '  },',
    "  build: { outDir: 'dist', sourcemap: !isProd },",
    "  plugins: [vue(), VantResolver(), ...(needLegacy ? [legacy({ targets: ['defaults'] })] : [])]",
    '})'
  ].join('\n'), 'utf-8')
  fs.writeFileSync(path.join(root, '.env.example'), 'VITE_API_BASE=/api\nVITE_APP_TITLE=demo\n', 'utf-8')
  for (const d of ['src/views/pc', 'src/views/h5', 'src/api']) {
    fs.mkdirSync(path.join(root, ...d.split('/')), { recursive: true })
  }
}

/**
 * 把 stack.md 的 ROLES 块正文整体替换（保留 SUMMARY / CUSTOM 与其余结构）
 * @param {string} stackMd - stack.md 路径
 * @param {string} rolesContent - 新 ROLES 块正文
 * @returns {void}
 */
function replaceRolesBlock (stackMd, rolesContent) {
  const generated = fs.readFileSync(stackMd, 'utf-8')
  fs.writeFileSync(stackMd, generated.replace(
    /<!-- ROLES:START -->\r?\n[\s\S]*?<!-- ROLES:END -->/,
    `<!-- ROLES:START -->\n${rolesContent}\n<!-- ROLES:END -->`
  ), 'utf-8')
}

// 沙箱必须在 require 被测 lib 模块之前建好（PLANS_DIR 是模块加载期求值的）
const sandbox = makeSandbox('harness-kbstack-')
const kbProfile = require(path.join(__dirname, '..', 'lib', 'kb-profile'))

/**
 * 写指定 Story 的 repos.json（§13/§15 注入用例的输入）
 * @param {string} id - Story ID
 * @param {Object} repos - { primary, repos } 配置
 * @returns {void}
 */
function writeRepos (id, repos) {
  const dir = path.join(sandbox.plansDir, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'repos.json'), JSON.stringify(repos))
}

/**
 * 统计注入摘要正文的字符量（与 kb-tech-stack-acceptance.test.js 的 profileBodyLength 同款口径：
 * 只数正文，小标题 / CUSTOM 指路行 / 路径提示行 / 截断标记不计入）
 * @param {string[]} lines - buildProjectProfileSection 返回的行
 * @returns {number} 正文总字符数
 */
function profileBodyLength (lines) {
  return lines
    .filter(l => l && !l.startsWith('###') && !l.includes('CUSTOM 区') && !l.includes('摘要超出预算'))
    .filter(l => l !== '…（已截断）')
    .reduce((n, l) => n + l.length, 0)
}

// ─── 1. 值层：全量抽取 + 缺失显式 + 命令语义 + 环境维度（用例 1-6 + 10 + 12） ──

section('1. 全量抽取：表格形态 / vant / 缺失显式 / 命令语义 / 环境维度')
{
  const root = mkTemp('kb-stack-vue-')
  setupStackProject(root)
  const r = runKbInit(root)
  const out = parseJsonFromStdout(r.stdout)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  const sm = fs.readFileSync(stackMd, 'utf-8')

  ok('初始化退出码 0', r.status === 0)
  ok('SUMMARY 为表格形态（类别/事实/证据）', sm.includes('| 类别 | 事实 | 证据 |'))
  // 用例 1（补）：仅 jsconfig 的纯 JS 项目 → 语言行不含 TypeScript（jsconfig 不参与语言判定）
  ok('仅 jsconfig 的项目语言行不含 TypeScript', (() => {
    const langRow = sm.split(/\r?\n/).find(l => l.startsWith('| 语言 / 模块'))
    return !!langRow && !langRow.includes('TypeScript') &&
      langRow.includes('JavaScript') && langRow.includes('jsconfig.json（别名 / target）')
  })())
  // 用例 1：无 engines / 无锁文件 / 纯 JS + jsconfig
  ok('无锁文件 → 「未发现锁文件（依赖不可复现）」显式', sm.includes('未发现锁文件（依赖不可复现）'))
  ok('jsconfig target 进运行时行（JS target，非 TS —— 与语言行口径一致）',
    sm.includes('JS target=ESNext (jsconfig.json)') && !sm.includes('TS target='))
  ok('互斥断言：不出现「运行时未声明」（防误报）', !sm.includes('运行时未声明'))
  ok('Node 版本无声明源 → 显式「Node 未声明」', sm.includes('Node 未声明'))
  // 用例 2：vant 不在白名单也能抽到
  ok('vant 进生产依赖行（全量导出）', sm.includes('vant ^4.9.22'))
  ok('element-plus / echarts 等全量依赖都在', sm.includes('element-plus ^2.13.1') && sm.includes('echarts ^6.1.0'))
  ok('机制型包在开发依赖前置（行内 unplugin 先于 tailwindcss）', (() => {
    const devRow = sm.split(/\r?\n/).find(l => l.startsWith('| 开发依赖'))
    return !!devRow && devRow.indexOf('unplugin-auto-import') >= 0 &&
      devRow.indexOf('unplugin-auto-import') < devRow.indexOf('tailwindcss')
  })())
  // 用例 3：命令语义标注
  ok('test=vite build --mode test 带「构建，非测试」', sm.includes('test=vite build --mode test（构建，非测试）'))
  ok('test:unit=node --test 带「测试」', sm.includes('test:unit=node --test "tests/*.test.js"（测试）'))
  // 用例 4：lint 语义
  ok('lint=lint-staged 带「仅暂存区」并指向全仓脚本名（不展开命令原文）',
    sm.includes('lint=lint-staged（仅暂存区；全仓: lint:all）') &&
      !sm.includes('lint=lint-staged（仅暂存区；全仓: eslint'))
  ok('命令原文照抄（dev=vite 无标注）', sm.includes('dev=vite ·'))
  // 用例 5：环境与配置维度
  ok('环境行含 envDir=env', sm.includes('envDir=env'))
  ok('环境行含四个代理前缀（含单行第二个 key）', sm.includes('代理 /live/ /liveajax/ /marketing/ /inline/'))
  ok('环境行含 outDir=dist', sm.includes('outDir=dist'))
  ok('环境行含 --mode 全集（prod/dev/test）', /mode: (prod|dev|test)/.test(sm) &&
    ['prod', 'dev', 'test'].every(m => new RegExp(`mode: [^\\n|]*\\b${m}\\b`).test(sm)))
  ok('环境行含 .env*.example 的 key', sm.includes('VITE_API_BASE') && sm.includes('VITE_APP_TITLE'))
  // 用例 6：不可静态解析项显式、不省略
  ok('sourcemap: !isProd 写「未能静态解析（!isProd）」不省略', sm.includes('sourcemap: 未能静态解析（!isProd）'))
  ok('legacy 条件表达式写「未能静态解析」', sm.includes('legacy: 未能静态解析（条件表达式）'))
  ok('路径别名行含 jsconfig 来源', sm.includes('@ -> src (jsconfig.json)'))
  ok('可选依赖行在无 optionalDependencies 时不出现', !sm.includes('可选依赖'))

  // 用例 10：ROLES 全 TODO 骨架 → rolesIssues 提示但不算失败
  ok('ROLES 骨架块生成（表头 + 5 条 [TODO] 占位）', sm.includes('<!-- ROLES:START -->') &&
    sm.includes('| 角色 | 选型 | 依据 |') && sm.includes('- 必须：[TODO]') && sm.includes('- 待确认：[TODO]'))
  ok('rolesIssues 是数组且含 TODO 提示（非失败）', out && Array.isArray(out.rolesIssues) &&
    out.rolesIssues.some(i => i.includes('TODO 未填')))
  ok('骨架的 rolesIssues 仅 TODO 计数一条（枚举值断言）', out &&
    out.rolesIssues.length === 1 && /^仍有 \d+ 处 TODO 未填$/.test(out.rolesIssues[0]),
  JSON.stringify(out && out.rolesIssues))
  ok('stackMissing 含 pkgManager（缺失维度 key）', out && Array.isArray(out.stackMissing) &&
    out.stackMissing.includes('pkgManager'))
  // 用例 12：首次生成 ROLES 不触发块外正文 warning（stripAllBlocks 补 ROLES 的回归护栏）
  ok('首次生成不触发「CUSTOM 区之外」warning', out && out.warnings.every(w => !w.includes('CUSTOM 区之外')))
}

// ─── 1b. 环境维度边界：proxy 引外部变量 / 无 vite.config 但有 --mode ──

section('1b. 环境维度边界：proxy 引外部变量 / 无 vite.config 但有 --mode')
{
  // vite 官方写法 `proxy: proxyConf`（外部变量）→ 不可静态解析，不是「未配置」
  const rootVar = mkTemp('kb-stack-varproxy-')
  fs.writeFileSync(path.join(rootVar, 'package.json'), JSON.stringify({
    name: 'varproxy-app',
    scripts: { dev: 'vite', build: 'vite build --mode prod' },
    dependencies: { vue: '^3.4.15' },
    devDependencies: { vite: '^5.0.12' }
  }, null, 2))
  fs.writeFileSync(path.join(rootVar, 'vite.config.js'), [
    "const proxyConf = { '/api/': { target: 'http://x', changeOrigin: true } }",
    "export default { server: { proxy: proxyConf }, build: { outDir: 'dist' } }"
  ].join('\n'))
  fs.mkdirSync(path.join(rootVar, 'src'), { recursive: true })
  runKbInit(rootVar)
  const smVar = fs.readFileSync(path.join(rootVar, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'utf-8')
  ok('proxy 引外部变量 → 「代理: 未能静态解析（非字面量）」',
    smVar.includes('代理: 未能静态解析（非字面量）'), smVar.slice(0, 200))
  ok('外部变量不误报「代理=未配置」（解析不了 ≠ 没配置）', !smVar.includes('代理=未配置'))
  ok('同文件的字面量字段照常抽取（outDir=dist / mode: prod）',
    smVar.includes('outDir=dist') && smVar.includes('mode: prod'))

  // 无 vite.config 但 scripts 有 --mode → envDir/代理/outDir 三字段显式「未能静态解析」，不静默消失
  const rootNoCfg = mkTemp('kb-stack-nocfg-')
  fs.writeFileSync(path.join(rootNoCfg, 'package.json'), JSON.stringify({
    name: 'nocfg-app',
    scripts: { build: 'vite build --mode prod' },
    dependencies: { vue: '^3.4.15' },
    devDependencies: { vite: '^5.0.12' }
  }, null, 2))
  fs.mkdirSync(path.join(rootNoCfg, 'src'), { recursive: true })
  runKbInit(rootNoCfg)
  const smNoCfg = fs.readFileSync(path.join(rootNoCfg, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md'), 'utf-8')
  const envRowNoCfg = smNoCfg.split(/\r?\n/).find(l => l.startsWith('| 环境与配置'))
  ok('无 vite.config 但有 --mode → 三字段显式「未能静态解析（无 vite/webpack 配置）」',
    !!envRowNoCfg &&
      envRowNoCfg.includes('envDir=未能静态解析（无 vite/webpack 配置）') &&
      envRowNoCfg.includes('代理=未能静态解析（无 vite/webpack 配置）') &&
      envRowNoCfg.includes('outDir=未能静态解析（无 vite/webpack 配置）') &&
      envRowNoCfg.includes('mode: prod'), envRowNoCfg || '')
}

// ─── 2. 判断层：rolesIssues 三条锚点负例（用例 7/8/9） ──────────────

section('2. validateRoles 三条锚点负例：依赖 / 依据标识符 / 依据目录')
{
  const root = mkTemp('kb-stack-roles-')
  setupStackProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  // 填写带问题的 ROLES：不存在的依赖 + 文件不含的标识符 + 不存在的目录
  replaceRolesBlock(stackMd, [
    '| 角色 | 选型 | 依据 |',
    '|------|------|------|',
    '| PC UI | element-plus ^2.13.1 | vite.config.js GhostResolver |',
    '| H5 UI | not-exist-pkg ^1.0.0 | src/views/h5 |',
    '| 假 UI | ghost-dir-pkg ^1.0.0 | src/views/nope |',
    '',
    '- 必须：模板内不写 import（auto-import 已接管）',
    '- 禁止：新增第三方 UI 库（双端 UI 已确定）'
  ].join('\n'))

  const r = runKbInit(root, ['--refresh-profile'])
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { data = null }
  ok('refresh 退出码 0（校验只 warning 不阻断）', r.status === 0)
  ok('stdout 可直接 JSON.parse', data != null)
  // 用例 7：引用不存在的依赖
  ok('rolesIssues 含「引用了不存在的依赖: not-exist-pkg」',
    data && data.rolesIssues.some(i => i.includes('引用了不存在的依赖: not-exist-pkg')),
    JSON.stringify(data && data.rolesIssues))
  // 用例 8：依据文件存在但全文无该标识符
  ok('rolesIssues 含「依据未在文件中找到: vite.config.js GhostResolver」',
    data && data.rolesIssues.some(i => i.includes('依据未在文件中找到: vite.config.js GhostResolver')))
  // 用例 9：依据目录不存在
  ok('rolesIssues 含「依据目录不存在: src/views/nope」',
    data && data.rolesIssues.some(i => i.includes('依据目录不存在: src/views/nope')))
  ok('staleRoles 含失效依赖名（not-exist-pkg / ghost-dir-pkg）',
    data && Array.isArray(data.staleRoles) && data.staleRoles.includes('not-exist-pkg') &&
      data.staleRoles.includes('ghost-dir-pkg'))
  ok('合法引用不出 issue（element-plus / src/views/h5 / auto-import 均通过）',
    data && !data.rolesIssues.some(i => i.includes('element-plus')) &&
      !data.rolesIssues.some(i => i.includes('src/views/h5')) &&
      !data.rolesIssues.some(i => i.includes('auto-import')))
  // ROLES 是 AI 维护区：填好的 ROLES 不被 refresh 重写
  const afterRoles = readBlock(stackMd, 'ROLES')
  ok('refresh 后 ROLES 原样保留（不被重写）', afterRoles.includes('not-exist-pkg ^1.0.0') &&
    afterRoles.includes('禁止：新增第三方 UI 库'))
  ok('SUMMARY 无漂移（ROLES 不参与 diff，changed 为空）', data && data.changed.length === 0)

  // 负例：依赖集只有 preact 时 ROLES 写 react ^18 → 必须报（子串匹配不得蒙混过关）
  const rootW2 = mkTemp('kb-stack-w2-')
  fs.writeFileSync(path.join(rootW2, 'package.json'), JSON.stringify({
    name: 'w2-app',
    scripts: { dev: 'vite' },
    dependencies: { preact: '^10.19.0' },
    devDependencies: { '@vueuse/core': '^11.0.0', vite: '^5.0.12' }
  }, null, 2))
  fs.mkdirSync(path.join(rootW2, 'src'), { recursive: true })
  runKbInit(rootW2)
  const stackMdW2 = path.join(rootW2, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md')
  replaceRolesBlock(stackMdW2, [
    '| 角色 | 选型 | 依据 |',
    '|------|------|------|',
    '| 框架 | react ^18.2.0 | src/main.js |',
    '| Hooks | core ^11.0.0 | src/main.js |',
    '',
    '- 必须：组件统一用 preact 组件库',
    '- 禁止：绕过 preact-hooks 直调接口'
  ].join('\n'))
  const rW2 = runKbInit(rootW2, ['--refresh-profile'])
  let dW2 = null
  try { dW2 = JSON.parse(rW2.stdout) } catch (e) { dW2 = null }
  ok('依赖集只有 preact 时写 react → 报「引用了不存在的依赖: react」',
    dW2 && dW2.rolesIssues.some(i => i === '引用了不存在的依赖: react'),
    JSON.stringify(dW2 && dW2.rolesIssues))
  // 受控宽松①：token 是依赖名的段（core ^11.0.0 ↔ @vueuse/core）不误报
  ok('受控宽松①生效（core 是 @vueuse/core 的段，不误报）',
    dW2 && !dW2.rolesIssues.some(i => i.includes(': core')),
    JSON.stringify(dW2 && dW2.rolesIssues))
  // 反向（依赖名在 token 内、token 不是依赖名的段）不在宽松范围 → 该报（preact-hooks 不在依赖集）
  ok('preact-hooks（依赖名是其前缀的未声明包）如实报出',
    dW2 && dW2.rolesIssues.some(i => i === '引用了不存在的依赖: preact-hooks'),
    JSON.stringify(dW2 && dW2.rolesIssues))
  ok('staleRoles 含 react', dW2 && Array.isArray(dW2.staleRoles) && dW2.staleRoles.includes('react'))
}

// ─── 3. 注入侧：ROLES 无效回退 / 有效压缩（用例 13 + 加测 15） ─────────

section('3. 注入：ROLES 全 TODO 回退含依赖明细 ≤800；ROLES 有效压缩视图')
{
  // 13a. ROLES 全 TODO 骨架 → 注入回退完整 SUMMARY（含依赖明细），正文 ≤ 800
  const rootFallback = mkTemp('kb-stack-fb-')
  setupStackProject(rootFallback)
  runKbInit(rootFallback)
  writeRepos('KBSTACK-FB', { primary: 'p', repos: { p: rootFallback } })
  const linesFb = kbProfile.buildProjectProfileSection('KBSTACK-FB', 2)
  const bodyFb = linesFb.join('\n')
  ok('ROLES 全 TODO → 注入回退含依赖明细形态（vue ^3.4.15 在）', bodyFb.includes('vue ^3.4.15'))
  ok('回退形态正文 ≤ 800', profileBodyLength(linesFb) <= 800, String(profileBodyLength(linesFb)))
  ok('回退形态含依赖明细行且不含 ROLES 清单行（断言到具体形态）',
    bodyFb.includes('| 生产依赖 |') && bodyFb.includes('vant ^4.9.22') &&
      !bodyFb.includes('- 必须：') && !bodyFb.includes('| 角色 |'))

  // 15. ROLES 有效（无 TODO）→ 压缩视图：丢依赖明细行、保必须/禁止
  // 用精简项目构造（完整项目的 SUMMARY 压缩后仍超 800，必须/禁止行会被尾部截断吃掉）
  const rootEff = mkTemp('kb-stack-eff-')
  fs.writeFileSync(path.join(rootEff, 'package.json'), JSON.stringify({
    name: 'stack-eff-app',
    scripts: { dev: 'vite', build: 'vite build' },
    dependencies: { vue: '^3.4.15', vant: '^4.9.22' },
    devDependencies: { vite: '^5.0.12' }
  }, null, 2))
  fs.writeFileSync(path.join(rootEff, 'vite.config.js'),
    'export default { plugins: [] }\n', 'utf-8')
  fs.mkdirSync(path.join(rootEff, 'src', 'views', 'h5'), { recursive: true })
  runKbInit(rootEff)
  const stackMdEff = path.join(rootEff, '.docs', 'llm-knowledge', 'frontend', 'common', 'stack.md')
  // 未配置字段写「未配置（+ 默认值）」，只有表达式类才写「未能静态解析」
  const smEff = fs.readFileSync(stackMdEff, 'utf-8')
  ok('vite.config 无 outDir/envDir/proxy → 未配置措辞（默认值）',
    smEff.includes('outDir=未配置（默认 dist）') && smEff.includes('envDir=未配置（默认项目根）') &&
      smEff.includes('代理=未配置'))
  ok('未配置 ≠ 解析失败（不出现「未能静态解析（见」）', !smEff.includes('未能静态解析（见'))
  replaceRolesBlock(stackMdEff, [
    '| 角色 | 选型 | 依据 |',
    '|------|------|------|',
    '| H5 UI | vant ^4.9.22 | vite.config.js plugins |',
    '',
    '- 必须：模板内不写 import（auto-import 已接管）',
    '- 禁止：新增第三方 UI 库（双端 UI 已确定）'
  ].join('\n'))
  writeRepos('KBSTACK-EFF', { primary: 'p', repos: { p: rootEff } })
  const linesEff = kbProfile.buildProjectProfileSection('KBSTACK-EFF', 2)
  const bodyEff = linesEff.join('\n')
  ok('ROLES 有效 → 注入丢依赖明细行（不含「生产依赖」行）', !bodyEff.includes('| 生产依赖 |'))
  ok('ROLES 有效 → 注入保必须/禁止条目', bodyEff.includes('- 必须：模板内不写 import') &&
    bodyEff.includes('- 禁止：新增第三方 UI 库'))
  ok('压缩视图正文 ≤ 800', profileBodyLength(linesEff) <= 800, String(profileBodyLength(linesEff)))
}

// ─── 4. 迁移：旧库无 ROLES 块（用例 11） ────────────────────────

section('4. 旧库（无 ROLES 块）跑 refresh：补骨架、CUSTOM 保留、读侧降级')
{
  const root = mkTemp('kb-stack-legacy-')
  setupStackProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')
  // 改写为旧形态：SUMMARY + CUSTOM（无 ROLES 块），CUSTOM 放入人工标记
  const summaryBlock = fs.readFileSync(stackMd, 'utf-8')
    .match(/<!-- SUMMARY:START -->\r?\n[\s\S]*?<!-- SUMMARY:END -->/)[0]
  fs.writeFileSync(stackMd, [
    '# 技术栈',
    '',
    summaryBlock,
    '',
    '## 详细说明',
    '',
    '<!-- CUSTOM:START -->',
    'LEGACY-CUSTOM-KEEP 选型原因正文',
    '<!-- CUSTOM:END -->',
    ''
  ].join('\n'), 'utf-8')

  // 读侧契约：旧库无 ROLES 块 → extractRolesBlock 返回 null（优雅降级，不抛错、不产出空段）
  ok('旧库无 ROLES 块 → extractRolesBlock 返回 null',
    kbProfile.extractRolesBlock(fs.readFileSync(stackMd, 'utf-8')) === null)

  const r = runKbInit(root, ['--refresh-profile'])
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { data = null }
  ok('旧库 refresh 退出码 0', r.status === 0)
  const after = fs.readFileSync(stackMd, 'utf-8')
  ok('refresh 自动补 ROLES 骨架', after.includes('<!-- ROLES:START -->') &&
    after.includes('| 角色 | 选型 | 依据 |'))
  ok('CUSTOM 区逐字保留（LEGACY-CUSTOM-KEEP）', after.includes('LEGACY-CUSTOM-KEEP'))
  ok('SUMMARY 重写为当前事实表（vant 仍在）', after.includes('vant ^4.9.22'))
  ok('旧库 refresh 的 rolesIssues 提示 TODO（骨架待填）',
    data && Array.isArray(data.rolesIssues) && data.rolesIssues.some(i => i.includes('TODO 未填')))
}

// ─── 5. 幂等：连续两次 refresh 无漂移不落盘（用例 14） ─────────────

section('5. 幂等：连续两次 --refresh-profile，changed 为空、字节不变')
{
  const root = mkTemp('kb-stack-idem-')
  setupStackProject(root)
  runKbInit(root)
  const kb = path.join(root, '.docs', 'llm-knowledge', 'frontend')
  const stackMd = path.join(kb, 'common', 'stack.md')

  const r1 = runKbInit(root, ['--refresh-profile'])
  let d1 = null
  try { d1 = JSON.parse(r1.stdout) } catch (e) { d1 = null }
  const bytes1 = fs.readFileSync(stackMd)
  ok('第一次 refresh 退出码 0', r1.status === 0)
  ok('第一次 refresh changed 为空（SUMMARY 无日期，无漂移）', d1 && d1.changed.length === 0 &&
    d1.unchanged.includes('common/stack.md'))

  const r2 = runKbInit(root, ['--refresh-profile'])
  let d2 = null
  try { d2 = JSON.parse(r2.stdout) } catch (e) { d2 = null }
  const bytes2 = fs.readFileSync(stackMd)
  ok('第二次 refresh 退出码 0', r2.status === 0)
  ok('第二次 refresh changed 仍为空', d2 && d2.changed.length === 0)
  ok('文件字节不变（无漂移不落盘）', Buffer.compare(bytes1, bytes2) === 0)
}

// ─── 清理并汇总 ─────────────────────────────────────────────

for (const root of tempRoots) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch (e) { /* 清理失败不影响结论 */ }
}
summarize(sandbox)
