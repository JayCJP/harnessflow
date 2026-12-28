---
name: "kb-init"
description: "初始化、全量重建或单域刷新项目代码知识库（.docs/llm-knowledge/）。纯 AI 驱动，零脚本，一次产出机器可读索引 kb.json、全局规则 rules.md、业务术语表 glossary.md、单域高密度文档 domains/<id>.md 与变更总结账本 changelog.md。触发词：初始化知识库、kb-init、生成知识库文档、gen-docs、重建知识库、刷新规则"
---

# kb-init — 项目代码知识库初始化与文档生成

以「**代码更改效率 / 业务需求对齐 / 代码更改总结**」三大目标构建轻量高密度知识库，**纯 AI 驱动、零脚本**。

## 核心原则

- **环境是一手真相源**：只沉淀从配置文件与目录树里看不出来的知识——业务术语、业务不变量、需求→代码映射、架构决策与踩坑、Must/Never 强约束。不抄全量 `package.json` 依赖清单，不复制 ESLint/Prettier 完整规则。
- **单域单文件（Co-location）**：每个业务域收敛为 1 份 `domains/<id>.md`（≤150 行），让业务流、代码入口与历史踩坑同屏命中，消除跨 8~9 个碎片文档的跳转与漏读。
- **人工内容零冲突**：手工补充放独立只读位置——单文件 `domains/<id>.custom.md` 或多主题目录 `custom/<id>/*.md`（AI 只读不改），彻底替代 `<!-- CUSTOM:START -->` 块级合并。
- **统一扁平布局**：所有项目类型（前端/后端/插件/库）统一落盘 `.docs/llm-knowledge/`；多端差异（PC / H5 / 小程序）直接写在域文档与 `paths[]` 中。

## 知识库目录结构

```text
.docs/llm-knowledge/
├── kb.json                   # 机器可读唯一索引（路由、关键词、源码路径、git.hash、原型索引）
├── rules.md                  # 全局工程规则（≤80 行，Phase 2/3 自动注入 prompt）
├── glossary.md               # 全局业务术语与跨模块核心状态机（业务需求对齐锚点）
├── changelog.md              # 结构化代码更改总结账本（倒序，kb-update 持续追加）
├── domains/
│   ├── <id>.md               # 单域高密度文档（≤150 行）
│   └── <id>.custom.md        # 人工维护补充（单文件形式，可选，AI 永不覆盖）
├── custom/<id>/*.md          # 人工维护多主题专题文档（可选，AI 永不覆盖）
└── design/<id>/*.md          # 原型分析与对接方案归档
```

## 运行模式

