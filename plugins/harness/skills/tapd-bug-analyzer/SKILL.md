---
name: tapd-bug-analyzer
description: >
  TAPD 缺陷分析器 —— 从 TAPD 拉取需求关联的 bugs，按处理人过滤，
  逐条记录问题复述、复现步骤、代码定位、根因与责任方分类，产出结构化 Bug 分析报告。
  只采集事实，不产出修复方案（修复设计属于开发工程师）。
  报告写入 Story 的 plans 目录，由需求分析师在 Harness Phase 0 内部调用产出。
  触发：需求分析师在 fixbugs 模式下自行加载；用户提供 TAPD 链接 + 处理人。
  不执行代码修改，只产出分析文档。
---

# TAPD Bug Analyzer

通过 TAPD MCP 采集需求关联缺陷 → 按处理人过滤 → 采集事实（复述 / 复现 / 代码定位 / 根因 / 分诊）→ 输出 `{storyTitle}_bug分析报告.md` 与 `bug-list.json` 到 `.codebuddy/plans/<storyId>/`。

## 边界：只回答「问题在哪、为什么」，不回答「应该怎么改」

| ✅ 应该写 | 🚫 禁止写 |
|----------|----------|
| 问题现象、复现路径、责任方分类（前端-Bug / 后端-缺失 等） | 应该改成什么 / 修复建议 / 解决方案 / 改造方案 |
| 代码定位（文件 + 函数 + 行号）与根因（数据流 + 触发条件） | 伪代码、diff、`将 xxx 改为 yyy`、测试验证步骤、技术选型 |

这样切分的三大理由：① 避免把全量源码拉进 Phase 0 上下文；② Phase 0 写死的改法在 Phase 1/2 往往过期；③ Phase 2 开发会重做 `kb-query ∥ graphify` 验证后再设计方案，避免照抄未经验证的上游建议。

## Harness 集成与触发

- **调用方是 Phase 0 需求分析师，不是主 Agent**：分析、MCP 拉取与定位全部留在需求分析师同一上下文内；报告落地后 `prompt-builder.js` 会自动注入 Phase 0~1。
- **触发条件**：需求分析师读取 `story-info.json` 发现 `mode === "fixbugs"`；或用户直接提供 TAPD 需求/缺陷链接 + 处理人。
- **铁律**：只记事实不改代码、全部数据来自 TAPD 返回值或真实源码、参数动态提取禁止硬编码。

---

## 工作流（5 步）

### Step 1：提取参数

**优先读取 `${STORY_DIR}/story-info.json`**（`${STORY_DIR}=${CODEBUDDY_PROJECT_DIR}/.codebuddy/plans/<storyId>`）；复跑时脚本已自动继承上一轮 `sources`，无该文件时才从用户消息提取（独立分析场景若 `${STORY_DIR}` 不存在需先创建）：

| 参数 | 必填 | `story-info.json` 字段 | 回退提取方式 |
|------|------|----------------------|-------------|
| `workspace_id` | ✅ | `sources.workspaceId` | 正则 `tapd_fe/(\d+)/` |
| 处理人 | ✅ | `sources.owner` | "处理人/负责人/指派给: XXX" |
| `storyId` | ✅ | 顶层 `storyId` | `/start fixbugs <storyId>` 或用户指定 |
| `story_id` | ✅（fixbugs） | `sources.storyIdInTapd` | `/story/detail/{story_id}`（**关联查询唯一依据，缺失即无法判归属**） |
| 状态筛选 | 选填 | `sources.statusFilter` | 默认 `new\|reopened` |
| 终端类型 | 选填 | `sources.terminal` | `H5` / `PC` / 小程序 |

### Step 2：采集需求关联 Bugs

**权威查询口径、8 状态枚举与参数坑见唯一信源 [query-rules.md](../tapd-bug-cron/references/query-rules.md)，先读它、不要另造规则。**

1. `get_stories_or_tasks(workspace_id, story_id)` → 获取需求标题（用于命名报告）。
2. `get_related_bugs(workspace_id, story_id)` → 获取关联 `bug_id` 列表（`N = data.length`）。
3. 一次批量 `get_bug(workspace_id, { id: "<N 个 bug_id>", current_owner, status: "new|reopened", limit: 200, fields })`（`N > 200` 时按 100 一批切片；`count > 0` 但 `data` 空时须加大 `limit` 重查）。

硬约束：
- ❌ 禁止不带 `id` 的 `get_bug(status="new|reopened")` workspace 级全量拉取、禁止按标题关键词兜底、禁止 `get_bug({story_id})`（恒为空）。
- ✅ **区分「真 0 条」与「接口/权限失败」**：仅当 `get_stories_or_tasks` 与 `get_related_bugs` 均成功且返回空数组（或过滤后确为 0 条）时才写 `bugs: []`；若遇 `403` / 无权限 / 工具报错，**禁止**写 `bugs: []`（`harness.js` 会将其判为 `terminal / no_bugs_matched` 静默结束），必须明确报错并在 `open-questions.json` 记 `blocking: true` 升级人工。
- ⚠️ `/start fixbugs` 必须走需求级 `get_related_bugs`；`get_bug(id=<bug_id>)` 仅限独立单缺陷分析。

### Step 3：读取 Bug 详情

