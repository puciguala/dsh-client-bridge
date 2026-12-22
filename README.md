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

- **钉钉群机器人**：选择外部推送，服务选「钉钉群机器人」，粘贴完整 Webhook 地址（含 `access_token`）。启用「加签」时填入对应密钥；启用 IP 白名单时放行 **Host 的公网出口 IP**。关键词写在「消息正文模板」里，不需要写 JSON。如果现有钉钉地址配在通用 Webhook 下且 JSON 模板为空，仍自动发送钉钉文本；要加签请改用专用选项。
- **通用 Webhook**：不自定义时仍发送原始事件。填写正文模板后，默认请求在原始字段之外加入展开后的 `message`。如果接收方要求指定 JSON 结构，在「Webhook 请求体模板」使用 `{{message}}` 引入正文；原有 JSON 模板和 `{{event}}` 用法不变：

  ```json
  {"title":"{{title}}","text":"{{message}}","event":{{event}}}
  ```

正文模板是普通文本。留空保持默认：钉钉使用 `DSH {{title}}` 后换行加 `{{summary}}`；Bark 仍将 `{{summary}}` 用作正文。示例（把机器人要求的「通知」直接写在开头）：

```text
通知｜{{type}} · {{sessionTitle}}
{{summary}}
主机：{{hostName}}
```

可用字段：`{{type}}` 是展示用的通知类型（如「轮次完成」），`{{title}}` 是类型与会话标题组合；其他字段有 `{{sessionTitle}}`（会话标题）、`{{summary}}`（通知摘要）、`{{hostName}}`（主机名称）、`{{time}}`（ISO 时间）、`{{eventType}}`（协议事件类型）、`{{result}}`（轮次结果）、`{{sessionId}}`（会话 ID）。事件没有的字段可为空。保存后点击「测试外部推送」；测试用示例数据，正文格式与真实事件共用同一份模板。
