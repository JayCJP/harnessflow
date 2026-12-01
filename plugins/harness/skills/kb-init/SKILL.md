---
name: "kb-init"
description: "初始化项目知识库目录结构和规范。自动推断项目画像（project_type/source_root/platform），按项目类型动态扫描真实业务域，抽取技术栈事实（语言/框架/包管理器/关键命令/路径别名）与编码规范来源及可机读规则，脚本直生成 overview/common/stack.md/common/conventions.md/meta.yaml 骨架（SUMMARY/SOURCES/DOMAINS 脚本单写、CUSTOM 区归 AI），块级合并保证 --force 不冲掉 AI 内容，提供 --refresh-profile 重抽技术栈与规范并回报漂移。布局：前端项目生成 .docs/llm-knowledge/frontend/，插件/后端/库生成 .docs/llm-knowledge/。触发词：初始化知识库、kb-init、知识库初始化、搭建知识库目录、刷新技术栈画像"
---

# kb-init — 知识库初始化（全局 Skill）

为任意项目创建符合 Harness Engineering 规范的结构化知识库骨架。

> 本 Skill 自包含：模板从 `./templates/`（分套：common + 各项目类型）读取，脚本执行 `./kb-init.cjs`。
> 不依赖项目中的任何文件，可跨项目复用。

**核心设计「脚本抽事实，AI 写解释」**：

- **SUMMARY / SOURCES / DOMAINS 块由脚本单写**：技术栈事实、可机读规则、域地图都是纯 fs 抽取，
  同一项目跑两次结果一致（可复现）；**SUMMARY 只放脚本事实**（版本 range 原样、命令原文、配置值），
  禁止写判断性内容（如「以 Options API 为主」这类观察归 CUSTOM 区）。
- **CUSTOM 区归 AI / 人工维护**：重跑与 `--force` 都只重写脚本块，**CUSTOM 区任何情况下不被冲掉**
  （块级合并保证 `--force` 不整文件重写）。
- **ROLES 块归 AI 维护、脚本只校验**：`common/stack.md` 的 ROLES 是「判断层」（角色映射 /
  必须 / 禁止 / 待确认），脚本只生成骨架、重跑时**原样保留**，校验「依赖存在 / 依据文件与标识符存在 /
  引用目录存在」，结果进 `rolesIssues[]`（只 warning 不阻断）。
- `common/stack.md` **独立成文件**（便于 L3 高频检索），overview 只放指向它的链接、不复制内容。

**布局策略**：按 `project_type` 决定知识库根布局：

| project_type | KB root | 端层 |
|-------------|---------|------|
| frontend | `.docs/llm-knowledge/frontend/` | `frontend/`（多端项目可扩展 `h5/`、`miniprogram/`） |
| plugin / backend / library | `.docs/llm-knowledge/` | 无端层 |

> 前端项目带端层与真实多端项目标杆（`.docs/llm-knowledge/frontend/`）一致。脚本 `kb-init.cjs` 按 `project_type=frontend` 自动落盘到 `frontend/` 端层。
> **plugin 自根**：在插件根目录自身（有 `plugin.json` 或 `.claude-plugin` + `agents/`）运行时 `source_root="."`，域从 cwd 一级子目录扫描。

与 `gen-project-docs` / `kb-update` 的关系：
- **kb-init**（本 Skill）：创建**目录 + 画像 + 五件套骨架 + 模板**，并抽技术栈事实与可机读规范规则
- **gen-project-docs**：填充**业务域文档内容**（扫描源码生成）
- **kb-update**：git diff 增量更新业务域文档；其 SKILL 会调用 `node "<skill_dir>/../kb-init/kb-init.cjs" --refresh-profile` 刷新技术栈摘要

---

## 自包含资源

| 资源 | 路径 | 说明 |
|------|------|------|
| 通用文档模板 | `./templates/common/*.template.md` | 6 类通用切面（overview/architecture/config/conventions/pitfalls/log） |
| 类型特有模板 | `./templates/{frontend,plugin,backend,library}/*.template.md` | 各项目类型的特有切面（backend: routes/api/models；library: public-api/usage） |
| 执行脚本 | `./kb-init.cjs` | 推断画像 + 扫描域 + 技术栈/规范抽取 + 生成骨架 + 块级合并 + `--refresh-profile` |

