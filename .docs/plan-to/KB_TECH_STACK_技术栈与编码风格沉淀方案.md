# 技术栈与编码风格：初始化 → 消费 → 更新 全链路方案

> 状态：已评审（2026-11-30，7 处修正 R1-R7 已并入正文，见「〇之二、评审修订记录」）| 提出于 2026-11-30 | 关联实现：`plugins/harness/skills/kb-init`、`kb-query`、`kb-update`、`scripts/services/prompt-builder.js`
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

## 〇之二、评审修订记录（2026-11-30）

实现前对照既有代码逐条验证，发现 7 处方案缺陷，修正如下（正文已按修正版改写）：

| # | 原方案问题 | 验证证据 | 修正 |
|---|-----------|---------|------|
| R1 | 3.4「收尾自检五件套」逻辑不成立：`overview.md` / `meta.yaml` 由 AI 在脚本**之后**生成，脚本末尾自检必然失败 | kb-init 现不生成这两文件（Step 3/5 交给 AI） | 脚本只自检自身产物；`overview.md` / `meta.yaml` 骨架改为脚本直接生成（见 3.4） |
| R2 | 「指纹写进 meta.yaml」不成立：`kb-update.cjs` 从不写 meta.yaml（`git.hash` 也是 AI 写的），kb-init 也不生成 meta.yaml | grep `kb-update.cjs` 无 writeFile；`git.hash` 仅被解析 | kb-init 提供 `--refresh-profile` 子命令：重抽 SUMMARY 与旧值 diff。扫描逻辑只在 kb-init 一处，不复制到 kb-update（见五） |
| R3 | SUMMARY 示例混入 AI 判断（「Options API 为主」），违背「脚本单写」原则 | — | SUMMARY 只放脚本事实；判断性内容归 CUSTOM 区 |
| R4 | 规则抽取对 JS 配置无效：本仓库 `eslint.config.js` 就是 `neostandard` 共享配置，正则抽不到规则值，会误报 | `plugins/harness/eslint.config.js` 内容为 flat config + neostandard | 只解析 JSON/INI；JS 配置只记录「引用的共享基座 + 显式关闭的规则」；抽不到写「未能静态解析」，**禁止**写「未配置」（见 3.2） |
| R5 | `scripts/lib/kb-profile.js` 会成为第三份 KB root 定位，而 `scripts/services/context-refresh.js:459` 已有一份且已是多仓遍历 | grep `llm-knowledge` 命中 context-refresh | 抽成共享函数两处共用；多仓按「各仓读各自知识库」实现，**替代**原「stack.md 按 `## <repo>` 分节」的设计——各仓技术栈不同，分节本身是错的（见 4.2） |
| R6 | 「0 域非零退出」是事前硬拦，空项目/空库是合法场景 | — | 改为 warning + JSON `warnings` 字段，不阻断（见 3.3） |
| R7 | `common/overview.template.md` 标题是「<域名> — 模块总览」，是**域级**模板；`kb-query` L1 读的是 KB 根的**顶层** `overview.md`，kb-init Step 3 却让 AI 拿域级模板生成顶层文档 | 模板内容 vs kb-query SKILL L1 描述 | 顶层 `overview.md` 改由脚本生成骨架：域地图（DOMAINS 块）的域列按真实目录产出，关键词列留给 AI（见 3.4） |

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
- 框架: vue ^3.4.21 | 路由: vue-router ^4.2.0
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

> R3 修正：SUMMARY 只放**脚本事实**（版本 range 原样、命令原文、配置值）。
> 判断性内容（如「以 Options API 为主」「SCSS + BEM」这类观察）归 CUSTOM 区 —— 脚本单写才可信。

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

R4 修正 —— **只解析 JSON / INI 这类可确定性解析的格式**（`.eslintrc.json`、`.prettierrc`、`.editorconfig`、`tsconfig.json`、`biome.json`）。
JS 形式的配置（`eslint.config.js`、`.eslintrc.js`、flat config）是可执行代码，规则值无法静态求值（如本插件自己的 `eslint.config.js` 就是 `neostandard` 共享配置）——这类文件只记录两项确定性事实：

