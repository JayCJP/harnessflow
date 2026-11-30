# 技术栈与编码风格：初始化 → 消费 → 更新 全链路方案

> 状态：待评审 | 提出于 2026-11-30 | 关联实现：`plugins/harness/skills/kb-init`、`kb-query`、`kb-update`、`scripts/services/prompt-builder.js`
>
> 与 [KB_DESIGN_知识库设计调研与优化参考.md](./KB_DESIGN_知识库设计调研与优化参考.md) 的分工：
> KB_DESIGN 管**检索与治理**（时序有效性、过期标记、向量检索、评估闭环）；
> 本文管**技术栈 / 编码规范的生成、消费、更新**这条纵向链路。两者不重叠，实施时以本文为准。

---

## 〇、问题陈述

目标：**让流水线里的每个 Agent 知道当前项目的技术栈与编码风格，而不是每次 spawn 重新从 `package.json` 里猜。**

现状验证结论（2026-11-30 实测）：

| 环节 | 现状 | 结论 |
|------|------|------|
| 生成 | `kb-init.cjs:214` 能扫出规范来源清单，`common/conventions.md` 只有 `<TODO>` 骨架 | 半成品 |
| 技术栈 | `SKILL.md:81` 一句「技术栈表」，`overview.template.md` 无此章节 | 无落点 |
| 消费 | 全仓 grep `conventions.md`：kb-init 自身 4 处，kb-query / prompt-builder / gen-project-docs **均 0 处** | 生成即遗忘 |
| 更新 | `kb-update` 只按 git diff 更新业务域文档 | 规范变更无人捕获 |

一句话：**当前知识库沉淀的是「业务怎么实现」，没有沉淀「这个项目怎么写代码」。**

---

## 一、设计原则

**脚本抽「事实」，AI 写「解释」，prompt 只注入「摘要」，kb-update 管「漂移」。**

- 事实层（版本号、缩进、引号、命令、别名）必须可复现：同一项目跑两次结果一致。
- 解释层（为什么选这个框架、哪些约束不可动）才用 AI。
- 两者物理隔离在同一个 Markdown 文件的不同区块里，避免出现第二信源。

---

## 二、产物设计：两个文件，双层结构

新增 `common/stack.md`；`common/conventions.md` 保留但升级为双层。

上层是机器可读摘要，**脚本单写、AI 不改**；下层是 AI / 人写的解释，用现有 `CUSTOM` 区块隔离。

### 2.1 `common/stack.md`

```markdown
# 技术栈

<!-- SUMMARY:START -->
- 语言/运行时: TypeScript 5.4 / Node 20.11 (engines)
- 框架: Vue 3.4 (Options API 为主) + Vite 5
- UI/样式: Element Plus 2.7 / SCSS + BEM
- 状态: Pinia 2.1 | 测试: Vitest 1.6 | 包管理: pnpm 9 (pnpm-lock.yaml)
- 关键命令: dev=vite | lint=eslint src --ext .ts,.vue | test=vitest run
- 路径别名: @ -> src
<!-- SUMMARY:END -->

## 详细说明

<!-- CUSTOM:START -->
### 选型原因
### 不可动的约束
### 升级注意事项
<!-- CUSTOM:END -->
```

### 2.2 `common/conventions.md`（改造既有文件）

```markdown
# 编码规范

<!-- SUMMARY:START -->
- 缩进 2 空格；单引号；无分号（.editorconfig + eslint）
- 行宽 120；Vue 组件 PascalCase；hooks 以 use 开头；常量 UPPER_SNAKE_CASE
- 注释：函数级 JSDoc，必须含 @param / @returns
- 目录：views/<domain>/、api/<domain>.ts、components/<domain>/
- 禁止：隐式 any；模板内 if 条件 > 2 个（改用 computed）
<!-- SUMMARY:END -->

## 规范来源
| 来源 | 类型 | 抽取到什么 |
|------|------|-----------|
| eslint.config.js | lint | indent/quotes/semi/max-len |
| tsconfig.json | build | strict=true, paths=@/* |

## 归纳规范（AI 补充不可机读的部分）

<!-- CUSTOM:START -->
### 命名约定
### 注释风格
### 目录归属
### 提交与分支纪律
<!-- CUSTOM:END -->
```

