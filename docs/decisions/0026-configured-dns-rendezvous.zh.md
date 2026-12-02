# 0026 配置式 DNS rendezvous

[English](0026-configured-dns-rendezvous.md) | 中文

适用于路由网段间可选的 IPv4 端点发现。

## 决策

使用单播 DNS-SD，明确配置数字 IPv4 解析器及发现域名。由 Rust Hickory Resolver 处理 DNS 查询、响应解析、重试和记录生命周期。查询配置域名下的 `_linko._tcp`，解析 PTR、SRV、TXT 和 IPv4 A 记录。记录由操作者管理的 DNS 区提供。仅接纳实例和目标均位于该域且 TXT 声明 `v=1` 的端点。

每次最多浏览八个合格服务实例，保留最多十六个去重后的 HTTPS 端点。提示按最早到期的相关记录过期，最长 120 秒。启动时随机延迟，每次尝试结束后间隔 30 至 35 秒刷新，每次只运行一个辅助进程。通过独立的提示快照与局域网组播发现并存。Peer 身份和凭据继续由显式配对管理。

## 证据

原生用例通过回环解析器套接字传输 Hickory DNS 消息，验证拒绝域外目标、校验版本、合并重复端点，以及查询数量和生命周期上限。在独立的 dnsmasq 回环用例中，DNS 失联后提示过期，同一个 Linko 进程继续提供本地 API，并在权威服务重启后取得已变更的提示。代表性路由局域网和 Wi-Fi 的测量仍属实地验收。 [传输规格](../specs/0003-lan-sync-and-transport.zh.md#配置式-dns-rendezvous) · [DNS-SD](https://www.rfc-editor.org/rfc/rfc6763) · [Hickory Resolver](https://docs.rs/hickory-resolver)
