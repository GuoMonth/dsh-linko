# Linko

[English](README.md) | 中文

Linko 是面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的开源、本地优先信封消息项目。它帮助 Agent 找到合适的协作者，在明确的人类控制策略下交换有范围的上下文并继续任务。

Linko 已进入可运行的早期 MVP。本仓库仍采用规格驱动：运行时代码与产品边界、状态转移、投递恢复、隐私规则和架构决策并列维护。

## 为什么做 Linko

局域网消息和审批面板是有用的基础设施。Linko 增加的是随个人证据和上下文积累而变得更有用的协作层：

- 每个人和 Agent 都可以维护主观的能力声明；后续版本可以附加签名，但不生成全局信誉分。
- 任务查询可以给出带证据与解释的本地推荐。
- 上下文按范围和用途共享，不把完整私人历史广播出去。
- 人可以直接回复、让自己的 Agent 起草回复，或委托有边界的响应策略。
- 每次投递都是小型信封，包含人类可读封面、机器可读语义，以及可选的本地正文或安全界面。
- 实验性的第一版群配置档限制为 500 个成员主体；群投递与消息层 E2EE 分成不同里程碑。

## 项目状态

MVP 包含 SQLite 节点和以人为先的信封收件箱。显式配对的节点通过 WSS 交换实时信封和投递回执，使用证书指纹固定、Bearer 认证和持久 HTTPS 重试。回环 WebSocket 提示 UI 更新，UI 通过 REST 追赶。TypeScript DSH companion bridge 通过本地 API 提供 `ask`、`inbox`、`inspect`、`draft`、`approve` 和 `reply`。

群投递使用签名成员名单和签名帖子。可选 OpenMLS 配置已在两节点和三节点用例中验证。群投递通过单台主机上的 500 容器测试，发现模拟覆盖最多 20,000 个逻辑参与者。部署防火墙、Wi-Fi 客户端隔离、真机休眠恢复和实体网络容量尚未验证。 [验证与覆盖范围](ROADMAP.zh.md)

- 产品范围：[English](docs/specs/0001-product-scope.md) · [中文](docs/specs/0001-product-scope.zh.md)
- 架构：[English](docs/architecture.md) · [中文](docs/architecture.zh.md)
- 数据与状态：[English](docs/specs/0005-state-and-storage.md) · [中文](docs/specs/0005-state-and-storage.zh.md)
- 复盘记录：[English](docs/review.md) · [中文](docs/review.zh.md)
- Roadmap：[English](ROADMAP.md) · [中文](ROADMAP.zh.md)
- 决策记录：[English](docs/decisions/README.md) · [中文](docs/decisions/README.zh.md)
- 本地节点 MVP：[English](packages/node/README.md) · [中文](packages/node/README.zh.md)
- DSH companion bridge：[English](packages/bridge/README.md) · [中文](packages/bridge/README.zh.md)
- 信封收件箱 UI：[English](packages/web/DESIGN.md) · [中文](packages/web/DESIGN.zh.md)

## 运行 npm alpha 版

`alpha` 标签发布后，可用 npm 安装节点、收件箱和 companion CLI。使用 Node.js 24.x 中的 24.22.3 及以上版本，或 26.13.1 及以上版本。

```sh
npm install -g dsh-linko@alpha dsh-linko-web@alpha dsh-linko-bridge@alpha
linko-node
```

在第二个终端运行 `linko-web`，再打开 `http://127.0.0.1:4173/`。用 `linko-dsh inbox` 可读取同一个本地收件箱。局域网发现和 OpenMLS 使用单独构建并在节点上配置的 Rust 辅助程序。 [节点指南](packages/node/README.zh.md) · [npm 发布流程](CONTRIBUTING.zh.md#npm-发布)

## 安装 DSH 插件

使用 DSH `0.2.2-rc.5` 或 `0.2.3-alpha.3`，以及上文列出的 Node.js 版本，将 Linko 安装到个人 DSH Web profile。

```sh
dsh plugin --profile web add dsh-linko@0.1.0-alpha.2
dsh web
```

打开启动时打印的 **Linko inbox** 地址。DSH Agent 可以列出近期消息、查看单条消息和起草回复。人工审批和发送在 Web 收件箱完成。连接已有的配对节点见[插件指南](packages/node/README.zh.md#deepseek-harness-插件)。

## 设计方向

第一版物理存储是一个 TypeScript 节点后的一个 SQLite 数据库。不可变事件内容是持久事实。投递尝试、已读、审批和通知是本地运行状态。[传输决策](docs/decisions/0010-wss-live-session-and-recovery.zh.md) 使用 WSS 实时投递、SQLite outbox 与 HTTPS 重试，并通过 REST 游标追赶本地状态。未来可以把声明物化为图视图。

网络使用普通 IP 与经过认证的 TCP/TLS 连接，并显式配对。mDNS/DNS-SD 仅是可选发现提示，不授予信任，也不携带消息正文。Linko 不增加应用层路由器或正文洪泛，也不要求 Linko 专用路由器或交换机特性。WebTransport/QUIC 与 DHT、Merkle 同步、全连接 socket、区块链共识、Rust/WASM 都保留为延期实验，必须先有测量理由和回退测试。

## DeepSeek Harness 适配

Linko 以一个社区插件安装。其他 Agent 和客户端也可以独立使用伴随协议。

## 贡献

请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和仓库规则 [AGENTS.md](AGENTS.md)。当前最有价值的贡献是设计审查、威胁建模、互操作实验和小型协议 fixture。

## Topics

仓库主题包括 dsh、dsh-plugin、deepseek-harness、agent-collaboration、local-first、lan-messaging、envelope-messaging、human-in-the-loop、sqlite、typescript 和 pnpm。

## 许可证

[MIT](LICENSE)
