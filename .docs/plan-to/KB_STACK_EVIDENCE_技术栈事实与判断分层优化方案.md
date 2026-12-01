# 技术栈知识库 v3.1：事实 / 判断 / 解释 三层分离优化方案

> 状态：**已评审并已裁决（2026-12-01）**：1 轮评审（B1-B3 + M1-M6 + m1-m8 已并入正文）+ 用户裁决 3 项（见 §0.2）| 关联实现：`plugins/harness/skills/kb-init/kb-init.cjs`、`plugins/harness/scripts/lib/kb-profile.js`、`plugins/harness/scripts/services/prompt-builder.js`、`plugins/harness/skills/kb-init/SKILL.md`、`plugins/harness/skills/kb-query/SKILL.md`
>
> 与既有方案的分工：本文是 [KB_TECH_STACK_技术栈与编码风格沉淀方案.md](./KB_TECH_STACK_技术栈与编码风格沉淀方案.md)（已实施为 v3）的**增量修订**。
> **沿用不动**：目录/域扫描、`extractCustomOrDefault` 的「存在即保留」语义、`--force` 语义、幂等口径、`--refresh-profile` 三态契约、收尾自检、`meta.yaml` 只追加新域。
> **本文覆盖**：`3.1 discoverTechStack` 的抽取范围与形态、`3.4` 中 `stack.md` 的区块结构、`4.3` 注入内容的分级。两文冲突时以本文为准。

---

## 〇、证据来源与时点（先说清前提）

本文的问题陈述来自 **2026-12-01 14:20 对 `D:\workfile\CustomerServiceSystem` 的一次实跑快照**：

- 当次读取的 `.docs/llm-knowledge/frontend/common/stack.md`，SUMMARY 为 4 行（原文见 §1.1）
- **同日 14:33 之后该目录下 `stack.md` 与 `conventions.md` 已不存在**，`common/` 只剩手工目录 `conventions/`、`lib_usage/`、`tech/` 与 `README.md`，`meta.yaml` 里 `type: "vue3-frontend"`、`common:` 段登记的是上述三个手工域

**结论与风险**：

1. 该仓知识库是**手工布局与 v3 产物混用**状态，且刚被人动过
2. §1.2 的缺口陈述有两条独立依据：**读取当时的 SUMMARY 原文**（已存档于本节）+ **现在仍可核对的仓库事实**（`package.json` / `vite.config.js` / `jsconfig.json`，本次逐一复核）
3. 升级 v3.1 会改写手工维护的 `common/` 布局 —— 处理方式见 §0.2 裁决 1

### 0.2 用户裁决（2026-12-01）

| # | 事项 | 裁决 | 对方案的影响 |
|---|------|------|-------------|
| 1 | 手工布局库的迁移策略 | **覆盖** | 不做「检测到手工布局就只写 stack.md」的兼容分支：v3.1 按自己的布局直接写 `common/stack.md`、`common/conventions.md`，手工目录（`conventions/`、`lib_usage/`、`tech/`）保持原地不动、不被删除也不被合并（脚本从不删文件）。§8 P1-10 据此改写 |
| 2 | 真机验收 | **用户自行执行** | 实现侧只交付沙箱自动化用例（§9.1）与「如何自查」说明；不在真实仓跑，也不代用户跑（§9.2 据此改写） |
| 3 | 版本号 | **不更新** | 不改 `plugins/harness/plugin.json` 等 8 处声明，版本保持 **2.3.4**；§9.3 与 §12 不再包含升版动作 |

---

## 一、问题陈述

### 1.1 实测快照（2026-12-01 14:20，原文）

```
<!-- SUMMARY:START -->
- 框架: vue ^3.4.15; vue-router ^4.2.5; pinia ^3.0.4; element-plus ^2.13.1; echarts ^6.1.0; axios ^1.13.2
- 工具链: vite ^5.0.12; eslint ^8.56.0; prettier ^3.2.4; tailwindcss ^3.4.1; postcss ^8.4.35; autoprefixer ^10.4.17; vite.config.js 存在; tailwind.config.js 存在
- 关键命令: dev=vite build --mode dev | build=vite build --mode prod | lint=lint-staged | test=vite build --mode test
- 路径别名: @ -> src (jsconfig.json); @api -> src/api (jsconfig.json); @ -> ./src (vite.config.js); @api -> ./src/api (vite.config.js)
<!-- SUMMARY:END -->
```

> 注：为便于阅读已把 4 行折行，实际为 4 个 bullet。

### 1.2 缺口清单（依据 = 上述快照 + 当前仓库事实）

