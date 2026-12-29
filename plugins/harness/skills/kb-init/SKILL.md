---
name: "kb-init"
description: "按端层目录（.docs/llm-knowledge/frontend/ 或 backend/）初始化、全量重建或单域刷新项目代码知识库。纯 AI 驱动，零脚本，一次产出端层唯一索引 kb.json、全局规则 rules.md、业务术语表 glossary.md、单域高密度文档 domains/<id>.md 与变更总结账本 changelog.md。触发词：初始化知识库、kb-init、生成知识库文档、gen-docs、重建知识库、刷新规则"
---

# kb-init — 按端层分目录的项目代码知识库初始化

以「**代码更改效率 / 业务需求对齐 / 代码更改总结**」三大目标构建轻量高密度知识库，**纯 AI 驱动、零脚本**。

## 核心原则

- **按端层目录区分**：统一落盘 `.docs/llm-knowledge/<layer>/`，按前后端区分 `frontend/` 与 `backend/`；纯前端仓只建 `frontend/`，纯后端仓只建 `backend/`，前后端同仓（全栈 / Monorepo）则并存两个独立同构目录。PC / H5 / 小程序等多端差异写在 `frontend/domains/<id>.md` 与 `paths[]` 中，不再在 `frontend/` 下再套端目录。
- **环境是一手真相源**：只沉淀从配置文件与目录树里看不出来的知识——业务术语、业务不变量、需求→代码映射、架构决策与踩坑、Must/Never 强约束。不抄全量依赖清单，不复制完整 Lint/格式化规则。
- **单域单文件（Co-location）**：每个业务域收敛为 1 份 `domains/<id>.md`（≤150 行），让业务流、代码入口与历史踩坑同屏命中，消除多文件跳转与漏读。
- **人工内容零冲突**：手工补充放独立只读位置——单文件 `domains/<id>.custom.md` 或多主题目录 `custom/<id>/*.md`（AI 只读不改）。

## 知识库目录结构

```text
.docs/llm-knowledge/
├── frontend/                     # 前端知识库（纯前端仓仅建此目录）
│   ├── kb.json                   # 机器可读唯一索引（layer/project/git/domains/designDocs）
│   ├── rules.md                  # 端层全局工程规则（≤80 行，Phase 2/3 自动注入 prompt）
│   ├── glossary.md               # 端层业务术语与跨模块核心状态机（业务需求对齐锚点）
│   ├── changelog.md              # 结构化代码更改总结账本（倒序，kb-update 持续追加）
│   ├── domains/
│   │   ├── <id>.md               # 单域高密度文档（≤150 行）
│   │   └── <id>.custom.md        # 人工维护补充（单文件形式，可选，AI 永不覆盖）
│   ├── custom/<id>/*.md          # 人工维护多主题专题文档（可选，AI 永不覆盖）
│   └── design/<id>/*.md          # 原型分析与对接方案归档
└── backend/                      # 后端知识库（同构结构，纯后端或全栈同仓按需创建）
    ├── kb.json
    ├── rules.md
    ├── glossary.md
    ├── changelog.md
    ├── domains/
    ├── custom/
    └── design/
```

## 运行模式

| 模式 | 触发方式 | 执行范围 |
|------|---------|---------|
| **全量初始化 / 重建** | 默认（初始化知识库 / 可附 `--layer=frontend\|backend`） | 识别端层 → 扫描源码 → 确认域 → 生成 `<layer>/{kb.json,rules.md,glossary.md,domains/<id>.md,changelog.md}` |
| **单域刷新** | 指定 `<domain_id>`（全栈仓可附 `--layer`） | 仅重扫该域源码，重写 `<layer>/domains/<id>.md` 并更新 `<layer>/kb.json` 对应条目 |
| **规则刷新** | `--refresh-rules` / 刷新技术栈与规则 | 仅重读项目配置与核心架构，刷新 `<layer>/rules.md` 并向 `<layer>/changelog.md` 记录变更 |

---

## 执行步骤

### Step 1: 识别端层并快速勘测项目（并行读盘）

并行读取以下一手来源（不存在则跳过）：
- 顶层目录与源码根（如 `src/`、`apps/web/`、`apps/server/`、`cmd/`、`internal/`、`packages/`）
- `package.json` / `pyproject.toml` / `go.mod` / `pom.xml` / `Cargo.toml`
- 项目指令文件（`CODEBUDDY.md` / `AGENTS.md` / `CLAUDE.md` / `README.md`）
- 关键工程配置（`vite.config.*` / `tsconfig.json` / `eslint.config.*` / 服务端框架配置）
- 当前 `git rev-parse HEAD`

> 全局个人规则（如 `~/.codebuddy/CODEBUDDY.md`）由宿主自动注入，不重复抄入项目知识库。

1. **确定端层 `<layer>`**：
   - 前端项目（Vue / React / Next / Nuxt / 小程序 / H5 / Web）→ `frontend`；
   - 后端项目（Node / Java / Go / Python / Rust 服务端）→ `backend`；
   - 前后端同仓（Monorepo / 全栈仓）→ 分别初始化 `frontend/` 与 `backend/`，各自设置对应的 `sourceRoot`（如 `apps/web/src` 与 `apps/server/src`）；
   - 工具库/插件仓 → 按主语言与团队归属选 `frontend` 或 `backend`（或按用户显式指定的 `<layer>`）。