- 「引用了哪个共享基座」（require/import 与 extends 的配置包名）
- 「显式关闭了哪些规则」（`rule: 'off'` 语义无歧义）

抽不到时如实写「未能静态解析」，**禁止写「未配置」** —— 抽不到只说明无法静态解析，不代表项目没有这条规范；猜出来的规则比没有规则更危险。

### 3.3 同批修掉实测缺陷（均为几十行内）

| 缺陷 | 证据 | 修法 |
|------|------|------|
| plugin 在自身根目录域为 0 | `kb-init.cjs:71-79` 只找 `plugins/<子目录>`；实测在 `plugins/harness/` 跑 `--dry-run` 得 `"domains": []` | 先判 cwd 有 `plugin.json` / `.claude-plugin`+`agents/` 则 `source_root="."` |
| 域为 0 仍报「完成」 | 实测退出码 0、打印「创建 11」 | R6 修正：0 域 → `warnings` 字段 + stderr 提示 `--project-type`，**不阻断**（空项目/空库是合法场景） |
| backend / library 模板是假象 | `selectTemplates` 声明 8 个，实测只落 6 个 | 补 `templates/backend`、`templates/library` 两套（各 2-3 个空模板）；运行时再加一道「声明的模板文件缺失 → warning」检查，让假象不可能再静默 |
| `--force` 冲掉 AI 内容 | `kb-init.cjs:370` 整文件重写 `conventions.md` | 对 AI 协作文档（overview / stack / conventions）改为**块级合并**：`--force` 也只重写脚本块，CUSTOM 区任何情况下不冲掉 |
| overview 缺「技术栈 / 域地图」 | 模板无此章节，但 `SKILL.md:81` 与 `kb-query` L1 都要求 | R7 修正：顶层 `overview.md` 由脚本生成骨架（见 3.4）；域级 `common/overview.template.md` 保持域级用途不动 |

### 3.4 新增：脚本直接生成三个骨架 + 收尾自检

R1/R7 修正后，kb-init 的产物从「目录 + 空 README」升级为「可直接消费的骨架」：

| 文件 | 生成方式 | 脚本块（重跑时重写） | AI/人工维护区 |
|------|---------|---------------------|--------------|
| `overview.md`（顶层） | 脚本生成骨架 | `DOMAINS` 块 = 域地图表，域列按真实目录产出，**重跑时沿用旧表的关键词列** | `CUSTOM` 块 = 项目定位、关键设计决策；关键词列留给 AI 填 |
| `common/stack.md` | 脚本生成骨架 | `SUMMARY` 块 = 技术栈事实 | `CUSTOM` 块 = 选型原因 / 不可动约束 / 升级注意 |
| `common/conventions.md` | 脚本生成骨架 | `SUMMARY` 块 = 可机读规则；`SOURCES` 块 = 规范来源表 | `CUSTOM` 块 = 归纳规范（旧版文件的 CUSTOM 内容迁移保留） |
| `meta.yaml` | 脚本生成骨架（仅不存在时） | —（entry_files 属 AI，不覆盖） | `entry_files[]` / `description` 由 AI 填，格式须兼容 `kb-update.cjs` / `gen-docs.cjs` 的行级正则解析 |

**收尾自检（R1 修正）**：脚本只校验**自己负责落盘**的产物（`.profile.yaml` / `overview.md` / `meta.yaml` 骨架 / `common/stack.md` / `common/conventions.md` / 模板），缺件 = 写入失败，非零退出并输出 `missing[]`。
不对「AI 之后填了什么」做事前校验 —— 那是消费侧（kb-profile / kb-update）的事后审计职责：找不到 SUMMARY 块时如实回报「知识库未初始化或不完整」。

> 原因：kb-init v2 把 `overview.md` 与 `meta.yaml` 完全交给 AI（Step 3/5），AI 跳过就得到空壳，
> 而下游只报「meta.yaml 不存在，请先运行 kb-init」，会被误读为「从未初始化」。

---

## 四、第二段：使用消费

### 4.1 为什么只能走 prompt 注入

`agents/前端开发工程师.md:20` 现在写「不预设框架，先读 `package.json` 确认实际技术栈」——
每个 Agent 每个 Story 都重新发现一次，正是最贵的冗余。agent `.md` 是静态文件，无法随项目变化，
因此**唯一可行落点是 agentPrompt**。