| # | 缺口 | 事实依据（可复核） | 后果 |
|---|------|-----------------|------|
| 1 | **`vant` 漏抽** | `package.json#dependencies.vant: ^4.9.22`、`@vant/auto-import-resolver`，`vite.config.js` 有 `VantResolver` | 「PC 用 Element Plus / H5 用 Vant」是最关键架构事实，却不在机器可写摘要里，AI 每次要重读 CUSTOM 长文 |
| 2 | **运行时行缺失** | 无 `engines`、无 `.nvmrc`；但 `jsconfig.json` **有** `compilerOptions.target: "ESNext"` / `module` / `lib` —— 当前实现只从 **tsconfig** 取 target（`kb-init.cjs:430-433`），jsconfig 只用于别名 | 不是「项目没声明」，而是「抽取漏了数据源」；写成「运行时未声明」会与事实不符 |
| 3 | **无包管理器行** | 根目录无 `package-lock.json`/`pnpm-lock.yaml`/`yarn.lock` | 「依赖不可复现」是风险事实，被静默省略 |
| 4 | **`test` 语义错位** | `test: vite build --mode test`（构建）；真正单测 `test:unit: node --test "tests/*.test.js"`（`tests/sessionSort.test.js` 存在） | Agent 会以为 `npm test` 就是跑测试 |
| 5 | **`lint` 语义错位** | `lint: lint-staged`（仅暂存区），全仓是 `lint:all: eslint src/**/*.{js,vue} --fix` | AI 报「lint 通过」但实际只检查了暂存文件 |
| 6 | **无样式方案** | `tailwindcss` / `sass-embedded` / `postcss-pxtorem` 混在「工具链」 | 看不出「Tailwind 原子类 + SCSS + px 定制」 |
| 7 | **无环境与配置** | `envDir: 'env'`（可静态解析）、proxy 三个前缀、`mode` 全集（可解析）；`build.sourcemap: !isProd`、`needLegacy && legacy({targets})`（**不可**静态解析） | 全在 CUSTOM；且「可解析」与「不可解析」未区分，容易承诺做不到的事 |
| 8 | **无「必须/禁止」清单** | 「模板不写 import（auto-import）」「ECharts 必须按需」「不新增 UI 库」 | 约束写代码的部分散落在 CUSTOM 段落 |
| 9 | **无证据列** | 每行无出处文件 | 无法自证、无法判断是否过期 |

### 1.3 根因（三条，都在脚本层）

1. **抽「字段」不抽「维度」**：方案 3.1 的 6 项偏依赖侧，缺环境配置、兼容目标、命令语义、禁用清单这 4 个对写代码影响最大的维度。
2. **白名单式依赖识别**：`KNOWN_FRAMEWORKS` / `KNOWN_TOOLS` 写死名称，任意项目都会漏抽高影响依赖（`vant`、`@vueuse/core`、`hls.js`、`protobufjs`）。
3. **缺失即省略**：无锁文件、无运行时声明时整行不输出，把「没查到」与「不存在」混为一谈——与前文「禁止写未配置」的精神相悖。

---

## 二、业界对标结论

| 来源 | 对本文的约束 |
|------|-------------|
| STACK.md 模板（`acquire-codebase-knowledge`） | 6 个必需节：运行时概览 / 生产依赖（含**角色**）/ 工具链（用途枚举）/ 关键命令 / 环境与配置 / **证据索引**；每行必须带 Evidence；不确定写 `[TODO]`，禁止静默留空 |
| arc42 | 技术栈不是依赖表：§2 约束（技术/组织/约定）、§4 解决方案策略（技术决策+理由）、§8 横切概念、§9 ADR |
| ADR（Nygard） | 选型要记 Context / Decision / Consequences / **Alternatives Considered**（否决了什么、代价是什么） |
| AGENTS.md / Spec Kit constitution | 技术栈声明必填：语言/运行时、框架、包管理器、样式、UI 库、构建、测试框架；**必须写版本号**；必须写**禁止项**；命令必须可复制 |
| 中文工程实践「四段式」 | 分层清单（细到库级）+ 版本锁定 + 选型理由 + 使用规范 |

### 由此得出的分界线

**脚本抽「值」，LLM 写「判断」，脚本回校。** 三段缺一不可：

- 只做前两段（当前实现）：判断被硬编码成白名单与正则 → 漏抽与假事实
- 只做后一段（全交 LLM）：版本/命令会被「顺滑改写」，行级 diff 失效，且 AI 自产自读无独立校验
- 三段齐备：值可复现、判断有解释、结论可校验（校验锚点见 §5.3）

---

## 三、设计原则

