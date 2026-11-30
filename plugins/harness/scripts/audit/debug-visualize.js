#!/usr/bin/env node
/**
 * debug-visualize.js — Story 调试日志的「格式化回放」消费者
 *
 * 职责:
 *   - 读取 debug.jsonl（载荷层），解析为规范化事件流（Ingestor）
 *   - 按 ts 排序、切分 Session、派生标记与人类可读摘要（Projector）
 *   - 输出两种格式: Markdown 报告 / 单文件自包含 HTML 纵向时间轴（Renderer）
 *
 * 与 debug-replay.js 的区别:
 *   - debug-replay.js 是「按 kind/phase 过滤 + 单行摘要 + --verbose dump JSON」的轻量查询
 *   - 本脚本是「完整报告」：摘要卡片 + 时间线 + Session/Phase 看板 + 问题清单 + 原始附录
 *   - HTML 是纵向时间轴（从上往下 = 从早到晚），支持过滤/搜索/主题切换/打印
 *
 * 用法:
 *   node plugins/harness/scripts/audit/debug-visualize.js <debug.jsonl>                       # 默认 md，stdout
 *   node plugins/harness/scripts/audit/debug-visualize.js <debug.jsonl> --format=md --out replay.md
 *   node plugins/harness/scripts/audit/debug-visualize.js <debug.jsonl> --format=html --out replay.html
 *   node plugins/harness/scripts/audit/debug-visualize.js <debug.jsonl> --format=html          # stdout
 *
 * 约束:
 *   - 运行时零依赖（只用 Node 内建 fs / path）
 *   - 只读：除 --out 指定文件外不写任何文件
 *   - HTML 全内联（CSS + 原生 JS + JSON 数据），双击即可离线打开
 *
 * @module debug-visualize
 */

const fs = require('fs')
const path = require('path')

// ─── 常量 ────────────────────────────────────────────────────────

const PHASE_NAMES = ['需求分析', '任务规划', '代码开发', '代码审查', '知识库更新', 'Git提交', '云端部署', '终态']

/** 耗时超过该值（ms）标记为 SLOW */
const SLOW_THRESHOLD_MS = 10000
/** 详情字段超过该字符数自动截断（完整内容进附录） */
const DETAIL_TRUNCATE_CHARS = 500

// ─── ① Ingestor：解析与归一化 ───────────────────────────────────

/**
 * 解析 debug.jsonl 为规范化事件数组。
 * 按 ts 升序排序（同 ts 按原始 seq 升序）；seq 在进程间会重置，不能当全局主键。
 *
 * @param {string} jsonlPath - debug.jsonl 路径
 * @returns {{ events: NormalizedEvent[], sessions: Session[], storyId: string|null }}
 */
function ingest (jsonlPath) {
  const raw = fs.readFileSync(jsonlPath, 'utf8')
  const rows = raw.split('\n').map((line, i) => ({ line, lineNo: i + 1 })).filter(x => x.line.trim() !== '')
  const records = []

  for (const { line, lineNo } of rows) {
    try {
      records.push(JSON.parse(line))
    } catch (e) {
      // 跳过损坏行，不中断整个回放；记录到 warnings 由上层展示
      records.push({ _parseError: true, _lineNo: lineNo, _raw: line, ts: null, seq: null, kind: 'parse_error', source: 'debug.jsonl', data: { error: `JSON 解析失败（第 ${lineNo} 行）: ${e.message}` } })
    }
  }

  records.sort((a, b) => {
    const ta = String(a.ts || '')
    const tb = String(b.ts || '')
    if (ta !== tb) return ta < tb ? -1 : 1
    return (a.seq || 0) - (b.seq || 0)
  })

  const storyId = records.find(r => r.storyId)?.storyId || null
  const events = records.map((r, idx) => normalize(r, idx))
  const sessions = splitSessions(events)

  // 给事件标注所属 session
  for (const ev of events) {
    const s = sessions.find(ss => ev.ts >= ss.start && ev.ts <= ss.end) || sessions[sessions.length - 1]
    if (s) ev.sessionId = s.id
  }

  return { events, sessions, storyId }
}

/**
 * 将一条原始记录归一化为统一结构，并派生 flags / summary。
 *
 * @param {Object} r - 原始记录
 * @param {number} idx - 排序后的全局序号
 * @returns {NormalizedEvent}
 */
function normalize (r, idx) {
  const d = r.data || {}
  const flags = deriveFlags(r)
  const source = r.source || (d.hook || d.command || '?')

  return {
    globalSeq: idx + 1,
    localSeq: r.seq,
    ts: r.ts || null,
    time: r.ts ? String(r.ts).slice(11, 19) : '--:--:--',
    date: r.ts ? String(r.ts).slice(0, 10) : '----------',
    phase: r.phase,
    phaseName: r.phase != null ? PHASE_NAMES[r.phase] || `P${r.phase}` : null,
    kind: r.kind,
    actor: source,
    durationMs: r.durationMs != null ? r.durationMs : null,
    summary: summarize(r),
    flags,
    data: d,
    parseError: !!r._parseError
  }
}

/**
 * 派生事件标记。
 *
 * @param {Object} r - 原始记录
 * @returns {string[]} 标记数组
 */
