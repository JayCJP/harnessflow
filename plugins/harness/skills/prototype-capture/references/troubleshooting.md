# Prototype Capture 运行期排障手册

> 确定性命令、CWD 绑定、拦截页循环、视口缩放与收尾逻辑已全部封装进 `scripts/`；本手册只记录调用 `capture.js` 出现异常或脚本交回判断权时的排查与判读方法（模块实现注释见 `scripts/runner.js` / `probe.js` / `collect.js`）。

## 一、症状 → 对策速查

| 症状 | 常见根因 | 对策 |
|---|---|---|
| `preflight` 报缺 CLI / 退出码 2 | 未安装 `@playwright/cli` | `npm install -g @playwright/cli@latest`（或 `npx @playwright/cli`） |
| `Browser is already in use` / 进程卡死 | 残留 `playwright-cli` daemon 锁住 profile | 跑 `node "<skill 根>/scripts/capture.js" finish --work-dir <dir>` |
| session 拒绝执行 / 提示重开 | client-daemon 版本错配 | 先 `finish`（或 `playwright-cli kill-all`），再重新 `run` |
| `status: "need_llm"` | 脚本认不出托管宿主页面树结构 | 读 `capture-result.json` 中 `needLlm[].probe` 与 `nextAction`，用 `capture.js page --target <ref\|css> --name <名>` 补抓后重跑 `render` |
| `status: "partial"`（缺说明或截断） | 说明隐藏在非标准面板、Canvas 无 DOM 或容器带局部滚动条 | 读 `capture-result.json` 页内 `degradations[].advice`；仅凭截图可见信息如实标注，存疑转 `open-questions.json`（`blocking: false`） |
| 抓到全是「反诈 / 声明 / 登录」 | 前置拦截页循环未点掉或页面需登录 | 拦截页用 `page` 补点或确认 URL；需登录则标 `skipped`，在 `open-questions.json` 记 `blocking: true` 向用户要截图 |
| 页面清单页数与原型标注不一致 | 左下「图层/辅助面板」混入幽灵页，或页面树默认折叠漏页 | 对比 `prototype-capture.md`「抓取局限」提示与左上角总页数，用 `capture.js page` 按 ref 补抓漏页 |
| 截图文字糊成一片 | 托管平台按窄视口自动缩放到 36% 左右 | 打开 PNG 看工具栏缩放百分比是否接近 `100%`；确认 `run` 未错误传入 `--terminal h5` 跑 PC 原型 |
| `failed` / 链接 403 / 超时 | 分享链接过期、无权限或网络阻断 | 读 `capture-result.json` `errors[]`，如实反馈用户确认链接 |

## 二、daemon 残留清理（中断后必查）

`playwright-cli` 采用 client-daemon 后台常驻架构。若脚本被异常强杀，浏览器 daemon 可能残留并持续占用内存/profile 锁：

1. 首选幂等收尾命令（依次执行 `close → kill-all → --json list` 复查）：
   ```bash
   node "<skill 根>/scripts/capture.js" finish --work-dir <storyDir>/prototype-work
   ```
2. 若 `playwright-cli --json list` 已无记录但仍提示 profile 被占用或内存异常：执行 `playwright-cli kill-all`；仍残留则在系统进程检查孤立 `msedge` / `chrome`（`--type=renderer` 且无正常窗口关联）。

## 三、人工判读 `need_llm` / `partial`（不瞎猜原则）

- **Canvas 渲染（`field_from_screenshot`）**：DOM 无语义时字段仅来自截图识别，**禁止推测未显示字段名与校验规则**，在交接需求分析时标注来源局限。
- **说明缺失（`notes_missing`）**：脚本已用 `textContent` 与多组关键词尝试提取；仍为空说明原型本身未配说明文字或属图片/Canvas 绘制，直接查看整页截图并在材料中如实记录。
- **重出材料（无需重开浏览器）**：用 `capture.js page` 补抓缺页后，执行纯函数渲染刷新即可：
  ```bash
  node "<skill 根>/scripts/capture.js" render --result <workDir>/capture-result.json --out <storyDir>/prototype-capture.md
  ```