1. **脚本产事实全集，不产归类**：删除依赖白名单，三类依赖全量导出；**不猜角色**。
2. **判断必须结构化且可校验**：AI 的判断写进独立区块（ROLES），脚本校验「依赖存在 / 依据文件与标识符存在 / 引用目录存在」。
3. **缺失必须显式**：每个维度都有缺失措辞，禁止整行消失；同时区分「可静态解析但没查到」与「不可静态解析」（后者写「未能静态解析（见 <文件>）」）。
4. **同文件内三层物理隔离**：`SUMMARY`（值，脚本单写）/ `ROLES`（判断，AI 写、脚本校验）/ `CUSTOM`（解释，AI 与人写，脚本永不冲掉）。
5. **注入与落盘分形态**：文件保留全量（供人/AI 查阅），prompt 注入压缩（保预算）——这是 `4.3 ≤ 800` 得以成立的前提。压缩必须**不损失信息量**（ROLES 无效时回退，见 §6.1）。

---

## 四、产物设计

### 4.1 `common/stack.md`：三段结构

```markdown
# 技术栈

<!-- SUMMARY:START -->
| 类别 | 事实 | 证据 |
|------|------|------|
| 语言 / 模块 | JavaScript (type=module) | package.json#type |
| 运行时 | TS target=ESNext (jsconfig.json) · Node 未声明 | jsconfig.json |
| 包管理器 | 未发现锁文件（依赖不可复现） | — |
| 生产依赖 | vue ^3.4.15 · vue-router ^4.2.5 · pinia ^3.0.4 · element-plus ^2.13.1 · vant ^4.9.22 · axios ^1.13.2 · echarts ^6.1.0 · … | package.json#dependencies |
| 开发依赖 | vite ^5.0.12 · @vitejs/plugin-legacy ^5.4.3 · unplugin-auto-import ^20.3.0 · unplugin-vue-components ^30.0.0 · … | package.json#devDependencies |
| 样式 | tailwindcss ^3.4.1 · sass-embedded ^1.97.2 · postcss-pxtorem ^6.1.0 | package.json |
| 命令（原文） | start=vite · build=vite build --mode prod · test=vite build --mode test（构建，非测试） · test:unit=node --test "tests/*.test.js"（测试） · lint=lint-staged（仅暂存区；全仓: lint:all） | package.json#scripts |
| 环境与配置 | envDir=env · 代理 /live/ /liveajax/ /marketing/ · mode: dev/pre/pre-txnj/prod/prod-txnj · sourcemap: 未能静态解析（`!isProd`） · legacy: 未能静态解析（条件表达式） | vite.config.js |
| 兼容目标 | 未声明 browserslist；legacy 目标见配置 | — |
| 路径别名 | @ -> src · @api -> src/api | jsconfig.json · vite.config.js |
<!-- SUMMARY:END -->

<!-- ROLES:START -->
| 角色 | 选型 | 依据 |
|------|------|------|
| PC UI | Element Plus ^2.13.1 | vite.config.js ElementPlusResolver |
| H5 UI | Vant ^4.9.22 | vite.config.js VantResolver；src/views/h5 |

- 必须：模板内不写 import（auto-import 已接管 vue / vue-router / pinia / src/utils）
- 必须：ECharts 走 `echarts/core` 按需引入
- 禁止：新增第三方 UI 库（双端 UI 已确定）
- 禁止：组件内直调 axios（统一走 `src/api` 封装）
- 待确认：`vuedraggable` 源码 0 引用，是否移除
<!-- ROLES:END -->

## 详细说明

<!-- CUSTOM:START -->
### 选型原因
### 双端 / 多入口差异
### 不可动的约束
### 兼容目标与构建策略
### 升级注意事项
<!-- CUSTOM:END -->
```

**区块职责表**

| 区块 | 写入方 | 重跑行为 | 内容性质 |
|------|--------|---------|---------|
| `SUMMARY` | 脚本单写 | 有差异才重写 | 值：版本串、命令原文、配置值、证据文件；**禁止判断词** |
| `ROLES` | AI 写，脚本校验 | **不重写**（存在即保留），只校验引用 | 判断：角色映射、必须、禁止、待确认 |
| `CUSTOM` | AI / 人 | 永不冲掉 | 解释：理由、否决的替代方案、风险 |

> **`SUMMARY` 不写「生成时间」**：日期每天变会让「无漂移不落盘」失效（连续两次 refresh 必产生 diff）。新鲜度改由 `meta.yaml` 既有的 `freshness_threshold_days` 口径承载（§8 P2-11 已修订）。

### 4.2 标记常量：需要同步的**四类**位置（不是两处）

`<!-- SUMMARY:START/END -->` 这类标记在下列位置各有一份，新增 `ROLES` **必须全部同步**：

