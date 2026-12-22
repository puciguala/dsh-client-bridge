# Bridge wire protocol v1

所有 WS 帧均为单个 JSON 对象，字段使用 camelCase。外壳以 `(hostId,eventId)` 去重，并在收到事件后立即发送 `ack`。

## Discovery

- `GET /_dsh-bridge/discover` → `{ protocolVersion, hostId, hostName, tcpPort: 3081, lanAddresses }`
- UDP `3082`：Client 广播 `{ type: "discover", protocolVersion: 1, nonce }`；Host 单播 `{ type: "discovered", nonce, ...discover }`

## Handshake / presence

Client 首帧：`hello(protocolVersion, expectedHostId, clientId, clientName, platform, appVersion)`。

Host 返回：`welcome(...discover, hostTime, clientName)`。

客户端「设置 → 桥接管理」发起 `POST /_dsh-bridge/test-notification`，传 `{ clientId, channel: 'ws', scene? }` 时 Host 仅向该设备的已握手连接投递 `needs-attention` 通知（`test: true`，无 `sessionId` 和 `eventId`，不导航、不重放）。`scene` 为 `completed | attention | error`，默认 `attention`。未指定 `channel` 时保留原外部推送测试。旧连接管理器的 WS `testNotification(requestId)` 命令仍可用。

外壳每 5 秒发送 WS `heartbeat` 保活；DSH 页面另用 HTTP `presence(clientId, foreground, visible, activeSessionId?)` 上报会话，Host 按收到时间使用 15 秒 TTL。心跳状态和最近活动时间只保存在内存中；重启后等客户端重新上报。外壳对页面注入与 WS `hello` 相同的持久 Client ID，配对跳转或刷新后仍使用该 ID，不另登记 Browser。改名时外壳可用已握手的 WS `setClientName(clientName)` 更新本设备。

普通远程浏览器从站点存储读取或生成 `browser-` 加 32 位十六进制字符的 Client ID，使用需要 DSH 认证的 HTTP `POST /_dsh-bridge/presence` 登记和续约。浏览器默认名使用可识别的系统类型和 ID 短码（例如 `Mac 的 Browser aaaaaa`），不读取设备真名，手动名称优先。浏览器不建立通知 WebSocket；选择外部推送才会发送桥接通知。

## Host operator

`POST /_dsh-bridge/clients/:clientId/remove` 需要 DSH 认证与网关的进程内本机操作者标记。页面发送 `X-DSH-Bridge-Action: remove-client`，此路由不接受跨源预检。成功返回 `{ ok: true }`，立即持久化删除登记与待投递记录、清除活动与轮次归属，并关闭该设备的通知 WebSocket。后续正常握手或浏览器心跳可重新登记，不恢复旧配置或通知；已送达外部服务的推送无法撤回。

## Events

- `round-finished`: `eventId = roundId + ":finished"`，`result` 为 `completed | error | max-tokens | blocked | interrupted`
- `needs-attention`: `eventId = roundId + ":" + interactionType + ":" + interactionId`
- `host-updated`、`client-updated`、`endpoints-updated`、`delivery-updated`

结构化提问和需要用户决定的授权都会产生 `needs-attention`；DSH 没有提供请求 ID 时由桥接插件为本次请求生成 ID。通知不会附带提问内容或授权细节，也不会代替用户回答。

原生投递包含 `sessionTitle`、`summary` 和布尔字段 `sound`。`sound` 由设备在此 Host 的 `delivery.sounds` 决定：`completed` 默认静音、`attention` 和 `error` 默认请求系统提示音。不影响外部推送。

外推配置可保存 `delivery.messageTemplate`（可选普通文本，最多 4096 字符，传空字符串恢复默认）。测试通知和真实事件共用正文展开。钉钉将展开结果写入 `text.content`，Bark 写入 `body`；通用 Webhook 可在 JSON 模板中用 `{{message}}` 引用，或在没配置 JSON 模板时将自定义正文随原始事件的 `message` 字段发送。不配置正文或 JSON 模板的通用 Webhook 仍接收原始事件。

`aborted` 不生成最终通知。WS 路由短时重放窗口为 30 秒；push 路由不与 WS 双发。

显式 `push` 模式即使当前会话在前台也发送外部推送；`ws` 和 `fallback` 模式仍抑制正在前台查看同一会话时的通知。逻辑 Round 由首次认领的设备独占，后续 queue/steer 不改变其归属；只有 Agent 的队列真正空闲后才发送一次最终通知，不在单个 `turn/end` 时提前投递。

轮次结束后移除其活跃归属；收到 WS 确认或外部推送成功后移除对应的待投递记录。失败的推送不会自动重试，未清理的轮次、交互和待投递记录满 24 小时后由下一次客户端交互清理，不开启定时清理。认领、迟到的认领和 WS 重放仍使用各自原有的较短有效期。

Host 的常规后台状态每 5 秒最多写盘一次，没有定时补写。显式保存通知设置、移除设备、最终清除轮次归属（含迟到认领的结算）会立即写盘。重新加载后，如果一个旧轮次仍标记为 running，但实际 Agent 在新消息进入时为空闲，则用该新消息的认领替换旧轮次并立即写盘；正在运行的 Agent 保留原有轮次归属。