> **为什么用注释块而不是新建 `profile.json`**：加 JSON 等于同一事实写两处，必然漂移。
> SUMMARY 块由脚本单写，AI 只碰 CUSTOM 区，信源唯一。

---

## 三、第一段：初始化生成

改动文件：`plugins/harness/skills/kb-init/kb-init.cjs`

### 3.1 新增 `discoverTechStack()`（约 90 行，纯 fs，零依赖）

| 抽取项 | 取值来源 |
|--------|---------|
| 语言 / 运行时 | `engines` / `.nvmrc` / `tsconfig.compilerOptions.target` / `pyproject.requires-python` / `go.mod` |
| 框架与版本 | `package.json` deps（vue/react/next/nest/express…）/ `requirements.txt` / `pom.xml` |
| 包管理器 | 锁文件优先：pnpm-lock > yarn.lock > package-lock > go.sum > poetry.lock |
| 构建 / 测试 / 样式 | 依赖名 + 配置文件存在性（vite/webpack/vitest/jest/sass/tailwind） |
| 关键命令 | `package.json#scripts` 中 dev / build / lint / test 的真实命令 |
| 路径别名 | `tsconfig.paths` / `vite.resolve.alias` / `jsconfig.json` |

### 3.2 升级 `discoverConventionSources()` → 返回 `{ sources, rules }`

**补来源**（当前只扫根目录 7 类，全部为 JS 生态）：

- `tsconfig.json` / `jsconfig.json`（别名、strict）
- `biome.json`、`.oxlintrc*`
- monorepo：`pnpm-workspace.yaml` / `lerna.json` / `turbo.json`
- `.github/workflows/*.yml`（抽 lint / test 命令）
- `commitlint.config.js` / `.gitmessage`
- 非 JS：`pyproject.toml`、`pom.xml`、`go.mod`
- monorepo 子包：再下探一层

**抽规则**（当前只报文件名，不解析内容）：

- eslint：`indent` / `quotes` / `semi` / `max-len`
- prettier：`semi` / `singleQuote` / `printWidth`
- editorconfig：`indent_style` / `indent_size` / `max_line_length`
- tsconfig：`strict` / `paths`

抽到写 SUMMARY，抽不到留空并标注「未配置」——**不要用 AI 猜**。

### 3.3 同批修掉实测缺陷（均为几十行内）

| 缺陷 | 证据 | 修法 |
|------|------|------|
| plugin 在自身根目录域为 0 | `kb-init.cjs:71-79` 只找 `plugins/<子目录>`；实测在 `plugins/harness/` 跑 `--dry-run` 得 `"domains": []` | 先判 cwd 有 `plugin.json` / `agents/`+`scripts/` 则 `source_root="."` |
| 域为 0 仍报「完成」 | 实测退出码 0、打印「创建 11」 | 0 域 → 非零退出 + 提示 `--project-type` |
| backend / library 模板是假象 | `selectTemplates` 声明 8 个，实测只落 6 个 | 补 `templates/backend`、`templates/library` 两套（各 2-3 个空模板），或从 `selectTemplates` 删除 |
| `--force` 冲掉 AI 内容 | `kb-init.cjs:370` 整文件重写 `conventions.md` | 只重写 SUMMARY 块，保留 CUSTOM 区 |
| overview 缺「技术栈 / 域地图」 | 模板无此章节，但 `SKILL.md:81` 与 `kb-query` L1 都要求 | 模板补两节；技术栈节只放**指向 stack.md 的链接**，不复制内容 |

### 3.4 新增收尾自检

校验五件套：`.profile.yaml` / `overview.md` / `meta.yaml` / `common/stack.md` / `common/conventions.md`。
缺件输出 `missing[]` 并以非零退出。

> 原因：kb-init 从不生成 `overview.md` 与 `meta.yaml`（交由 AI Step 3/5）。AI 跳过就得到空壳，
> 而下游只报「meta.yaml 不存在，请先运行 kb-init」，会被误读为「从未初始化」。

---

## 四、第二段：使用消费

### 4.1 为什么只能走 prompt 注入

`agents/前端开发工程师.md:20` 现在写「不预设框架，先读 `package.json` 确认实际技术栈」——
每个 Agent 每个 Story 都重新发现一次，正是最贵的冗余。agent `.md` 是静态文件，无法随项目变化，
因此**唯一可行落点是 agentPrompt**。