| # | 位置 | 形态 | 漏改后果 |
|---|------|------|---------|
| 1 | `kb-init.cjs:55-58`（`MARK_SUMMARY`/`MARK_SOURCES`/`MARK_DOMAINS`/`MARK_CUSTOM`） | 常量（写侧） | 构建端不认识 ROLES |
| 2 | `kb-init.cjs:999` `stripAllBlocks` | **正则里硬编码块名白名单**（`(SUMMARY\|SOURCES\|DOMAINS\|CUSTOM)`） | 新 ROLES 被当成「块外正文」→ `outsideBodyChanged` 误报 new-03 warning（首次生成/迁移时必现） |
| 3 | `scripts/lib/kb-profile.js`（`SUMMARY_START/END`） | 常量（读侧） | 注入端读不到 ROLES |
| 4 | 3 个测试文件 + `kb-init/SKILL.md:63` 的标记说明 | 字面量 | 文档/测试与实现对不上 |

> 这是「skill 自包含（要能单独复制到别的项目，不能 require 插件 `lib/`）」导致的不得已重复。**不新增共享模块**，但要在 `kb-profile.js` 头部与 `stripAllBlocks` 注释里交叉引用本方案 §4.2，避免下次漏改。`kb-update` / `gen-docs` 不读这些标记（已核实），无需改。

### 4.3 `conventions.md`（P2，暂不动）

结构保持 `SUMMARY + SOURCES + CUSTOM` 三块不变。**注意：本方案实施期间两份文档不同构**（stack 三层 / conventions 三层但无 ROLES），因此 §6.1 的压缩逻辑**对 conventions 保持现状（整块保留）**，不得按 stack 的新分层去裁 conventions。P2 再统一。

---

## 五、脚本改造（函数级）

### 5.1 抽取维度矩阵（含缺失措辞与可解析性）

| 维度 | 数据源 | 缺失/不可解析时的措辞 |
|------|--------|--------------------|
| 语言 / 模块 | `package.json#type`、`tsconfig` / `jsconfig` 存在性 | `未声明（无 tsconfig / jsconfig / package.json#type）` |
| 运行时 | `engines.node`、`.nvmrc`、`.node-version`、`tsconfig.target`、**`jsconfig.target`**（新增）、`pyproject.requires-python`、`go.mod` | `未声明（无 engines / .nvmrc / tsconfig / jsconfig target）` |
| 包管理器 | 锁文件优先级：pnpm > yarn > bun > npm > go.sum > poetry（同生态就近） | `未发现锁文件（依赖不可复现）` |
| 生产依赖 | `dependencies`（全量，不筛选） | `无 dependencies` |
| 开发依赖 | `devDependencies`（全量；`unplugin-*` / `plugin-*` / `@vitejs/*` 等机制型前置） | `无 devDependencies` |
| 可选依赖 | `optionalDependencies` | 无则不输出（可选，不影响完整性） |
| 样式 | 依赖名（tailwindcss / sass* / less / styled-components / postcss-*） | `未识别样式方案（依赖与配置文件均无命中）` |
| 命令 | `package.json#scripts` **全量** + 语义标注 | `无 scripts` |
| 环境与配置（**可静态解析**） | `vite.config` 的 `envDir`、`server.proxy` 的 key、`build.outDir`；`scripts` 中的 `--mode` 全集；`.env*.example` 的 key | 该字段：`未能静态解析（见 vite.config.js）` |
| 环境与配置（**不可静态解析**） | `build.sourcemap`（变量表达式）、`legacy` 白名单（条件表达式） | 明确写 `未能静态解析（<原文片段>）`，**不承诺抽取** |
| 路径别名 | `tsconfig.paths` / `jsconfig.paths` / `vite resolve.alias` | `未配置别名` |
| 兼容目标 | `browserslist`（package.json / `.browserslistrc`） | `未声明浏览器目标` |

> `missing[]` 只存**维度 key**（`runtime` / `pkgManager` / `styles` …），措辞在 `formatStackSummary` 渲染时映射——避免文案硬编码进抽取逻辑。

### 5.2 函数改造清单