function deriveFlags (r) {
  const f = []
  const d = r.data || {}
  const src = String(r.source || '')
  if (r.durationMs != null && r.durationMs > SLOW_THRESHOLD_MS) f.push('SLOW')
  if (d.status === 'blocked') f.push('BLOCKED')
  if (d.status === 'fix_loop') f.push('FIX_LOOP')
  if (d.status === 'terminal') f.push('TERMINAL')
  if (Array.isArray(d.warnings) && d.warnings.length > 0) f.push('WARN')
  if (d.error) f.push('ERROR')
  if (d.decision === 'deny') f.push('DENIED')
  if (d.diff && d.diff.phase && d.diff.phase.from != null && d.diff.phase.to != null && d.diff.phase.from > d.diff.phase.to) f.push('ROLLBACK')
  if (src.includes('harness-workflow.js start')) f.push('SESSION_START')
  if (src.includes('harness-workflow.js end')) f.push('SESSION_END')
  if (r.phase == null && (src.includes('archive-story.js') || src.includes('harness-workflow.js'))) f.push('BOUNDARY')
  if (d.mode === 'answer' && d.confirmed && d.confirmed.length) f.push('ANSWER')
  if (d.mode === 'followup' || (d.assessment && d.assessment.verdict === 'followup')) f.push('FOLLOWUP')
  return [...new Set(f)]
}

/**
 * 生成单条事件的人类可读摘要（5 列中的"事件"列）。
 *
 * @param {Object} r - 原始记录
 * @returns {string}
 */
function summarize (r) {
  const d = r.data || {}
  const src = String(r.source || '')
  switch (r.kind) {
    case 'script_output': {
      if (src.includes('dispatch.js')) {
        const status = d.status || '?'
        const agent = d.nextAgent ? ` → ${d.nextAgent}` : ''
        const cmd = d.advanceCommand ? ' · advance' : ''
        const w = Array.isArray(d.warnings) ? ` · ${d.warnings.length} warn` : ''
        return `dispatch ${status}${agent}${cmd}${w}`
      }
      if (src.includes('advance-phase.js')) {
        return `advance ${d.fromPhase != null ? d.fromPhase : '?'}→${d.toPhase != null ? d.toPhase : '?'} (${d.fromPhaseName || '?'} → ${d.toPhaseName || '?'})`
      }
      if (src.includes('archive-story.js')) {
        if (d.error) return `archive 失败: ${String(d.error).slice(0, 60)}`
        if (d.mode === 'dry-run') return `archive dry-run round ${d.round} (${d.summary ? d.summary.totalFiles : '?'} files)`
        if (d.action === 'archive') return `archive round ${d.round} (${d.archivedFiles} files, phase=${d.phaseReached})`
        if (d.action === 'restore') return `restore from round ${d.round != null ? d.round : d.restoredFromRound} (${d.restoredFiles || '?'} files)`
        if (d.archives) return `archive 列表 (${d.totalArchives} 轮)`
        if (d.archived === true) return `archive 状态: 已归档 round ${d.archiveRound}`
        return `archive ${d.action || 'query'} round ${d.round}`
      }
      if (src.includes('harness-workflow.js start')) {
        const wr = d.workflowResult
        if (wr && wr.success === false) return `start 失败: ${(wr.errors || []).join('; ').slice(0, 80)}`
        return wr && wr.success ? `start 激活工作流 (phase=${wr.phase})` : 'start 激活工作流'
      }
      if (src.includes('harness-workflow.js end')) {
        return `end 关闭激活 (${d.ok ? 'ok' : 'fail'})`
      }
      return `${src.split('/').pop()} ${d.success === true ? 'success' : d.success === false ? 'fail' : d.ok ? 'ok' : ''}`.trim()
    }
    case 'state_change': {
      const pd = d.diff && d.diff.phase
      const others = Object.keys(d.diff || {}).filter(k => k !== 'phase')
      if (pd) return `phase ${pd.from != null ? pd.from : '∅'} → ${pd.to}${others.length ? ` · 另 ${others.length} 字段` : ''}`
      return `状态更新: ${others.slice(0, 4).join(', ')}`
    }
    case 'method_output': {
      const result = d.result || {}
      const ok = result.ok === true || result.hasErrors === false || result.passed === true
      const extra = result.fixedCount != null ? ` · fixed ${result.fixedCount}` : result.hasErrors != null ? ` · hasErrors=${result.hasErrors}` : ''
      return `${d.method || '?'} ${ok ? 'OK' : ''}${extra}`
    }
    case 'agent_report': {
      const skill = d.input && d.input.skill ? ` skill=${d.input.skill}` : ''
      return `${d.tool || '?'} (${d.toolClass || '?'})${skill}${d.responseAvailable ? '' : ' · 无响应'}`
    }
    case 'hook_decision': {
      return `${d.decision || '?'} ${d.hook || '?'} → ${d.targetFile || d.command || ''}`.slice(0, 120)
    }
    case 'user_decision': {
      const c = Array.isArray(d.confirmed) ? d.confirmed.join(',') : ''
      const s = Array.isArray(d.skipped) ? d.skipped.join(',') : ''
      return `${d.mode || '?'} 确认[${c}]${s ? ` 跳过[${s}]` : ''}${d.force ? ' force' : ''}`
    }
    default:
      return r.kind
  }
}

/**
 * 按 harness-workflow start/end 边界切分 Session。
 * 边界前的孤立事件归入 Session-pre（归档残留）。
 *
 * @param {NormalizedEvent[]} events
 * @returns {Session[]}
 */
function splitSessions (events) {
  const sessions = []
  let cur = null
  let n = 0

  for (const ev of events) {
    const isStart = ev.flags.includes('SESSION_START')
    const isEnd = ev.flags.includes('SESSION_END')

    if (isStart || !cur) {
      if (cur) { cur.end = ev.ts; cur.endEvent = ev.globalSeq - 1 }
      n++
      cur = {
        id: `S${n}`,
        start: ev.ts,
        end: ev.ts,
        startEvent: ev.globalSeq,
        endEvent: ev.globalSeq,
        label: isStart ? '' : (n === 1 ? '前置（归档残留）' : '后置（归档残留）'),
        events: []
      }
      sessions.push(cur)
    }

    cur.events.push(ev.globalSeq)
    cur.end = ev.ts
    if (isEnd) {
      cur.endEvent = ev.globalSeq
      cur = null
    }
  }
  return sessions
}

