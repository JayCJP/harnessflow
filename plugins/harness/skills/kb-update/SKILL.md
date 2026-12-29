---
name: "kb-update"
description: "任务完成后增量同步端层代码知识库（.docs/llm-knowledge/frontend/ 或 backend/）并生成结构化代码更改总结。通过轻量脚本 kb-update.cjs 自动探测端层、采集 git diff、匹配受影响域、检测配置漂移与待归档原型文档，再由 AI 更新该端层的 domains/<id>.md、rules.md、glossary.md、kb.json 与 changelog.md。触发词：更新知识库、kb-update、同步知识库、代码更改总结"
---

# kb-update — 端层知识库增量同步与代码更改总结

在代码审查通过后、Git 提交前执行，针对 `.docs/llm-knowledge/<layer>/`（`frontend/`、`backend/`）完成三件事：**精准更新受影响域文档**、**同步规则/业务术语变化**、**沉淀结构化代码更改总结**。

## 职责边界

- **脚本（`./kb-update.cjs`）**：只做确定性机械采集——自动探测 `.docs/llm-knowledge/<layer>/kb.json`（支持单端层与前后端多端层同仓）、`git diff` 并集（已提交 + 工作区 + 未跟踪，UTF-8 路径）、域路径匹配与健康检查、`unmatchedFiles` 识别、`configChanged` 漂移信号、待归档原型扫描。
- **AI**：阅读实际代码变更（`git diff` / 变更文件），完成语义提炼、文档更新与代码更改总结。

---

## 执行步骤