| # | 位置 | 改动 |
|---|------|------|
| 1 | `discoverTechStack`（约 420-500 行） | 删 `KNOWN_FRAMEWORKS` / `KNOWN_TOOLS` / `KNOWN_CONFIG_FILES`；`facts` 改为 `{ language, runtime, pkgManager, prodDeps, devDeps, optionalDeps, styles, commands, env, aliases, targets, missing[] }`；`jsconfig.target` 纳入运行时 |
| 2 | 新增 `discoverEnvConfig()`（约 70 行，纯 fs） | 只抽**可静态解析**项：`envDir` / `server.proxy` keys（在 `proxy: { … }` 块内按「行首字符串 key」匹配，避免误抽 `target`）/ `build.outDir` / `--mode` 全集 / `.env*.example` 的 key。任一字段未命中 → 该字段写「未能静态解析」，**不省略整行** |
| 3 | 新增 `annotateCommand(name, cmd)`（约 25 行） | `test*` 含 `vite build`/`webpack`/`rollup` → 「构建，非测试」；含 `vitest`/`jest`/`node --test`/`playwright` → 「测试」；`lint` 含 `lint-staged` → 「仅暂存区」并给出全仓命令（找 `lint:all` / `eslint .`） |
| 4 | `formatStackSummary()`（约 502-514 行） | bullet 列表 → 表格「类别 / 事实 / 证据」；依赖全量；缺失维度按 §5.1 措辞渲染 |
| 5 | 新增 `buildRolesBlock(oldContent)` | 生成 `ROLES` 骨架（2 行角色占位 + 必须/禁止/待确认 5 条 `[TODO]`）；已存在则**原样保留** |
| 6 | `buildStackDoc()`（约 1123-1150 行） | 三段拼装 `SUMMARY + ROLES + CUSTOM`；`CUSTOM` 仍走 `extractCustomOrDefault`（语义不变） |
| 7 | 新增 `validateRoles(content)`（约 50 行） | 见 §5.3 |
| 8 | `runRefreshProfile()`（约 1341-1413 行） | ① `stripAllBlocks` 补 `ROLES`；② **`blocks` 集合仍只放 `SUMMARY`**——ROLES 由 `build` 回调原样保留，旧新两侧一致，无需参与 diff；若纳入 diff 会让「AI 刚改完 ROLES」被误报为脚本漂移；③ 新增 `staleRoles[]`：ROLES 引用的依赖已不在依赖集时输出（只增字段） |
| 9 | `main()` 的 `writeCollabDoc`（约 1529-1551 行） | 语义不变；`ROLES` 由 `build` 回调保旧 |
| 10 | 收尾 JSON（约 1644-1657 行） | 增加 `stackMissing[]`（§5.1 缺失维度 key）与 `rolesIssues[]` |

### 5.3 校验器 `validateRoles` 规则（锚点必须落在文件事实上）

| 规则 | 实现方式 | 不通过时 |
|------|---------|---------|
| 角色表/必须/禁止中出现的依赖名必须存在于依赖集 | 大小写不敏感，允许省略版本号 | `引用了不存在的依赖: xxx` |
| **「依据」列若形如 `<文件> <标识符>`**（如 `vite.config.js VantResolver`） | `fs.existsSync(文件)` + 全文 `includes(标识符)` | `依据未在文件中找到: vite.config.js VantResolver` |
| **「依据」列若形如目录路径**（如 `src/views/h5`） | `fs.existsSync(目录)` | `依据目录不存在: src/views/h5` |
| `必须` / `禁止` 条数为 0 | 计数 | `未填写必须/禁止清单` |
| 仍含 `<TODO>` | 计数 | `仍有 N 处 TODO 未填`（非失败，供 SKILL 提示补写） |
| `ROLES` 块缺失 | 正则 | `未生成 ROLES 块（旧库请跑 --refresh-profile）` |

> 前两条是本方案对「AI 写、AI 读」自证循环的**唯一独立锚点**：ROLES 的每条判断都要能指到一个真实存在的文件/标识符/目录。校验失败**不阻断**（warning + JSON 字段），与 R6 取舍一致。

---

## 六、消费侧改造

### 6.1 `kb-profile.js`

| 改动 | 说明 |
|------|------|
| 新增 `extractRolesBlock(text)` | 与 `extractSummaryBlock` 同款；**块缺失返回 `null` 并优雅降级**（旧库不跑 refresh 也能读） |
| `buildProjectProfileSection` 的 Phase 2/3 | 摘要正文 = **SUMMARY 压缩视图 + ROLES 全文**：<br>· SUMMARY 丢弃「生产依赖 / 开发依赖」明细行（由角色表承担），保留语言 / 运行时 / 包管理器 / 样式 / 命令 / 环境 / 别名 / 兼容目标<br>· ROLES 优先保「必须 / 禁止」，其次角色表，最后「待确认」<br>· **预算口径沿用现实现**：只累计正文（`used += body.length`），小标题与 CUSTOM 指路行不计入；正文+截断标记 ≤ **800**，多仓合计同一 cap |
| **回退规则（新增）** | ROLES 为空 / 全 `<TODO>` / 块缺失时，压缩视图**退回含依赖明细**形态——否则信息量低于当前实现（静默变差） |
| conventions | 压缩逻辑**不动**（整块保留），避免结构分叉 |
| Phase 0/1 | 仍只给路径行（绝对路径、正斜杠） |
| 缓存 | 键仍为 `storyId`；ROLES 一并缓存 |

