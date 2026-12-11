# 网页输入内容发送到飞书群

极简内部工具：在网页输入 1–500 字，点击「发送」，通过飞书自定义机器人把纯文本消息投递到指定群。

- 单页前端（`index.html`，内联 CSS/JS，无第三方资源）
- 最小后端（`server.js`，Node.js 内置 `http` + 全局 `fetch`，零运行时依赖）
- 无数据库、无构建步骤、无框架

## 目录结构

```text
.
├── index.html            # 单页前端
├── server.js             # 后端：loadConfig / createServer / CLI 入口
├── package.json          # type=module；scripts: start / test
├── test/
│   └── server.test.js    # node:test + 本地 mock 上游
├── .env.example          # 配置占位符（无真实凭据）
├── .gitignore            # 忽略 .env 等
└── README.md
```

## 环境要求

- Node.js >= 22（依赖原生 `fetch`、`AbortSignal.timeout`、`node --test`、`node --env-file`）

## 配置

仅通过环境变量或 `.env`（Node `--env-file`）注入，页面内无配置入口。

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `FEISHU_WEBHOOK_URL` | 是 | 无 | 飞书自定义机器人 webhook 完整地址，仅后端读取 |
| `PORT` | 否 | `3000` | 监听端口 |
| `HOST` | 否 | `0.0.0.0` | 监听地址 |
| `RATE_LIMIT_MAX` | 否 | `5` | 单 IP 每窗口最大请求数 |
| `RATE_LIMIT_WINDOW_MS` | 否 | `60000` | 限流滑动窗口（毫秒） |
| `FEISHU_TIMEOUT_MS` | 否 | `10000` | 上游请求超时（毫秒） |

⚠️ 真实 webhook 是凭据：只写入本地 `.env`（已被 `.gitignore` 忽略）或部署环境的变量中，**不要提交到仓库、不要写进 README/日志/前端**。若怀疑泄露，请立即在飞书侧重置机器人 webhook。

## 启动

```bash
# 方式一：环境变量
FEISHU_WEBHOOK_URL='<你的 webhook>' npm start

# 方式二：本地 .env（复制 .env.example 后填写真实值）
cp .env.example .env
# 编辑 .env，填写 FEISHU_WEBHOOK_URL
node --env-file=.env server.js
```

启动成功后仅输出 `listening on http://<HOST>:<PORT>`。缺少 `FEISHU_WEBHOOK_URL` 时进程以非 0 退出码快速失败，错误信息只包含变量名。

浏览器打开 `http://localhost:3000/` 即可使用。

## 接口

### `POST /api/send`

请求：

```http
Content-Type: application/json

{"content": "要发送的文本"}
```

成功：HTTP 200 `{"ok": true}`，上游 payload 固定为：

```json
{"msg_type": "text", "content": {"text": "[网页消息] <去首尾空白后的内容>"}}
```

失败统一为 `{"ok": false, "error": "<CODE>", "message": "<中文提示>"}`：

| HTTP | error | 触发条件 |
| --- | --- | --- |
| 400 | `INVALID_JSON` | 请求体不是合法 JSON |
| 400 | `INVALID_CONTENT` | `content` 缺失/非字符串/去空白后不在 1–500 码点 |
| 404 | `NOT_FOUND` | 未知路径 |
| 405 | `METHOD_NOT_ALLOWED` | `/api/send` 非 POST（带 `Allow: POST`） |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超过 8 KiB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Content-Type 非 `application/json` |
| 429 | `RATE_LIMITED` | 超出限流配额（带 `Retry-After` 与 `retryAfterSeconds`） |
| 500 | `INTERNAL_ERROR` | 未预期异常（无堆栈/路径/凭据） |
| 502 | `UPSTREAM_FAILED` | 飞书非 2xx、业务码非 0、超时或网络错误（不回显上游内容） |

## 测试

```bash
npm test
```

- 使用 `node --test` 与本地 mock 上游（`127.0.0.1`），全程无需外网、不会产生真实消息。
- 覆盖 AC-01～AC-21：参数边界、错误映射、限流、超时、凭据不泄露、前端静态约束等。

## 人工验收（真实发送，硬上限 3 条）

自动化全部通过后再执行；建议使用真实 webhook 的独立实例，失败重试优先用无效 webhook 实例模拟，避免消耗真实消息额度。

| 编号 | 操作 | 期望 | 真实发送计数 |
| --- | --- | --- | --- |
| MAN-01 | 真实 webhook 启动，发送 1 条中文 | 群内收到 `[网页消息] <内容>` | 1 |
| MAN-02 | 发送中连续点击 | 按钮禁用、显示「发送中…」，仅 1 条消息 | 0 |
| MAN-03 | 成功后观察 | 「发送成功」、输入清空、按钮恢复 | 0 |
| MAN-04 | 无效 webhook 实例触发失败后恢复重试 | 失败可见、内容保留、按钮恢复；重试只新增 1 条 | 1 |
| MAN-05 | 统计 | 累计真实消息 ≤ 3 条 | — |

记录执行时间、发送条数、群内截图/消息链接（如有）与失败重试情况。

## 安全边界与限制

- **无鉴权**：能访问页面者即可发送消息。必须部署在可信网络/VPN 或已有 SSO、网关之后，**禁止直接暴露公网**；HTTPS 由外部反向代理终止。
- **凭据零落盘**：webhook 只存在于后端环境变量；前端、响应、日志、测试中均不出现；自动化测试仅指向本地 mock。
- **限流为单实例内存实现**：重启清零、不跨实例共享；多实例部署需在网关层另行限流。限流键取 socket 对端地址，不信任 `X-Forwarded-For`。
- **不做自动重试**：单次 API 调用至多一次上游请求，避免群内重复消息；重试由用户手动触发。
- **不持久化消息内容**，默认不记录正文。