### Step 1: 采集变更清单与受影响域

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/kb-update/kb-update.cjs"                          # 自动探测 .docs/llm-knowledge/<layer>/kb.json
node "${CLAUDE_PLUGIN_ROOT}/skills/kb-update/kb-update.cjs" --layer=frontend         # 仅同步指定端层（frontend / backend）
node "${CLAUDE_PLUGIN_ROOT}/skills/kb-update/kb-update.cjs" <commitHash>             # 指定基线 commit（覆盖 kb.json 的 git.hash）
node "${CLAUDE_PLUGIN_ROOT}/skills/kb-update/kb-update.cjs" --kb-root=<path>         # 显式指定端层知识库根
```

> 多仓 Story：在 `repos.json` 的每个涉及变更的仓库根目录分别执行一次，逐仓同步。

解析输出 JSON：
- `mode === "single"`：单端层仓库，顶层即该端层报告（`layer` / `kbRoot` / `affectedDomains` 等）。
- `mode === "multi"`：前后端同仓（如同时存在 `frontend/` 与 `backend/`），遍历 `layers[]` 对每个有变更的端层分别执行 Step 2~5（无变更的端层直接跳过）。
- `mode === "none"`（未初始化容错）：不阻断主交付流程，如实告知用户「知识库未初始化，建议运行 `kb-init`」，并仍可按 Step 4 格式输出本次「代码更改总结」供交付参考。

每个端层报告的核心字段：
- `layer` / `kbRoot` / `indexPath`：当前端层名称与知识库根路径（后续写入均以此 `kbRoot` 为根）
- `changedFiles` / `affectedDomains`：本次命中的业务域与具体改动文件
- `unmatchedFiles`：本端层 `sourceRoot` 内未归属任何已知域的新增/改动文件（判断是否扩充某域 `paths` 或新增域）
- `configChanged`：变更的工程配置文件（`package.json` / `tsconfig.json` / `eslint*` / `vite.config*` / `go.mod` / `pom.xml` 等）
- `designDocs`：尚未归档的原型分析文档（`targetDomain` 非空直接归档；为 `null` 时可参考 `suggestedDomain`）
- `warnings` / `errors`：非阻断提示（如域路径失效、域文档缺失）需如实转述并优先顺手修复

### Step 2: 增量更新受影响域文档（基于 `<kbRoot>`）

读取本次变更的 `git diff`（或精读变更文件），对每个 `affectedDomains` 更新 `<kbRoot>/domains/<id>.md`（保持 ≤150 行）：
1. **同步需求→代码地图（§3）**：新增/重命名/删除的页面、组件、API、Store/Service 及时反映，移除已失效路径。
2. **同步业务流与不变量（§1~§2）**：若本次需求调整了业务规则、状态流转、权限或端侧契约，直接更新对应条文；跨业务域的新术语同步更新 `<kbRoot>/glossary.md`。
3. **沉淀踩坑与架构决策（§4）**：若本次修复了高发 Bug、审查打回项或引入非显而易见的设计取舍，提炼为 1~2 行防回归条目写入 §4。
4. **保护人工补充**：只读 `<kbRoot>/domains/<id>.custom.md` 与 `<kbRoot>/custom/<id>/*.md`，**绝不修改或覆盖**。
5. **处理 `unmatchedFiles`**：若新增了独立业务模块，在 `<kbRoot>/kb.json` 注册新域并创建 `<kbRoot>/domains/<new-id>.md`；若属已有域的新文件/目录，补充到该域 `paths[]`（使用仓库根相对正斜杠路径）。

**完成标准**：所有受影响域的 `domains/<id>.md` 与最新代码事实一致，无过期路径，单文件 ≤150 行。

### Step 3: 规则漂移检查（仅 `configChanged` 非空时）

仅当 `configChanged` 非空时，读取变更的配置文件：
- 仅在**核心命令、技术选型角色、Must/Never 强约束或架构边界**发生实质变化时更新 `<kbRoot>/rules.md`（保持 ≤80 行）。
- 普通 patch 版本升级或无关配置改动跳过，避免噪声污染 800 字符自动注入预算。

### Step 4: 写入结构化「代码更改总结」（`changelog.md`）并更新 `kb.json`

1. 在 `<kbRoot>/changelog.md` **顶部倒序追加**本次变更摘要（每条 ≤10 行，保留最近 30 条）：

```markdown
## YYYY-MM-DD | <StoryId 或简短标题> | <涉及域列表>
- **类型**：feat / fix / refactor | **基线→当前**：`<lastHash前7位>..<currentHash前7位>`
- **业务变更**：解决什么业务需求或线上缺陷，改变了哪条业务规则/交互口径
- **代码与契约影响**：关键改动文件、新增/变更的 API/Store/公共组件契约、是否影响跨端或其他模块
- **经验与决策沉淀**：已写入 `domains/<id>.md`（或 `rules.md` / `glossary.md`）的踩坑、不变量或架构决策；若无则写「无新增约束」
```

2. 更新 `<kbRoot>/kb.json`：
   - `git.hash` = `currentHash`，`git.updatedAt` = 今天日期（`YYYY-MM-DD`）。
   - 修复 `warnings` 中指出的已失效 `entryFiles` / `paths` 或缺失域文档。

### Step 5: 归档原型设计文档（有有效 `designDocs` 时）

对 `designDocs` 中待归档的条目：
1. 若 `targetDomain` 非空，创建 `targetDir`（`<kbRoot>/design/<domain>/`），复制 `sourcePath` 到 `<kbRoot>/<targetPath>`；在 `<kbRoot>/kb.json` 的 `designDocs[]` 追加去重登记（`{ storyId, domain, title, prototypeUrl, path, archivedAt }`），并在 `<kbRoot>/domains/<domain>.md §5` 追加链接。
2. 若 `targetDomain` 为 `null`：优先参考 `suggestedDomain` 并结合 `affectedDomains` 与 `kb.json` 判定唯一归属域后按步骤 1 归档；无法唯一判定时跳过并保留 warning 提醒用户。

---

## 容错约定

- 知识库更新失败**不阻断** Git 提交与 MR 流程，记录原因并在交付契约标记 `kbUpdated: false`。
- 若本机无法运行 `kb-update.cjs`，直接执行 `git status --short` + `git diff --name-only HEAD` 获取变更文件并按 `.docs/llm-knowledge/<layer>/kb.json` 完成等价同步。
- 完成后向调用方输出简洁摘要：同步的端层、更新的域文档、是否刷新 `rules.md`、本次「代码更改总结」核心条目与 `warnings`（如有）。
