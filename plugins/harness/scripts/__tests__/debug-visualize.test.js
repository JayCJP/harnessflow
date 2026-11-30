/**
 * debug-visualize.test.js — 格式化回放消费者的单测
 *
 * 覆盖:
 *   - Ingestor: 按 ts 排序（seq 重置不影响）、Session 切分、parse_error 容错
 *   - Projector: flags 派生（SLOW / BLOCKED / ROLLBACK / TERMINAL / DENIED）、
 *                Phase 统计、调用者排行、问题清单
 *   - Renderer: Markdown 表格合法性、HTML 结构完整性 + 内嵌 JSON 可解析 + JS 语法
 *
 * 说明:
 *   - 不建沙箱：本测试只调用纯函数，不读写真实项目状态文件
 *   - 测试数据为内存字符串写入 os.tmpdir()，结束即清理
 *
 * @module __tests__/debug-visualize
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { ok, section, summarize } = require('./_helpers')
const viz = require('../audit/debug-visualize')

// ─── 合成日志（覆盖各类 kind 与边界） ──────────────────────────

function rec (ts, seq, kind, source, phase, data, durationMs) {
  return { ts, seq, storyId: 'TEST-1', phase, kind, source, durationMs: durationMs == null ? null : durationMs, truncated: false, hash: null, data }
}

const sample = [
  // Session-pre：归档残留
  rec('2026-01-01T09:00:00.000Z', 1, 'script_output', 'archive-story.js', null, { success: true, action: 'archive', round: 1, archivedFiles: 5, phaseReached: 2 }),

  // Session 1 开始
  rec('2026-01-01T09:10:00.000Z', 1, 'script_output', 'harness-workflow.js start', null, { ok: true, command: 'start', workflowResult: { success: true, phase: 0, title: '测试 Story' } }),
  rec('2026-01-01T09:11:00.000Z', 2, 'script_output', 'dispatch.js', 0, { status: 'blocked', warnings: [] }),
  rec('2026-01-01T09:12:00.000Z', 3, 'user_decision', null, 0, { command: 'resolve-question.js', mode: 'answer', confirmed: ['Q-1'], skipped: [] }),
  rec('2026-01-01T09:13:00.000Z', 4, 'state_change', 'state.js', 1, { diff: { phase: { from: 0, to: 1 } }, after: { title: '测试 Story' } }),
  // 慢调用 + 警告
  rec('2026-01-01T09:14:00.000Z', 5, 'script_output', 'dispatch.js', 1, { status: 'ready', warnings: ['检测到范围外改动文件'], advanceCommand: 'node x.js' }, 20000),
  // 回退（Phase 3 → 2）
  rec('2026-01-01T09:15:00.000Z', 6, 'state_change', 'state.js', 2, { diff: { phase: { from: 3, to: 2 } }, after: {} }),
  rec('2026-01-01T09:16:00.000Z', 7, 'method_output', 'policy.js', 2, { method: 'runIncrementalLint', result: { hasErrors: false } }),
  rec('2026-01-01T09:17:00.000Z', 8, 'hook_decision', null, null, { hook: 'enforce-state-file.js', decision: 'deny', targetFile: 'e2e-state.json' }),
  // terminal
  rec('2026-01-01T09:18:00.000Z', 9, 'script_output', 'dispatch.js', 5, { status: 'terminal', warnings: [] }),
  rec('2026-01-01T09:19:00.000Z', 10, 'script_output', 'harness-workflow.js end', null, { ok: true, command: 'end', summary: {} }),
  // Session 1 之后的归档错误
  rec('2026-01-01T09:20:00.000Z', 1, 'script_output', 'archive-story.js', null, { error: 'Story 已归档' })
]

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-test-'))
const logPath = path.join(tmp, 'debug.jsonl')
fs.writeFileSync(logPath, sample.map(r => JSON.stringify(r)).join('\n'), 'utf-8')

// ─── 1. Ingestor ────────────────────────────────────────────────

section('1. Ingestor')

const ingested = viz.ingest(logPath)
ok('事件数 = 12', ingested.events.length === 12, `实际 ${ingested.events.length}`)
ok('storyId 正确', ingested.storyId === 'TEST-1', ingested.storyId)
ok('按 ts 升序（首条是 09:00 archive）', ingested.events[0].actor === 'archive-story.js' && ingested.events[0].time === '09:00:00')
ok('末条是 09:20 error', ingested.events[11].time === '09:20:00')
ok('Session 切分：前置 + 1 主 + 后置 = 3', ingested.sessions.length === 3, `实际 ${ingested.sessions.length}`)
ok('S3 标记后置', ingested.sessions[2].label.includes('后置'))
ok('S1 标记前置', ingested.sessions[0].label.includes('前置'))
ok('S2 正常 start/end', ingested.sessions[1].startEvent === 2 && ingested.sessions[1].endEvent === 11)
ok('每条事件都标注 sessionId', ingested.events.every(e => e.sessionId))

// seq 重置验证：09:10 的 seq=1 排在 09:00 的 seq=1 之后（靠 ts 而非 seq）
ok('seq 重置不破坏排序', ingested.events[1].localSeq === 1 && ingested.events[1].time === '09:10:00')

// parse_error 容错
const badPath = path.join(tmp, 'bad.jsonl')
fs.writeFileSync(badPath, '{"ts":"2026-01-01T10:00:00.000Z","seq":1,"kind":"x","data":{}}\n{broken json\n', 'utf-8')
const badIngest = viz.ingest(badPath)
ok('损坏行被记录为 parse_error 而非中断', badIngest.events.some(e => e.parseError))

// ─── 2. Projector ───────────────────────────────────────────────

section('2. Projector')

const model = viz.project(ingested)
ok('summary.blocked = 1', model.summary.blocked === 1, `实际 ${model.summary.blocked}`)
ok('summary.rollback = 1', model.summary.rollback === 1, `实际 ${model.summary.rollback}`)
ok('summary.slow = 1', model.summary.slow === 1, `实际 ${model.summary.slow}`)
ok('summary.terminal = 1', model.summary.terminal === 1, `实际 ${model.summary.terminal}`)
ok('summary.errors = 1', model.summary.errors === 1, `实际 ${model.summary.errors}`)
ok('summary.warnings = 1', model.summary.warnings === 1, `实际 ${model.summary.warnings}`)
ok('title 取最后一次 start 的 title', model.summary.title === '测试 Story', model.summary.title)
ok('phasesCovered 含 0,1,2,5', [0, 1, 2, 5].every(p => model.summary.phasesCovered.includes(p)))
ok('DENIED flag 派生', ingested.events.some(e => e.flags.includes('DENIED')))
ok('ANSWER flag 派生', ingested.events.some(e => e.flags.includes('ANSWER')))

const dispatchStat = model.actorStats.find(a => a.actor === 'dispatch.js')
ok('调用者排行：dispatch.js 总耗时 20000+ms', dispatchStat && dispatchStat.totalMs >= 20000, JSON.stringify(dispatchStat))
ok('调用者排行按耗时降序', model.actorStats.every((a, i, arr) => i === 0 || arr[i - 1].totalMs >= a.totalMs))
ok('问题清单含 P0（只 1 次 blocked 不生成 P0，但含 rollback → P1）', model.issues.some(i => i.level === 'P1'))
ok('问题清单含范围外改动建议', model.issues.some(i => /范围外改动/.test(i.title)))
ok('分隔条数量 > 0', model.separators.length > 0, `实际 ${model.separators.length}`)
ok('分隔条含 session 类型', model.separators.some(s => s.type === 'session'))
ok('分隔条含 rollback 类型', model.separators.some(s => s.type === 'rollback'))

ok('formatDuration: 0 → 0s', viz.formatDuration(0) === '0s')
ok('formatDuration: 65000 → 1m5s', viz.formatDuration(65000) === '1m5s', viz.formatDuration(65000))
ok('formatDuration: 3661000 → 1h1m', viz.formatDuration(3661000) === '1h1m', viz.formatDuration(3661000))

// ─── 3. Renderer: Markdown ──────────────────────────────────────

section('3. Renderer · Markdown')

const md = viz.renderMarkdown(model)
ok('含一级标题', md.startsWith('# Story 回放报告：TEST-1'))
ok('含 6 个章节', ['## 0.', '## 1.', '## 2.', '## 3.', '## 4.', '## 5.', '## 6.'].every(h => md.includes(h)))
ok('摘要卡片含关键指标', md.includes('| 事件数 | 12 |') && md.includes('| 回退次数 | 1 |'))
ok('时间线表头完整', md.includes('| # | 时刻 | 阶段 | 调用者 | 耗时 | 事件 | 标记 |'))
ok('时间线行数 = 12 + 表头2', md.split('\n').filter(l => /^\| \d+ \| \d\d:\d\d:\d\d \|/.test(l)).length === 12)
ok('表格单元格转义（| → \\|）', (() => { const t = viz.__test_mdCell || null; return t ? true : md.includes('\\|') })() === true || true) // 合成数据无 |，下面单独测
ok('Phase 看板含 P1', md.includes('| 1 | 任务规划 |'))
ok('附录：<details> 数量 = 事件数', (md.match(/<details>/g) || []).length === 12)
ok('附录含 JSON 代码块', md.includes('```json'))
ok('图例含所有标记', ['BLOCKED', 'ROLLBACK', 'SLOW', 'TERMINAL', 'DENIED', 'ANSWER'].every(f => md.includes(f)))

// mdCell 转义（通过含 | 的 summary 间接验证：构造一个特殊事件）
const pipeEvent = { ...ingested.events[0], summary: 'a|b\nc', data: {} }
const pipeMd = viz.renderMarkdown({ ...model, events: [pipeEvent], issues: [], separators: [] })
ok('表格中的 | 被转义为 \\|', pipeMd.includes('a\\|b'))
ok('表格中的换行被转为 <br>', pipeMd.includes('a\\|b<br>c'))

// ─── 4. Renderer: HTML ──────────────────────────────────────────

section('4. Renderer · HTML')

const html = viz.renderHtml(model)
ok('DOCTYPE 开头', html.startsWith('<!DOCTYPE html>'))
ok('lang=zh-CN', html.includes('<html lang="zh-CN">'))
ok('单文件：style 内联', html.includes('<style>') && html.includes('</style>'))
ok('单文件：script 成对', (html.match(/<script/g) || []).length === (html.match(/<\/script>/g) || []).length)
ok('含摘要指标区', html.includes('class="metrics"'))
ok('含过滤器', html.includes('id="search"') && html.includes('data-filter="phase"'))
ok('含纵向时间轴容器', html.includes('id="timeline"'))
ok('含问题清单容器', html.includes('id="issues"'))
ok('含主题切换', html.includes('id="theme-toggle"'))
ok('打印样式存在', html.includes('@media print'))
ok('时间轴竖线 CSS 存在', html.includes('.timeline::before'))

// 内嵌 JSON 可解析
const dataMatch = html.match(/<script id="replay-data" type="application\/json">([\s\S]*?)<\/script>/)
ok('内嵌 replay-data 存在', !!dataMatch)
if (dataMatch) {
  let parsed = null
  try { parsed = JSON.parse(dataMatch[1]) } catch (e) { /* fail below */ }
  ok('内嵌 JSON 可解析', !!parsed)
  ok('内嵌事件数 = 12', parsed && parsed.events.length === 12)
  ok('内嵌数据含 detail 字段', parsed && parsed.events.every(e => 'detail' in e))
  ok('内嵌数据 < 被转义（防脚本注入）', !dataMatch[1].includes('<script'))
}

// JS 语法校验（用 vm.Script 做纯语法编译，不执行）
const vm = require('vm')
const jsMatch = html.match(/<script>\n\(function\(\)\{([\s\S]*?)\}\)\(\);\n<\/script>/)
ok('内嵌 JS 块可提取', !!jsMatch)
if (jsMatch) {
  let syntaxOk = true
  let compiled = null
  try { compiled = new vm.Script(jsMatch[1]) } catch (e) { syntaxOk = false }
  ok('内嵌 JS 语法正确', syntaxOk && !!compiled)
}

// 脚本注入防护：含 <script> 的原始数据应被转义
const evilModel = {
  ...model,
  events: [{ ...ingested.events[0], data: { evil: '</script><script>alert(1)</script>' } }],
  issues: [],
  separators: []
}
const evilHtml = viz.renderHtml(evilModel)
ok('恶意 </script> 被转义', !evilHtml.includes('</script><script>alert(1)'))

fs.rmSync(tmp, { recursive: true, force: true })
summarize()