---

## 脚本产物：五件套骨架与区块布局

| 文件 | 生成方式 | 脚本块（重跑时重写） | AI/人工维护区 |
|------|---------|---------------------|--------------|
| `overview.md`（顶层） | 脚本生成骨架 | `DOMAINS` 块 = 域地图表（域列按真实目录产出，**重跑沿用旧表关键词列**，新增域自动进表） | `CUSTOM` 块 = 项目定位、关键设计决策；域地图**关键词列**留给 AI 填 |
| `common/stack.md` | 脚本生成骨架 | `SUMMARY` 块 = 技术栈事实表（类别/事实/证据，三类依赖全量导出，缺失维度显式标注） | `ROLES` 块 = 角色映射 / 必须 / 禁止 / 待确认（AI 写，脚本校验不重写）；`CUSTOM` 块 = 选型原因 / 不可动约束 / 升级注意 |
| `common/conventions.md` | 脚本生成骨架 | `SUMMARY` 块 = 可机读规则；`SOURCES` 块 = 规范来源表 | `CUSTOM` 块 = 归纳规范（旧文件的 CUSTOM 内容迁移保留） |
| `meta.yaml` | 脚本生成骨架；已存在时**只为新出现的域追加 domains 项** | —（已有域一律不动） | `path` 为 **KB 相对路径**（`business/<域 id>`，gen-docs 以 `KB_ROOT/path/custom` 探测手工文档）；`entry_files[]` / `description` 由 AI 填 |
| `.profile.yaml` | 脚本写入 | 全量重写（画像字段，`--force` 时才覆盖已有文件） | 可手动修改后重建 |
| 各 README（`business/<域>/custom/`、`common/`） | 脚本生成骨架 | — | 正文在 `CUSTOM` 标记里，块级合并保留 |

统一区块标记（**文案不可更改**，消费侧按这些标记正则抠摘要）：

```markdown
<!-- SUMMARY:START --> … <!-- SUMMARY:END -->      （机器可读摘要，脚本单写）
<!-- SOURCES:START --> … <!-- SOURCES:END -->      （规范来源表，脚本单写）
<!-- DOMAINS:START --> … <!-- DOMAINS:END -->      （域地图，脚本单写）
<!-- ROLES:START -->   … <!-- ROLES:END -->        （AI 判断层：角色映射/必须/禁止/待确认，仅 stack.md；脚本校验不重写）
<!-- CUSTOM:START -->  … <!-- CUSTOM:END -->       （AI/人工维护区，脚本永不冲掉）
```

**重跑与 `--force` 安全语义**：对 overview / stack / conventions 与各 README，每次运行都做**块级合并**
（总是构建 → 与旧内容比对 → 有差异才写；新增业务域会自动补进 overview 的域地图和 meta.yaml 的
domains，已有域的 entry_files / description 不动），`CUSTOM` 区与关键词列任何情况下保留；无标记的
旧版无标记文件（早期 AI 生成）会被整体迁移进 CUSTOM 区而不是被冲掉。**CUSTOM 区之外的正文**（如 AI 手加的
章节）不属于任何区块，重跑时会被脚本重写 —— 脚本会出 warning 提示，手工内容请放进 CUSTOM 区维护。
`--force` 的额外作用只剩两处：覆盖重写 `.profile.yaml` 与覆盖复制模板文件。**多个 CUSTOM 块**会全部
拼接保留并出 warning 请人工确认。

**KB 根选择**：脚本先按 `meta.yaml` 探测已有知识库根（与 `--refresh-profile`、kb-update / gen-docs
消费侧同款打分），命中则**沿用旧根**（包括遗留扁平布局）；仅在没有既有 KB 时才按 `project_type`
决定端层（前端 `frontend/`，其它无端层）。「遗留扁平 KB + 新 frontend 类型」并存时不会拼出第二个根。

**规则抽取边界**：只解析 JSON / INI 这类可确定性解析的格式（`.eslintrc.json`、`.prettierrc`、
`.editorconfig`、`tsconfig.json`、`biome.json`）；JS 形式配置（`eslint.config.js` 等）只记录两项
确定性事实——「引用了哪个共享基座（require/import / extends）」与「显式关闭了哪些规则（'off'）」。
抽不到时如实写「未能静态解析」，**禁止写「未配置」**。

