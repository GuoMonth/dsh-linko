# Linko 本地节点 MVP

[English](README.md) | 中文

本包运行一个带 SQLite 持久化的 Linko 节点。本地 HTTP API 只监听回环地址。配对节点使用独立 TLS 监听器提供 WSS 投递和 HTTPS 重试，采用固定证书指纹和每个 Peer 的 Bearer 密钥。

## DeepSeek Harness 插件

将 `dsh-linko@0.1.0-alpha.3` 安装到个人 DSH Web profile。DSH 登记一个 Linko bundle，npm 解析收件箱、Bridge 和群成员包。插件在两个回环端口上启动本地节点和收件箱。打开启动时打印的 **Linko inbox** 地址，也可以通过 `linko_inbox` 获取该地址。DSH 重启后地址会变化。SQLite 数据保存在 profile 下的 `linko/node.sqlite`。

| 工具 | 结果 |
| --- | --- |
| `linko_inbox` | 返回收件箱地址和最多 50 条消息摘要，默认 20 条 |
| `linko_inspect` | 返回单条消息的标题、类型及最多 32,000 个 UTF-16 代码单元的内嵌正文 |
| `linko_draft` | 为单条消息起草回复，并返回 DSH 会话供审阅 |

在 Web 收件箱记录决策和发送消息。返回 DSH 的草稿尚未提交。工具结果可能随上下文发送给配置的模型服务商。选用允许访问这些收件箱数据的 profile 和模型服务商。

需要配对投递时，先运行显式配置了 Peer 的独立节点，再将插件连接到其回环 API。在 DSH profile 的 `cordis.patch.yml` 加入下列配置：

```yaml
- id: linko
  config:
    apiBase: http://127.0.0.1:8787
    webPort: 4173
```

在独立节点设置 `LINKO_ALLOWED_ORIGINS=http://127.0.0.1:4173`，然后重启 profile 以应用连接配置。插件启动收件箱，从独立节点读取数据。如果无头 DSH profile 不需要浏览器收件箱监听端口，可配置 `inboxWeb: false`。默认托管节点没有 Peer，也不启动发现。

执行 `dsh plugin --profile web remove dsh-linko` 移除插件。DSH 在插件卸载时释放托管的监听端口，并保留 profile 下的收件箱数据库。

## 运行单个节点

通过 `npm install -g dsh-linko@alpha` 安装已发布的 alpha 版，再运行 `linko-node`。若启用发现或 OpenMLS，从对应版本的源码构建 Rust 辅助程序，并显式配置可执行文件路径。

在源码检出中使用以下命令。

```sh
pnpm node:start
pnpm node:smoke
pnpm node:recovery-smoke
pnpm contract:smoke
```

本地 API 默认监听 `127.0.0.1:8787`。可用 `LINKO_PORT`、`LINKO_DB`、`LINKO_NODE_ID` 和 `LINKO_ALLOWED_ORIGINS` 调整本地设置。

## 本地实时提示

本地节点默认提供 `ws://127.0.0.1:8787/v1/live`。客户端必须来自允许的 Origin，发送 `{ "type": "hello", "protocolVersion": "v1" }`，并等待 `ready`。节点随后在本地状态可能变化时发送小型 `hint` 消息。提示丢失或重复时，客户端通过 `GET /v1/sync` 恢复。

## 运行两个配对节点

为每个节点生成证书（真实部署请使用适合部署名称和 IP 的 CA；下面命令用于本地双节点检查）：

```sh
mkdir -p .linko
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout .linko/node-a.key -out .linko/node-a.crt
openssl x509 -in .linko/node-a.crt -noout -fingerprint -sha256
```

为每个节点创建仅所有者可读的配置，例如 `chmod 600 .linko/peers.json`。`certSha256` 填对端的证书指纹，可以带冒号或不带冒号。同一对节点的两份配置填写同一个随机 `bearerSecret`，不同配对使用不同的密钥。

```json
{
  "peers": [
    {
      "peerId": "node-b",
      "label": "节点 B",
      "endpoint": "https://127.0.0.1:8788",
      "certSha256": "AA:BB:…:FF",
      "bearerSecret": "replace-with-a-random-secret"
    }
  ]
}
```

