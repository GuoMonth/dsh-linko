# 0022 使用 SQLCipher 保护 MLS 状态

[English](0022-sqlcipher-mls-state.md) | 中文

接受作为 MLS 辅助进程的可选存储配置。

ADR 0023 定义经过验证的离线导出和交接。 [加密导出](0023-encrypted-mls-state-export.zh.md)

ADR 0028 为同一 SQLCipher 密钥增加可选的 Linux 密钥库保管。 [Secret Service 保管](0028-mls-secret-service-custody.zh.md)

## 决策

使用 rusqlite、内置 SQLCipher 和随构建提供的 OpenSSL 完成数据库页加密。OpenMLS 继续使用 SQLite 存储实现，与签名版本日志和读缓存共用同一连接。启用保护时，用单独配发的 32 字节密钥打开新状态文件，密钥保存在仅所有者可访问的文件中。通过辅助进程的 stdin 提供，在迁移或写入前校验，与读取结果密钥分开。

通过文件头识别现有明文 SQLite 状态。未配置状态密钥时继续支持该格式。为已有明文文件配置密钥时返回需要迁移的错误并保留原文件。受保护文件缺少正确密钥时返回解锁错误并保留原字节。

## 后果

打开受保护 MLS 数据库的副本需要状态密钥。另行保护状态密钥文件、群设备签名密钥以及其他凭据。可验证的加密导出与恢复、备份保留和密钥丢失恢复仍是发布工作。 [群聊规格](../specs/0004-group-chat-and-e2ee.zh.md#加密的-mls-状态) · [SQLCipher API](https://www.zetetic.net/sqlcipher/sqlcipher-api/) · [rusqlite 功能](https://docs.rs/crate/rusqlite/0.37.0/features)
