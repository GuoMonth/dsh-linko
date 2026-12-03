# 0003 局域网同步与传输

[English](0003-lan-sync-and-transport.md) | 中文

状态：草案；2026 年传输方向记录于 [ADR 0010](../decisions/0010-wss-live-session-and-recovery.zh.md)。

## 基线

一个本地节点拥有一个 SQLite 数据库。DSH、人类收件箱和 CLI 适配器使用检查 Host 和 Origin 的回环 API。配对节点使用 WSS 实时投递，并经认证 HTTPS 恢复出站任务。本地客户端通过有界 REST 游标 API 恢复收件箱投影，长轮询也使用此 API。

可单播的 IP 路径和允许的端口是前提，不要求 Linko 专用路由器/交换机特性。手动配对只能解决发现失败，不能绕过防火墙、VLAN ACL 或 Wi-Fi 客户端隔离。WebTransport 与 QUIC 推迟为实验，直到出现可测瓶颈并有界回退测试。

## 配对与发现

通过显式配对和带外密钥核验建立 Peer 信任。端点变化不改变 Peer 身份。可选的 mDNS/DNS-SD 公布仅在本地链路提供端点和版本提示。Peer 信任仍由配对决定。

配置式 DNS rendezvous 和显式限定范围的 Peer 交换为路由网段提供端点提示。投递需要获准的 IP 路径。发现、任务查询扩展、状态同步分别设置预算。

IPv4 局域网原型通过选定 Peer 监听接口上的本地非回环地址启用。DNS-SD 发布 `_linko._tcp.local`，携带临时实例名、HTTPS 地址和端口、协议版本。回环接口 `GET /v1/discovery` 最多列出 64 条未经信任的提示，按端点去重。`mdns-sd` 库安排查询和公布，并按 DNS-SD 记录有效期管理过期。服务告别或过期时移除提示。发现辅助进程退出后，接口报告未运行并清空提示。发现服务只有读取提示的接口，Peer 目录继续由显式配对配置管理。 [ADR 0016](../decisions/0016-lan-discovery-hints.zh.md)

## 配置式 DNS rendezvous

将 `LINKO_RENDEZVOUS_DNS` 设为数字 IPv4 解析器地址与端口，将 `LINKO_RENDEZVOUS_DOMAIN` 设为操作者管理的完整域名。节点用 Rust 发现工具浏览 `_linko._tcp.<domain>`。解析器提供端点提示。投递仍需要显式配对与 IP 路径可达。

每次浏览至多解析八个域内 PTR 实例，每个实例使用一个 SRV 目标、声明 `v=1` 的 TXT 和最多两个可用 IPv4 地址。目标也须位于域内。按 HTTPS 端点去重。每条提示按最早到期的相关 DNS 记录过期，上限为 120 秒。启动时随机延迟，随后每次尝试结束后间隔 30 至 35 秒刷新。每次浏览最多用时四秒。

配置后，回环 `GET /v1/discovery` 增加 `rendezvous: {active, hints}`。其状态与组播发现独立。浏览失败时报告未激活，现有提示按原定期限过期。浏览成功时替换快照。提示收集不写入配对 Peer 目录。 [Rendezvous 决策](../decisions/0026-configured-dns-rendezvous.zh.md)

## 有界 Peer 交换

将 `LINKO_PEER_EXCHANGE_FILE` 指向仅所有者可读的 JSON 文件。`sources` 数组指定最多四个已配对来源。可选的 `shareWith` 对象最多为三十二个已配对的读取者分别列出十六个已配置的 Peer ID。仅共享可用的路由 IPv4 地址。

配对 HTTPS 监听器上的 `POST /v1/peer/discovery-hints` 接收最多 1 KiB 的空 JSON 对象。节点按 `shareWith` 授权配对请求者，返回 `{hints: [{address, port, ttlMs}]}`。快照不含 Peer 标签、凭据或成员数据。读取端将响应限制在 4 KiB，每条提示有效期最多 60 秒。每台读取设备每 20 秒可成功请求一次快照。启动时随机延迟，随后顺序轮询来源，每轮结束后等待 30 至 35 秒。

配置后，回环 `GET /v1/discovery` 增加 `peerExchange: {active, hints}`。快照按端点去重并移除过期提示。导入的提示不写入配对目录。只有本机显式配置的共享项可作为公告。 [Peer 交换决策](../decisions/0027-bounded-peer-exchange.zh.md)

## 拉取契约

持久提交记录是事实；REST 是恢复接口：

```text
GET  /v1/node
GET  /v1/sync?cursor=...&wait=...
POST /v1/envelopes
GET  /v1/objects/{hash}
POST /v1/receipts
```

这些是概念端点，不是冻结的线协议。本地管理配置档检查回环 Host 和 Origin；双节点非 loopback 配置档通过独立 Peer 监听器认证，并把请求限制到已配置的 Peer。POST 按验证后的事件身份去重。同步返回有界批次和不透明下一 token，绑定签发 Peer、授权范围和日志纪元。游标不是全局消息顺序。批次和下一检查点原子保存。

MVP 的线形状是：`events[]` 每一项直接包含信封字段，并带 `eventId`、`cursor` 和同级的 `facts` 对象。facts 是投影，不是不可变信封的一部分。`POST /v1/receipts` 接受 `{ eventId, deviceId?, state, actionId? }`，其中 `state` 可以是 `presented`、`read`、`acknowledged`、`approved` 或 `rejected`。本里程碑中批准和拒绝都是终态回执，不会启动执行。真实节点响应必须在跨包 contract fixture 中经过 Web parser。

双节点投递配置档增加以下接口。

