# Linko Roadmap

[English](ROADMAP.md) | 中文

阶段 0 至 6 已完成下述范围内的 MVP 和原型里程碑。路线图记录可复现的检查、测试环境和覆盖缺口。涉及实体部署的结论须有对应硬件和网络的测量结果。

本路线图的验证基线为提交 `1e326d4`。主分支 CI 在 Node.js 24.22.3 和 26.13.1 上通过。更大规模的 Docker 档位在测量说明所列主机上单独运行。 [主分支 CI](https://github.com/GuoMonth/dsh-linko/actions/runs/47116095825) · [Docker 测量结果](packages/node/README.zh.md#docker-容量证据)

## 阶段 0——锁定契约并删减

状态：基线完成；后续变更必须复盘。

- 定义信封、作者类型、独立的投递/阅读/动作事实和本地节点边界。
- 定义四类持久概念、本地运行记录、合并/冲突规则、游标作用域和崩溃边界。
- 定义 TCP/TLS 上的 WSS 在线实时会话、作为规范恢复的 REST 游标同步与 SQLite/outbox，以及显式配对；路由器/交换机仍只是部署控制。
- 定义 500 个主体的群配置档、群内成员签发者提案和独立 E2EE 闸门。
- 保留双语入口文档与决策记录，并让文档检查足以发现缺失或空的对应文件。

退出证据：读者能说出权威事件记录、投影函数、游标作用域，以及重复、冲突、崩溃和旧密钥的处理方式。

## 阶段 1——单节点 MVP

状态：MVP 完成；仍需集成加固。

- 实现一个 TypeScript 节点和一个 SQLite 数据库。
- 实现不可变消息事件、命令/投递幂等、本地收件箱投影、已读标记和审批/动作尝试。
- 暴露小型本地 API：健康检查、节点信息、创建/发送信封、有范围同步、Peer 目录、出站队列和回执/动作命令。
- 提供先显示封面的信封预览、写信/回复流程和离线 fixture。
- 覆盖重复投递、游标拉取、审批过期、恶意本地请求和节点到 UI 的契约。

退出证据：`pnpm contract:smoke`、`pnpm smoke` 和 `pnpm web:smoke` 通过；真实节点响应经过真实 UI parser，审批不会重复事件。进程恢复证据已在阶段 2 跟踪并提交。

## 阶段 2——配对的双节点传输

配对 WSS 与 HTTPS 恢复原型已实现，并通过自动化验收。 [PR #3](https://github.com/GuoMonth/dsh-linko/pull/3) · [传输决策](docs/decisions/0010-wss-live-session-and-recovery.zh.md)

### 已实现

- 显式配对的节点通过认证 WSS 交换信封和投递回执。HTTPS 重试共用校验、SQLite 接收事务和事件身份。
- 会话和在途投递上限提供背压。心跳和回执期限检测连接故障，重连按 Peer 退避。
- outbox 保留待投递任务并重试结果不确定的投递。本地客户端使用绑定到日志纪元的 REST 游标追赶。节点要求重置游标时，收件箱清空投影并重新分页同步。

### 自动化验收

- `pnpm test` 运行配对 TLS 用例，覆盖双向实时投递、拒绝错误证书和 Bearer、在途上限、超大消息、心跳丢失、连接退避、仅支持 HTTPS 的对端、TLS 卡住，以及回执丢失后恢复且不重复入箱或重复记录动作决策。
- `pnpm node:recovery-smoke` 验证 HTTPS 强制重启。`pnpm node:peer-recovery-smoke` 用两个真实进程运行 WSS 配置档，覆盖接收前和持久提交后崩溃、游标追赶，以及无发现服务时更换配置端点。
- WSS 用例也在收件节点持续运行时切断并恢复 Peer TCP 路径，检查重试状态、投递确认和从保存游标补取一条事件。 [配对传输验收](docs/specs/0003-lan-sync-and-transport.zh.md#配对传输验收)
- `pnpm node:routed-discovery-smoke` 在 Docker 中通过 Linux 路由器丢弃发往配对收件方的流量。恢复路由后，重试获得确认，从保存的 REST 游标只读取到一次原事件。 [Docker 路由证据](packages/node/README.zh.md#docker-路由证据)

### 覆盖限制

部署防火墙拦截、Wi-Fi 客户端隔离和实体设备休眠恢复尚未验证。传输规格给出在两台实体设备上记录恢复与去重结果的方法。 [实地验证方法](docs/specs/0003-lan-sync-and-transport.zh.md#配对传输验收)

## 阶段 3——信封 UI 与 Agent 策略

阶段 3 审批配置档已合并到主分支，合并后 CI 已通过。节点在审批时强制检查范围和预算，收件箱提供人工审阅和决定记录。 [PR #4](https://github.com/GuoMonth/dsh-linko/pull/4) · [主分支 CI](https://github.com/GuoMonth/dsh-linko/actions/runs/46597385620) · [动作策略](docs/specs/0008-action-policy-boundary.zh.md) · [ADR 0012](docs/decisions/0012-local-agent-approval-policy.zh.md)

- UI 先渲染封面，再请求正文，保持不可信 surface 为惰性内容，并区分人类、受委托 Agent、自主 Agent 和系统作者。
- 用户可在审批前检查发送者、权限、上下文、受众、确切动作、能力、Peer 范围和预算。高风险请求、命令和委派需要匹配的本地授权及未过期的范围。
- 收件箱等待匹配的回执，立即反馈提交状态，展示节点近期决定，并用原动作 ID 重试结果不确定的提交。用户可以取消确认或恢复本地搁置。 [Web 设计](packages/web/DESIGN.zh.md)
- 直连发送路由和后台投递器检查扇出与规范 UTF-8 字节数。Bridge 通过本地 API 提交有范围的请求。批准记录决定，不启动执行。

验收证据来自 `pnpm test`、`pnpm contract:smoke`、`pnpm bridge:contract:smoke` 和 `pnpm web:smoke`。覆盖审批拒绝路径、过期与移除授权、幂等恢复、精确字节上限、本地审计可见性，以及 Web 和 Bridge 契约。

## 阶段 4a——基于事件日志的群聊

群投递原型已实现，并通过逐收件方投递、签名成员恢复及回环和 Docker 容量档位的自动化验收。 [PR #5](https://github.com/GuoMonth/dsh-linko/pull/5) · [PR #6](https://github.com/GuoMonth/dsh-linko/pull/6) · [PR #7](https://github.com/GuoMonth/dsh-linko/pull/7)

### 已实现与验证

- 成员状态机强制 500 个活跃主体上限，每个主体允许一台活跃设备。每条群帖为各远端收件方分别提交 outbox 任务。已读状态留在本地。
- `pnpm node:group-pair-smoke` 已在主分支的 Node.js 24.22.3 验证线通过。测试覆盖双向投递、HTTPS 回退、断网与进程暂停后的恢复，以及收件节点持久提交后崩溃。重试后 REST 追赶只返回一条入箱消息。发送节点观察到成员移除后停止待投递任务。 [主分支 CI](https://github.com/GuoMonth/dsh-linko/actions/runs/46600781375)
- `pnpm node:group-fanout-smoke` 验证一个收件方暂停时，在线端仍能确认。发送节点重启后，已确认的任务保持完成，未确认的任务按原事件 ID 追赶并只入箱一次。
- `pnpm node:group-catchup-smoke` 选用一个显式配对节点作为签名成员提交来源。三个容器从空名单启动，验证断线后补齐提交，并在重启后使用恢复的成员版本投递。来源拒绝已移除设备的历史补取请求，即使该设备仍持有有效配对凭据。其余成员仍可补齐提交并接收新群帖。 [ADR 0015](docs/decisions/0015-signed-membership-catchup.zh.md)
- 回环故障用例验证签发者退出后仍可投递、499 个成员时的并发签名加入，以及 SQLite 重启后的冲突隔离。提交触及 501 个成员时会被拒绝。 [故障轨迹](packages/node/README.zh.md#回环容量证据)
- 持久 outbox 分批接纳群投递任务。`pnpm node:group-scale-smoke` 通过回环 HTTPS 验证 2、50、200、500 个主体，并在 200 主体用例中重启发送端。 [入队决策](docs/decisions/0020-bounded-group-outbox-admission.zh.md) · [测量结果](packages/node/README.zh.md#回环容量证据)
- `pnpm node:group-docker-scale-smoke` 验证 2、50、200、500 个独立容器中的 HTTPS 群聊投递，每个容器有自己的节点进程和 SQLite 数据库。全部收件方均确认，每条群帖在各收件方只入箱一次。200 节点档验证了强制重启发送端后的恢复。 [Docker 测量结果](packages/node/README.zh.md#docker-容量证据)

### 覆盖限制

- 2、50、200、500 台实体设备的群容量尚未测量。涉及实体部署的结论须有对应设备数的测量结果和故障轨迹。 [群聊规格](docs/specs/0004-group-chat-and-e2ee.zh.md#部署结论所需证据)
- 已读状态留在本地。将来的共享回执配置须限定覆盖范围并使用单播。 [回执范围](docs/specs/0004-group-chat-and-e2ee.zh.md#投递与回执)

## 阶段 4b——消息层 E2EE

离线实验用 OpenMLS 0.9.2 验证了序列化 Welcome、补齐缺失纪元提交、成员移除、拒绝旧纪元消息，以及用新密钥重新加入。 [离线实验](experiments/mls-offline/README.zh.md)

- 可选节点实验复用相同的 OpenMLS 版本和 SQLite 存储。`pnpm node:mls-smoke` 验证三个真实配对节点、强制重启、签名移除、迟到纪元补取，以及事件库和 outbox 中的密文。 [ADR 0017](docs/decisions/0017-restartable-mls-experiment.zh.md)
- 可选补取任务从配对协调者恢复一条签名移除对应的 MLS 提交。真实节点用例重启协调者和离线收件设备，验证自动补取、拒绝已移除设备，以及未读旧纪元密文的状态。 [ADR 0018](docs/decisions/0018-automatic-mls-removal-catchup.zh.md)
- 当前纪元读取可在响应丢失后用同一事件重试。用例注入 SQLite 写入失败，丢弃提交后的响应，再重启收件节点，验证从本地密文恢复结果，并拒绝通过另一事件 ID 重放相同密文。 [ADR 0019](docs/decisions/0019-retryable-mls-reads.zh.md)
- 已移除主体可用新预置设备重入。节点用例验证重启恢复、新设备无法解密此前历史，以及旧设备仍无法解密当前内容。 [ADR 0021](docs/decisions/0021-mls-fresh-device-rejoin.zh.md)
- 可选 SQLCipher 配置保护本地 MLS 状态库。用例重启加密设备，验证缺失或错误密钥时拒绝访问并保留数据库。 [ADR 0022](docs/decisions/0022-sqlcipher-mls-state.zh.md)
- SQLCipher 可将明文和加密状态导出为经过验证的加密副本。用例将已停止的收发节点切换到副本，验证读取缓存和后续投递。 [ADR 0023](docs/decisions/0023-encrypted-mls-state-export.zh.md)
- 可选的自动 MLS 重入仅向新设备提供其 Welcome。连续错过移除和重入的存续设备可以在重启后依序补齐两条控制提交。 [ADR 0024](docs/decisions/0024-automatic-mls-rejoin.zh.md)
- Web 收件箱可按需通过本机节点打开收到的加密群帖。集成用例验证等待纪元补齐、成功打开与旧纪元不可用。 [收件箱行为](docs/specs/0004-group-chat-and-e2ee.zh.md#web-收件箱中的加密群帖)
- 可选的自动初始化通过配对 HTTPS 传输 OpenMLS 初始消息，并等待离线受邀设备。用例验证 KeyPackage、Welcome 和重启后的投递。 [ADR 0025](docs/decisions/0025-automatic-mls-bootstrap.zh.md)
- 可选的 Linux Secret Service 在系统密钥库保管命名的状态和读取密钥。独立 GNOME 密钥库用例验证读取、离线导出和锁定后的保护。 [ADR 0028](docs/decisions/0028-mls-secret-service-custody.zh.md)
- 同一协调者支持多次移除和新设备加入，并保留此前八个控制纪元。真实节点用例在重启后补齐第二次替换并验证档案边界。 [ADR 0030](docs/decisions/0030-bounded-mls-control-history.zh.md)
- 过时的加密备份保持密封，由获准的新设备重新加入。真实节点用例验证控制窗口过期、新消息投递与旧密文拒绝。 [ADR 0031](docs/decisions/0031-stale-mls-state-recovery.zh.md)
- 可选的配对密文信箱在无 MLS 状态的中继保存签名 OpenMLS 帖子。真实节点用例中断并重启中继，并验证作者离线时接收者仍能解密恢复的帖子。 [ADR 0029](docs/decisions/0029-mls-ciphertext-mailbox.zh.md)

可选的两节点和三节点配置已通过密钥生命周期、移除、离线恢复和中继密文的自动化验收。三个以上活跃设备的 MLS 行为尚未验证。

## 阶段 5——发现与有界交换

IPv4 发现原型已通过本地组播、配置式 DNS-SD 和有界 Peer 交换的自动化验收。两个隔离网桥上的三个容器验证 Rust `mdns-sd` 辅助进程在双网卡节点的指定接口上公布和浏览。`pnpm node:discovery-smoke` 还验证非信任提示、空 Peer 目录和服务撤回。 [ADR 0016](docs/decisions/0016-lan-discovery-hints.zh.md)

- 配置式单播 DNS-SD 通过指定解析器和 Rust Hickory 提供有界 rendezvous 提示。原生 DNS 用例验证范围、去重、版本与过期。 [ADR 0026](docs/decisions/0026-configured-dns-rendezvous.zh.md)
- Docker 路由用例跨两个子网验证 DNS-SD 去重、解析器失联、过期和恢复。组播提示留在本地链路，解析器失联期间仍可向显式配对的收件方投递。 [Docker 路由证据](packages/node/README.zh.md#docker-路由证据)
- 可选的配对 HTTPS Peer 交换按显式授权共享指定端点提示，并限制有效期和轮询速率。 [ADR 0027](docs/decisions/0027-bounded-peer-exchange.zh.md)
- `pnpm node:discovery-scale-smoke` 覆盖 100、1,000、10,000 和 20,000 个逻辑参与者。Node 模拟验证提示上限、撤回、过期和恢复。Rust DNS 用例在同样的规模档位记录回环 UDP 查询次数和载荷字节数。 [测量与运行命令](packages/node/README.zh.md#模拟发现规模)
- 分开发现、查询扩展和反熵预算；不增加应用层路由器或正文洪泛。

### 覆盖限制

代表性路由局域网和 Wi-Fi 上的发现行为尚未实测。实地网络预算报告应记录 Peer 度数、组播、字节数、重复、陈旧提示、队列深度和恢复。1 万至 2 万参与者仍是测量目标。

## 阶段 6——DeepSeek Harness 插件

状态：本地 companion bridge 和原生 DSH Web bundle 已实现。

- 提供无依赖的 TypeScript companion bridge，明确 Host 与本地 Client 两面；不复制或依赖 DeepSeek Harness 源码。
- 基于已有 loopback REST 契约暴露 `ask`、`inbox`、`inspect`、`draft`、`approve` 和 `reply`，并提供 JSON CLI 适配器。
- 通过 Host 组合展示网络副作用和策略决策；批准只记录回执，不执行工作。
- 非 loopback API、Peer 传输、发现、签名、E2EE、LLM 提示词和 Host 调度都留在此 Bridge 之外。

退出证据：`pnpm bridge:contract:smoke` 将 Agent 请求送入 Linko，查询收件箱、查看详情、生成回复草稿、记录批准、提交回复并检查 CLI 适配器。替换为其他 Client 时无需修改 Linko 线协议。

原生 bundle 启动 Web 收件箱并注册三个查看和起草工具。归档安装验收在 DSH `0.2.2-rc.5` 与 Node.js 24.22.3、DSH `0.2.3-alpha.3` 与 Node.js 26.13.1 两组环境运行真实 DSH 工具流水线，验证单 bundle 登记、工具输入输出、收件箱 HTTP 审批契约、数据库恢复及卸载。该用例无需外部模型服务。 [Bundle 决策](docs/decisions/0032-native-dsh-plugin.zh.md)

## npm alpha 分发

npm 配置分发节点、群聊依赖、收件箱和 companion bridge。CI 在两个受支持的 Node.js 最低版本上用 npm 安装 tarball，并验证已安装的命令。alpha 工作流在发布前验证同一批归档。发现和 OpenMLS 辅助程序需单独配置。 [安装方法](README.zh.md#运行-npm-alpha-版) · [发布流程](CONTRIBUTING.zh.md#npm-发布)

## 停车场

DHT、Merkle 同步、区块链共识、图数据库、QUIC/WebTransport/libp2p、超过 500 人的群、超过 1,000 Peer 的运行能力和 Rust/WASM 都没有阶段或发布日期。它们需要测量瓶颈、有界范围、回退行为和新的复盘记录。