// ─── ② Projector：投影为报告模型 ───────────────────────────────

/**
 * 构建完整报告模型（摘要 / Phase 看板 / 调用者排行 / 问题清单 / 分隔条）。
 *
 * @param {{events: NormalizedEvent[], sessions: Session[], storyId: string}} ingested
 * @returns {ReportModel}
 */
function project (ingested) {
  const { events, sessions, storyId } = ingested
  const byFlag = {}
  for (const ev of events) for (const f of ev.flags) byFlag[f] = (byFlag[f] || 0) + 1

  const phaseStats = buildPhaseStats(events)
  const actorStats = buildActorStats(events)
  const issues = buildIssues(events)
  const separators = buildSeparators(events, sessions)

  const first = events[0]
  const last = events[events.length - 1]
  const spanMs = first && last && first.ts && last.ts ? new Date(last.ts) - new Date(first.ts) : 0

  const summary = {
    storyId,
    title: extractTitle(events),
    eventCount: events.length,
    sessionCount: sessions.length,
    spanMs,
    spanText: formatDuration(spanMs),
    firstTs: first ? first.ts : null,
    lastTs: last ? last.ts : null,
    blocked: byFlag.BLOCKED || 0,
    rollback: byFlag.ROLLBACK || 0,
    fixLoop: byFlag.FIX_LOOP || 0,
    warnings: byFlag.WARN || 0,
    errors: byFlag.ERROR || 0,
    slow: byFlag.SLOW || 0,
    terminal: byFlag.TERMINAL || 0,
    phasesCovered: phaseStats.filter(p => p.firstTs).map(p => p.phase)
  }

  return { storyId, summary, events, sessions, phaseStats, actorStats, issues, separators }
}

/**
 * 从 state_change 的 after.title 提取 Story 标题。
 * @param {NormalizedEvent[]} events
 * @returns {string}
 */
function extractTitle (events) {
  // 优先取最后一次成功的 harness-workflow start 的 title（最贴近主流程）
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    const wr = ev.data && ev.data.workflowResult
    if (wr && wr.success && wr.title) return wr.title
    if (ev.data && ev.data.after && ev.data.after.title) return ev.data.after.title
  }
  return ''
}

/**
 * 按 Phase 聚合统计。
 * @param {NormalizedEvent[]} events
 * @returns {PhaseStat[]}
 */
function buildPhaseStats (events) {
  const stats = []
  for (let p = 0; p <= 7; p++) {
    const list = events.filter(e => e.phase === p)
    if (list.length === 0) continue
    const firstTs = list[0].ts
    const lastTs = list[list.length - 1].ts
    const dur = firstTs && lastTs ? new Date(lastTs) - new Date(firstTs) : 0
    stats.push({
      phase: p,
      name: PHASE_NAMES[p] || `P${p}`,
      count: list.length,
      firstTs,
      lastTs,
      durationMs: dur,
      durationText: formatDuration(dur),
      blocked: list.filter(e => e.flags.includes('BLOCKED')).length,
      rollback: list.filter(e => e.flags.includes('ROLLBACK')).length,
      fixLoop: list.filter(e => e.flags.includes('FIX_LOOP')).length,
      warnings: list.filter(e => e.flags.includes('WARN')).length
    })
  }
  return stats
}

/**
 * 按调用者聚合耗时。
 * @param {NormalizedEvent[]} events
 * @returns {ActorStat[]}
 */
function buildActorStats (events) {
  const map = new Map()
  for (const ev of events) {
    const key = ev.actor
    if (!map.has(key)) map.set(key, { actor: key, count: 0, totalMs: 0, maxMs: 0, slowCount: 0 })
    const s = map.get(key)
    s.count++
    s.totalMs += ev.durationMs || 0
    s.maxMs = Math.max(s.maxMs, ev.durationMs || 0)
    if (ev.flags.includes('SLOW')) s.slowCount++
  }
  const maxTotal = Math.max(1, ...[...map.values()].map(s => s.totalMs))
  return [...map.values()]
    .map(s => ({ ...s, pct: Math.max(1, Math.round(s.totalMs / maxTotal * 100)) }))
    .sort((a, b) => b.totalMs - a.totalMs)
}

/**
 * 从事件中提取问题与优化点。
 * @param {NormalizedEvent[]} events
 * @returns {Issue[]}
 */
