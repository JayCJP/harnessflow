---
name: evolve
description: >
  Harness 流程复盘与诊断 —— 基于 e2e-state.json（history[]）、debug-replay.js（debug.jsonl）
  与 code-review.json 定位流程瓶颈、拦截记录与返工根因，输出结构化改进提案（只读，不自动改文件）。
---

# /evolve — Harness 流程复盘与诊断

## 职责边界

- **只读分析**：读取状态文件、调试回放与审查产物，输出诊断报告与修改提案，**不自动改文件**。
- **提案由用户确认后才落盘**。

## 诊断数据源

| 数据源 | 获取方式 | 关注信息 |
|---|---|---|
| 状态与流转历史 | 读 `.codebuddy/plans/<storyId>/e2e-state.json` | `phase`、`status`、`lastWarnings`、`history[]`（推进/暂停/恢复/回退/fix-loop 时间线） |
| 调试载荷回放 | `node "${CLAUDE_PLUGIN_ROOT}/scripts/audit/debug-replay.js" <storyId> [--phase N] [--kind hook_decision\|script_output\|method_output\|state_change] [--round N] [--card [seq]] [--verbose]` | 每次 `harness.js` 输出、门控 blockers、`guard.js` 拒绝详情、lint/范围审计原始细节（`--card` 可重建任意历史时刻状态摘要） |
| 审查与修复产物 | 读 `code-review.json`、`fix-request.json`、`scope-amendments.json` | BLOCKER 分布、修复轮次、范围外改动原因 |

## 四步复盘

1. **看时间线**：执行 `debug-replay.js <storyId>`（摘要视图优先，需下钻再加 `--verbose`）+ 读 `e2e-state.json` 的 `history[]`。
2. **查阻塞点**：用 `--kind hook_decision` 查 `guard.js` 拦截记录，用 `code-review.json` / `fix-request.json` 查返工根因。
3. **定位根因**：区分 Prompt/Agent 规范缺口、门控底线误伤或漏检、还是项目知识库过期。
4. **提出改进提案**：明确目标文件（`agents/*.md` / `skills/*/SKILL.md` / `policy.js` / `contracts.js` / `guard.js` / `prompt-builder.js`）与具体改法，交用户确认。
