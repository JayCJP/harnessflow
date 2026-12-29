#!/usr/bin/env node
/**
 * kb-update.test.js — 按端层分目录的知识库增量同步采集脚本（kb-update.cjs）回归测试
 *
 * 覆盖：
 *   1. 单端层（.docs/llm-knowledge/frontend/kb.json）: git 变更并集、** 0层/多层 glob、中文路径、configChanged、kbDocFiles 分离
 *   2. 域健康检查: 空路径、失效路径、缺失域文档 → warnings
 *   3. 原型文档扫描与去重: 显式 domain 命中、已登记跳过、无 domain 附 suggestedDomain
 *   4. 全栈同仓多端层（frontend + backend 并存）: mode="multi" 各自按 sourceRoot 匹配与 --layer 精确过滤
 *   5. 明确不兼容旧版布局（根层裸 kb.json 与旧版 meta.yaml 均返回 mode="none"）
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
section('1. 单端层 frontend/kb.json: 变更并集 + glob(** 0层/多层) + 中文路径 + 健康检查')

const repo = makeGitRepo('kbu-fe-')
write(repo, 'package.json', '{"name":"demo","version":"1.0.0"}\n')
write(repo, 'src/views/order/OrderList.vue', '<template>order</template>\n')
write(repo, 'src/views/order/sub/OrderDetail.vue', '<template>detail</template>\n')
write(repo, 'src/views/中文目录/详情.vue', '<template>cn</template>\n')
write(repo, '.docs/llm-knowledge/frontend/domains/order.md', '# 订单\n')
write(repo, '.docs/llm-knowledge/frontend/domains/cn.md', '# 中文域\n')
write(repo, '.docs/llm-knowledge/frontend/domains/empty.md', '# 空域\n')
const baseHash = commitAll(repo, 'init')

write(repo, '.docs/llm-knowledge/frontend/kb.json', JSON.stringify({
  version: 3,
  layer: 'frontend',
  project: { name: 'demo', type: 'frontend', sourceRoot: 'src' },
  git: { hash: baseHash, updatedAt: '2026-12-29' },
  domains: [
    {
      id: 'order',
      name: '订单中心',
      paths: ['src/views/order/**/*.vue', 'src/api/order.js'],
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
      paths: ['src/views/deleted/Gone.vue'],
      doc: 'domains/missing-doc.md'
    }
  ],
  designDocs: [
    { storyId: 'STORY-OLD', domain: 'order', path: 'design/order/old.md' }
  ]
}, null, 2))
commitAll(repo, 'add frontend kb')

// 1) committed 变更（测试 **/*.vue 同时命中 0 层 OrderList.vue 与 1 层 sub/OrderDetail.vue + package.json）
write(repo, 'src/views/order/OrderList.vue', '<template>order-v2</template>\n')
write(repo, 'src/views/order/sub/OrderDetail.vue', '<template>detail-v2</template>\n')
write(repo, 'package.json', '{"name":"demo","version":"1.1.0"}\n')
commitAll(repo, 'feat order')

// 2) working-tree 变更（中文路径 + 知识库自身文档）
write(repo, 'src/views/中文目录/详情.vue', '<template>cn-v2</template>\n')
write(repo, '.docs/llm-knowledge/frontend/domains/order.md', '# 订单 v2\n')

// 3) untracked 新文件（src 内未归属 + src 外说明文档 + 静态图标噪声）
write(repo, 'src/utils/newHelper.js', 'export const x = 1\n')
write(repo, 'README.md', '# readme\n')
write(repo, 'src/assets/icons/demo.svg', '<svg></svg>\n')
write(repo, 'package-lock.json', '{}\n')