**scope=global 的来源不归纳**：全局个人/团队规则（`~/.codebuddy/CODEBUDDY.md`、`~/.codebuddy/rules/*`
等）会在「规范来源」表里**如实列出**（标 `scope: global`），但**不抽规则、不归纳进
stack.md / conventions.md** —— 全局规则由宿主自动注入，写进项目知识库会形成第二信源。

---

## 执行流程

### Step 0: 项目画像（dry-run 预览）

先跑 dry-run，让脚本推断项目画像并输出候选域清单与技术栈/规范抽取结果：

```bash
node "<skill_dir>/kb-init.cjs" --dry-run
```

输出 JSON（含 `techStack` / `conventionRules` / `warnings` 等字段）：
`projectType / sourceRoot / domainAxis / platform / domains / conventionSources / techStack / templates / kbRoot` …

### Step 1: 确认域清单（AI 认知操作）

检查 dry-run 输出的域清单是否符合项目实际：
- 域是否遗漏（某功能模块没被识别）/ 域是否多余（噪音目录被误识别）
- 若有误，用 `--project-type <frontend|backend|plugin|library>` 手动指定类型，或直接编辑 `.profile.yaml`
- **0 域不阻断**：`warnings` 里提示后仍正常初始化（空项目/空库是合法场景）

### Step 2: 执行脚本（确定性操作，生成五件套骨架）

```bash
node "<skill_dir>/kb-init.cjs"           # 正式初始化 / 重跑（块级合并，新域自动补进 overview 与 meta.yaml）
node "<skill_dir>/kb-init.cjs" --force   # 同上，并覆盖重写 .profile.yaml 与模板（CUSTOM 区仍保留）
```

脚本负责：创建目录、写 `.profile.yaml`、生成 `overview.md` / `common/stack.md` /
`common/conventions.md` / `meta.yaml` 骨架、写各域 `custom/README.md`、复制模板。
脚本自带**收尾自检**：自身负责落盘的产物（五件套 + 应复制的模板）缺失 → 非零退出并输出 `missing[]`。

### Step 3: 补 overview.md 的关键词列与 CUSTOM（AI 认知操作）

脚本已生成域地图（域列 = 真实目录），AI 只需：
- 在 `DOMAINS` 表的**关键词列**填检索关键词（`<TODO: AI 填关键词>` 占位）
- 填 `CUSTOM` 区：项目定位、关键设计决策（从 CODEBUDDY.md / package.json 提取）
- **不要复制技术栈内容**——只保留指向 `common/stack.md` 的链接

### Step 3.5: 补 stack.md 的 ROLES（AI 认知操作）

脚本已生成 SUMMARY 事实表（表格，脚本单写）与 ROLES 骨架（`| 角色 | 选型 | 依据 |` 表 +
必须/禁止/待确认条目占位）。AI 只填 ROLES 骨架，规则：

- **禁止抄值**：SUMMARY 的版本号、命令原文**不得复制**进 ROLES / CUSTOM —— 那是脚本单写区，
  抄写会形成第二信源（值以 SUMMARY 为准，ROLES 只引用依赖名）
- **ROLES 必答 5 问**（逐条写进角色表 / 必须 / 禁止 / 待确认）：
  1. 每个高影响依赖的角色（框架 / UI / 状态 / 路由 / 请求 / 样式 / 图表 / 媒体 / 存储 / 认证）
  2. 同一角色是否多套并存（双端 / 多入口 / 新旧共存，如「PC 用 Element Plus、H5 用 Vant」）
  3. 哪些是「必须这样写」的机制（auto-import、按需引入、resolver、px 转换）
  4. 哪些库**禁止**引入或禁止绕过封装（如「禁止组件内直调 axios」）
  5. 哪些依赖已无引用（候选删除，写进「待确认」）
- **依据必须可查**：每条依据写成 `<文件> <标识符>`（如 `vite.config.js VantResolver`）或目录路径
  （如 `src/views/h5`）—— 脚本会校验文件存在 + 全文含标识符 / 目录存在，结果在 `rolesIssues[]`
  （只 warning 不阻断，但每条判断都要能指到真实文件）