> 预算测算（按实现口径，只算正文，以 CustomerServiceSystem 为例）：
> 压缩 SUMMARY 正文 ≈ 300 字符（语言/运行时/包管理器/样式/命令/环境/别名/兼容目标） + ROLES 正文 ≈ 250 字符 ≈ 550，留 250 余量；若 ROLES 无效则回退形态 ≈ 700，仍 ≤ 800。

> **既有断言的连带影响**：`kb-tech-stack-acceptance.test.js` 有「单仓截断行 `=== 800`」的精确断言。本方案**不改** `used` 的累计口径，故该断言不需调整；若实施中有人想改口径，必须同步改这条断言。

### 6.2 `prompt-builder.js` / 其它消费方

- `prompt-builder.js` 不改结构，随 `kb-profile` 新输出生效；`buildAgentPrompt` 与 `buildFixLoopSpawnPrompt` 两处注入逻辑不动
- **`gen-docs` / `kb-update` 不消费 `ROLES`**（已核实：kb-update 只调 `--refresh-profile`，gen-docs 不读 `stack.md`）——实施时不要顺手改它们
- **`meta.yaml` 不加 `roles` 字段**（本文只改 `stack.md` 内部结构）

### 6.3 `kb-query` 模式 E

模式 E 的加载清单补一句分工：`ROLES` 回答「这个项目用什么做 X / 能不能引入 Y」，`CUSTOM` 回答「为什么选它 / 能不能升级」。

---

## 七、SKILL 侧改造（新增步骤，不是改 Step 4）

现状（已核实）：`kb-init/SKILL.md` 的 Step 3 是「生成 overview（不要复制技术栈内容）」、**Step 4 是「补 conventions.md 的归纳规范」**——**没有任何针对 `stack.md` 的 AI 填写步骤**，因此 ROLES 会永远停在骨架。

改法：**在 Step 3 与 Step 4 之间插入新步骤**，原 Step 4 顺延：

```
Step 3   生成 overview.md（AI）—— 只放指向 common/stack.md 的链接
Step 3.5 补 stack.md 的 ROLES（AI）—— 角色映射 / 必须 / 禁止 / 待确认
Step 4   补 conventions.md 的归纳规范（AI，原样保留）
Step 5   补 meta.yaml 的 entry_files / description（AI）
Step 6   输出报告（含 rolesIssues / stackMissing）
```

`SKILL.md` 需同时更新三处：

1. 产物表（`SKILL.md:54`）：`stack.md` 的 AI 维护区从「CUSTOM」改为「**ROLES + CUSTOM**」
2. 标记说明（`SKILL.md:63`）：补 `ROLES` 标记
3. 填写规范（新增 Step 3.5）：
   - **禁止抄值**：SUMMARY 的版本号、命令原文不得复制进 ROLES / CUSTOM
   - **ROLES 必答 5 问**：①每个高影响依赖的角色（框架/UI/状态/路由/请求/样式/图表/媒体/存储/认证）②同一角色是否多套并存（双端/多入口/新旧共存）③哪些是「必须这样写」的机制（auto-import、按需引入、resolver、px 转换）④哪些库**禁止**引入或禁止绕过封装 ⑤哪些依赖已无引用（候选删除）
   - **依据必须可查**：每条写 `<文件> <标识符>` 或目录路径（脚本会校验，见 §5.3）
   - **写法**：用列表不用段落；写版本号；不确定写 `[TODO]`，不留空、不写「未配置」

---

## 八、实施分批

### P0（值层，链路可见效果）

1. §5.2 的 #1 #2 #3 #4（全量依赖 + 环境维度 + 命令语义 + 表格化 SUMMARY）
2. §4.1 的 `SUMMARY` 新结构 + §5.1 缺失措辞
3. §6.1 的压缩视图（依赖明细不注入）

**P0 可验证收益**：`vant` 出现、`jsconfig target=ESNext` 出现、`未发现锁文件` 出现、`test（构建，非测试）` 出现、`envDir/proxy/mode` 出现、`sourcemap/legacy` 标「未能静态解析」、注入正文 ≤800。

### P1（判断层，含迁移）

4. `ROLES` 块（#5 #6）+ §4.2 四处标记同步（含 `stripAllBlocks`）
5. `validateRoles`（#7）+ 收尾 JSON 新字段（#10）
6. `extractRolesBlock` + 压缩视图 + 回退规则（§6.1）
7. SKILL 新 Step 3.5 + 产物表/标记说明（§7）
8. `--refresh-profile` 的 `staleRoles`（#8）
9. **迁移（裁决 1 = 覆盖）**：旧 v3 库跑一次 `--refresh-profile` 自动补空 ROLES（`CUSTOM` 不动）；`ROLES` 缺失时读侧降级（§6.1），**不跑 refresh 也不会读崩**
10. **手工布局库（裁决 1 = 覆盖）**：直接按 v3.1 布局写 `common/stack.md` 与 `common/conventions.md`；脚本**从不删除**已有文件，手工目录 `common/conventions/`、`common/lib_usage/`、`common/tech/` 保持原地不动。**不实现**「检测到手工布局就降级只写 stack.md」的分支

