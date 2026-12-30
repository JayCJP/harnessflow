# Phase 0 — 需求分析（`requirement-analyst`）

- **产出物**：`requirement-analysis.md`、`acceptance-criteria.json`、`open-questions.json`（条件：`prototypeRequired=true` 时必产 `prototype-analysis.md`；`fixbugs` 额外产 `bug-list.json` + `{标题}_bug分析报告.md`）。
- **门控底线**：
  - `prototype-analysis.md`：当 `story-info.json` 提供非空 `sources.prototypeUrls` 时（`gateChecks.prototypeRequired=true`），门控强校验其存在性并自动列入 Phase 0 `expectedOutputs`（仅提供 `figmaUrls` 时由 Phase 1 走 Figma 门控，不强制本文件）。
  - `acceptance-criteria.json`：`criteria` 非空，每条有唯一 `id` 与 `description`；`run` 模式要求非空 `featurePoints` 并使用 `coverage` 字段覆盖到真实 AC（或 `coverage: "deferred"` 附 `deferredReason`；误写 `status` 时门控会明确提示）。
  - `open-questions.json`：每项需有 `resolution` 建议稿。`blocking` 省略或 `true` 为阻塞项，必须经用户确认写入 `confirmation`（`guard.js` 禁止 Agent 手写 `confirmation`，须经 `harness.js confirm` 落账）；显式 `blocking: false` 为非阻塞项，不卡门控，默认按 `resolution` 建议稿推进（不伪造 `confirmation`）。
  - `bug-list.json`（仅 `fixbugs`）：非空时每项有 `bugId` / `title` / `status` / 合法 `category`；空数组 `[]` 时 `harness.js next` 自动返回 `terminal / no_bugs_matched` 并提示 `harness.js end`。
- **裁决投影**：`harness.js confirm` 落账后即刻将已确认裁决投影至 `requirement-analysis.md` 末尾（`advance 1` 推进时亦兜底同步非阻塞默认建议稿），并在 Phase 2/3 prompt 中自动内联供开发与审查对照（非阻塞项明确标注「默认建议稿，未经用户单独确认」）。
- **常见失败**：建流前漏写 `story-info.json` 导致原型/Figma 判定失准时，执行 `harness.js refresh-input <storyId> [--input <file>] [--figma]` 回填。