- **写法**：用列表不用段落；依赖写版本号；不确定写 `[TODO]`，不留空、不写「未配置」
- ROLES 只放「角色 + 必须/禁止」短条目，理由与背景进 CUSTOM 区（两块内容不重叠）

### Step 4: 补 conventions.md 的归纳规范（AI 认知操作）

脚本已抽取可机读规则（SUMMARY 块）与规范来源表（SOURCES 块）。AI 只需：
- 读取 `conventionSources` 里 `scope: 'project'` 的来源，把**不可机读**的部分归纳进 `CUSTOM` 区
  （命名规范、注释风格、目录归属、提交纪律）
- **`scope: 'global'` 的来源不归纳**（宿主已全局注入，归纳进来即第二信源）
- **CUSTOM 区里由旧版迁移进来的「规范来源」表 / 旧摘要需要清理**：它与脚本新生成的
  SOURCES/SUMMARY 块并存会形成第二信源，删除或用新块内容改写
- JSON 配置抽到的规则已在 SUMMARY，不要重复写进 CUSTOM

### Step 5: 补 meta.yaml 的 entry_files / description（AI 认知操作）

骨架已含 domains（`id` + `path`）与 `git.hash`，AI 只需为每个域：
- 把 `entry_files: []` 填成真实入口文件（**仓库相对路径**，支持 `"dir/*.vue"` 通配符）
- 填 `description: ""`
- `path` 是 **KB 相对路径**（`business/<域 id>`）——gen-docs 用 `KB_ROOT/path/custom` 探测手工
  文档、kb-update / gen-project-docs 的既有约定都是这个语义，**不要改成源码路径**；
  源码位置由 `.profile.yaml` 的 `source_root` + 域 id 可推
- **不要改动缩进与引号格式**（kb-update.cjs / gen-docs.cjs 按行级正则解析）

### Step 6: 输出报告

```
知识库初始化完成 ✅
- 目录: .docs/llm-knowledge/frontend/   # 前端项目带端层；插件/后端/库为 .docs/llm-knowledge/
- 项目画像: project_type=<type>, platform=<platform | ->
- 业务域: N 个 | 模板: common + <type> 特有
- 技术栈: common/stack.md（SUMMARY 事实表由脚本抽取；缺失维度 stackMissing: <清单或「无">）
- ROLES: rolesIssues N 条（<清单或「无」>；有则按提示补写后重跑确认）
- 编码规范: common/conventions.md（可机读规则 + 来源表已生成，归纳规范由 AI 补充）
- meta.yaml: git.hash = <HEAD>，entry_files 待 AI 填充
- 下一步: gen-project-docs 填充业务域文档；Story 收尾时 kb-update 会自动跑 --refresh-profile
```

---

## --refresh-profile：技术栈与规范漂移刷新

技术栈/规范变得慢但影响面大，靠手动改必然失效。本子命令供 `kb-update` Skill 在 Story 收尾时调用：

```bash
node "<skill_dir>/kb-init.cjs" --refresh-profile
```

行为：
1. 重跑 `discoverTechStack()` 与规则抽取（**扫描逻辑只在 kb-init 一处**，kb-update 不复制）
2. 对 `common/stack.md` / `common/conventions.md` 块级合并：重写 SUMMARY / SOURCES，CUSTOM 原样保留；
   **stack.md 的 ROLES 块同样原样保留**（存在即保留，不参与漂移 diff —— AI 刚改完 ROLES 不会被误报为脚本漂移）
3. **stdout 仅输出最终 JSON**（人类可读日志走 stderr，可直接 `JSON.parse(stdout)`）：

```json
{
  "changed":   [{ "file": "common/stack.md", "removed": ["| 生产依赖 | vue ^3.4.21 · … | package.json#dependencies |"], "added": ["| 生产依赖 | vue ^3.5.0 · … | package.json#dependencies |"] }],
  "unchanged": ["common/conventions.md"],
  "stackMissing": [],
  "rolesIssues": [],
  "staleRoles": []
}
```

`stackMissing` = SUMMARY 缺失维度 key 清单；`rolesIssues` = ROLES 校验 warning（引用了不存在的依赖 /
依据未在文件中找到 / 依据目录不存在 / 未填写必须禁止清单 / 仍有 TODO 未填）；`staleRoles` =
ROLES 引用但已不在当前依赖集的依赖名（提示补写或删除失效引用）。三者都是只增字段，仅 warning 不阻断。