function buildIssues (events) {
  const issues = []

  // P0：blocked 连续出现（多轮追问）
  const blocked = events.filter(e => e.flags.includes('BLOCKED'))
  if (blocked.length > 1) {
    issues.push({
      level: 'P0',
      title: `Phase 0 反复阻塞 ${blocked.length} 次（open-questions 多轮追问）`,
      evidence: blocked.map(e => `#${e.globalSeq} ${e.time}`).join(' → '),
      suggestion: '一次性批量收集全部待确认问题；或限制 follow-up 轮数（如最多 1 轮）。'
    })
  }

  // P1：rollback / fix_loop
  const rollbacks = events.filter(e => e.flags.includes('ROLLBACK'))
  if (rollbacks.length) {
    issues.push({
      level: 'P1',
      title: `审查回退 ${rollbacks.length} 次（fix_loop）`,
      evidence: rollbacks.map(e => `#${e.globalSeq} ${e.time} ${e.summary}`).join('; '),
      suggestion: 'Phase 2 开发前先对照 acceptance-criteria 自检，减少 Phase 3 返工。'
    })
  }

  // P1：warnings 内容聚类
  const warnTexts = new Set()
  for (const ev of events) {
    for (const w of ev.data?.warnings || []) warnTexts.add(String(w))
  }
  for (const w of warnTexts) {
    if (/范围外改动/.test(w)) {
      issues.push({
        level: 'P1',
        title: '范围外改动（scope amendment）反复出现',
        evidence: w.slice(0, 160),
        suggestion: 'task-dag 规划阶段把依赖文件列全；或 lint 前先跑 scope 审计。'
      })
    } else if (/编译校验默认关闭|HARNESS_RUN_BUILD/.test(w)) {
      issues.push({
        level: 'P1',
        title: '编译校验默认关闭（SCSS/模板错误延迟到云端暴露）',
        evidence: w.slice(0, 160),
        suggestion: '已确认的取舍；本地重要改动可临时设 HARNESS_RUN_BUILD=1 补一次校验。'
      })
    } else if (/kb-update/.test(w)) {
      issues.push({
        level: 'P1',
        title: '知识库更新阶段未检测到 kb-update 调用',
        evidence: w.slice(0, 160),
        suggestion: '评审通过后调用 use_skill("kb-update")，否则下一个 Story 的 kb-query 查不到本次经验。'
      })
    }
  }

  // P1：agent_report 中的错误（如 Figma token 403）
  for (const ev of events) {
    const resp = String(ev.data?.response || '')
    if (/:403|401|Unauthorized|token.*(过期|失效|expired)/i.test(resp)) {
      issues.push({
        level: 'P1',
        title: `工具调用鉴权失败（${ev.actor}）`,
        evidence: `#${ev.globalSeq} ${ev.time}: ${(resp.match(/.{0,80}(?:403|401|过期|失效|expired).{0,80}/i) || [resp.slice(0, 120)])[0]}`,
        suggestion: '开工前预检外链资源 token，失败即停，避免无效等待。'
      })
    }
  }

  // P2：SLOW
  for (const ev of events.filter(e => e.flags.includes('SLOW'))) {
    issues.push({
      level: 'P2',
      title: `${ev.actor} 单次耗时 ${ev.durationMs}ms`,
      evidence: `#${ev.globalSeq} ${ev.time} ${ev.summary}`,
      suggestion: '确认是否有大范围文件扫描或重复计算，考虑增量处理。'
    })
  }

  // P2：重复错误
  const errs = events.filter(e => e.flags.includes('ERROR'))
  if (errs.length > 1) {
    issues.push({
      level: 'P2',
      title: `重复错误 ${errs.length} 次`,
      evidence: errs.map(e => `#${e.globalSeq} ${String(e.data.error).slice(0, 80)}`).join('; '),
      suggestion: '幂等化处理：已归档时返回 no-op 而非 error。'
    })
  }

  return issues
}

/**
 * 构建时间轴分隔条（Session 边界 / Phase 切换 / 回退），按 ts 插入。
 * @param {NormalizedEvent[]} events
 * @param {Session[]} sessions
 * @returns {Separator[]}
 */
function buildSeparators (events, sessions) {
  const seps = []
  for (const s of sessions) {
    if (s.start) seps.push({ ts: s.start, type: 'session', text: `▸ ${s.id} ${s.label || (s.start.slice(11, 19) + ' ~ ' + s.end.slice(11, 19))}`, afterSeq: s.startEvent - 1 })
    if (s.end && s.endEvent !== s.startEvent) seps.push({ ts: s.end, type: 'session-end', text: `◂ ${s.id} 结束`, afterSeq: s.endEvent })
  }
  let lastPhase = null
  for (const ev of events) {
    // 优先用 state_change.diff.phase 判断真实跃迁（回退事件的 phase 字段已是 to，看不出 from）
    const pd = ev.data && ev.data.diff && ev.data.diff.phase
    const from = pd ? pd.from : (ev.phase != null && ev.phase !== lastPhase ? lastPhase : null)
    const to = pd && pd.to != null ? pd.to : ev.phase
    if (to != null && to !== lastPhase) {
      if (from != null && from !== to) {
        const isRollback = to < from
        seps.push({
          ts: ev.ts,
          type: isRollback ? 'rollback' : 'phase',
          text: `${isRollback ? '↩' : '→'} ${isRollback ? '回退' : '进入'} Phase ${to} ${PHASE_NAMES[to] || ''}（${from} → ${to}）`,
          afterSeq: ev.globalSeq - 1
        })
      }
      lastPhase = to
    }
  }
  return seps.sort((a, b) => (a.ts || '').localeCompare(b.ts || '') || a.afterSeq - b.afterSeq)
}

