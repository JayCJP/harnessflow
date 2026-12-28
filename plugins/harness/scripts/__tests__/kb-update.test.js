#!/usr/bin/env node
/**
 * kb-update.test.js — 知识库增量同步采集脚本（kb-update.cjs）回归测试
 *
 * 覆盖：
 *   1. 新版 kb.json 布局: committed + working-tree + untracked 并集采集
 *   2. glob / 前缀匹配、中文路径（core.quotepath=false）、unmatchedFiles
 *   3. configChanged 配置漂移信号检测（package.json / vite.config.js 等）
 *   4. kbDocFiles 自身变更分离（默认排除，--include-kb-docs 合并）
 *   5. 域路径健康检查（空路径 / 指向不存在的精确文件 → warnings）
 *   6. 原型文档扫描与去重（显式 e2e-state.json#domain 匹配、已登记跳过、无 domain 置 null+warning）
 *   7. 遗留 frontend/meta.yaml 布局向下兼容
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execSync, spawnSync } = require('child_process')
const { ok, section, summarize } = require('./_helpers')

const KB_UPDATE = path.resolve(__dirname, '../../skills/kb-update/kb-update.cjs')
const tempDirs = []

function makeGitRepo (prefix = 'kbu-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  execSync('git init', { cwd: dir, stdio: 'ignore' })
  execSync('git config user.name test', { cwd: dir, stdio: 'ignore' })
  execSync('git config user.email test@example.com', { cwd: dir, stdio: 'ignore' })
  return dir
}

function write (root, rel, content) {
  const full = path.join(root, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf-8')
}

function commitAll (root, msg) {
  execSync('git add -A', { cwd: root, stdio: 'ignore' })
  execSync(`git commit -m "${msg}"`, { cwd: root, stdio: 'ignore' })
  return execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf-8' }).trim()
}

function runKbUpdate (cwd, args = []) {
  const res = spawnSync(process.execPath, [KB_UPDATE, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 30000
  })
  return {
    status: res.status,
    stderr: res.stderr,
    json: res.stdout ? JSON.parse(res.stdout) : null
  }
}

// ════════════════════════════════════════════════════════════
section('1. 新版 kb.json: git 变更并集 + glob/中文路径 + configChanged + kbDocFiles')

const repo = makeGitRepo('kbu-v2-')
write(repo, 'package.json', '{"name":"demo","version":"1.0.0"}\n')
write(repo, 'src/views/order/OrderList.vue', '<template>order</template>\n')
write(repo, 'src/views/中文目录/详情.vue', '<template>cn</template>\n')
write(repo, '.docs/llm-knowledge/domains/order.md', '# 订单\n')
const baseHash = commitAll(repo, 'init')

write(repo, '.docs/llm-knowledge/kb.json', JSON.stringify({
  version: 2,
  project: { name: 'demo', type: 'frontend', sourceRoot: 'src' },
  git: { hash: baseHash, updatedAt: '2026-12-28' },
  domains: [
    {
      id: 'order',
      name: '订单中心',
      paths: ['src/views/order/**', 'src/api/order.js'],
      entryFiles: ['src/views/order/OrderList.vue'],
      doc: 'domains/order.md'
    },
    {
      id: 'cn',
      name: '中文域',
      paths: ['src/views/中文目录/**'],
      entryFiles: [],
      doc: 'domains/cn.md'
    },
    {
      id: 'empty-dom',
      name: '空域',
      paths: [],
      doc: 'domains/empty.md'
    },
    {
      id: 'stale-dom',
      name: '过期域',
      paths: ['src/views/deleted/Gone.vue', 'Components/SubFragment.vue'],
      doc: 'domains/stale.md'
    }
  ],
  designDocs: [
    { storyId: 'STORY-OLD', domain: 'order', path: 'design/order/old.md' }
  ]
}, null, 2))
commitAll(repo, 'add kb')

// 1) committed 变更（修改 order + package.json）
write(repo, 'src/views/order/OrderList.vue', '<template>order-v2</template>\n')
write(repo, 'package.json', '{"name":"demo","version":"1.1.0"}\n')
commitAll(repo, 'feat order')

// 2) working-tree 变更（中文路径 + 知识库自身文档）
write(repo, 'src/views/中文目录/详情.vue', '<template>cn-v2</template>\n')
write(repo, '.docs/llm-knowledge/domains/order.md', '# 订单 v2\n')

// 3) untracked 新文件（未归属任何域 + 静态图标/lockfile 噪声）
write(repo, 'src/utils/newHelper.js', 'export const x = 1\n')
write(repo, 'src/assets/icons/demo.svg', '<svg></svg>\n')
write(repo, 'package-lock.json', '{}\n')

// 4) 原型文档：1 个已登记去重、1 个命中 order、1 个无 domain
write(repo, '.codebuddy/plans/STORY-OLD/prototype-analysis.md', '# 旧原型\n')
write(repo, '.codebuddy/plans/STORY-NEW/prototype-analysis.md', '# 订单导出原型\nprototype_url: https://modao.cc/123\n')
write(repo, '.codebuddy/plans/STORY-NEW/e2e-state.json', JSON.stringify({ storyId: 'STORY-NEW', domain: 'order' }))
write(repo, '.codebuddy/plans/STORY-NODOM/prototype-analysis.md', '# 未归类原型\n')

const r1 = runKbUpdate(repo)
ok('执行退出码为 0 且输出合法 JSON', r1.status === 0 && r1.json !== null, r1.stderr)
ok('识别为 v2 格式且命中 kb.json', r1.json.format === 'v2' && r1.json.indexPath.endsWith('kb.json'))
ok('diffSource 包含 committed + working-tree + untracked',
  r1.json.diffSource.includes('committed:') &&
  r1.json.diffSource.includes('working-tree') &&
  r1.json.diffSource.includes('untracked'),
  r1.json.diffSource)
ok('默认分离 kbDocFiles（不混入 changedFiles）',
  r1.json.kbDocFiles.some(f => f.includes('.docs/llm-knowledge/')) &&
  !r1.json.changedFiles.some(f => f.includes('.docs/llm-knowledge/')))
ok('命中 order 域与中文路径 cn 域',
  r1.json.affectedDomains.some(d => d.id === 'order' && d.matchedFiles.includes('src/views/order/OrderList.vue')) &&
  r1.json.affectedDomains.some(d => d.id === 'cn' && d.matchedFiles.includes('src/views/中文目录/详情.vue')))
ok('unmatchedFiles 捕获未归属新文件并过滤 svg / lockfile 噪声',
  r1.json.unmatchedFiles.includes('src/utils/newHelper.js') &&
  !r1.json.unmatchedFiles.includes('src/assets/icons/demo.svg') &&
  !r1.json.unmatchedFiles.includes('package-lock.json') &&
  r1.json.ignoredUnmatchedCount === 2)
ok('configChanged 检测到 package.json 漂移信号',
  r1.json.configChanged.includes('package.json'))
ok('域健康检查报告空路径域与真实失效路径，但不误报相对片段 Components/SubFragment.vue',
  r1.json.warnings.some(w => w.includes('empty-dom')) &&
  r1.json.warnings.some(w => w.includes('stale-dom') && w.includes('Gone.vue') && !w.includes('SubFragment.vue')))
ok('原型文档去重跳过 STORY-OLD、命中 STORY-NEW→order、STORY-NODOM 置 null',
  r1.json.skippedDesignStories.includes('STORY-OLD') &&
  r1.json.designDocs.some(d => d.storyId === 'STORY-NEW' && d.targetDomain === 'order' && d.targetPath.startsWith('design/order/')) &&
  r1.json.designDocs.some(d => d.storyId === 'STORY-NODOM' && d.targetDomain === null))

const rInc = runKbUpdate(repo, ['--include-kb-docs'])
ok('--include-kb-docs 将知识库自身文档并入 changedFiles',
  rInc.json.changedFiles.some(f => f.includes('.docs/llm-knowledge/')))

// ════════════════════════════════════════════════════════════
section('2. 遗留 frontend/meta.yaml 布局向下兼容')

const legRepo = makeGitRepo('kbu-leg-')
write(legRepo, 'src/views/settings/Index.vue', '<template>s1</template>\n')
const legBase = commitAll(legRepo, 'init')
write(legRepo, '.docs/llm-knowledge/frontend/meta.yaml', [
  'git:',
  `  hash: "${legBase}"`,
  'domains:',
  '  - id: "settings"',
  '    path: "business/settings/"',
  '    entry_files:',
  '      - "src/views/settings/*.vue"',
  '    design_docs:',
  '      - story_id: "STORY-DONE"'
].join('\n') + '\n')
write(legRepo, 'src/views/settings/Index.vue', '<template>s2</template>\n')
write(legRepo, '.codebuddy/plans/STORY-DONE/prototype-analysis.md', '# done\n')

const rLeg = runKbUpdate(legRepo)
ok('遗留 frontend/meta.yaml 识别为 legacy 格式并正确匹配 settings 域',
  rLeg.status === 0 &&
  rLeg.json.format === 'legacy' &&
  rLeg.json.affectedDomains.some(d => d.id === 'settings' && d.matchedFiles.includes('src/views/settings/Index.vue')) &&
  rLeg.json.skippedDesignStories.includes('STORY-DONE'))

// 清理临时仓库
for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true })
summarize('kb-update.test.js')
