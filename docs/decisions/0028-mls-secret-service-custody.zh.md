# 0028 通过 Secret Service 保管 MLS 密钥

[English](0028-mls-secret-service-custody.md) | 中文

用于 Linux 上可选的 MLS 状态密钥和可重试读取密钥保管。

## 决策

原生辅助进程通过 Freedesktop Secret Service 获取命名的 MLS 密钥，复用 Rust 客户端和加密 D-Bus 会话。每个条目由 Linko 应用、本机设备 ID 和操作者预置的条目名确定。条目内容是恰好 32 个随机字节的 base64url 编码。每把密钥配置一个来源，状态密钥与读取结果密钥相互独立。

Rust 辅助进程在使用密钥的进程内完成读取。Node 进程只传条目信息，并保留原有的有界执行时间。只接受一条已解锁的匹配项。条目缺失、锁定、重复或格式错误时，用钥操作在写入状态前失败。操作者通过桌面环境或自己的会话流程解锁密钥库。

## 证据

Linux 用例使用私有 D-Bus 会话和独立的 GNOME 密钥库，验证加密状态和读取结果、条目缺失、导出到单独配置的加密条目，以及密钥库锁定时拒绝操作。已有部署和无桌面环境仍可使用仅所有者可读的密钥文件。 [群聊规格](../specs/0004-group-chat-and-e2ee.zh.md#linux-secret-service-密钥保管) · [Secret Service API](https://specifications.freedesktop.org/secret-service/latest/) · [Rust Secret Service 客户端](https://crates.io/crates/secret-service/6.0.0)
