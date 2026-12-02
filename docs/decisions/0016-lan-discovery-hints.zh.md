# 0016 局域网发现提示

[English](0016-lan-discovery-hints.md) | 中文

接受用于 IPv4 原型。

## 决策

操作者为 TLS Peer 监听器选择本地 IPv4 接口后才启用发现。可选的本地 Rust 进程通过 `mdns-sd` 管理 DNS-SD 公布和浏览、组播 socket、协议计时和记录过期。通过 `_linko._tcp.local` 公布临时实例、选定地址和 HTTPS 端口，以及协议版本。只采用在选定接口和网段解析出的 IPv4 端点。

Node 进程最多保留 64 条非信任提示，按端点去重。辅助进程通过标准输入输出报告服务移除或过期。辅助进程退出后，节点清空提示。辅助进程只接收选定接口和端点参数。它使用空环境启动，配对配置由 Node 进程持有。回环接口提供提示供查阅。Peer 身份与凭据仍由显式配对管理。

## 证据

Docker 用例在两个隔离的 IPv4 网桥上实际发送组播。接入两个网桥的节点与指定网桥上的节点相互发现。第三个节点能从另一个网桥连到双网卡节点的 TLS 端口，但收不到发现提示。Peer 目录保持为空。现场测量仍需代表性的有线和 Wi-Fi 网络。 [传输规格](../specs/0003-lan-sync-and-transport.zh.md#配对与发现) · [mdns-sd](https://docs.rs/mdns-sd/) · [DNS-SD](https://www.rfc-editor.org/rfc/rfc6763)