4. 初始化判定 marker 是 **`meta.yaml`**（与消费侧 kb-profile / prompt 注入口径一致）：
   - 缺 `.profile.yaml` 但有 `meta.yaml` → 照常刷新，JSON 附 `warnings: ["缺少 .profile.yaml，已按 meta.yaml 判定并刷新"]`，退出码 0
   - 写入失败 → JSON 附 `errors: ["写入失败: <file>: <msg>"]`，**退出码 1**
   - `meta.yaml` 不存在（未初始化）→ stdout `{ error: "..." }`，**退出码 1**（这是「前置缺失」信号，不要重试）

漂移处理约定：`changed` 非空 → 把技术栈变更写进 `log.md`，并让 AI 重写解释段（SUMMARY 已由脚本刷新）。

---

## 项目画像说明

`.profile.yaml` 是知识库动态化的输入，字段：

```yaml
project_type: "frontend"    # frontend | backend | plugin | library
source_root: "src"          # 源码根目录（插件自根时为 "."）
domain_axis: "business"     # 域划分依据：business | feature | service | package
platform: "frontend"        # 端层目录名（仅 frontend 项目类型带端层）；无端层项目此字段省略
```

**目录结构**：

前端项目（带端层 `frontend/`）：
```
.docs/llm-knowledge/
└── frontend/              ← 端层（platform）
    ├── .profile.yaml       ← 项目画像（含 platform: frontend）
    ├── overview.md         ← 顶层总览（DOMAINS 域地图 + CUSTOM）
    ├── meta.yaml           ← 索引（骨架由脚本生成，entry_files 由 AI 填）
    ├── log.md
    ├── business/<域>/      ← 各业务域文档
    ├── common/             ← 通用切面：stack.md（技术栈）/ conventions.md（编码规范）/ README.md
    └── templates/          ← 文档模板
```

插件/后端/库项目（无端层）：同上去掉 `frontend/` 一层。

**域识别启发式（按 project_type）**：

| project_type | 域识别方式 | 端层 |
|-------------|-----------|------|
| frontend | 扫描 `src/views/**` 或 `src/pages/**` 一级目录 → 业务域 | `frontend/` |
| plugin | 插件根一级子目录（agents/commands/scripts/skills）→ 功能模块；scripts 下 lib+services 合并为 scripts-core；**插件根自身运行时 source_root="."** | 无 |
| backend | 扫描 `service/**` 或 `src/**` 一级目录 | 无 |
| library | 扫描 `src/**` 一级目录（功能包） | 无 |

**噪音目录过滤**：vendor / node_modules / dist / output-styles / rules / assets / test 等不作为域。

---

## 使用示例

```
# 任意项目中首次使用
用户: "初始化知识库"
→ dry-run 预览 → 确认域 → 正式初始化（五件套骨架） → AI 补关键词列 / CUSTOM / entry_files

# 插件根目录自身
用户: "初始化知识库"
→ 自动推断 project_type=plugin 且 source_root="."，域从 cwd 一级子目录扫描

# 手动指定类型
用户: "按 library 类型初始化知识库"
→ node kb-init.cjs --project-type library

# Story 收尾刷新技术栈（通常由 kb-update 调用）
→ node kb-init.cjs --refresh-profile
```

## 注意事项

- kb-init **不扫描源码生成业务域文档内容**（由 gen-project-docs 负责）
- `--force` 只额外覆盖 `.profile.yaml` 与模板文件；AI 协作文档与 README 每次都是块级合并，CUSTOM 任何情况下不冲掉；无标记旧文件整体迁移进 CUSTOM（迁移的旧来源表需清理）
- **scope=global 的规范来源不归纳**进 stack.md / conventions.md（第二信源）
- 声明模板缺失（selectTemplates 与 templates/ 不一致）→ warning + 收尾自检非零退出
- 脚本为 CommonJS（`.cjs`），仅依赖 node 内建模块，兼容 ES module 项目
- 模板从 Skill 目录复制到项目 `.docs/llm-knowledge/[frontend/]templates/`
- **分层检索（L1/L2/L3）**：L1 读顶层 `overview.md` 域地图；L3 可直接读 `common/stack.md` / `common/conventions.md`