### P2

11. `conventions.md` 同款三层（`RULES` 由 AI 归类）
12. 新鲜度：复用 `meta.yaml` 既有的 `freshness_threshold_days`（该仓为 14 天），**不再另立 90 天**；提示语在注入段末尾
13. `stack-check` 只读校验命令（CI / pre-commit）：SUMMARY 的版本串与当前清单是否一致

---

## 九、测试与验收

### 9.1 用例（新增 `scripts/__tests__/kb-stack-profile.test.js`）

| 用例 | 断言 |
|------|------|
| 无 engines / 无锁文件 / 纯 JS + jsconfig | `未发现锁文件` 存在；`运行时` 行含 jsconfig 的 target；**不出现**「运行时未声明」（互斥断言，防误报） |
| `dependencies.vant` | 依赖行含 `vant`（不在任何白名单也能抽到） |
| `test: vite build --mode test` + `test:unit: node --test` | 两条都在；前者带「构建，非测试」，后者带「测试」 |
| `lint: lint-staged` + `lint:all` | 前者带「仅暂存区」并给出全仓命令 |
| `vite.config` 有 `envDir` / 3 个 proxy key / 多 mode | 环境行含 `envDir=`、三个前缀、mode 全集 |
| `sourcemap: !isProd` | 写「未能静态解析」，**不省略该字段** |
| ROLES 引用不存在的依赖 | `rolesIssues[]` 有对应条目，退出码仍 0 |
| ROLES 依据为 `vite.config.js VantResolver` 但文件无该标识符 | `rolesIssues[]`：`依据未在文件中找到` |
| ROLES 依据目录不存在 | `rolesIssues[]`：`依据目录不存在` |
| ROLES 含 `<TODO>` | `rolesIssues[]` 提示但不算失败 |
| 旧库（无 ROLES 块）跑 refresh | 自动补骨架；`CUSTOM` 逐字保留；`extractRolesBlock` 返回 null 时不注入空段 |
| 首次生成 ROLES | **不触发**「CUSTOM 区之外存在正文」warning（§4.2 第 2 类同步的回归护栏） |
| ROLES 为空/全 TODO | 注入退回含依赖明细形态，正文 ≤800 |
| 幂等 | 连续两次 `--refresh-profile`：`changed` 为空、文件字节不变（SUMMARY 不含日期，§4.1） |

### 9.2 验收（裁决 2 = 用户自行执行）

实现侧只交付：① §9.1 的沙箱自动化用例（CI 可跑）② 一份「如何在真实项目自查」的步骤说明（写在交付汇报里，不落文件）。**不在真实仓库跑，也不代用户跑。**

用户自查步骤（建议）：

1. 在目标项目根执行 `node <plugin>/skills/kb-init/kb-init.cjs --dry-run`，确认 `techStack`、`conventions`、`warnings` 字段
2. 正式执行后检查 `common/stack.md`：三块是否齐（`SUMMARY` / `ROLES` / `CUSTOM`）、依赖是否全量、缺失维度是否显式、`ROLES` 是否带可查依据
3. 执行 `--refresh-profile`，确认无漂移时 `changed` 为空且文件不被改写
4. 若第四步出现 `rolesIssues[]`，按提示补 `ROLES` 后再跑一次

### 9.3 回归影响（必须同步调整的既有资产）

| 资产 | 影响 |
|------|------|
| `kb-tech-stack-acceptance.test.js` | 断言 `- 框架: vue ^3.4.21` 这类 **bullet 形态**的用例需改为表格形态（约 6 处）；`=== 800` 断言**不需改**（口径不变） |
| `kb-init-profile.test.js` | 同上，依赖/命令断言形态（约 5 处） |
| `kb-profile.test.js` | 若注入正文新增 ROLES 行，预算用例需补 ROLES 场景（1 处） |
| `kb-init/SKILL.md` | 产物表、标记说明、新增 Step（§7） |

`npm run lint` 零新增告警；`npm test` 全绿。**不升版本**（裁决 3）：版本保持 2.3.4，8 处声明不动。

---

## 十、不做的事