/** 格式化毫秒为人类可读时长 */
function formatDuration (ms) {
  if (!ms || ms < 0) return '0s'
  if (ms < 1000) return `${ms}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rs = s % 60
  if (m < 60) return rs ? `${m}m${rs}s` : `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h${m % 60}m`
}

// ─── ③ Renderer A：Markdown ─────────────────────────────────────

/**
 * 渲染 Markdown 报告。
 * @param {ReportModel} model
 * @returns {string}
 */
function renderMarkdown (model) {
  const L = []
  const s = model.summary

  L.push(`# Story 回放报告：${s.storyId || '(unknown)'}`)
  L.push('')
  L.push(`> 生成时间：${new Date().toISOString()} · 事件总数：${s.eventCount} · Session 数：${s.sessionCount}`)
  L.push('')

  // 0. 摘要卡片
  L.push('## 0. 摘要卡片')
  L.push('')
  L.push('| 指标 | 值 |')
  L.push('|---|---|')
  L.push(`| Story | ${s.storyId || '-'}${s.title ? ` — ${s.title}` : ''} |`)
  L.push(`| 运行区间 | ${s.firstTs || '-'} ~ ${s.lastTs || '-'} |`)
  L.push(`| 跨度 Phase | ${s.phasesCovered.length ? s.phasesCovered.map(p => `P${p}`).join(' → ') : '-'} |`)
  L.push(`| 会话数 | ${s.sessionCount} |`)
  L.push(`| 事件数 | ${s.eventCount} |`)
  L.push(`| 阻塞次数 | ${s.blocked} |`)
  L.push(`| 回退次数 | ${s.rollback} |`)
  L.push(`| fix_loop | ${s.fixLoop} |`)
  L.push(`| 警告数 | ${s.warnings} |`)
  L.push(`| 错误数 | ${s.errors} |`)
  L.push(`| 慢调用 | ${s.slow} |`)
  L.push(`| 全程跨度 | ${s.spanText} |`)
  L.push('')

  // 1. 时间线表格
  L.push('## 1. 时间线')
  L.push('')
  L.push('| # | 时刻 | 阶段 | 调用者 | 耗时 | 事件 | 标记 |')
  L.push('|---:|:---:|:---:|---|:---:|---|---|')
  for (const ev of model.events) {
    const phase = ev.phase != null ? `P${ev.phase}` : '—'
    const dur = ev.durationMs != null ? `${ev.durationMs}ms` : '—'
    const badges = ev.flags.map(f => `\`${f}\``).join(' ')
    L.push(`| ${ev.globalSeq} | ${ev.time} | ${phase} | ${mdCell(ev.actor)} | ${dur} | ${mdCell(ev.summary)} | ${badges || '—'} |`)
  }
  L.push('')
  L.push('**图例**：`BLOCKED`=门控阻塞 `FIX_LOOP`=审查回退 `ROLLBACK`=相位回退 `SLOW`=耗时>10s `WARN`=带警告 `FOLLOWUP`=追问 `BOUNDARY`=会话边界 `TERMINAL`=主流程完成 `ERROR`=错误 `DENIED`=钩子拦截 `ANSWER`=用户答复')
  L.push('')

  // 2. Session 分段
  L.push('## 2. Session 分段')
  L.push('')
  L.push('| Session | 起止 | 事件数 | 标签 |')
  L.push('|---|---|---:|---|')
  for (const ss of model.sessions) {
    L.push(`| ${ss.id} | ${ss.start ? ss.start.slice(11, 19) : '-'} ~ ${ss.end ? ss.end.slice(11, 19) : '-'} | ${ss.events.length} | ${ss.label || '主流程'} |`)
  }
  L.push('')

  // 3. Phase 看板
  L.push('## 3. Phase 看板')
  L.push('')
  L.push('| Phase | 名称 | 首次进入 | 退出 | 门控/循环 | 警告 | 耗时 |')
  L.push('|:---:|---|:---:|:---:|---|:---:|:---:|')
  for (const p of model.phaseStats) {
    const loops = [p.blocked ? `${p.blocked}×blocked` : '', p.rollback ? `${p.rollback}×rollback` : '', p.fixLoop ? `${p.fixLoop}×fix_loop` : ''].filter(Boolean).join(' ') || '—'
    L.push(`| ${p.phase} | ${p.name} | ${p.firstTs ? p.firstTs.slice(11, 19) : '-'} | ${p.lastTs ? p.lastTs.slice(11, 19) : '-'} | ${loops} | ${p.warnings} | ${p.durationText} |`)
  }
  L.push('')

  // 4. 调用者耗时排行
  L.push('## 4. 调用者耗时排行')
  L.push('')
  L.push('| 调用者 | 总耗时 | 次数 | 最慢单次 | 分布 |')
  L.push('|---|---:|---:|---:|---|')
  for (const a of model.actorStats) {
    const bar = '█'.repeat(Math.max(1, Math.round(a.pct / 5)))
    L.push(`| ${mdCell(a.actor)} | ${a.totalMs}ms | ${a.count} | ${a.maxMs}ms | ${bar} ${a.pct}% |`)
  }
  L.push('')

  // 5. 问题与优化点
  L.push('## 5. 问题与优化点')
  L.push('')
  const levelIcon = { P0: '🔴', P1: '🟡', P2: '⚪' }
  if (model.issues.length === 0) {
    L.push('未发现明显问题。')
  } else {
    let cur = null
    for (const it of model.issues) {
      if (it.level !== cur) { cur = it.level; L.push(`### ${levelIcon[cur] || ''} ${cur} — ${cur === 'P0' ? '流程拖沓' : cur === 'P1' ? '质量风险' : '体验/性能'}`); L.push('') }
      L.push(`**${it.title}**`)
      L.push('')
      L.push(`- 证据：${mdCell(it.evidence)}`)
      L.push(`- 建议：${it.suggestion}`)
      L.push('')
    }
  }

  // 6. 附录
  L.push('## 6. 附录：原始事件 detail')
  L.push('')
  for (const ev of model.events) {
    L.push('<details>')
    L.push(`<summary>#${ev.globalSeq} ${mdCell(ev.actor)} · phase=${ev.phase != null ? ev.phase : '—'} · ${ev.time}</summary>`)
    L.push('')
    L.push('```json')
    L.push(JSON.stringify(ev.data, null, 2))
    L.push('```')
    L.push('')
    L.push('</details>')
    L.push('')
  }

  return L.join('\n')
}