// 4) 原型文档：1 个已登记去重、1 个命中 order、1 个无 domain
write(repo, '.codebuddy/plans/STORY-OLD/prototype-analysis.md', '# 旧原型\n')
write(repo, '.codebuddy/plans/STORY-NEW/prototype-analysis.md', '# 订单导出原型\nprototype_url: https://modao.cc/123\n')
write(repo, '.codebuddy/plans/STORY-NEW/e2e-state.json', JSON.stringify({ storyId: 'STORY-NEW', domain: 'order' }))
write(repo, '.codebuddy/plans/STORY-NODOM/prototype-analysis.md', '# 未归类原型\n')

const r1 = runKbUpdate(repo)
ok('执行退出码为 0 且输出合法 JSON', r1.status === 0 && r1.json !== null, r1.stderr)
ok('单端层输出 mode="single"、layer="frontend" 且命中 frontend/kb.json',
  r1.json.mode === 'single' &&
  r1.json.layer === 'frontend' &&
  r1.json.indexPath.endsWith('.docs/llm-knowledge/frontend/kb.json'))
ok('diffSource 包含 committed + working-tree + untracked',
  r1.json.diffSource.includes('committed:') &&
  r1.json.diffSource.includes('working-tree') &&
  r1.json.diffSource.includes('untracked'),
  r1.json.diffSource)
ok('默认分离 kbDocFiles（不混入 changedFiles）',
  r1.json.kbDocFiles.some(f => f.includes('.docs/llm-knowledge/frontend/')) &&
  !r1.json.changedFiles.some(f => f.includes('.docs/llm-knowledge/')))
ok('**/*.vue 同时匹配 0 层与子目录文件，并命中中文路径 cn 域',
  r1.json.affectedDomains.some(d =>
    d.id === 'order' &&
    d.matchedFiles.includes('src/views/order/OrderList.vue') &&
    d.matchedFiles.includes('src/views/order/sub/OrderDetail.vue')
  ) &&
  r1.json.affectedDomains.some(d => d.id === 'cn' && d.matchedFiles.includes('src/views/中文目录/详情.vue')))
ok('unmatchedFiles 聚焦 sourceRoot 内未归属文件，过滤 README / svg 噪声',
  r1.json.unmatchedFiles.includes('src/utils/newHelper.js') &&
  !r1.json.unmatchedFiles.includes('README.md') &&
  !r1.json.unmatchedFiles.includes('src/assets/icons/demo.svg'))
ok('configChanged 检测到 package.json 漂移信号',
  r1.json.configChanged.includes('package.json'))
ok('域健康检查报告空路径域、失效路径以及缺失域文档',
  r1.json.warnings.some(w => w.includes('empty-dom')) &&
  r1.json.warnings.some(w => w.includes('stale-dom') && w.includes('Gone.vue')) &&
  r1.json.warnings.some(w => w.includes('stale-dom') && w.includes('missing-doc.md')))
ok('原型文档去重跳过 STORY-OLD、命中 STORY-NEW→order、STORY-NODOM 置 null',
  r1.json.skippedDesignStories.includes('STORY-OLD') &&
  r1.json.designDocs.some(d => d.storyId === 'STORY-NEW' && d.targetDomain === 'order' && d.targetPath.startsWith('design/order/')) &&
  r1.json.designDocs.some(d => d.storyId === 'STORY-NODOM' && d.targetDomain === null))

const rInc = runKbUpdate(repo, ['--include-kb-docs'])
ok('--include-kb-docs 将知识库自身文档并入 changedFiles',
  rInc.json.changedFiles.some(f => f.includes('.docs/llm-knowledge/frontend/')))

// ════════════════════════════════════════════════════════════
section('2. 全栈同仓多端层（frontend + backend）与 --layer 精确过滤')

const mono = makeGitRepo('kbu-mono-')
write(mono, 'apps/web/src/order/List.vue', '<template>v1</template>\n')
write(mono, 'apps/server/src/order/service.ts', 'export const v = 1\n')
write(mono, '.docs/llm-knowledge/frontend/domains/order.md', '# 前端订单\n')
write(mono, '.docs/llm-knowledge/backend/domains/order.md', '# 后端订单\n')
const monoBase = commitAll(mono, 'init')