- **不新增 `evidence.json`**：SUMMARY 表格自带证据列已满足可回溯；再加独立 JSON 即同物第二信源（将来若要 CI 机器消费再抽）
- **不让 AI 写 `SUMMARY` 的值**：版本与命令必须逐字，AI 写会引入幻觉，且行级 diff 会因措辞漂移失效
- **不改 `extractCustomOrDefault` 的「存在即保留」语义、`--force` 语义、幂等口径**（§5.2-#6 / #8 只是在其上拼装区块与扩展 diff 输出，不是改语义）
- **不改 `spawn` 契约、`dispatch` 输出结构、运行时零依赖、无新增 JSON Schema**
- **不动域扫描、`meta.yaml` 只追加新域、收尾自检、退出码语义**
- **不改 `prompt-builder` 的两处注入结构**；不为省 token 削减 lessons / 契约 / Figma 注入

> **有意的削减**：§6.1 不再注入依赖明细行（由 ROLES 角色表补偿）。若 ROLES 无效则**回退**到含明细形态——净信息量不下降，这是硬约束。

---

## 十一、风险与对策

| 风险 | 对策 |
|------|------|
| 全量依赖行让文件变长 | 落盘全量、注入压缩；预算是**注入层**约束，不是文件约束 |
| ROLES 由 AI 写，可能写错角色或引用不存在的东西 | §5.3 三条文件事实校验（依赖存在 / 依据文件含标识符 / 依据目录存在）+ SKILL 5 问；失败仅 warning |
| 「AI 写 AI 读」自证循环 | 校验锚点落在文件事实上；`staleRoles` 提示依赖删除后的失效引用 |
| ROLES 与 CUSTOM 内容重叠 → 第二信源 | SKILL 明文分工：ROLES 只放「角色 + 必须/禁止」短条目，理由与背景进 CUSTOM |
| 标记常量四类位置，易漏改 | §4.2 列全；`stripAllBlocks` 与 `kb-profile.js` 注释交叉引用本方案 |
| **ROLES 表头识别必须judgment层与渲染层共用**（复审 W8/W9，2026-12-01 已修） | 只按「首列=角色」兜底会误伤角色名恰好叫「角色」的合法数据行；只按结构识别（`tableHeaderIndex`）则删掉分隔行后表头变噪声。实现：`isRolesHeaderLine`（首列=角色 **且** 次列=选型）+ `stripRolesHeader`（判定与渲染唯一入口）。**不要在任一侧单独写表头判断** |
| 静态正则抽不到 `sourcemap`/`legacy` | 明确归为「不可静态解析」并写进摘要，**不承诺抽取**；不写「未配置」 |
| 新 ROLES 块触发 new-03 误报 | §4.2 第 2 类同步 + §9.1 回归断言 |
| 旧库无 ROLES 导致注入信息变少 | §6.1 回退规则 + 对应测试 |
| 手工布局库被覆盖 | §8 P1-10 迁移前确认；§9.2 禁止在真实仓直跑 |
| 抽取误报（如把 `postcss-pxtorem` 当样式方案） | 抽取只写「依赖名 + 版本」，样式方案的判断归 ROLES；拿不准就不写 |
| **ROLES 选型列版本与 SUMMARY 不一致**（复审记录，2026-12-01，非本轮修） | 现状：`validateRoles` 只校验「依赖是否存在」，不比对版本 → 可能出现 ROLES 写 `element-plus ^2.9.0` 而 SUMMARY 是 `^2.13.1` 且无人报错。P2 方案：把 `staleRoles` 扩展为「版本不一致」检测（`rolesIssues` 增一条 `版本不一致: <名> ROLES=^x / SUMMARY=^y`）。**注入侧以 SUMMARY 为准**（值层脚本单写），ROLES 的版本只作判断依据 |

---

## 十二、改动量预估

| 文件 | 性质 | 量 |
|------|------|-----|
| `skills/kb-init/kb-init.cjs` | 抽取维度扩项、表格化、ROLES 块、`stripAllBlocks` 白名单、校验器、refresh 扩展 | +360 / −95 |
| `skills/kb-init/SKILL.md` | 新 Step 3.5、ROLES 填写规范、产物表与标记说明 | +80 / −15 |
| `scripts/lib/kb-profile.js` | `extractRolesBlock`、压缩视图 + 回退、预算口径说明 | +95 / −30 |
| `skills/kb-query/SKILL.md` | 模式 E 补 ROLES / CUSTOM 分工 | +3 |
| `scripts/__tests__/kb-stack-profile.test.js` | 新建（§9.1 用例） | ~200 |
| `scripts/__tests__/kb-tech-stack-acceptance.test.js` | 断言形态改造 + 新场景 | +60 / −25 |
| `scripts/__tests__/kb-init-profile.test.js` / `kb-profile.test.js` | 断言形态 + ROLES 预算用例 | +25 / −15 |
