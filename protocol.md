# Bridge wire protocol v1

所有 WS 帧均为单个 JSON 对象，字段使用 camelCase。外壳以 `(hostId,eventId)` 去重，并在收到事件后立即发送 `ack`。

## Discovery

- `GET /_dsh-bridge/discover` → `{ protocolVersion, hostId, hostName, tcpPort: 3081, lanAddresses }`
- UDP `3082`：Client 广播 `{ type: "discover", protocolVersion: 1, nonce }`；Host 单播 `{ type: "discovered", nonce, ...discover }`

## Handshake / presence

Client 首帧：`hello(protocolVersion, expectedHostId, clientId, clientName, platform, appVersion)`。

Host 返回：`welcome(...discover, hostTime, clientName)`。

Client 每 5 秒发送 `presence(foreground, visible, activeSessionId?, updatedAt)`；Host 按收到时间使用 15 秒 TTL。

## Events

- `round-finished`: `eventId = roundId + ":finished"`，`result` 为 `completed | error | max-tokens | blocked | interrupted`
- `needs-attention`: `eventId = roundId + ":" + interactionType + ":" + interactionId`
- `host-updated`、`client-updated`、`endpoints-updated`、`delivery-updated`

`aborted` 不生成最终通知。WS 路由短时重放窗口为 30 秒；push 路由不与 WS 双发。
