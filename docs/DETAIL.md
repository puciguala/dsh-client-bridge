# DSH 客户端桥接

这个插件在现有 DSH Web 服务之后提供 Host 侧桥接能力，并为 Tauri 外壳提供 Client 侧页面能力。

## 已实现能力

- 稳定的 `hostId`、Host 名称、Client 注册表和原子持久化。
- `/_dsh-bridge/discovery`、状态、claim、presence、投递配置、ack 和测试通知接口。
- 3082 UDP 局域网广播发现、当前 LAN 地址发布和 WebSocket 控制通道。
- 通过 `agent/inbox/inserted` 的 `message.source.rpcId` 精确匹配本地 Client 的 prompt claim。
- 逻辑 Round 归属、queue/steer 合并、子代理过滤、needs-attention 事件、事件去重和 30 秒短时重放。
- 系统通知显示会话标题与状态；原生端可以按完成、待处理、异常配置提示音。
- Bark、钉钉群机器人和通用 Webhook 外部推送；凭据只保存在 Host 侧并在页面脱敏。
- 在「设置 → 桥接管理」中管理主机或当前客户端。经网关验证的本机操作者可以移除设备及其通知配置；这不会撤销配对，设备重连或重新上报后会以默认设置登记。远程浏览器按访问地址登记，Tauri 继续使用外壳传入的身份。

## 限制

- 插件依赖当前 DSH 0.3.x 的 Host 事件和 Web 服务入口；未知未来版本会继续走兼容路径，但必须重新验证。
- 远程浏览器只支持外部通知，默认关闭。建议使用 HTTPS 后再输入推送凭据。
- 推送凭据不从 Host 发回 Client；重置插件数据会生成新的 Host 身份。
