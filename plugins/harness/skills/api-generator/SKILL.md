---
name: api-generator
description: 当用户提供 Swagger JSON 文件路径或 URL 或者 api doc 文档，并希望按模块或接口路径生成接口定义、请求函数和 JSDoc 注释时使用。适用于任意项目，不依赖固定业务目录。
---

# API Generator

从 Swagger v2 / OpenAPI v3 JSON 提取接口定义，输出 **JavaScript + JSDoc（默认）** 或 **TypeScript interface（`-t`）** 请求函数。

## 适用场景与输入要求

- **触发**：给出本地 Swagger JSON 路径或远程 URL，要求按模块（Tag）或接口路径（Path）生成请求函数 / JSDoc / TypeScript 类型。
- **必需输入**：API 文档来源（本地 `.json` 或 `http(s)://` URL，脚本无默认 JSON 兜底）+ 提取目标（Tag 模块名或 `/` 开头的接口路径）。未提供来源时直接提醒用户补充后退出。

## 调用方式（基于当前 skill 根目录）

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/api-generator/scripts/index.js" [选项] [参数]
```

| 参数 | 说明 |
|---|---|
| `-f, --file <文件或URL>` | 指定本地 Swagger JSON 或远程 URL（必填，或作位置参数自动识别） |
| `-m, --module <模块名>` | 提取指定 Tag 模块下全部接口 |
| `-p, --path <接口路径>` | 提取指定路径接口（普通字符串识别为模块，`/` 开头识别为路径） |
| `-t, --typescript` | 输出 TypeScript interface 与类型注解函数（默认 JS + JSDoc） |
| `-h, --help` | 查看帮助 |

示例：
```bash
node ./scripts/index.js -f "./api-docs.json" -m "用户模块"
node ./scripts/index.js -t -f "https://example.com/api-docs.json" -p "/api/order/create"
node ./scripts/index.js "https://example.com/api-docs.json" "订单模块" "/api/user/detail"
```

## 工作流与输出原则

1. 显式将文件/URL 传入 `scripts/index.js` 执行，保留脚本解析、命名清理（如移除 `_1` / `UsingPOST`）与 Git Bash 路径兼容结果，不擅自改写结构。
2. 未命中模块或路径时原样提示用户；若需写入业务文件，再按目标项目现有请求风格与 `baseURL` 约定整合。
3. **模板约定提示**：当前脚本默认使用 `${ai_url}` 作为 baseURL 占位及 `ApiResponse<T>` 解包风格——这属于脚本当前默认模板约定，而非所有目标项目的通用前提，落库时按项目实际封装调整。

JavaScript 输出示例（默认）：
```javascript
/**
 * 查询知识
 * @param {object} data
 * @param {string} [data.docIds] - 知识id列表
 * @returns {Promise<{ code: number, data: { context: string, name: string }[], msg: string }>}
 */
export const selectRef = data => post(`${ai_url}/api/v1/zbKnowledge/select_ref`, data);
```

TypeScript 输出示例（`-t`）：
```typescript
interface ApiResponse<T> { code: number; data: T; msg: string; }
interface SelectRefRequest { docIds?: string; }
interface SelectRefResponse { context: string; name: string; }
export const selectRef = (data: SelectRefRequest): Promise<ApiResponse<SelectRefResponse[]>> =>
  post(`${ai_url}/api/v1/zbKnowledge/select_ref`, data);
```

## 脚本文件

- `scripts/index.js`：CLI 入口、参数解析与数据源加载
- `scripts/swagger-parser.js`：Swagger v2 / OpenAPI v3 解析与 JS/TS 生成