```text
GET  /v1/peers
POST /v1/send                 { peerId, envelope, clientId, commandId }
GET  /v1/outbox
POST /v1/peer/events          （仅 HTTPS Peer 监听器）
GET  /v1/peer/live            （仅 Peer 监听器上的 WSS 升级）
```

`/v1/send` 在同一事务中提交本地信封和出站队列。重试必须复用 `clientId` 与 `commandId`；接收方以至少一次方式保存同一事件身份，并在适当时返回 duplicate。发送方有有限的重试预算，耗尽后显示 `abandoned`，不会无限重试；显式使用新的 command 可以让同一事件重新排队。Peer 监听器不提供本地管理路由，要求配置的 Bearer 密钥；发送方检查配置的证书指纹。本地管理监听器保持在回环地址。Peer 目录只暴露标签，不暴露密钥。

HTTPS Peer 投递在接收事务提交后返回 `{ eventId, delivery: "confirmed", duplicate }`。接收节点通过回环 API 提供投影和动作记录。

token 过期或日志纪元变化触发明确、有界的快照加增量恢复。协议不兼容返回版本错误；快照不能修复协议不兼容。缺依赖进入有界待处理状态。见[数据与状态](0005-state-and-storage.zh.md)。

## WSS 在线实时会话

Peer HTTPS origin 同时在 `/v1/peer/live` 提供 WSS。发送方先核验配置的 SHA-256 指纹和证书有效期，再在升级请求中发送 Bearer 凭据。接收方按已配置 Peer 校验 Bearer，并要求 `linko.peer.v1` 子协议。每个发送方向独立认证目标节点。入站连接接收该 Peer 的信封，并返回对应的投递回执。

发送方使用 UTF-8 JSON 消息 `{ type: "envelope", envelope, attemptId }`，沿用 HTTPS 投递的内容派生事件 ID 和尝试 ID。共用的接收事务提交后，接收方返回 `{ type: "receipt", eventId, attemptId, duplicate }`。两个 ID 都匹配时，发送方才确认 outbox 投递。已读标记和动作决策留在本机。实时回执不能推进 REST 检查点。

每节点最多接收 16 条入站会话并建立 16 条出站会话，每个已配置 Peer 每个方向最多一条。每条会话最多有一个等待回执的信封，消息或排队载荷上限 1 MiB，每秒最多接收 64 条消息或 ping/pong 帧。心跳每 3 秒发送一次 ping，下一次检查仍未收到 pong 就关闭会话。无投递活动达到 30 秒后回收空闲会话。

实时投递的回执期限为 4 秒。连接或回执失败时，同一次 outbox 尝试可经固定证书的 HTTPS 重发一次同一事件。实时连接失败后按 Peer 退避，退避上限从 500 毫秒逐次翻倍到 30 秒，实际等待取上限的一半到全部之间的随机值。持久出站任务使用原有重试预算。接收端客户端从最后持久化的本地游标继续调用 `GET /v1/sync`。Peer 监听器只开放投递，本地游标和管理路由留在回环地址。

## 投递与可用性

发送前持久化事件和投递任务。报告送达前提交验证后的接收/去重/收件箱状态。响应丢失时重试同一事件。这是至少一次传输加本地幂等写入，不是外部副作用恰好一次。

发送方、接收缓存或显式授权的信箱必须有在线副本才能拉取。所有合格持有者都离线或删除内容时，显示延迟或不可用。受保护群组可以显式将帖子复制到配对的密文信箱，副本受保留期限和配额约束。 [密文信箱](0004-group-chat-and-e2ee.zh.md#密文信箱)

初期使用简单游标拉取与明确缺依赖恢复即可。参与者序号区间、摘要、Peer 交换和选择性复制须作为有测量证据的扩展；不预设 Merkle 同步。

## 边界与证据

传输实现前必须确定连接、队列、批次、重试、待处理依赖、对象的具体数值上限及过载错误。跳数上限不是风暴控制的替代品。已知接收方使用单播；群扇出使用有界连接池。

发现设计以 20,000 名参与者为上限目标，避免全连接和全网正文广播。群流量单独测试。实体网络上的发现容量声明须有 100/1,000/10,000/20,000 档模拟结果，以及代表性有线和 Wi-Fi 网络的测量结果。

发现模拟覆盖以上四个逻辑规模档位，用节点的有界投影处理隔离逻辑链路的提示，并通过 Rust Hickory 在回环 UDP 套接字上执行分域查询。真实网络中的组播、Peer 度数、字节数、重复、陈旧提示、队列深度和恢复尚未实测。 [模拟测量](../../packages/node/README.zh.md#模拟发现规模)

传输测试计划包含普通 TCP、关闭 mDNS、IP 变化、休眠、防火墙拒绝、半开会话、重连风暴、响应丢失、旧游标、正文缺失和重启恢复。路线图记录了已验证的场景和覆盖缺口。 [已验证的传输配置](../../ROADMAP.zh.md#阶段-2配对的双节点传输)

## 配对传输验收

运行 `pnpm node:peer-recovery-smoke` 执行可重复的双进程测试。回环 TCP 代理切断现有 Peer 连接并拒绝新连接，收件节点的管理 API 仍可用。发送方记录 `retry_wait`。重新放行后，发送方取得确认，收件节点从保存的游标补取一条事件。

实地验收时，在两台实体设备配对后，通过 `GET /v1/sync` 保存收件方检查点。分别在部署防火墙封锁 Peer 端口、Wi-Fi 客户端隔离、收件设备休眠时复测。恢复可达后，用 `GET /v1/outbox?eventId=…` 检查确认，并从保存的游标恢复同步。记录设备和网络配置、进入重试及确认的耗时、事件 ID，以及是否出现重复入箱或动作决定。
