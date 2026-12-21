# dsh-client-bridge

DSH Host 插件仓库。它不修改 DSH 核心、`dsh-remote-mobile` 或其他插件，所有 HTTP/WS 能力都挂在 DSH 现有 Web 服务事件之后。

## 本地检查

```bash
node --check index.js
node --check client.js
npm test
```

## 安装

在 DSH 的 **Plugins → Add plugin** 中选择本目录，或者按当前 DSH 插件管理流程安装 bundle。运行时版本基线为 `0.3.0-rc.4`；未知未来版本需要重新 smoke test。

## 协议入口

- `GET /_dsh-bridge/discover`（同时兼容 `/discovery`）
- `POST /_dsh-bridge/claim`
- `POST /_dsh-bridge/presence`
- `POST /_dsh-bridge/delivery`
- `POST /_dsh-bridge/ack`
- `GET /_dsh-bridge/state`
- `WS /_dsh-bridge/ws`
- UDP `3082` 广播发现，HTTP/WS 使用 DSH 的 `3081`

Host 侧保存推送凭据；Client 只收到脱敏投递配置。

从 Chrome 等浏览器通过局域网打开 DSH 后，在「设置 → 桥接管理」管理当前浏览器。浏览器身份按站点（协议、地址和端口）和浏览器配置保存，刷新不变；换地址、换浏览器配置或清除站点数据会登记为另一台客户端。浏览器可配置 Bark 或 Webhook 外部通知，不使用 Tauri 的应用内通知通道。本机回环地址仍显示主机管理；Tauri 继续使用外壳注入的身份。