2. **划分业务域**：在当前端层下划分 **3~10 个核心业务域 / 功能模块**（忽略 `node_modules`、`dist`、`vendor`、`assets`、`__tests__`、`tests` 等噪音目录，避免建按平台命名的空壳域如 `pc` / `h5`）。若业务划分边界有歧义，先向用户简短确认域清单；边界清晰则直接继续。

**完成标准**：明确 `layer`、`sourceRoot`、真实存在的域清单与当前 `git.hash`。

### Step 2: 写入 `.docs/llm-knowledge/<layer>/kb.json`（唯一索引）

```json
{
  "version": 3,
  "layer": "frontend",
  "project": {
    "name": "<项目名>",
    "type": "frontend",
    "sourceRoot": "src",
    "summary": "一句话说明该端层定位与核心业务"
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

**完成标准**：
- `layer` 与目录名完全一致（如 `frontend` / `backend`）；
- 每个域的 `paths` 与 `entryFiles` 均为**仓库根相对正斜杠路径**且在磁盘真实存在（禁止省略 `src/` 等前缀）；
- `doc` 与 `designDocs[].path` 为**相对于 `.docs/llm-knowledge/<layer>/`** 的正斜杠路径；
- `keywords` 同时覆盖中文业务词与英文代码模块名。

### Step 3: 写入 `.docs/llm-knowledge/<layer>/rules.md`（≤80 行，Phase 2/3 自动注入）

`rules.md` 会被 `kb-profile.js` 直接读取注入 Phase 2/3（所有仓与端层合计硬预算 800 字符），因此**必须极高信噪比、高优先级放最前**：

- **前端（`frontend/rules.md`）侧重**：开发/检查/测试命令、框架/状态/UI/请求选型、PC/H5 双端边界、Must/Never 强约束、目录分层依赖。
- **后端（`backend/rules.md`）侧重**：启动/迁移/测试命令、框架/ORM/鉴权/日志/事务约定、错误码与响应契约、Must/Never 强约束、模块分层边界。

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

### Step 4: 写入 `.docs/llm-knowledge/<layer>/glossary.md`（业务需求对齐锚点）

聚焦跨业务域共享的核心实体、易混淆术语与主状态机：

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

### Step 5: 逐域生成 `.docs/llm-knowledge/<layer>/domains/<id>.md`（每份 ≤150 行）

读完该域入口文件、关键 API、Store/Service 与路由后，按以下固定 5 节生成（若存在 `domains/<id>.custom.md` 或 `custom/<id>/*.md`，先读它们吸收人工背景但**绝不修改或删除**）：

```markdown
# <域中文名>（<id>）

## 1. 业务定位与域内术语
- 职责：一句话说清该域承载的核心业务
- 域内术语 / 枚举：关键状态值、业务口径（如 `status=2` 表示「待审核」）

## 2. 核心业务流与不变量
- 主流程：`入口触发 → 业务逻辑（Store/Composable/Service）→ 外部接口/存储 → 状态变更与副作用`
- 业务不变量（不可破坏）：列出权限、校验、双端（PC/H5）或上下游契约差异、数据兼容口径

## 3. 需求 → 代码地图
| 功能点 / 页面 / 接口 | 入口文件 | 核心依赖（API / Store / Service） | 关键引用方 |
|---------------------|---------|----------------------------------|----------|
| 列表筛选与导出 | `src/views/order/List.vue` | `orderApi.list` / `useOrderStore` | `ExportDialog.vue` |

## 4. 历史踩坑与架构决策（Pitfalls & ADRs）
- [决策] 为什么这里不用 X 而用 Y（防止后续 Agent「好心重构」改坏）
- [踩坑] 已知边界问题、历史 Bug 根因与防回归要点

## 5. 关联设计稿
- （由 `kb-update` 归档原型文档后自动补充链接）
```

**完成标准**：每个域生成 1 份 ≤150 行的 `<layer>/domains/<id>.md`，所有文件路径均经过核实存在。

### Step 6: 初始化 `.docs/llm-knowledge/<layer>/changelog.md`

若 `.docs/llm-knowledge/<layer>/changelog.md` 不存在，创建首条基线记录（已存在则保留历史不动）：

```markdown
# 代码更改总结账本

> 按时间倒序记录每次需求/缺陷交付的业务变更、代码影响与知识沉淀（保留最近 30 条）。

## YYYY-MM-DD | init | 全项目
- **类型**：docs | **基线 Commit**：`<short-hash>`
- **业务变更**：初始化 `<layer>` 代码知识库，建立 N 个业务域映射、全局术语表与工程规则
- **代码与契约影响**：新增 `.docs/llm-knowledge/<layer>/{kb.json,rules.md,glossary.md,domains/*.md}`
- **经验沉淀**：已提取核心命令、Must/Never 约束与域内不变量
```

### Step 7: 收尾汇报

向用户输出简洁清单：端层知识库根路径（`.docs/llm-knowledge/<layer>/`）、已建域数量、关键规则条数、发现的遗留盲区（建议人工补充到 `domains/<id>.custom.md` 或 `custom/<id>/*.md`）。