### 4.2 新增 `scripts/lib/kb-profile.js`（约 70 行，零依赖）

职责刻意收窄：

1. 定位 KB root（前端带端层 / 其它扁平）
2. 正则抠 `stack.md` 与 `conventions.md` 的 `SUMMARY` 块
3. 返回字符串数组；找不到 KB 或无 SUMMARY → `null`

**不做扫描**（扫描只属于 kb-init），避免形成第二份探测实现。
调用方拿到 `null` 时静默跳过 —— 未初始化知识库的项目不能被卡流程。

> **已知的有限重复**：KB root 定位逻辑在 `kb-update.cjs`、`gen-docs.cjs` 里已各有一份。
> 它们必须自包含（Skill 要能单独复制到别的项目），不能 require 插件 `lib/`，这份重复无法消除。
> 边界：skill 侧「扫描 + 判定」，lib 侧「只读摘要」。

### 4.3 改 `prompt-builder.js`（`buildAgentPrompt` 的 promptLines 数组，约 25 行）

```js
const profileSection = buildProjectProfileSection(targetPhase) // 插在「约束」之前
```

| Phase | 注入内容 | 预算 |
|-------|---------|------|
| 0 / 1 | 一行路径：`项目技术栈与规范见 .docs/.../common/stack.md` | ~80 字 |
| 2 / 3 | SUMMARY 全文（技术栈 + 编码规范各 5-6 条） | **≤ 800 字** |
| 4 / 5 / 6 | 不注入 | 0 |

**注意**：Phase 2 是 batch 级多次 spawn，每批都会带这一段。必须硬截断 800 字，
并在单进程内做内存缓存（同一 Story 多次读盘只发生一次）。

**不改 spawn 契约、不改 dispatch 输出结构**，只是在既有 promptLines 里加一段文本。

### 4.4 补位：`kb-query` 增加模式 E

L3 模式表加一行「E-技术栈/规范问答」→ 加载 `common/stack.md` + `common/conventions.md`。
让 Agent 在「这个库能不能用」「这种写法合规吗」时能主动检索，而不只依赖 prompt 一次性下发。

---

## 五、第三段：更新信息

技术栈与规范**变得慢但影响面最大**，靠「记得手动改」必然失效。做法是把漂移做成可检测事实。

1. `kb-init` 在 `meta.yaml` 写 `profile_sources`：每个来源文件的 sha1 短指纹 + 时间戳。
2. `kb-update.cjs` 每次运行重算指纹，输出 `profileDrift: { changed: [], added: [], removed: [] }`。
3. `kb-update/SKILL.md` Step 2 增加分支：`profileDrift` 非空 → **重抽 SUMMARY 块**
   （复用脚本能力，AI 只重写解释段），并把「技术栈变更」写进 `log.md`。
4. `start/references/phases/phase-4.md` 的「要点」表加一行：
   技术栈漂移时不得只更新业务域文档。

这样每个 Story 收尾自动对齐一次，无需用户额外操作。

---

## 六、落到 harness 流程的时序

| Phase | Agent | 读取 | 写入 |
|-------|-------|------|------|
| 初始化（一次性） | 用户 / AI | 项目配置 | kb-init 产物五件套 |
| 0 需求分析 | requirement-analyst | stack 路径（摘要不进 prompt） | — |
| 1 任务规划 | task-planner | 同上 | — |
| **2 开发** | frontend-developer | **stack + conventions 摘要** | 代码 |
| **3 审查** | code-reviewer | **同一份摘要** | code-review.json |
| 4 知识库更新 | release-assistant | `profileDrift` | 摘要块 + 业务域文档 |
| 5 提交 | release-assistant | — | git-submit.json |

**「开发与审查拿到同一份规范」是这条链路的核心收益** —— 现在审查 Agent 完全不知道项目编码风格，
只能凭通用经验挑刺，规范类问题大量漏检。

---

## 七、还可以补充的（按优先级）

### P0 —— 不做则链路仍断

1. **`overview.template.md` 补「域地图」章节**。`kb-query` L1 明确要求读它，模板里没有，
   全靠 AI 自创格式，L1 检索不稳定。