/** Markdown 表格单元格转义：| → \|，换行 → <br> */
function mdCell (v) {
  return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

// ─── ③ Renderer B：HTML 纵向时间轴 ─────────────────────────────

/**
 * 渲染单文件自包含 HTML（纵向时间轴，从上往下 = 从早到晚）。
 * @param {ReportModel} model
 * @returns {string}
 */
function renderHtml (model) {
  const s = model.summary
  const dataJson = JSON.stringify({
    events: model.events.map(e => ({
      globalSeq: e.globalSeq,
      time: e.time,
      date: e.date,
      phase: e.phase,
      phaseName: e.phaseName,
      actor: e.actor,
      durationMs: e.durationMs,
      summary: e.summary,
      flags: e.flags,
      detail: formatDetailHtml(e),
      raw: e.data
    })),
    separators: model.separators,
    issues: model.issues,
    sessions: model.sessions
  }).replace(/</g, '\\u003c')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Story 回放 · ${esc(s.storyId || 'unknown')}</title>
<style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a1a1a;--muted:#666;--border:#e3e6ea;--accent:#2563eb;--line:#d0d5dd;--shadow:0 1px 3px rgba(0,0,0,.06)}
:root[data-theme="dark"]{--bg:#17191c;--card:#22252a;--fg:#e6e6e6;--muted:#9aa0a6;--border:#3a3f45;--accent:#60a5fa;--line:#4b5563;--shadow:0 1px 3px rgba(0,0,0,.3)}
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg);font-size:14px;line-height:1.6}
.wrap{max-width:1100px;margin:0 auto;padding:24px}
header.hero{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:22px 26px;box-shadow:var(--shadow);margin-bottom:18px}
.hero h1{margin:0 0 6px;font-size:22px}
.hero .sub{color:var(--muted);font-size:13px;margin-bottom:14px}
.pills{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
.pill{font-size:12px;padding:3px 10px;border-radius:99px;font-weight:600}
.pill.ok{background:#dcfce7;color:#166534}.pill.warn{background:#fef3c7;color:#92400e}.pill.err{background:#fee2e2;color:#991b1b}.pill.info{background:#dbeafe;color:#1e40af}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:12px}
.metric{background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px;text-align:center}
.metric b{display:block;font-size:20px;color:var(--accent)}.metric span{font-size:12px;color:var(--muted)}
aside.filters{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:14px 18px;margin-bottom:18px;box-shadow:var(--shadow)}
.filters input[type=search]{width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;margin-bottom:12px}
.fgroup{display:flex;gap:14px;flex-wrap:wrap;align-items:center;margin-bottom:8px}
.fgroup b{font-size:12px;color:var(--muted);min-width:42px}
.fgroup label{font-size:12px;cursor:pointer;white-space:nowrap}
.fgroup input{margin-right:3px}
button{background:var(--accent);color:#fff;border:0;border-radius:6px;padding:6px 14px;cursor:pointer;font-size:13px}
button.ghost{background:transparent;color:var(--accent);border:1px solid var(--accent)}
.timeline{position:relative;padding-left:34px;margin-top:8px}
.timeline::before{content:"";position:absolute;left:11px;top:6px;bottom:6px;width:2px;background:var(--line)}
.event{position:relative;background:var(--card);border:1px solid var(--border);border-radius:9px;padding:10px 14px;margin-bottom:10px;box-shadow:var(--shadow)}
.event::before{content:"";position:absolute;left:-28px;top:17px;width:11px;height:11px;border-radius:50%;background:var(--accent);border:2px solid var(--bg);z-index:1}
.event.slow::before{background:#7c3aed;width:15px;height:15px;left:-30px;top:15px}
.event.blocked::before,.event.error::before{background:#dc2626}
.event.rollback::before{background:#ea580c}
.event.boundary::before{background:#2563eb}
.event.denied::before{background:#b91c1c}
.ev-head{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:4px}
.ev-head time{font-variant-numeric:tabular-nums;font-weight:600;color:var(--muted);font-size:13px}
.phase-tag{font-size:11px;font-weight:700;padding:2px 7px;border-radius:4px;background:#eef2ff;color:#4338ca}
.phase-tag.p0{background:#fce7f3;color:#9d174d}.phase-tag.p1{background:#f3e8ff;color:#6b21a8}.phase-tag.p2{background:#dbeafe;color:#1e40af}.phase-tag.p3{background:#dcfce7;color:#166534}.phase-tag.p4{background:#fef3c7;color:#92400e}.phase-tag.p5{background:#ffedd5;color:#9a3412}
.dur{font-size:12px;color:var(--muted)}
.badge{font-size:10px;font-weight:700;padding:1px 6px;border-radius:3px;letter-spacing:.3px}
.badge.blocked{background:#fee2e2;color:#991b1b}.badge.fix_loop,.badge.rollback{background:#ffedd5;color:#9a3412}.badge.slow{background:#ede9fe;color:#5b21b6}.badge.warn{background:#fef3c7;color:#92400e}.badge.error{background:#991b1b;color:#fff}.badge.terminal{background:#dcfce7;color:#166534}.badge.boundary,.badge.session_start,.badge.session_end{background:#dbeafe;color:#1e40af}.badge.denied{background:#b91c1c;color:#fff}.badge.answer{background:#e0e7ff;color:#3730a3}.badge.followup{background:#f1f5f9;color:#475569}
.ev-body{margin-bottom:4px}
.actor{font-size:12px;background:var(--bg);border:1px solid var(--border);padding:1px 6px;border-radius:4px;color:#2563eb}
.summary{margin-left:8px;font-weight:500}
.ev-output{font-size:13px;color:var(--muted);border-top:1px dashed var(--border);padding-top:6px;margin-top:6px}
.ev-output ol{margin:4px 0 4px 18px;padding:0}
.toggle{font-size:12px;background:transparent;color:var(--accent);border:0;padding:2px 0;cursor:pointer}
.detail{display:none;margin-top:8px;padding:10px;background:var(--bg);border-radius:6px;font-size:12px}
.detail.open{display:block}
.detail pre{white-space:pre-wrap;word-break:break-all;max-height:300px;overflow:auto;background:var(--card);border:1px solid var(--border);border-radius:4px;padding:8px;font-size:11px}
.sep-group{display:flex;flex-direction:column;align-items:flex-start;gap:5px;margin:16px 0}
.sep{position:relative;margin:0 0 0 -24px;padding:5px 12px;border-radius:5px;font-size:12px;font-weight:700;display:inline-block}
.sep::before{content:"";position:absolute;left:-15px;top:50%;width:9px;height:9px;transform:translateY(-50%);border-radius:2px;background:currentColor}
.sep.session{background:#dbeafe;color:#1e40af}.sep.session-end{background:#e0e7ff;color:#4338ca}.sep.phase{background:#dcfce7;color:#166534}.sep.rollback{background:#ffedd5;color:#9a3412}
.issues{margin-top:26px;background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px 20px}
.issues h2{margin-top:0;font-size:17px}
details.issue{padding:8px 12px;margin-bottom:8px;border-left:3px solid var(--border)}
details.issue.P0{border-color:#dc2626}details.issue.P1{border-color:#ea580c}details.issue.P2{border-color:#94a3b8}
details.issue summary{cursor:pointer;font-weight:600}
details.issue p{margin:6px 0 0 12px;color:var(--muted)}
.theme-toggle{position:fixed;right:20px;bottom:20px;box-shadow:0 2px 8px rgba(0,0,0,.2)}
@media print{
  aside.filters,.theme-toggle{display:none}
  .timeline::before{background:#999}
  .event,.sep{break-inside:avoid;page-break-inside:avoid}
  .detail{display:block!important}
  body{background:#fff;color:#000}
}
</style>
</head>
<body>
<div class="wrap">
<header class="hero">
  <h1>Story 回放 · ${esc(s.storyId || 'unknown')}</h1>
  <div class="sub">${esc(s.title || '')} · ${esc(s.firstTs || '')} ~ ${esc(s.lastTs || '')}</div>
  <div class="pills">
    ${s.terminal ? '<span class="pill ok">主流程完成</span>' : '<span class="pill info">进行中</span>'}
    <span class="pill warn">${s.warnings} 警告</span>
    <span class="pill err">${s.errors} 错误</span>
    <span class="pill info">${s.sessionCount} Session</span>
  </div>
  <div class="metrics">
    <div class="metric"><b>${s.eventCount}</b><span>事件</span></div>
    <div class="metric"><b>${s.sessionCount}</b><span>Session</span></div>
    <div class="metric"><b>${esc(s.spanText)}</b><span>跨度</span></div>
    <div class="metric"><b>${s.rollback}</b><span>回退</span></div>
    <div class="metric"><b>${s.blocked}</b><span>阻塞</span></div>
    <div class="metric"><b>${s.slow}</b><span>慢调用</span></div>
  </div>
</header>

<aside class="filters">
  <input type="search" id="search" placeholder="搜索事件 / 调用者 / 输出…" />
  <div class="fgroup"><b>阶段</b><span id="phase-filters"></span></div>
  <div class="fgroup"><b>标记</b><span id="flag-filters"></span></div>
  <button id="reset" class="ghost">重置</button>
</aside>

<main class="timeline" id="timeline"></main>

<section class="issues">
  <h2>问题与优化点</h2>
  <div id="issues"></div>
</section>
</div>
<button class="theme-toggle" id="theme-toggle">切换主题</button>

<script id="replay-data" type="application/json">${dataJson}</script>
<script>
(function(){
  const DATA = JSON.parse(document.getElementById('replay-data').textContent);
  const esc = s => String(s==null?'':s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const tl = document.getElementById('timeline');
  const sepByIdx = {};
  for (const s of DATA.separators) { (sepByIdx[s.afterSeq] = sepByIdx[s.afterSeq] || []).push(s); }

  function sepHtml(s){ return '<div class="sep '+esc(s.type)+'">'+esc(s.text)+'</div>'; }

  function eventHtml(e){
    const badges = e.flags.map(f => '<span class="badge '+esc(f.toLowerCase())+'">'+esc(f)+'</span>').join(' ');
    const cls = e.flags.map(f=>f.toLowerCase()).join(' ');
    const ph = e.phase != null ? '<span class="phase-tag p'+e.phase+'">P'+e.phase+' '+esc(e.phaseName||'')+'</span>' : '';
    const dur = e.durationMs != null ? '<span class="dur">'+e.durationMs+'ms</span>' : '';
    return '<div class="event '+cls+'" data-flags="'+esc(e.flags.join(','))+'" data-phase="'+esc(e.phase==null?'none':e.phase)+'" data-text="'+esc((e.summary+' '+e.actor+' '+(e.detail||'')).toLowerCase())+'">'+
      '<div class="ev-head"><time>'+esc(e.date.slice(5))+' '+esc(e.time)+'</time>'+ph+dur+'<span class="badges">'+badges+'</span></div>'+
      '<div class="ev-body"><code class="actor">'+esc(e.actor)+'</code><span class="summary">'+esc(e.summary)+'</span></div>'+
      '<div class="ev-output">'+ e.detail + (e.detail ? '<button class="toggle" onclick="this.nextElementSibling.classList.toggle(\\'open\\');this.textContent=this.nextElementSibling.classList.contains(\\'open\\')?\\'收起▴\\':\\'展开详情▾\\'">展开详情▾</button><div class="detail"><pre>'+esc(JSON.stringify(e.raw,null,2))+'</pre></div>' : '') +'</div>'+
    '</div>';
  }

  function render(){
    let html='';
    for (const e of DATA.events){
      const seps=sepByIdx[e.globalSeq-1];
      if (seps && seps.length) html+='<div class="sep-group">'+seps.map(sepHtml).join('')+'</div>';
      html+=eventHtml(e);
    }
    tl.innerHTML=html;
  }

  // 过滤器构建
  function buildFilters(){
    const phases=[...new Set(DATA.events.map(e=>e.phase))].filter(p=>p!=null).sort((a,b)=>a-b);
    const flags=[...new Set(DATA.events.flatMap(e=>e.flags))].sort();
    document.getElementById('phase-filters').innerHTML=phases.map(p=>'<label><input type="checkbox" data-filter="phase" value="'+p+'"> P'+p+'</label>').join('');
    document.getElementById('flag-filters').innerHTML=flags.map(f=>'<label><input type="checkbox" data-filter="flag" value="'+esc(f)+'"> '+esc(f)+'</label>').join('');
  }

  function apply(){
    const q=document.getElementById('search').value.toLowerCase().trim();
    const sel={phase:[],flag:[]};
    document.querySelectorAll('input[data-filter]').forEach(i=>{ if(i.checked) sel[i.dataset.filter].push(i.value); });
    tl.querySelectorAll('.event').forEach(el=>{
      const okPhase=!sel.phase.length||sel.phase.includes(el.dataset.phase);
      const evFlags=(el.dataset.flags||'').split(',');
      const okFlag=!sel.flag.length||sel.flag.some(f=>evFlags.includes(f));
      const okText=!q||el.dataset.text.includes(q);
      el.style.display=(okPhase&&okFlag&&okText)?'':'none';
    });
    tl.querySelectorAll('.sep').forEach(el=>el.style.display='');
  }

  document.getElementById('search').addEventListener('input',apply);
  document.querySelectorAll('input[data-filter]').forEach(i=>i.addEventListener('change',apply));
  document.getElementById('reset').addEventListener('click',()=>{
    document.getElementById('search').value='';
    document.querySelectorAll('input[data-filter]').forEach(i=>i.checked=false);
    apply();
  });
  document.getElementById('theme-toggle').addEventListener('click',()=>{
    const cur=document.documentElement.getAttribute('data-theme');
    const next=cur==='dark'?'light':'dark';
    document.documentElement.setAttribute('data-theme',next);
    localStorage.setItem('replay-theme',next);
  });
  if(localStorage.getItem('replay-theme')==='dark')document.documentElement.setAttribute('data-theme','dark');

  document.getElementById('issues').innerHTML=DATA.issues.length?DATA.issues.map(i=>
    '<details class="issue '+esc(i.level)+'"'+(i.level==='P0'?' open':'')+'><summary>'+esc(i.level)+' · '+esc(i.title)+'</summary><p><b>证据：</b>'+esc(i.evidence)+'</p><p><b>建议：</b>'+esc(i.suggestion)+'</p></details>'
  ).join(''):'<p>未发现明显问题</p>';

  buildFilters();render();apply();
})();
</script>
</body>
</html>`
}

/** HTML 文本转义 */
function esc (v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * 生成事件的"格式化输出"HTML（默认展示的关键项）。
 * @param {NormalizedEvent} ev
 * @returns {string}
 */
function formatDetailHtml (ev) {
  const d = ev.data || {}
  const out = []
  if (Array.isArray(d.warnings) && d.warnings.length) {
    out.push('<b>警告：</b><ol>' + d.warnings.map(w => `<li>${esc(String(w).slice(0, DETAIL_TRUNCATE_CHARS))}</li>`).join('') + '</ol>')
  }
  if (d.advanceCommand) out.push(`<b>推进命令：</b><code>${esc(d.advanceCommand)}</code><br>`)
  if (d.nextAgent) out.push(`<b>下一步 Agent：</b><code>${esc(d.nextAgent)}</code><br>`)
  if (d.action) out.push(`<b>动作：</b>${esc(d.action)}<br>`)
  if (d.method) out.push(`<b>方法：</b>${esc(d.method)}<br>`)
  if (d.diff && d.diff.phase) out.push(`<b>相位：</b>${esc(d.diff.phase.from != null ? d.diff.phase.from : '∅')} → ${esc(d.diff.phase.to)}<br>`)
  if (d.error) out.push(`<b>错误：</b><span style="color:#dc2626">${esc(String(d.error).slice(0, DETAIL_TRUNCATE_CHARS))}</span><br>`)
  return out.join('')
}

// ─── CLI ─────────────────────────────────────────────────────────

/**
 * CLI 入口：解析参数 → ingest → project → render → 输出。
 * @param {string[]} argv
 */
function main (argv) {
  const args = argv.slice(2)
  const flagValue = (name) => {
    const eq = args.find(a => a.startsWith(`--${name}=`))
    if (eq) return eq.slice(`--${name}=`.length)
    const i = args.indexOf(`--${name}`)
    return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null
  }
  const input = args.find(a => !a.startsWith('--'))
  const format = flagValue('format') || 'md'
  const out = flagValue('out')

  if (!input || !['md', 'html'].includes(format)) {
    console.error(JSON.stringify({
      error: '用法: node debug-visualize.js <debug.jsonl> [--format=md|html] [--out=<file>]',
      example: '  node debug-visualize.js debug.jsonl --format=html --out replay.html'
    }, null, 2))
    process.exit(1)
  }

  const ingested = ingest(input)
  const model = project(ingested)
  const content = format === 'html' ? renderHtml(model) : renderMarkdown(model)

  if (out) {
    const outPath = path.resolve(out)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, content, 'utf-8')
    console.log(JSON.stringify({ ok: true, format, events: model.events.length, sessions: model.sessions.length, written: outPath }, null, 2))
  } else {
    process.stdout.write(content)
  }
}

module.exports = { ingest, project, renderMarkdown, renderHtml, normalize, deriveFlags, summarize, splitSessions, formatDuration }

if (require.main === module) main(process.argv)
