# dsh-client-bridge

DSH Host 插件仓库。它不修改 DSH 核心、`dsh-remote-mobile` 或其他插件；HTTP 和 WebSocket 路由注册在 DSH 的 WebServer 上，并沿用 DSH 的配对鉴权。

## 本地检查

```bash
node --check index.js
node --check client.js
npm test
```

从 DSH Desktop 的终端运行下面的命令，可用当前安装的 WebServer 检查通知握手、配送和桥接卸载重载。测试只监听本机临时端口，不修改当前 Profile。

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/webserver-runtime.test.js
```

## 安装

在 DSH 的 **Plugins → Add plugin** 中选择本目录，或者按当前 DSH 插件管理流程安装 bundle。运行时版本基线为 `0.3.0-rc.4`；未知未来版本需要重新 smoke test。

## 协议入口

- `GET /_dsh-bridge/discover`（同时兼容 `/discovery`）
- `POST /_dsh-bridge/claim`
- `POST /_dsh-bridge/presence`
- `POST /_dsh-bridge/delivery`
- `POST /_dsh-bridge/clients/:clientId/remove`（仅主机本机操作者）
- `POST /_dsh-bridge/ack`
- `GET /_dsh-bridge/state`
- `WS /_dsh-bridge/ws`
- UDP `3082` 广播发现，HTTP/WS 使用 DSH 的 `3081`

Host 侧保存推送凭据；Client 只收到脱敏投递配置。

从 Chrome 等浏览器通过局域网打开 DSH 后，在「设置 → 桥接管理」管理当前浏览器。浏览器身份按站点（协议、地址和端口）和浏览器配置保存，刷新不变；换地址、换浏览器配置或清除站点数据会登记为另一台客户端。浏览器仅支持外部推送；原生客户端可以为完成、待处理、异常分别选择静音或系统默认提示音，保存后可按场景测试。是否弹出横幅或播放声音仍受系统通知设置控制。

从主机本机打开 DSH，在「设置 → 桥接管理 → 已登记的客户端」可移除单个设备。移除会断开该设备的通知连接，并清除其登记、通知设置、待投递通知和轮次认领。它不会撤销 DSH 配对，也不会封禁设备：原生端重连或浏览器再次发送在线心跳后，会以默认设置重新登记。此操作要求 DSH 远程网关提供可信本机操作者标记；远程访问或缺少标记时不可用。

## 钉钉机器人和 Webhook

- **钉钉群机器人**：选择外部推送，服务选「钉钉群机器人」，粘贴完整机器人 Webhook 地址（含 `access_token`），不需要写模板。启用钉钉「加签」时填入对应密钥；使用关键词安全设置时可配置 `DSH`。如果启用了 IP 白名单，放行的是 **Host 的公网出口 IP**。保存后点击「测试外部推送」。Host 遇到钉钉业务错误会返回错误码，不会仅凭 HTTP 200 报成功。现有钉钉地址如果配置在通用 Webhook 下且模板为空，也会自动发送钉钉文本格式；要加签请改用专用选项。
- **通用 Webhook**：模板留空时发送完整通知事件。也可按接收方协议写 JSON；字符串内支持 `{{title}}`、`{{summary}}`、`{{sessionTitle}}`、`{{hostName}}`，不加引号的 `{{event}}` 插入整个事件对象。变量会自动做 JSON 转义。例如：

  ```json
  {"title":"{{title}}","message":"{{sessionTitle}}：{{summary}}"}
  ```