### 4.2 新增 `scripts/lib/kb-profile.js`（约 90 行，零依赖）

R5 修正后职责：

1. **`resolveKbRoot(repoRoot, markers)`** —— KB root 定位共享函数（扁平优先，再扫一层端层目录，按 marker 文件命中判定）。**`context-refresh.js:459` 的 evidenceKbRefresh 改为调用它**，消除 scripts/ 内部的第二份实现，kb-profile 不是第三份而是收敛点。
2. 遍历 `repos.json` 的每个仓，逐仓正则抠 `stack.md` 与 `conventions.md` 的 `SUMMARY` 块 —— **多仓按「各仓读各自知识库」实现**（各仓技术栈与规范本就不同）。
3. `buildProfileSection(storyId, phase)` 返回注入行数组；未初始化知识库的仓静默跳过 —— 不能被卡流程。

**不做扫描**（扫描只属于 kb-init），避免形成第二份探测实现。

> **仍存在的重复（如实声明）**：KB root 定位在 `kb-update.cjs`、`gen-docs.cjs` 里各有一份。
> 它们是 Skill 自包含脚本（要能单独复制到别的项目），不能 require 插件 `lib/`，这份重复无法消除。
> 边界：skill 侧「扫描 + 判定」，lib 侧「只读摘要」，context-refresh 与 kb-profile 共享 lib 侧这一份。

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

技术栈与规范**变得慢但影响面最大**，靠「记得手动改」必然失效。R2 修正后不做「指纹 + meta.yaml」
（kb-update 从不写 meta.yaml，kb-init 也不生成它，指纹无处可放也无人维护），改为
**`kb-init.cjs --refresh-profile` 子命令**：

1. 重跑 `discoverTechStack()` 与规则抽取（扫描逻辑**只在 kb-init 一处**，kb-update 不复制），
   对 `stack.md` / `conventions.md` 执行块级合并：重写 SUMMARY / SOURCES 块，CUSTOM 区原样保留。
2. 按行级 diff 回报漂移：`{ changed: [{ file, removed: [], added: [] }], unchanged: [...] }`。
   —— 旧 SUMMARY 本身就是基线，不需要第二份指纹记录。
3. `kb-update/SKILL.md` Step 1 之后增加一步：先跑 `node "<skill_dir>/../kb-init/kb-init.cjs" --refresh-profile`，
   输出漂移则把技术栈变更写进 `log.md`，并让 AI 重写解释段（SUMMARY 已由脚本刷新）。
4. `start/references/phases/phase-4.md` 的「要点」表加一行：技术栈漂移时不得只更新业务域文档。
5. KB 未初始化时该子命令退出码 1 并如实回报 —— 这正是 phase-4.md 要求「如实告知用户的前置缺失」的信号。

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
| 4 知识库更新 | release-assistant | `--refresh-profile` 漂移回报 | 摘要块 + 业务域文档 |
| 5 提交 | release-assistant | — | git-submit.json |

**「开发与审查拿到同一份规范」是这条链路的核心收益** —— 现在审查 Agent 完全不知道项目编码风格，
只能凭通用经验挑刺，规范类问题大量漏检。

---

## 七、还可以补充的（按优先级）

### P0 —— 不做则链路仍断

1. **`overview.md` 顶层域地图**（R7 修正后已并入 3.4：顶层骨架由脚本生成，`DOMAINS` 块的域列按真实目录产出，关键词列留给 AI）。`kb-query` L1 明确要求读它，此前全靠 AI 自创格式，L1 检索不稳定。
2. **`meta.yaml` 骨架由脚本生成**（已并入 3.4）：domains + `git.hash` + 空 `entry_files`，AI 只补真实路径。此前完全手写，而 `kb-update.cjs:205` 与 `gen-docs.cjs:79-93` 都用正则解析 YAML，缩进一歪整条增量链路失配。
3. **补齐 `conventions.md` 的消费方**（即 4.3 的 prompt 注入 + 4.4 的 kb-query 模式 E）。当前全仓只有 kb-init 自己引用它，kb-query 0 处、prompt-builder 0 处、gen-project-docs 文档类型表也不含它 —— **不接通就是纯装饰**。

