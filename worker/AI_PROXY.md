# AI 代理配置说明

本文档说明 `worker/agnes-proxy.js` 的上游配置、部署方式、模型切换、限流处理和排障方法。以后更换模型供应商时，优先修改本文档列出的变量，不要改代码。

## 1. 架构

```
前端 ai-assistant.js
  -> https://ai.aiui.de5.net/api/agnes/v1/chat/completions
  -> Cloudflare Worker: worker/agnes-proxy.js
  -> AI_UPSTREAM_BASE_URL + AI_UPSTREAM_PATH_PREFIX + 请求路径
  -> 上游 AI API
```

- 前端 endpoint 保持 `/api/agnes/v1/chat/completions` 不变。
- Worker 统一代理聊天、图片、视频请求。
- 上游地址、Key、聊天/图片/视频模型全部由 Worker 变量和 Secret 控制。
- 前端 `chat-knowledge.js` 里的 model 只是占位/回退；聊天请求实际模型以 `AI_CHAT_MODEL` 为准。

## 2. 配置项

### 2.1 普通变量：`wrangler.toml`

```toml
[vars]
AI_UPSTREAM_BASE_URL = "https://token.sensenova.cn"
AI_UPSTREAM_PATH_PREFIX = "/v1"
AI_CHAT_MODEL = "sensenova-6.8-flash-lite"
AI_IMAGE_MODEL = "sensenova-u1.6-lite"
AI_VIDEO_MODEL = ""
AI_ALLOW_CLIENT_KEY = "false"
```

| 变量 | 必填 | 说明 |
|---|---|---|
| `AI_UPSTREAM_BASE_URL` | 是 | 统一上游根地址，不要带末尾 `/`。可以包含路径，例如 `https://example.com/openai`。 |
| `AI_UPSTREAM_PATH_PREFIX` | 否 | 默认 `/v1`。如果上游地址本身已包含 `/v1`，代码不会重复拼接。设为空字符串表示不追加前缀。 |
| `AI_CHAT_MODEL` | 否 | 聊天模型。非空时 Worker 强制覆盖请求体里的 `model`。 |
| `AI_IMAGE_MODEL` | 否 | 图片模型。留空则不覆盖调用方传入的模型。 |
| `AI_VIDEO_MODEL` | 否 | 视频模型。留空则不覆盖调用方传入的模型。 |
| `AI_ALLOW_CLIENT_KEY` | 否 | 默认 `false`。为 `false` 时忽略前端 `X-Api-Key`，只使用服务端 Secret。 |

### 2.2 Secret：上游 Key

```powershell
wrangler secret put AI_UPSTREAM_API_KEY
```

- Key 不会写入代码、不会返回前端、不会记录日志。
- 兼容回退顺序：`AI_UPSTREAM_API_KEY` -> `SENSENOVA_API_KEY` -> `AGNES_API_KEY`。
- 图片和视频与聊天共用同一个上游 Key。
- `GET /api/agnes/config` 只返回 `key_configured: true/false`，不会返回 Key 本身。

## 3. 路径拼接规则

前端请求：

```
/api/agnes/v1/chat/completions
```

Worker 处理：

1. 去掉 `/api/agnes`，得到 `/v1/chat/completions`。
2. 去掉 `/v1` 前缀，得到 `/chat/completions`。
3. 拼接 `AI_UPSTREAM_BASE_URL` + `AI_UPSTREAM_PATH_PREFIX` + `/chat/completions`。

示例：

```text
AI_UPSTREAM_BASE_URL=https://token.sensenova.cn
AI_UPSTREAM_PATH_PREFIX=/v1
最终：https://token.sensenova.cn/v1/chat/completions
```

如果上游地址已经带 `/v1`：

```text
AI_UPSTREAM_BASE_URL=https://token.sensenova.cn/v1
AI_UPSTREAM_PATH_PREFIX=/v1
最终：https://token.sensenova.cn/v1/chat/completions
```

不会出现 `/v1/v1`。

## 4. 模型覆盖

- 聊天：`AI_CHAT_MODEL` 非空时覆盖请求体 `model`。
- 图片：`AI_IMAGE_MODEL` 非空时覆盖。
- 视频创建：`AI_VIDEO_MODEL` 非空时覆盖；视频轮询 GET 不改 body。
- 变量留空时保留调用方传入的模型。
- 前端不需要因为换模型而重新构建；改 Worker 变量并部署即可。

## 5. 代理端点

| 端点 | 说明 |
|---|---|
| `POST /api/agnes/v1/chat/completions` | 聊天，支持 `stream: true` SSE |
| `POST /api/agnes/v1/images/generations` | 图片生成 |
| `POST /api/agnes/v1/videos` | 创建视频任务 |
| `GET /api/agnes/v1/videos/:id` | 查询视频任务 |
| `GET /api/agnes/v1/models` | 模型列表，透传上游 |
| `GET /api/agnes/config` | 代理配置，不含 Key |

## 6. 部署

```powershell
# 1. 设置或轮换上游 Key
wrangler secret put AI_UPSTREAM_API_KEY

# 2. 检查配置
wrangler deploy --dry-run

# 3. 部署
wrangler deploy
```

如果使用 CI：提交并推送 `main`，由现有流程部署。

## 7. 验证

### 7.1 查看配置

```powershell
Invoke-RestMethod -Uri "https://ai.aiui.de5.net/api/agnes/config" -Method Get
```