| 模式 | 触发方式 | 执行范围 |
|------|---------|---------|
| **全量初始化 / 重建** | 默认（初始化知识库 / 生成知识库文档） | 扫描项目 → 确认域 → 生成 `kb.json`、`rules.md`、`glossary.md`、`domains/<id>.md`、`changelog.md` |
| **单域刷新** | 指定 `<domain_id>` | 仅重扫该域源码，重写 `domains/<id>.md` 并更新 `kb.json` 对应条目 |
| **规则刷新** | `--refresh-rules` / 刷新技术栈与规则 | 仅重读项目配置与核心架构，刷新 `rules.md` 并向 `changelog.md` 记录变更 |
| **旧库迁移升级** | `--migrate` 或检测到 `[frontend/]meta.yaml` | 无损吸收旧库资产（ROLES / CUSTOM / pitfalls / custom/*.md / design/*.md）并收敛为新版结构 |

---

## 执行步骤

### Step 1: 快速勘测项目（并行读盘）

并行读取以下一手来源（不存在则跳过）：
- 顶层目录与源码根（如 `src/`、`plugins/`、`packages/`）
- `package.json` / `pyproject.toml` / `go.mod` / `pom.xml`
- 项目指令文件（`CODEBUDDY.md` / `AGENTS.md` / `CLAUDE.md` / `README.md`）
- 关键工程配置（`vite.config.*` / `tsconfig.json` / `eslint.config.*`）
- 当前 `git rev-parse HEAD`

> 全局个人规则（如 `~/.codebuddy/CODEBUDDY.md`）由宿主自动注入，不重复抄入项目知识库。

划分 **3~10 个核心业务域 / 功能模块**（忽略 `node_modules`、`dist`、`vendor`、`assets`、`__tests__` 等噪音目录）。若存在歧义或业务划分边界不清，先向用户简短确认域清单；若边界清晰直接继续。

**完成标准**：明确 `projectType`（`frontend | backend | plugin | library | monorepo`）、`sourceRoot`、真实存在的域清单与当前 `git.hash`。

### Step 2: 写入 `kb.json`（唯一索引）

```json
{
  "version": 2,
  "project": {
    "name": "<项目名>",
    "type": "frontend",
    "sourceRoot": "src",
    "summary": "一句话说明项目定位与核心业务"
  },
  "git": {
    "hash": "<当前 HEAD 完整 hash>",
    "updatedAt": "YYYY-MM-DD"
  },
  "domains": [
    {
      "id": "order",
      "name": "订单中心",
      "summary": "下单、支付、退款与售后流转",
      "keywords": ["订单", "下单", "退款", "售后", "order"],
      "paths": ["src/views/order/**", "src/api/order.js", "src/stores/order.js"],
      "entryFiles": ["src/views/order/OrderList.vue", "src/views/order/OrderDetail.vue"],
      "doc": "domains/order.md"
    }
  ],
  "designDocs": []
}
```

**完成标准**：每个域的 `paths` 与 `entryFiles` 均为仓库相对正斜杠路径且在磁盘真实存在；`keywords` 同时覆盖中文业务词与英文代码模块名。

### Step 3: 写入 `rules.md`（≤80 行，Phase 2/3 自动注入）

`rules.md` 会被 `kb-profile.js` 直接截取注入 Phase 2/3（整段预算 800 字符），因此**必须极高信噪比、高优先级放最前**：

```markdown
# 工程规则与技术约束

## 常用命令
- 开发: `pnpm dev` | 检查: `pnpm lint` | 测试: `pnpm test`

## 技术选型与角色分工
- 框架/状态/UI: Vue 3 + Pinia；PC 端用 Element Plus，H5 端用 Vant（双端隔离，勿混用）
- 网络请求: 统一走 `src/api/request.js`，自动注入鉴权与错误提示

## 必须 / 禁止（Must / Never）
- 必须：异步操作包 try-catch；组件卸载清理事件监听与定时器；新增可复用逻辑优先查 `src/composables/`
- 禁止：组件内直调 `axios`；使用 `/deep/`（统一 `:deep()`）；未经批准新增 npm 依赖；跳过 pre-commit 钩子

## 架构边界
- `views/` → `components/` / `composables/` → `stores/` → `api/`（禁止底层反向依赖视图层）
- 公共组件与全局 Store 改动前须用 `graphify` 查全量调用方
```

**完成标准**：行数 ≤80 行；每条约束均可直接指导改码或拦截错误，无大段依赖列表、无空泛废话。

### Step 4: 写入 `glossary.md`（业务需求对齐锚点）

聚焦跨业务域共享的核心实体、易混淆术语与主状态机（若项目为纯工具库/插件，则记录核心领域概念与状态机）：

```markdown
# 业务术语与核心状态机

| 术语 | 业务定义 | 代码对应（实体/枚举/文件） | 易混淆区分 |
|------|---------|--------------------------|-----------|
| 草稿单 | 预下单可变容器，未扣库存 | `DraftOrder` (`src/types/order.ts`) | 区分「正式订单」：不可直接从购物车接口改正式订单 |
| 会话转接 | 将进行中的 1v1 会话移交另一客服 | `transferSession` (`src/api/chat.js`) | 区分「客服分配」：分配针对未接入队列 |

## 核心状态机与全局不变量
- 订单状态：`pending → paid → shipped → completed`（仅 `pending/paid` 可取消，退款须走 `refundService`）
```

**完成标准**：每条术语绑定真实代码标识或文件路径，无凭空捏造的实体。

### Step 5: 逐域生成 `domains/<id>.md`（每份 ≤150 行）

读完该域入口文件、关键 API、Store 与路由后，按以下固定 5 节生成（若存在 `domains/<id>.custom.md` 或 `custom/<id>/*.md`，先读它们吸收人工背景但**绝不修改或删除**）：

```markdown
# <域中文名>（<id>）

## 1. 业务定位与域内术语
- 职责：一句话说清该域承载的核心业务
- 域内术语 / 枚举：关键状态值、业务口径（如 `status=2` 表示「待审核」）

## 2. 核心业务流与不变量
- 主流程：`页面触发 → Store/Composable → API → 状态变更/副作用`
- 业务不变量（不可破坏）：列出权限、校验、双端（PC/H5）差异、数据兼容口径

## 3. 需求 → 代码地图
| 功能点 / 页面 | 入口文件 | 核心 API / Store | 关键依赖 / 被谁引用 |
|--------------|---------|-----------------|-------------------|
| 列表筛选与导出 | `src/views/order/List.vue` | `orderApi.list` / `useOrderStore` | `ExportDialog.vue` |

## 4. 历史踩坑与架构决策（Pitfalls & ADRs）
- [决策] 为什么这里不用 X 而用 Y（防止后续 Agent「好心重构」改坏）
- [踩坑] 已知边界问题、历史 Bug 根因与防回归要点

## 5. 关联设计稿
- （由 `kb-update` 归档原型文档后自动补充链接）
```

**完成标准**：每个域生成 1 份 ≤150 行的 `domains/<id>.md`，所有文件路径均经过核实存在。

### Step 6: 初始化 `changelog.md`

若 `.docs/llm-knowledge/changelog.md` 不存在，创建首条基线记录（已存在则保留历史不动）：

```markdown
# 代码更改总结账本

> 按时间倒序记录每次需求/缺陷交付的业务变更、代码影响与知识沉淀（保留最近 30 条）。

## YYYY-MM-DD | init | 全项目
- **类型**：docs | **基线 Commit**：`<short-hash>`
- **业务变更**：初始化代码知识库，建立 N 个业务域映射、全局术语表与工程规则
- **代码与契约影响**：新增 `.docs/llm-knowledge/{kb.json,rules.md,glossary.md,domains/*.md}`
- **经验沉淀**：已提取核心命令、Must/Never 约束与域内不变量
```

### Step 7: 收尾汇报

向用户输出简洁清单：知识库根路径、已建域数量、关键规则条数、发现的遗留盲区（如未明确业务口径的模块，可放入 `domains/<id>.custom.md` 或 `custom/<id>/*.md` 补充）。

---

## 旧版知识库迁移升级（检测到 `[frontend/]meta.yaml` 时）

当项目已存在旧版多文件知识库（如 `.docs/llm-knowledge/frontend/`）时，按以下无损收敛流程迁移，**绝不丢失人工资产**：

1. **提取规则**：将旧 `common/stack.md` 的 `ROLES`（角色表 + 必须/禁止）与 `common/conventions.md` 的 `CUSTOM` 归纳压缩进新版 `rules.md`（≤80 行），丢弃 `SUMMARY` 中的全量 npm 依赖表。
2. **清洗空壳域**：过滤仅有默认 6 行 `custom/README.md` 且无实质文档的误识别目录（如 `h5/`、`pc/` 空壳），只保留真实业务域。
3. **收敛域文档**：把每域的 `overview.md` + `architecture.md` + `pages.md` + `api.md` + `store.md` + `pitfalls.md` 提炼为 1 份 `domains/<id>.md`（≤150 行），优先保留业务不变量、需求→代码地图与 `pitfalls.md` 全部历史踩坑。
4. **无损保留人工与设计文档**：将非空模板的 `business/<id>/custom/*.md` 原样迁入 `custom/<id>/`，将 `business/<id>/design/*.md` 原样迁入 `design/<id>/`，并在 `kb.json#designDocs` 与对应 `domains/<id>.md §5` 建立索引。
5. **沉淀术语与基线**：从旧域文档与设计文档提取跨模块业务术语和状态机写入 `glossary.md`；从旧 `log.md` 提炼最近 3~5 条核心交付摘要作为 `changelog.md` 起点。
6. **旧目录处置**：迁移确认无误后提示用户决定是否删除旧 `frontend/` 目录与 `templates/`（不经确认不自动删旧目录）。