2. **`meta.yaml` 由脚本生成骨架**（domains + `git.hash` + 空 `entry_files`），AI 只补真实路径。
   现在完全手写，而 `kb-update.cjs:205` 与 `gen-docs.cjs:79-93` 都用正则解析 YAML，
   缩进一歪整条增量链路失配。
3. **补齐 `conventions.md` 的消费方**。当前全仓只有 kb-init 自己引用它，
   kb-query 0 处、prompt-builder 0 处、gen-project-docs 文档类型表也不含它 ——
   **不接通就是纯装饰**。

### P1

4. **多仓支持**：Story 有 `repos.json` 时，`stack.md` 按 `## <repo>` 分节
   （主仓一份 + 其余仓各一份）。否则跨仓 Story 拿到的是主仓技术栈。
5. **`kb-init` 收尾自检非零退出**（见 3.4）。
6. **`--force` 保留 CUSTOM 区**（见 3.3）。
7. **规范来源补 monorepo / CI / commitlint**（见 3.2）—— 成本低，覆盖「团队实际执行的规则」。

### P2

8. **非 JS 栈的规则抽取器**（Python / Java / Go）。当前 `inferProjectType` 认 backend，
   但 `discoverConventionSources` 全是 JS 生态文件。
9. **`agents/前端开发工程师.md:20` 措辞调整**为「优先读知识库 stack 摘要，缺失再读 package.json」，
   消除与新机制的重复发现。
10. **新鲜度提示**：SUMMARY 带生成时间，prompt 注入时若超过 90 天则附一句「可能过期」。

---

## 八、不做的事（沿用既有取舍）

- 不改主 Agent ↔ 子 Agent 的 spawn 约定：新增内容只是 `agentPrompt` 里的一段文本，
  不落盘传路径、不改 dispatch 输出契约。
- 不引入运行时依赖，不新增 JSON Schema（`profile_sources` 走 kb-update 现成的行级正则解析）。
- 不做 `async` 化 / 并发改造。
- 不为省 token 改动已有上下文注入（lessons / 契约 / Figma 保持原样）。

---

## 九、改动量预估

| 文件 | 性质 | 量 |
|------|------|-----|
| `skills/kb-init/kb-init.cjs` | 新增 3 函数 + 修 4 处 | +180 / -40 |
| `skills/kb-init/templates/common/stack.template.md` | 新建 | +25 |
| `skills/kb-init/templates/common/overview.template.md` | 补两节 | +20 |
| `skills/kb-init/templates/{backend,library}/` | 补齐 2 套 | +6 文件 |
| `scripts/lib/kb-profile.js` | 新建 | ~70 |
| `scripts/services/prompt-builder.js` | 加一段注入 | +30 |
| `skills/kb-query/SKILL.md` | 加模式 E | +5 |
| `skills/kb-update/{SKILL.md,kb-update.cjs}` | 漂移检测 | +60 |
| `scripts/__tests__/kb-profile.test.js` | 新建（临时目录 / 摘要抠取 / 缺 KB 返回 null） | ~80 |

---

## 十、实施建议：分两批

**第一批（链路可见效果）**
生成 + 消费：`discoverTechStack` → `stack.md` / `conventions.md` 双层 → `kb-profile.js` → prompt 注入 Phase 2/3。

**第二批（自愈与补漏）**
更新 + 补充项：`profileDrift` 检测 → 域地图模板 → meta 骨架生成 → 模板假象修复 → kb-query 模式 E。

每批结束跑 `npm test`（沙箱需在 require 前设 `CODEBUDDY_PROJECT_DIR` 与 `CLAUDE_PROJECT_DIR`），
`npm run lint` 保持零新增告警。功能变更后按仓库规范 `npm run version:bump -- <版本>` 升版本（8 处声明一次对齐）。

---

## 十一、待拍板

1. `stack.md` 独立成文件（本文推荐），还是并入 `overview.md`？独立便于 L3 高频检索，代价是多一个文件。
2. 编码规范里「个人/团队偏好」类（如工作区规则里的中文全名、冲突不解决）是否也沉淀进
   `conventions.md`？这类规则跨项目通用，进项目知识库会与全局 `~/.codebuddy/rules` 重复。
3. 第一批是否包含后端/库模板补齐（会多 6 个文件，但不做则 `selectTemplates` 继续报假模板）。