确认：

- `models.text[0].id` 等于 `AI_CHAT_MODEL`
- `key_configured` 为 `true`
- 响应中不包含 Key

### 7.2 测试聊天

```powershell
$headers = @{ "Content-Type" = "application/json" }
$body = @{
  model = "任意值会被 AI_CHAT_MODEL 覆盖"
  messages = @(@{ role = "user"; content = "你好" })
  stream = $false
} | ConvertTo-Json -Depth 5

Invoke-RestMethod -Uri "https://ai.aiui.de5.net/api/agnes/v1/chat/completions" `
  -Method Post -Headers $headers -Body $body
```

### 7.3 测试流式

把 `stream` 改为 `$true`，确认响应类型为 `text/event-stream`。

### 7.4 测试图片/视频

图片/视频与聊天共用 `AI_UPSTREAM_BASE_URL` 和 `AI_UPSTREAM_API_KEY`。如果上游不支持视频生成，视频请求会返回上游错误，这是供应商能力限制。

## 8. 429 与限流

Worker 会：

- 透传 `Retry-After`、`X-RateLimit-*`、`CF-Ray`。
- 将上游 429 统一为 JSON：

```json
{
  "error": {
    "message": "AI 上游限流，请稍后重试。",
    "type": "rate_limit_error",
    "code": "UPSTREAM_429"
  }
}
```

- 上游没有 `Retry-After` 时，Worker 默认返回 `Retry-After: 60`。
- 前端收到 429 后显示友好提示，并按 `Retry-After` 进入冷却，默认 60 秒，不自动重试。

## 9. 常见问题

### 9.1 `error code: 1015`

这是 Cloudflare 边缘限流，不是 Key 错误，也不是 CORS 错误。常见于上游 API 拒绝 Cloudflare Workers 出口 IP。

处理顺序：

1. 用同一 Key 从本地或 VPS 直连上游，确认返回 200。
2. 如果本地 200、Worker 429/1015，说明是 Worker 出口 IP/ASN 被上游限流。
3. 增加非 Cloudflare 出口 relay（VPS/家宽），Worker 转发到 relay；不要靠改 `User-Agent` 或请求头解决。
4. relay 必须使用稳定出口，不要按请求轮换 IP。

### 9.2 `AI_UPSTREAM_API_KEY 未配置`

执行：

```powershell
wrangler secret put AI_UPSTREAM_API_KEY
```

然后重新部署。

### 9.3 上游返回 401/403

- 检查 Key 是否有效、是否过期。
- 检查 `AI_UPSTREAM_BASE_URL` 是否指向正确环境。
- 检查上游是否要求额外请求头或不同的鉴权方式。

### 9.4 模型不存在

- 检查 `AI_CHAT_MODEL` 是否是该上游真实支持的模型 ID。
- 图片/视频模型分别检查 `AI_IMAGE_MODEL`、`AI_VIDEO_MODEL`。
- 留空对应变量时，Worker 不会覆盖调用方模型。

## 10. 回滚

不需要改代码，只改变量：

```toml
AI_UPSTREAM_BASE_URL = "https://apihub.agnes-ai.com"
AI_UPSTREAM_PATH_PREFIX = "/v1"
AI_CHAT_MODEL = "agnes-3.0-flash"
```

然后：

```powershell
wrangler secret put AI_UPSTREAM_API_KEY
wrangler deploy
```

把 `AI_UPSTREAM_API_KEY` 设置为旧供应商 Key 即可。

## 11. 测试页

源码：`client/agnes-test.html`

构建后地址：`https://ai.aiui.de5.net/agnes-test.html`

- 页面会自动读取 `/api/agnes/config`，聊天模型优先使用配置中的 `models.text[0].id`。
- 图片/视频页读取 `AI_IMAGE_MODEL`、`AI_VIDEO_MODEL`；未配置时页面直接提示，不会发送错误模型。
- 默认使用服务端 Key；只有 `AI_ALLOW_CLIENT_KEY=true` 时，页面顶部的 Key 输入才会生效。
- `vite.config.js` 已把测试页加入多入口构建，`dist/agnes-test.html` 会随 Worker 静态资源部署。

## 12. 相关文件

| 文件 | 作用 |
|---|---|
| `worker/agnes-proxy.js` | 代理核心：配置解析、路径拼接、模型覆盖、SSE、429 |
| `worker/index.js` | `/api/agnes` 路由入口 |
| `wrangler.toml` | 普通变量与 Worker 配置 |
| `client/agnes-test.html` | 代理接口测试页 |
| `vite.config.js` | 将测试页加入构建入口 |
| `F:\document\front\html_demo2\static\chat-knowledge.js` | 前端 endpoint 与占位 model |
| `F:\document\front\html_demo2\static\ai-assistant.js` | 前端请求、429 提示与冷却 |

## 13. 安全注意事项

- 不要在前端、聊天、日志或 Git 中暴露 `AI_UPSTREAM_API_KEY`。
- 默认关闭 `X-Api-Key` 客户端覆盖；需要临时测试时再设置 `AI_ALLOW_CLIENT_KEY=true`。
- `Access-Control-Allow-Origin: *` 仍然允许公开调用；生产环境建议增加来源限制或调用频率限制。
- 不要记录完整请求体，里面可能包含用户聊天内容。
- 修改代理后必须确认语音链路未受影响；语音文件不在本次代理改动范围内。
