# INSTALL — Harness Marketplace 安装指南（面向 AI 代理）

> 本文档指导 **AI 代理**（Claude Code / CodeBuddy Code）在本机安装 Harness 插件市场并完成验证。
> 人类用户请参阅 [README.md](./README.md)。
> 本仓库同时兼容 **Claude Code** 与 **CodeBuddy Code**（市场清单位于 `.claude-plugin/marketplace.json` 与 `.codebuddy-plugin/marketplace.json`，内容一致）。

---

## 0. 安装前检查（AI 必须先确认）

| # | 检查项 | 通过条件 | 失败处理 |
|---|--------|---------|---------|
| 1 | 工具已安装 | 已安装 **Claude Code** 或 **CodeBuddy Code**（任一即可，支持 `/plugin` 命令） | 提示用户先安装宿主工具 |
| 2 | GitHub 可访问 | `git ls-remote https://github.com/JayCJP/harnessflow.git` 返回 refs | 提示用户检查网络与 GitHub 权限 |
| 3 | 仓库结构完整 | 存在 `.codebuddy-plugin/marketplace.json`（或 `.claude-plugin/marketplace.json`）与 `plugins/harness/plugin.json` | 提示用户仓库克隆不完整 |
| 4 | 零运行时依赖 | `plugins/harness/package.json` 的 `dependencies` 为 `{}`，纯 Node.js 内建模块运行（**无需 `npm install`**） | 若报外部模块缺失说明仓库异常，检查 git 状态 |

---

## 1. 添加市场

```bash
/plugin marketplace add https://github.com/JayCJP/harnessflow.git
```

- 添加成功后市场名为 **`harness-marketplace`**（配置了 SSH 密钥可改用 `git@github.com:JayCJP/harnessflow.git`）。
- 验证：执行 `/plugin marketplace list`，输出包含 `harness-marketplace`。

---

## 2. 安装插件

```bash
/plugin install harness@harness-marketplace
```

默认选 **用户作用域**（本机所有项目生效）；团队协作随仓分发可选 **项目作用域**（写入 `.codebuddy/settings.json`）。

---

## 3. 重新加载插件

```bash
/reload-plugins
```

安装即生效，无需重启工具。

---

## 4. 验证安装（AI 必须执行）

### 4.1 插件列表确认

```bash
/plugin list
```

确认输出包含 `harness` 插件。

### 4.2 统一 CLI 与原生门控冒烟测试

在任意项目目录下执行（纯只读，不修改业务代码）：

```bash
node <插件安装路径>/plugins/harness/scripts/commands/harness.js status
```

预期：返回合法 JSON（含 `ok` / `activeStoryId` / `workflows` 字段，无 `MODULE_NOT_FOUND` 或语法报错）。

可选核验原生 JS 契约校验层加载正常：

```bash
node -e "const c = require('<插件安装路径>/plugins/harness/scripts/lib/contracts'); console.log('contracts OK:', typeof c.checkPhaseArtifact)"
```

预期输出：`contracts OK: function`。

---

## 5. 安装后可用能力

| 类型 | 内容 |
| --- | --- |
| **工作流 Skill** | `/start`（5-Phase 端到端自动化，含 `run` / `fixbugs`）、`/end`（暂停/解锁）、`/archive`（归档/复档）、`/evolve`（流程复盘） |
| **角色代理（5 个）** | 需求分析师、任务规划师、前端开发工程师、代码审查师、发布助手 |
| **知识库 Skill（3 个）** | `kb-init`（纯 AI 建库/刷新）、`kb-query`（两步极速检索 + `graphify` 双源验证）、`kb-update`（增量同步 + 代码更改总结） |
| **专项 Skill** | `api-generator`、`figma-to-component-map`、`prototype-capture`、`tapd-bug-analyzer`、`tapd-bug-cron` |
| **钩子（2 个）** | `SessionStart`（`session-start.js` 恢复上下文）+ `PreToolUse`（`guard.js` 统一写保护守卫） |

### 按需外部 MCP 依赖（不影响插件本体安装）

| 能力 | 依赖 |
|------|------|
| Bug 分析 / 缺陷修复 / 需求拉取 | TAPD MCP |
| 设计稿还原 / 组件映射 | Figma MCP |
| 创建 Merge Request | GitLab MCP |
| 交付后按需云端构建 | DevOps MCP |

---

## 6. 常用配置

安装后可在 `/plugin` 界面修改：

| 配置项 | 类型 | 说明 | 默认值 |
| --- | --- | --- | --- |
| `workspaceRoot` | string | 默认工作区根目录 | `D:/workfile` |

---

## 7. 故障排除

| # | 症状 | 排查步骤 |
|---|------|---------|
| 1 | 市场添加后无法加载 | ① `git ls-remote <market-url>` 确认可达；② 确认存在 `.codebuddy-plugin/marketplace.json`；③ 检查本地缓存目录写权限 |
| 2 | 安装时提示「路径未找到」 | 使用 Git 型市场地址（`https://...git`），不要使用普通网页 URL |
| 3 | 命令 / 技能不显示 | ① `/reload-plugins`；② 清理 `~/.codebuddy/plugins/cache` 后重装 |
| 4 | Hook 拦截异常 | 检查 `plugins/harness/hooks/hooks.json` 命令引号是否闭合；查看 `.codebuddy/plans/<storyId>/debug.jsonl` 中 `hook_decision` 记录 |
| 5 | 回放工作流过程 | `node <插件安装路径>/plugins/harness/scripts/audit/debug-replay.js <storyId> --card` |

---

## 8. 卸载

```bash
/plugin uninstall harness@harness-marketplace
/plugin marketplace remove harness-marketplace   # 会同时卸载该市场下所有插件
```

---

## 9. 仓库结构（维护者参考）

```text
harness-marketplace/
├── .codebuddy-plugin/marketplace.json   # CodeBuddy Code 市场清单
├── .claude-plugin/marketplace.json      # Claude Code 市场清单
└── plugins/harness/
    ├── plugin.json                      # 插件元信息（agents/skills/hooks/outputStyles）
    ├── agents/                          # 5 个工程角色代理
    ├── skills/                          # start/end/archive/evolve、kb-init/kb-query/kb-update、api-generator、figma-*、prototype-capture、tapd-*
    ├── hooks/hooks.json                 # SessionStart (session-start.js) + PreToolUse (guard.js)
    ├── scripts/
    │   ├── commands/harness.js          # 统一 CLI 入口
    │   ├── services/                    # policy / prompt-builder / tapd-writeback / archive
    │   ├── lib/                         # paths / phases / artifacts / repos / story-state / contracts / scope / debug-log / kb-profile / hook-runner / stdin
    │   ├── hooks/                       # guard.js / session-start.js
    │   ├── audit/debug-replay.js        # 调试日志回放
    │   └── __tests__/                   # 串行回归测试（npm test）
    └── output-styles/
```