`status` / `title` / `description` 已在 Step 2 批量 `get_bug` 拿齐（仅当 Step 2 漏带字段时按需补查），无需对每个缺陷重复调 `get_bug`。逐条必调项：
- **必调**：**`get_comments`（无条件全读，不论 `new`/`reopened`）**——测试常把复现域名/版本/录屏写在评论里。确无评论时记 `commentCount: 0` 并留空 `commentDigest`（门控检查缺失会记 warning）。
- **有则读**：`get_entity_attachments`、`get_image`、`get_entity_custom_fields`。

### Step 4：逐条采集事实

1. **问题理解与终端识别**：1-2 句复述问题、预期 vs 实际；区分 **H5**（小程序/Vant/移动端/`vzanlivemobile`）与 **PC**（客服工作台/Element/`userlive`）。
2. **代码定位（双源并行 + 兜底）**：同时发起 `kb-query`（业务语义与 `domains/<id>.md §4` 历史踩坑）∥ `graphify query/explain/path`（结构与调用链）；仅当两者均未命中时用 `Grep` / `Glob` 兜底搜索。定位到**具体文件 + 函数 + 行号即停**（两边冲突以源码为准，仅图谱命中建议后续 `kb-update`）。
3. **根因追踪**：判断代码/数据/接口/环境归属，追踪 `API → Store → computed → 渲染` 数据流与触发条件（只说「为什么错」，不说「怎么改」）。
4. **复现步骤**：按「前置条件 / 复现步骤 / 预期结果 / 实际结果 / 复现概率」从描述+评论+截图还原；**信息不足如实标注「TAPD 未提供，需向报告人确认」**并转 `open-questions.json`，严禁编造。

### Step 5：分类 + 产出两个文件 + 非前端即时回写

#### 5.1 责任方分类（`category` 映射）

| 报告分类 | 负责方 | `bug-list.json` `category` | 说明 |
|---|---|---|---|
| 前端-Bug / 前端-体验 | 前端修改/优化 | `frontend` | 逻辑/渲染/交互问题 |
| 后端-Bug / 后端-缺失 | 后端修复/补充 | `backend` | 接口报错、数据错误、缺字段/接口（转 `open-questions.json` `blocking: true`） |
| 协作-联调 | 双方协作 | `collab` | 协议不一致（同上，不排进前端 task） |

#### 5.2 产出路径（缺一不可）

```text
${STORY_DIR}/{storyTitle}_bug分析报告.md   ← 人读，事实记录（后缀必须为 _bug分析报告.md）
${STORY_DIR}/bug-list.json                 ← 程序读，唯一结构化信源（Phase 0→1 门控硬校验）
```

报告文件名取 `get_stories_or_tasks` 标题并替换非法字符为 `_`；两者缺陷集合与分类必须严格一致。`bug-list.json` 样例：

```json
{
  "syncedAt": "2026-11-13T10:20:00+08:00",
  "bugs": [
    {
      "bugId": "1218765",
      "title": "会话窗口缺少工单草稿标识",
      "status": "new",
      "category": "frontend",
      "commentCount": 3,
      "commentDigest": "测试补充：仅在 PC 端复现，H5 正常"
    },
    {
      "bugId": "1218790",
      "title": "工单列表不显示草稿状态",
      "status": "new",
      "category": "backend",
      "commentCount": 0
    }
  ]
}
```

- `status` 为 TAPD **原始状态 key**（非本地修复进度）；`writeback` 由 `tapd-writeback.js --record` 写入，**不要手写**。

#### 5.3 报告结构

按 `# {storyTitle}_bug分析报告` 输出四节：`## 1. 总览`（含 Bug ID / 标题 / 终端 / 分类 / 优先级 / 文件）→ `## 2. 按项目分组的 Bug 清单` → `## 3. 逐条详细分析`（每条含 `#### 缺陷复述`、`#### 复现步骤`、`#### 根因分析`［`##### 数据流追踪` / `##### 触发条件` / `##### 代码定位`］）→ `## 4. 优先级排序`。

> 🚫 不得出现 `#### 修复建议` / `#### 修复方案` / `#### 解决方案` / `#### 测试验证` 等章节（Phase 0→1 门控 `policy.js` 会扫描拦截记 warning）。

#### 5.4 非前端缺陷立即 TAPD 回写（仅 `backend` / `collab`）

`frontend` 此处**不写评论**（留待 Phase 3 验收通过后由代码审查师统一写）。`backend` / `collab` 分析完即通过 `create_comments` 写转交评论（**不改状态**），写前先结合 `get_comments` 检查是否已发过同类评论避免重复：

```bash
# 1. 首次校验状态映射（本轮一次）
node "${CLAUDE_PLUGIN_ROOT}/scripts/services/tapd-writeback.js" <storyId> --check-status-map '<get_workflows_status_map 返回 JSON>'

# 2. 生成协议契约正文（to_backend / to_collab，写清服务/接口/字段/预期，禁贴代码与源码路径，目标 500 字内）
node "${CLAUDE_PLUGIN_ROOT}/scripts/services/tapd-writeback.js" <storyId> --compose to_backend \
  --symptom '工单列表不显示草稿状态' --frontend-checked '前端已透传 orderId' \
  --backend-service '工单服务' --api-endpoint 'GET /api/tickets' \
  --fields '缺少 draftFlag' --expected-behavior '列表返回 draftFlag'

# 3. 将输出 JSON 的 text 原样传给 create_comments，随后登记去重凭证：
node "${CLAUDE_PLUGIN_ROOT}/scripts/services/tapd-writeback.js" <storyId> --record <bugId> --kind to_backend
```
