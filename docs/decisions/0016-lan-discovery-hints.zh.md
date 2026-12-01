# 0016 局域网发现提示

[English](0016-lan-discovery-hints.md) | 中文

接受用于 IPv4 原型。

## 决策

操作者为 TLS Peer 监听器选择本地 IPv4 接口后才启用发现。通过 `_linko._tcp.local` 发布临时实例、端点和协议版本。响应须在同一个数据报中携带完整的 PTR、SRV、TXT 和 A 记录，且公布地址须与发包地址一致。最多保留 64 条临时提示。查询合并后每秒最多回复一次，每秒处理最多 64 个入站数据报。回环接口提供提示供查阅。Peer 身份与凭据仍由显式配对管理。

## 证据

Docker 用例在隔离的 IPv4 网桥上实际发送组播，验证两个节点可以互相发现，且 Peer 目录各自保持为空。现场测量仍需代表性的有线和 Wi-Fi 网络。 [传输规格](../specs/0003-lan-sync-and-transport.zh.md#配对与发现) · [mDNS](https://www.rfc-editor.org/rfc/rfc6762) · [DNS-SD](https://www.rfc-editor.org/rfc/rfc6763)
