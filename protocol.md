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

## Events

- `round-finished`: `eventId = roundId + ":finished"`，`result` 为 `completed | error | max-tokens | blocked | interrupted`
- `needs-attention`: `eventId = roundId + ":" + interactionType + ":" + interactionId`
- `host-updated`、`client-updated`、`endpoints-updated`、`delivery-updated`

原生投递包含 `sessionTitle`、`summary` 和布尔字段 `sound`。`sound` 由设备在此 Host 的 `delivery.sounds` 决定：`completed` 默认静音、`attention` 和 `error` 默认请求系统提示音。不影响外部推送。

`aborted` 不生成最终通知。WS 路由短时重放窗口为 30 秒；push 路由不与 WS 双发。

轮次结束后移除其活跃归属；收到 WS 确认或外部推送成功后移除对应的待投递记录。失败的推送不会自动重试，未清理的轮次、交互和待投递记录满 24 小时后由下一次客户端交互清理，不开启定时清理。认领、迟到的认领和 WS 重放仍使用各自原有的较短有效期。

Host 的后台状态每 5 秒最多写盘一次，没有定时补写。显式保存或重置通知设置会立即写盘。