write(mono, '.docs/llm-knowledge/frontend/kb.json', JSON.stringify({
  version: 3,
  layer: 'frontend',
  project: { name: 'mono-web', type: 'frontend', sourceRoot: 'apps/web/src' },
  git: { hash: monoBase, updatedAt: '2026-12-29' },
  domains: [{ id: 'order', name: '前端订单', paths: ['apps/web/src/order/**'], doc: 'domains/order.md' }],
  designDocs: []
}, null, 2))
write(mono, '.docs/llm-knowledge/backend/kb.json', JSON.stringify({
  version: 3,
  layer: 'backend',
  project: { name: 'mono-server', type: 'backend', sourceRoot: 'apps/server/src' },
  git: { hash: monoBase, updatedAt: '2026-12-29' },
  domains: [{ id: 'order', name: '后端订单', paths: ['apps/server/src/order/**'], doc: 'domains/order.md' }],
  designDocs: []
}, null, 2))
commitAll(mono, 'add dual layer kb')

write(mono, 'apps/web/src/order/List.vue', '<template>v2</template>\n')
write(mono, 'apps/server/src/order/service.ts', 'export const v = 2\n')
write(mono, 'apps/server/src/payment/pay.ts', 'export const pay = 1\n')
write(mono, '.codebuddy/plans/STORY-MONO/prototype-analysis.md', '# 订单单域原型\n')

const rMono = runKbUpdate(mono)
ok('全栈同仓返回 mode="multi" 且按 frontend → backend 顺序输出两层报告',
  rMono.status === 0 &&
  rMono.json.mode === 'multi' &&
  rMono.json.layers.map(l => l.layer).join(',') === 'frontend,backend')

const feReport = rMono.json.layers[0]
const beReport = rMono.json.layers[1]
ok('frontend 层仅匹配前端订单且不被后端新增文件污染 unmatchedFiles',
  feReport.affectedDomains.some(d => d.id === 'order' && d.matchedFiles.includes('apps/web/src/order/List.vue')) &&
  feReport.unmatchedFiles.length === 0)
ok('backend 层匹配后端订单并将 apps/server/src/payment/pay.ts 收入 unmatchedFiles',
  beReport.affectedDomains.some(d => d.id === 'order' && d.matchedFiles.includes('apps/server/src/order/service.ts')) &&
  beReport.unmatchedFiles.includes('apps/server/src/payment/pay.ts'))
ok('单命中域时为无 domain 原型文档提供 suggestedDomain 推荐',
  feReport.designDocs.some(d => d.storyId === 'STORY-MONO' && d.targetDomain === null && d.suggestedDomain === 'order'))

const rOnlyBe = runKbUpdate(mono, ['--layer=backend'])
ok('--layer=backend 只采集后端端层并返回 mode="single"',
  rOnlyBe.status === 0 && rOnlyBe.json.mode === 'single' && rOnlyBe.json.layer === 'backend')

// ════════════════════════════════════════════════════════════
section('3. 不兼容旧版布局（根层裸 kb.json / 旧版 meta.yaml 返回 mode="none"）')

const oldRepo = makeGitRepo('kbu-old-')
write(oldRepo, 'src/a.js', 'export const a = 1\n')
write(oldRepo, '.docs/llm-knowledge/kb.json', '{"version":2,"domains":[]}\n')
write(oldRepo, '.docs/llm-knowledge/frontend/meta.yaml', 'git:\n  hash: "abc"\n')
commitAll(oldRepo, 'old layout')

const rOld = runKbUpdate(oldRepo)
ok('根层裸 kb.json 与旧版 meta.yaml 均不被识别，返回 mode="none" + 告警',
  rOld.status === 0 &&
  rOld.json.mode === 'none' &&
  rOld.json.indexPath === null &&
  rOld.json.warnings.some(w => w.includes('.docs/llm-knowledge/<layer>/kb.json')))

// 清理临时仓库
for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true })
summarize('kb-update.test.js')
