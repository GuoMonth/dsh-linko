# MLS 离线原型

[English](README.md) | 中文

使用 Rust 1.91 或更新版本运行 `pnpm group:mls-prototype`。测试锁定 OpenMLS 0.9.2，三个测试设备各自使用内存存储。设备之间传递序列化的 MLS 消息，应用负载以 MLS 私有消息存储。 [MLS 规格](https://www.rfc-editor.org/rfc/rfc9420) · [OpenMLS 项目](https://openmls.tech/)

## 证据

- 设备从序列化的 Welcome 加入。离线的留存成员补齐缺失提交后可以解密新帖。
- 被移除的设备即使尚未收到移除提交，也无法解密新纪元。历史纪元保留设为零时，已更新的成员会拒绝上一纪元发送的帖子。
- 使用新密钥重新加入的设备可以解密后续消息。旧密文对它的新状态仍不可用。

## 集成边界

离线测试与可重启节点辅助进程共享 Rust crate，并继续在内存中测试重新加入。用 `pnpm node:mls-smoke` 验证签名名单绑定、持久化状态及节点 outbox 中的密文。 [群聊规格](../../docs/specs/0004-group-chat-and-e2ee.zh.md#可重启-mls-实验)