### P1

4. **多仓支持**（R5 修正后已并入 4.2：`kb-profile` 遍历 `repos.json`，各仓读各自知识库的 stack/conventions）。原设计「stack.md 按 `## <repo>` 分节」已废弃 —— 各仓技术栈不同，混在一份文件里既会过期也分不清归属。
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
- 不引入运行时依赖，不新增 JSON Schema（R2 修正后漂移检测基于旧 SUMMARY 的行级 diff，无新存储字段）。
- 不做 `async` 化 / 并发改造。
- 不为省 token 改动已有上下文注入（lessons / 契约 / Figma 保持原样）。

---

## 九、改动量预估

| 文件 | 性质 | 量 |
|------|------|-----|
| `skills/kb-init/kb-init.cjs` | 新增 discoverTechStack / 规则抽取 / 块级合并 / --refresh-profile + 修 4 处缺陷 | +400 / -60（v3 重写） |
| `skills/kb-init/templates/common/conventions.template.md` | 对齐双层结构（骨架说明） | +15 |
| `skills/kb-init/templates/{backend,library}/` | 补齐 2 套 | +6 文件 |
| `scripts/lib/kb-profile.js` | 新建（含 resolveKbRoot 共享函数） | ~90 |
| `scripts/services/context-refresh.js` | evidenceKbRefresh 改用共享 resolveKbRoot（行为不变的纯收敛） | -15 |
| `scripts/services/prompt-builder.js` | 加一段注入 | +30 |
| `skills/kb-query/SKILL.md` | 加模式 E | +5 |
| `skills/kb-update/SKILL.md` | Step 1 后加 refresh-profile 调用与漂移处理 | +20 |
| `skills/kb-init/SKILL.md` | v3 流程全面更新（骨架生成 / 块级合并 / Step 3/5 职责重划） | +60 / -30 |
| `start/references/phases/phase-4.md` | 要点表加一行 | +2 |
| `scripts/__tests__/kb-profile.test.js` | 新建（摘要抠取 / 多仓 / Phase 分级注入 / 缺 KB 静默） | ~100 |

> 修正说明：原表中的 `stack.template.md` 已删除 —— `stack.md` 由脚本直接生成完整骨架，不存在「模板填充」环节，建模板文件只会制造一个无人读取的副本。

---

## 十、实施建议：分两批

**第一批（生成 + 消费，链路可见效果）**
`discoverTechStack` + 规则抽取 → 三个骨架文档（overview / stack / conventions）与 meta.yaml 骨架生成
→ 块级合并与 `--force` 安全化 → `kb-profile.js`（含 resolveKbRoot 收敛 context-refresh）
→ prompt 注入 Phase 2/3 → 模板补齐与 plugin 自根修复。

**第二批（自愈与补漏）**
`--refresh-profile` + kb-update 调用与漂移回报 → kb-query 模式 E → phase-4 / SKILL / agent 文案对齐
→ 测试补全（`kb-profile.test.js`）。

每批结束跑 `npm test`（沙箱需在 require 前设 `CODEBUDDY_PROJECT_DIR` 与 `CLAUDE_PROJECT_DIR`），
`npm run lint` 保持零新增告警。功能变更后按仓库规范 `npm run version:bump -- <版本>` 升版本（8 处声明一次对齐）。

---

## 十一、已裁决事项（原「待拍板」，2026-11-30 评审时拍板）

1. **`stack.md` 独立成文件** —— 便于 L3 高频检索；overview 只放链接不复制内容。
2. **全局个人/团队规则不沉淀进项目 conventions** —— 宿主已通过全局 CODEBUDDY / rules 自动注入，
   再写进项目知识库即第二信源。kb-init 仍在「规范来源」里列出全局来源（如实陈述），但 SKILL 明确
   「scope=global 的来源不归纳」。跨项目通用规则留在全局层。
3. **补齐 backend / library 模板** —— 与 `selectTemplates` / gen-project-docs 类型表三处声明保持一致，
   让宣称为真；另加运行时缺失 warning 防复发。