分别给两个进程设置独立 DB、节点 ID、TLS 文件和 Peer 配置。在同一台机器运行时，分别使用不同的本地端口和 Peer 端口。同时设置两个 TLS 路径即可启用 Peer 监听器。

```sh
LINKO_DB=.linko/a.sqlite LINKO_NODE_ID=node-a LINKO_PEERS_FILE=.linko/peers-a.json \
LINKO_TLS_KEY=.linko/node-a.key LINKO_TLS_CERT=.linko/node-a.crt \
LINKO_PORT=8787 LINKO_PEER_PORT=8788 pnpm node:start
```

示例证书是自签名的，密钥由操作系统密码学随机源生成。Linko 在发送 Bearer 请求头或载荷前检查配置的 SHA-256 指纹和证书有效期。续期时生成新密钥和证书，带外核对指纹，更新对端配置，再重启或显式重新配对。

`GET /v1/peers` 只返回 `peerId` 和 `label`。`POST /v1/send` 接受 `{peerId,envelope,clientId,commandId}`，在一个事务中写入本地副本和 outbox，使用有界指数退避最多重试同一个事件 ID 八次，并在重启后继续命令去重。预算耗尽的项目显示为 `abandoned`，显式使用新 command 可以让同一事件重新排队。`GET /v1/outbox` 返回投递状态和尝试次数。

outbox 优先使用 `wss://<peer>/v1/peer/live`，实时连接或回执失败时通过认证 HTTPS 重试。设置 `LINKO_PEER_WSS=0` 可运行仅使用 HTTPS 的节点。两条路径共用配对配置。Peer 路由只接受投递，本地管理留在回环地址。

## MVP 契约

`GET /v1/sync` 返回扁平 UI 信封。其不透明游标覆盖到达、回执/动作变化以及 outbox 变化，并限定在 SQLite 日志 epoch 内。`POST /v1/receipts` 接受 `presented`、`read`、`acknowledged`、`approved` 或 `rejected`；批准会校验请求的动作和过期时间，本里程碑中 approved/rejected 决策不可逆。不可变信封不能携带 `facts` 声明；节点从自己的持久化行投影这些事实。

