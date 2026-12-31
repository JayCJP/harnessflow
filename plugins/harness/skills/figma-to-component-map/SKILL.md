---
name: figma-to-component-map
description: >
  生成完整的 Figma 画板清单（figma-frame-inventory.json），按「一个组件文件 ↔ 一个 Figma node」
  的粒度精确绑定。任务规划师从 task 拆出涉及的组件，在 Figma 中找到对应 node；
  找不到对应 node 的组件标记为「无对应设计稿」，不硬凑、不兜底钻取。
  当 Story 含有 Figma 设计稿链接时，由 Phase 1 任务规划师调用本 skill。
---

# Figma 设计稿 → 组件映射

## 前置条件与 MCP 策略

- **必须已启动 Figma 桌面客户端**并打开对应设计文件；未运行立即告知用户并停止，**禁止**回退缓存。
- 首次调用失败最多重试 2 次（共 3 次），均失败则停止汇报，不瞎猜实现。
- 工具分工：Phase 1 任务规划师**只用 `get_metadata`** 扫页面与帧结构（禁止调 `get_design_context` / `get_screenshot`）；Phase 2 开发工程师才用 `get_design_context` + `get_screenshot`（必要时 `get_variable_defs`）拉完整设计规格。

## 核心边界（必读）

1. **绑定粒度 = 一个组件文件 ↔ 一个 Figma node**（如 `AgentGroupDialog.vue` ↔「编辑分组弹窗」node），禁止拆到组件内部输入框/按钮/表格列，禁止递归钻取控件叶子节点。
2. **找不到就不匹配**：无对应 frame 的组件在 `figma-frame-inventory.json` 标 `matched: false` + `reason: "无对应设计稿"`，开发工程师自行实现。
3. **仅产出一个文件，不填 `designSpec`**：本 skill 唯一产出为 `.codebuddy/plans/<storyId>/figma-frame-inventory.json`（含 `frames` 与 `tasks`，不含 `designSpec`）。
4. **门控边界**：`matched: false` 条目只留在 inventory 中；写入 `task-dag.json` 的 `task.figmaRefs[]` 时**仅保留已匹配项**（每项必含非空 `nodeId` 与完整 `link`，否则 Phase 1→2 门控 `contracts.js` 报 `invalid_figma_ref`）。

---

## 执行步骤（Phase 1 任务规划师专用）

```text
组件清单拆解 (第 0 步) → Figma frame 扫描 (第 1-2 步) → 一对一匹配 (第 3 步) → 构造链接与产出 (第 4-5 步)
```

### 第 0 步：Task 组件拆解

对每个 UI task 列出实际触达的组件文件 `vueComponents`（粒度锁定文件级，勿拆内部控件，勿只写整页容器）：
- 新增组件时可定位同页面同类参照组件的 node；无参照则标「无对应设计稿」。

```text
✅ { file: "AgentGroupDialog.vue", name: "编辑分组弹窗" }
❌ { file: "AgentGroupDialog.vue", name: "保存按钮" }     ← 内部控件不是独立组件
❌ { file: "设置页.vue", name: "设置页" }                 ← 太泛，应到被改子组件
```

### 第 1~2 步：列页面并扫描 frame 树

1. 调 `get_metadata`（不传 `nodeId`）获取顶层页面 GUID 与名称（如 `0:1` / "设置页"）。
2. 对涉及目标组件的页面调 `get_metadata`（传入 `nodeId`）获取页面下 frame/component 节点树（**子画板 >10 个的页面优先保持 `get_metadata`，避免截断**；以 `.` 开头的 Figma 组件库实例参考其父 frame 尺寸）。

常见 frame 类型语义特征：
- **page（页面）**：匹配当前终端视口的页面根画板（如 PC 常见 1440/1920 宽，或 H5 常见 375/750 宽），含表头/筛选栏/标签栏；
- **dialog（弹窗）**：中等浮层容器（常见宽 400–800px），含标题栏与底部操作区；
- **drawer（抽屉）**：侧滑面板容器（常见宽 900–1000px），含抽屉标题栏；
- **component（组件）**：独立可复用局部画板（表格/表单/卡片片段）。

### 第 3 步：组件 ↔ Figma node 一对一匹配

按优先级匹配：**名称精确一致/包含 → 组件名与 frame 语义对应 → 控件类型词对应**（Dialog/Table/Form/Tabs/Select 等）。
- 唯一命中：`matchConfidence: "high"`（或 `"medium"`）；
- 多候选：取语义最接近者标 `medium`，用 `note` 备注候选项；
- 未命中：标 `matched: false` + `reason: "无对应设计稿"`。

### 第 4 步：构造完整 node 链接

```text
https://www.figma.com/design/{fileKey}/{urlEncodedFileName}?node-id={dashNodeId}&m=dev
```

注意：**URL 中 `node-id` 用 `-`（`3020-83533`），API / `nodeId` 字段用 `:`（`3020:83533`）**；每个匹配节点必须给完整 URL。

### 第 5 步：输出 `figma-frame-inventory.json`

写入 `.codebuddy/plans/<storyId>/figma-frame-inventory.json`：

```json
{
  "fileKey": "qim2RjyYi833JXyFeIJd88",
  "fileName": "客服系统",
  "frames": [
    {
      "id": "3020:83533",
      "name": "编辑分组弹窗",
      "type": "dialog",
      "link": "https://www.figma.com/design/qim2RjyYi833JXyFeIJd88/%E5%AE%A2%E6%9C%8D%E7%B3%BB%E7%BB%9F?node-id=3020-83533&m=dev",
      "rect": { "w": 634, "h": 520 }
    }
  ],
  "tasks": [
    {
      "taskId": "T1",
      "taskTitle": "编辑分组弹窗-表单字段校验增强",
      "vueComponents": [
        { "file": "AgentGroupDialog.vue", "name": "编辑分组弹窗" },
        { "file": "ExportConfirmDialog.vue", "name": "导出确认弹窗" }
      ],
      "figmaRefs": [
        {
          "vueFile": "AgentGroupDialog.vue",
          "nodeId": "3020:83533",
          "name": "编辑分组弹窗",
          "type": "dialog",
          "link": "https://www.figma.com/design/qim2RjyYi833JXyFeIJd88/%E5%AE%A2%E6%9C%8D%E7%B3%BB%E7%BB%9F?node-id=3020-83533&m=dev",
          "matchConfidence": "high"
        },
        {
          "vueFile": "ExportConfirmDialog.vue",
          "matched": false,
          "reason": "无对应设计稿（按现有通用确认弹窗样式实现）"
        }
      ]
    }
  ]
}
```

## 输出模板（汇报摘要用）

```markdown
## Figma → 组件清单（组件级精确绑定，共 N 个 task）

### Task T1：编辑分组弹窗-表单字段校验增强

| 组件文件 | Figma Node ID | 完整 Figma 链接 | 置信度 | 状态 |
|---|---|---|---|---|
| `AgentGroupDialog.vue` | `3020:83533` | [链接](https://...) | high | ✅ 已匹配 |
| `ExportConfirmDialog.vue` | — | — | — | ❌ 无对应设计稿 |
```

> 设计细节不在此拉取与列举——Phase 2 由开发工程师按 `task-dag.json` 中已匹配的 `figmaRefs[].nodeId` 调 `get_design_context` + `get_screenshot` 100% 还原。
