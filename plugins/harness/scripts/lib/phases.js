/**
 * phases.js — 5-Phase 核心流水线定义与 Phase→Agent 映射（唯一信源）
 *
 * 主流程（0~4 + 终态 5）:
 *   0 需求分析 → 1 任务规划 → 2 代码开发 → 3 代码审查 → 4 交付收尾（KB更新 + Git提交 + 建MR）→ 5 已完成
 * 云端部署剥离为独立按需操作，不再占用状态机槽位。
 *
 * @module phases
 */

const { ARTIFACT } = require('./artifacts')

const PHASE_SLUGS = [
  'requirement_analysis', // 0
  'task_planning',        // 1
  'development',          // 2
  'code_review',          // 3
  'delivery',             // 4 — 知识库增量更新 + Git 提交 + 创建 MR
  'completed'             // 5 — 终态
]

const MAX_PHASE = PHASE_SLUGS.length - 1
const TERMINAL_PHASE = MAX_PHASE

const PHASE_NAMES = [
  '需求分析',   // 0
  '任务规划',   // 1
  '代码开发',   // 2
  '代码审查',   // 3
  '交付收尾',   // 4
  '工作流完成'  // 5
]

const PHASE_ARTIFACTS = {
  0: {
    artifacts: [
      { fileName: ARTIFACT.REQUIREMENT_ANALYSIS, description: '需求分析文档', contract: false },
      { fileName: ARTIFACT.ACCEPTANCE_CRITERIA, description: '验收标准契约', contract: true },
      { fileName: ARTIFACT.OPEN_QUESTIONS, description: '待确认项契约', contract: true },
      { fileName: ARTIFACT.PROTOTYPE_ANALYSIS, description: '原型分析文档（有原型链接时产出）', contract: false, optional: true, requiredWhen: 'prototypeRequired' },
      { fileName: ARTIFACT.BUG_LIST, description: '缺陷清单契约（仅 fixbugs 模式）', contract: true, optional: true }
    ]
  },
  1: {
    artifacts: [
      { fileName: ARTIFACT.TASK_DAG_DOC, description: '任务 DAG 文档', contract: false },
      { fileName: ARTIFACT.TASK_DAG_JSON, description: '任务 DAG 契约', contract: true },
      { fileName: ARTIFACT.FIGMA_FRAME_INVENTORY, description: 'Figma Frame 清单（有 Figma 设计稿时产出）', contract: true, optional: true, requiredWhen: 'hasFigmaDesign' }
    ]
  },
  2: {
    artifacts: [{ fileName: null, description: '代码变更（git diff）', contract: false }]
  },
  3: {
    artifacts: [{ fileName: ARTIFACT.CODE_REVIEW, description: '代码审查结构化数据（含 AC 逐条核对结论）', contract: true }]
  },
  4: {
    artifacts: [{ fileName: ARTIFACT.GIT_SUBMIT, description: '交付收尾契约（kbUpdated / commitHash / branch / mrUrl / targetBranch）', contract: true }]
  }
}

const PHASE_AGENTS = {
  0: {
    agent: 'requirement-analyst',
    label: '需求分析师',
    instruction: '读取 story-input.json，产出需求分析文档、可测试的验收标准和待确认问题（fixbugs 模式先做 Bug 分析）'
  },
  1: {
    agent: 'task-planner',
    label: '任务规划师',
    instruction: '基于 Phase 0 产出物拆解可并行的任务 DAG，在 task-dag.json 的 files[] 列全待修改文件（有设计稿时同步产出 figma-frame-inventory.json）'
  },
  2: {
    agent: 'frontend-developer',
    label: '前端开发工程师',
    instruction: '按 task-dag.json 的批次执行开发任务；同 batch 可并行，batch 之间串行'
  },
  3: {
    agent: 'code-reviewer',
    label: '代码审查师',
    instruction: '审查本 Story 的代码变更（git diff），逐条核对 acceptance-criteria.json，未通过的 AC 按 BLOCKER 记入 issues[]；存在 fix-request.json 时做修复回路复查'
  },
  4: {
    agent: 'release-assistant',
    label: '发布助手',
    instruction: '先调用 kb-update 增量更新知识库，再经用户确认后执行 git add + commit + push 开发分支、创建 MR 到 dev，并产出 git-submit.json（可附 kbUpdated 标记）。本 Phase 完成后主流程即结束'
  }
}

function getPhaseAgent (phase) {
  return PHASE_AGENTS[phase] || null
}

function getPhaseName (phaseNum) {
  if (Number.isInteger(phaseNum) && phaseNum >= TERMINAL_PHASE) return PHASE_NAMES[TERMINAL_PHASE]
  return PHASE_NAMES[phaseNum] || '未知'
}

module.exports = {
  PHASE_SLUGS,
  MAX_PHASE,
  TERMINAL_PHASE,
  PHASE_NAMES,
  PHASE_ARTIFACTS,
  PHASE_AGENTS,
  getPhaseAgent,
  getPhaseName
}