WSS 回执确认接收事务已提交。已读标记和动作决策保存在本机数据库。协议详见[传输规格](../../docs/specs/0003-lan-sync-and-transport.zh.md#wss-在线实时会话)。

`pnpm node:recovery-smoke` 会用临时 SQLite 数据库和自签名 HTTPS Peer 启动两个真实节点进程。它在接收节点持久化事件、尚未返回确认时强制结束发送节点，随后重启并检查 outbox 重试以及对端仍只有一条事件；同时重启接收节点，在一次已读变化后从原游标继续拉取，并检查两个节点收敛到同一组事件。fixture 只使用默认未设置的 `LINKO_TEST_PEER_ACK_DELAY_MS`，用于把强制退出边界稳定地放在对端持久化之后。

`pnpm node:peer-recovery-smoke` 运行 WSS 配置档，并覆盖接收进程提交前被暂停、从 REST 检查点续传和保留配对身份更换对端地址。

## 配对群聊原型

在本机 Linux Docker 守护进程和 OpenSSL 可用时，运行 `pnpm node:group-pair-smoke`。测试创建内部网桥、各节点独立的临时 SQLite 目录和临时密钥，通过 `docker exec` 使用回环 API，并在退出时清理容器和网络。测试覆盖 HTTPS 回退、Peer 断网、收件进程暂停、持久提交后崩溃丢回执，以及成员移除。

运行 `pnpm node:group-fanout-smoke` 测试一发两收。测试暂停一个收件方，等待在线端确认，再重启发件节点，检查仅未确认的任务重试。使用 `GET /v1/outbox?eventId=…` 查看各收件方状态。旧 outbox 记录在启动时自动迁移并保留投递结果。

单个事件可有多于活跃门槛 128 的收件方。排队任务的 `admissionPending` 表明它是否仍在等待容量。较大的受众仍须显式设置 `policy.fanoutLimit`。 [入队决策](../../docs/decisions/0020-bounded-group-outbox-admission.zh.md)

运行 `pnpm node:group-catchup-smoke` 验证签名名单初始化与断线恢复。启用补取时，在群配置条目中设置 `membershipSourcePeerId`，值为已配对来源的节点 ID。来源的当前名单须包含本地设备。继续在来源节点导入签发者签名的提交。

手工配置时，先让参与节点显式配对，每一对使用独立的 Bearer 密钥。将 `LINKO_GROUPS_FILE` 指向权限为 `0600` 的 JSON 文件，其中包含 `groups` 数组。每项包含 `groupId`、由 `principalId`、`deviceId` 和 PEM `publicKey` 构成的 `authority`，以及从节点 ID 映射到 PEM 公钥的 `deviceKeys`。将 `LINKO_GROUP_SIGNING_KEY` 指向各节点自己的 Ed25519 私钥文件，权限同为 `0600`。在两端分别导入同一条签名成员提交，再通过回环群发接口发送。签名字节和 API 结构见规格。 [群聊规格](../../docs/specs/0004-group-chat-and-e2ee.zh.md#配对群聊投递原型)

### 回环容量证据

运行 `pnpm node:group-scale-smoke` 测试 2、50、200、500 个主体，也可指定要运行的档位。用例在同一进程内使用持久 SQLite 发送端、采用独立内存 SQLite 的收件端和真实回环 HTTPS 监听器。200 人用例在仍有等待任务时重开发送端和数据库。

两人故障用例中，专门的成员签发进程签署初始名单后退出。运行中的节点只配置签发者公钥。本机成员 API 拒绝由其他密钥签署的变更后，既有成员通过 TLS 投递并确认群帖。500 人故障用例中，本机 API 拒绝 501 人的签名计划，并接收基于同一 499 人父版本的两条冲突签名加入。一个加入达到 500 人，另一个加入被隔离。SQLite 重启后，群发送 API 拒绝为冲突成员头创建投递任务。

一次本地测试使用 Linux x64、AMD Ryzen 9 9950X 和 Node.js 24.22.3，每档发送一条小群帖，结果如下。字节数来自收件端 TLS socket，队列峰值通过采样获得。

| 主体 | 确认数 | 确认 p95 | 总耗时 | 活跃／等待峰值 | TLS 连接总数／峰值 | Socket 读取／写入字节 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 1 | 107 ms | 112 ms | 1／0 | 1／1 | 979／299 |
| 50 | 49 | 1,218 ms | 1,329 ms | 49／0 | 49／4 | 48,020／14,651 |
| 200 | 199 | 4,795 ms | 5,015 ms | 128／71 | 199／4 | 195,219／59,501 |
| 500 | 499 | 11,964 ms | 12,610 ms | 128／371 | 499／4 | 489,519／149,201 |

200 人用例从开始重启发送端到完成剩余投递耗时 4,845 ms。各档每个收件方对应一次 HTTPS 请求，并各入箱一次。

### Docker 容量证据

在安装了 OpenSSL 的 Linux Docker 主机上运行 `pnpm node:group-docker-scale-smoke 2`。可选择 2、50、200 或 500 个参与者。每个参与者在独立容器中运行编译后的 Node CLI，使用独立的持久 SQLite 数据库、签名密钥与 TLS 证书。发送端在临时内部网桥上与每个收件端配对。测试先配置已签名的成员名单，检查发送端所有 outbox 任务获得确认，再验证每条群帖在各收件端只入箱一次。200 节点档还会在发送第二条群帖时终止并重启发送端，验证已确认任务保持原状态。

用例记录队列峰值，以及从 outbox 任务创建到确认的 p95 和最长耗时。约每 75 毫秒采样一次 outbox 状态。在发送首条群帖前后，统计投递尝试次数、收件端网络命名空间中的 TCP 被动建连次数，以及 `eth0` 的收发字节数。网卡统计包含协议开销与网桥流量。有代表性的实体设备和网络上的容量尚未测量。 [实体容量声明所需证据](../../docs/specs/0004-group-chat-and-e2ee.zh.md#部署结论所需证据)

一次测试使用 Linux x64、AMD Ryzen 9 9950X、Docker 29.10.0 和 `node:24.22.3-bookworm-slim`，结果如下。

| 容器数 | 确认任务数 | 确认 p95 | 最后一条确认 | 活跃／等待／发送中峰值 | 收件端 TCP 被动建连次数 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 1 | 109 ms | 109 ms | 1／0／0 | 1 |
| 50 | 49 | 1,154 ms | 1,247 ms | 49／0／0 | 49 |
| 200 | 199 | 4,747 ms | 4,946 ms | 128／71／4 | 199 |
| 500 | 499 | 11,871 ms | 12,470 ms | 128／371／4 | 499 |

| 容器数 | 发送端接收／发送字节 | 收件端合计接收／发送字节 |
| ---: | ---: | ---: |
| 2 | 3,510／3,231 | 3,361／3,294 |
| 50 | 161,066／161,418 | 260,202／161,066 |
| 200 | 653,175／656,265 | 2,311,569／653,595 |
| 500 | 1,650,437／1,659,711 | 12,099,147／1,652,789 |

每档首条群帖的每个收件方都只需一次投递尝试即可确认。200 容器故障用例中，从开始重启发送端到第二条群帖的所有任务均确认耗时 5,114 毫秒。

## 可选的局域网发现

运行 `pnpm node:discovery:build` 构建基于 Rust `mdns-sd` 的辅助进程。默认可执行文件为 `native/discovery/target/release/linko-discovery`，Windows 上带 `.exe` 后缀。可用 `LINKO_DISCOVERY_HELPER` 指定其他路径。

将 `LINKO_DISCOVERY_INTERFACE` 设为本地非回环 IPv4 地址，或只拥有一个此类地址的接口名。TLS Peer 监听器须绑定该地址或 `0.0.0.0`。辅助进程公布该地址和监听器实际使用的 HTTPS 端口。回环 `GET /v1/discovery` 返回 `active` 及最多 64 条包含 `endpoint` 和 `version` 的提示。库按 DNS-SD 有效期移除过期或已撤回的服务。辅助进程不可用或退出时，发现转为未运行，Peer 监听器仍可使用。显式配对继续使用证书和 Bearer 配置。

`pnpm node:discovery-smoke` 使用两个隔离 Docker 网桥上的三个容器，验证双网卡节点在指定接口上的组播提示、空 Peer 目录和正常停机时的服务撤回。运行前安装对应的 Linux musl Rust 目标。 [Rust 配置](../../CONTRIBUTING.zh.md#rust-工具链)

## 配置式 DNS rendezvous

复用同一个 Rust 发现工具浏览管理域。设置 `LINKO_RENDEZVOUS_DNS=192.0.2.53:53` 与 `LINKO_RENDEZVOUS_DOMAIN=mesh.example.`，分别替换为实际解析器地址和完整域名，并在该域发布如下记录。

```dns
_linko._tcp.mesh.example.          60 IN PTR office._linko._tcp.mesh.example.
office._linko._tcp.mesh.example.   60 IN SRV 0 0 8788 node.mesh.example.
office._linko._tcp.mesh.example.   60 IN TXT "v=1"
node.mesh.example.                 60 IN A   192.0.2.10
```

通过回环 `GET /v1/discovery` 查看 `rendezvous` 快照。提示按 DNS 记录的生命周期过期。继续使用既有证书和 Bearer 配置配对端点。 [Rendezvous 协议](../../docs/specs/0003-lan-sync-and-transport.zh.md#配置式-dns-rendezvous)

### Docker 路由证据

在安装了 OpenSSL 和对应 Linux musl Rust 目标的 Linux Docker 主机上运行 `pnpm node:routed-discovery-smoke`。用例在两个临时内部网桥上启动三个 Linko 节点、一台 Linux 路由器和一台 CoreDNS 权威服务器。用例使用 `mdns-sd` 进行本地发现，使用 Hickory 查询跨子网的 DNS-SD。读取节点发现本地 mDNS 邻居，并将远端同一端点的两条 DNS 记录去重。配置的 Peer 目录仍只包含一个显式配对收件方。 [CoreDNS 区域服务](https://coredns.io/plugins/file/)

用例暂停 DNS 权威服务器，等待跨子网提示过期和解析器显示不可用，并在 DNS 不可用期间向已固定证书的收件方投递一条群帖。随后恢复 DNS，检查提示重新出现。用例通过丢弃发往收件方的路由流量触发 outbox 重试。恢复路由后，收件方从保存的 REST 游标续读，只收到一条群帖。测试输出 DNS 提示过期、DNS 恢复及恢复路由后投递的耗时。

在 Linux x64、Docker 29.10.0 和 Node.js 24.22.3 上，提示在 14,963 毫秒后过期，在解析器恢复 32,422 毫秒后重新出现。投递共尝试两次，在路由恢复 233 毫秒后确认。

## 有界 Peer 交换

将 `LINKO_PEER_EXCHANGE_FILE` 设为如下仅所有者可读的 JSON 文件。设备 ID 对应配对配置中的条目。节点通过 TLS Peer 监听器提供已授权的共享。

```json
{
  "sources": ["device:trusted-source"],
  "shareWith": { "device:reader": ["device:known-endpoint"] }
}
```

通过回环 `GET /v1/discovery` 查看建议性的 `peerExchange` 快照。对公布的端点，继续由正常的显式配对建立信任。 [Peer 交换协议](../../docs/specs/0003-lan-sync-and-transport.zh.md#有界-peer-交换)

## 模拟发现规模

运行 `pnpm node:discovery-scale-smoke` 启动 Node 模拟。它在每条包含 100 个逻辑参与者的隔离链路中，为每个参与者重放原生发现记录。用例注入重复通告，撤回端点，再以变更后的端口发现该端点。真实 `DiscoveryHints` 投影最多保留 64 条唯一提示。Peer 交换用例为每个来源配置最多 32 名获准读者，每次响应最多 16 条提示，并用生产解码和过滤函数检查提前重试的限流、过期和恢复。

运行 `cargo test --locked --manifest-path native/discovery/Cargo.toml scoped_rendezvous_catalog_at_scale -- --nocapture` 验证分域 DNS 目录。每个 DNS 域登记十个逻辑参与者，并通过 Rust Hickory 在真实回环 UDP 上浏览一次。最大档位每次浏览返回八个有效端点并发送 25 次查询。UDP 载荷字节数包含查询和响应。Node 列记录输入本地投影的模拟解析记录数。

| 逻辑参与者 | 逻辑链路 | DNS 域 | DNS 查询 | DNS UDP 载荷字节数 | 模拟解析记录 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 10 | 250 | 35,870 | 19,800 |
| 1,000 | 10 | 100 | 2,500 | 363,920 | 198,000 |
| 10,000 | 100 | 1,000 | 25,000 | 3,696,620 | 1,980,000 |
| 20,000 | 200 | 2,000 | 50,000 | 7,457,620 | 3,960,000 |

每个模拟客户端都重新发现了已撤回端点并恢复已过期的交换视图。代表性有线网络和 Wi-Fi 仍需实测组播量、竞争和链路恢复。 [发现路线图](../../ROADMAP.zh.md#阶段-5发现与有界交换)

## 可重启 MLS 实验

在 Linux 或 macOS 上运行 `pnpm node:mls-smoke`。构建需要 Rust 和用于内置 SQLite 的 C 编译器，测试用 OpenSSL 生成证书。用例在回环启动三个配对节点，分别使用临时数据库，验证初始化和签名移除。用 `pnpm node:mls:build` 单独构建辅助进程。

在新群的全部配置中设置 `mlsCoordinatorDeviceId`。令 `LINKO_MLS_HELPER` 指向已构建的 `native/mls/target/debug/linko-mls`，并将 `LINKO_MLS_STATE_DIR` 指向已有且仅所有者可访问的目录。每台设备使用独立目录。节点使用已配置的群签名密钥，辅助进程将状态保存在该目录的 `mls.sqlite` 中。

向回环入口 `POST /v1/groups/mls` 发送 JSON。除 `open` 外，每条命令均提供 `groupId`、当前签名 `headHash` 和 `operation`。

| 操作 | 输入及结果 |
| --- | --- |
| `key_package` | 各受邀设备返回初始化用的 `keyPackage`。 |
| `create` | 协调者传入受邀设备的 `packages` 并获得 `welcome`。 |
| `join` | 各受邀设备传入 `welcome` 并获得 `epoch`。 |
| `remove` | 协调者应用新接受的签名移除并获得 `commit`。 |
| `add` | 协调者在签名重入版本提供新设备的 `keyPackage`，获得 `commit` 和 `welcome`。 |
| `apply` | 存续设备接受新名单后应用 `commit` 并获得 `epoch`。 |
| `encrypt` | 提供至多 64 KiB 的 JSON `content`，原样将返回的 `envelope` 提交到 `POST /v1/groups/send`。投递重试时复用封包和命令 ID。 |
| `open` | 提供 `operation` 和收件 `eventId`。当前纪元返回 `content`。15 分钟内可用同一 ID 重试。 |

打开已收群帖时，将 `LINKO_MLS_READ_KEY_FILE` 指向与 `mls.sqlite` 分开保存的私有 32 字节密钥文件。新安装时可在仅所有者可访问的目录中用 `(umask 077; openssl rand -out /path/to/read.key 32)` 生成一次。保留原文件用于重启后的读取。文件缺失时节点仍可运行，读取会返回密钥不可用。 [读取重试协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#可重试-mls-读取)

保护新的原生状态库时，使用 `(umask 077; openssl rand -out /path/to/state.key 32)` 生成另一把密钥，并在首次 MLS 操作前设置 `LINKO_MLS_STATE_KEY_FILE`。重启沿用同一密钥。若配置变更试图以加密模式打开现有明文文件，辅助进程会返回需要迁移。 [加密状态协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#加密的-mls-状态)

在 Linux 上，原生辅助进程可以从已解锁的 Secret Service 密钥库读取状态密钥和读取结果密钥。用不同的条目名设置 `LINKO_MLS_STATE_KEYRING_ENTRY` 和 `LINKO_MLS_READ_KEYRING_ENTRY`，并让节点访问相应的会话总线。为设备 `device-a` 配置新的状态密钥时，在该会话中执行以下命令。为读取结果单独生成密钥和条目。

```sh
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' |
  secret-tool store --label 'Linko device-a MLS state' application dsh-linko device device-a entry state-v1
```

已有加密部署迁移时，将原 32 字节密钥文件编码为 base64url，再把文本传给同一条 `secret-tool` 命令。新生成的密钥使用新条目名。Linux 上安装 `dbus-run-session`、`gnome-keyring-daemon`、`gdbus` 和 `secret-tool` 后，可运行 `pnpm node:mls-keyring-smoke` 验证独立的测试密钥库。 [密钥保管协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#linux-secret-service-密钥保管)

离线迁移或交接时，先正常停止节点，提供仅所有者可访问的目标目录，配置 `LINKO_MLS_EXPORT_KEY_FILE` 或 `LINKO_MLS_EXPORT_KEYRING_ENTRY`，再运行 `pnpm node:mls:export-state SOURCE_MLS_DB TARGET_MLS_DB`。使用密钥库时，以 `LINKO_NODE_ID` 指定条目所属设备，并让工具访问相应的会话总线。若要将目标目录设为 `LINKO_MLS_STATE_DIR`，目标文件须名为 `mls.sqlite`。改用新目录和目标密钥后，旧安装继续保持停止，使用原节点身份与读取结果密钥。 [导出协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#离线加密导出-mls-状态)

如果原安装在捕获副本后处理过更新的 MLS 流量，请离线保留加密备份。停止受影响设备，在协调者导入该设备的签名移除，并等待协调者应用。使用新节点 ID、签名密钥、配对、`LINKO_DB` 和空白的 `LINKO_MLS_STATE_DIR` 配置替换设备。为同一主体导入签名加入，再等待 `GET /v1/groups/mls?groupId=…` 报告 `ready`。固定协调者丢失最新状态时，使用全新协调者创建和初始化新群。 [过时状态恢复](../../docs/specs/0004-group-chat-and-e2ee.zh.md#从过时-mls-状态恢复)

协调者和收件节点重启后可原样重试最近一条控制命令。迟上线的收件节点先接受当前签名名单，再应用对应的 MLS 提交，然后打开新纪元消息。实验保留零个历史应用纪元。用 `error.reason` 区分缺少状态、纪元不匹配或 MLS 消息被拒。 [决策](../../docs/decisions/0017-restartable-mls-experiment.zh.md)

启用自动初始化时，在协调者和受邀设备上设置 `mlsBootstrapCatchup: true`，并在导入首份签名名单前完成配对。推进签名名单前，通过 `GET /v1/groups/mls?groupId=…` 核对各参与设备是否就绪。测试验证协调者和另一台受邀设备重启后，离线受邀设备仍能完成加入。 [初始化协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#自动初始化-mls-群)

启用自动移除补取时，在协调者和收件设备的群配置中设置 `mlsRemovalCatchup: true`。各收件设备与协调者显式配对，并保留原签名名单来源或本地导入名单。完成初始化后，使用签名名单 API 提交实验支持的一次移除。协调者生成提交，存续设备向协调者补取。通过 `GET /v1/groups/mls?groupId=…` 或 `GET /v1/groups/mls?eventId=…` 查询状态。测试命令同时验证自动补取和手动导入。 [补取协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#自动补取-mls-移除提交)

此前被移除的主体可使用全新设备 ID、签名密钥和配对重入。群配置保留旧设备公钥。存续设备应用移除提交后，导入序号 3 的签名加入。生成新设备的 KeyPackage，再通过本地管理 API 传递协调者的加入提交和 Welcome。`pnpm node:mls-smoke` 验证新设备和协调者的重启恢复。 [重入协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#使用新设备重入-mls-群)

启用自动重入时，在参与设备中同时打开 `mlsRejoinCatchup: true` 和移除补取。导入签名加入前，将新设备与协调者配对。新设备提交 KeyPackage，通过配对响应获取 Welcome 并加入。存续设备可在两次签名变更后重启，再按顺序应用两次提交。测试使用独立节点进程和数据库验证这条路径。 [自动重入协议](../../docs/specs/0004-group-chat-and-e2ee.zh.md#自动补取-mls-重入提交)

后续替换时，导入一条签名移除，并等待协调者应用。配置新设备 ID 和密钥，导入下一条签名加入，再等待协调者和新设备就绪后推进下一次成员变更。获准的存续设备可以在八纪元控制窗口内补齐提交。错过窗口后，需要更换设备身份并使用全新的状态目录。 [控制历史](../../docs/specs/0004-group-chat-and-e2ee.zh.md#有界-mls-控制历史)

## 本地能力授权

在收件箱中核对确切请求，包括事件 ID、动作 ID、能力、Peer 范围和字节数。允许批准时，在仅所有者可读的 JSON 文件中添加授权，例如 `.linko/action-policy.json`。将示例中的事件 ID、Peer 和过期时间换成该请求对应的值。

```json
{
  "grants": [
    {
      "eventId": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "actionId": "share-summary",
      "capability": "context.share",
      "peerIds": ["peer:review"],
      "maxBytes": 4096,
      "expiresAt": "2030-01-01T13:00:00Z"
    }
  ]
}
```

将文件权限设为 `0600`，并用 `LINKO_ACTION_POLICY_FILE=.linko/action-policy.json` 启动节点。文件最多容纳 256 条授权，节点在启动时加载。撤销授权时移除对应记录并重启。过期和撤销会阻止新的批准，并保留先前审计记录。 [策略规格](../../docs/specs/0008-action-policy-boundary.zh.md)

## 可选的 MLS 密文信箱

运行一台专用配对 TLS 节点。用 `LINKO_MLS_MAILBOX_HELPER` 指定相同 Rust `linko-mls` 程序的绝对路径，用 `LINKO_MLS_MAILBOX_GROUPS` 指定一至四个逗号分隔的受保护群组 ID。通过 `LINKO_GROUPS_FILE` 配置各群组的公钥与协调者 ID。用本机成员 API 导入签名成员名单及后续提交。明确配对每个参与成员。选择独立的 `LINKO_DB`，无需配置 MLS 状态目录或群组签名密钥。

启用本机 MLS 的成员可以调用回环接口 `POST /v1/groups/mls-mailbox`。从发件箱复制帖子时，发送 `{"operation":"put","groupId":"group:example","relayPeerId":"device:relay","recipientId":"device:b","eventId":"sha256:…"}`。`stored` 表示中继已保存副本。接收者发送 `{"operation":"pull","groupId":"group:example","relayPeerId":"device:relay"}` 来恢复副本。响应列出已在本地保存的事件 ID。若 `acknowledged` 为 false，可以再次拉取，让中继删除待确认的副本。重复拉取可处理后续页面。通过正常的 MLS 收件箱流程打开已恢复的帖子。

中继可能看到路由元数据。中继离线时直连仍可使用，副本仍有保留期限。Node 集成测试运行无 MLS 密钥的真实中继，检查 SQLite 记录，并验证作者离线时的恢复。 [密文信箱规范](../../docs/specs/0004-group-chat-and-e2ee.zh.md#密文信箱)
