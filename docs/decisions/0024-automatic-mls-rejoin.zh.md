# 0024 自动补取 MLS 重入提交

[English](0024-automatic-mls-rejoin.md) | 中文

适用于三设备 MLS 实验及其签名移除和重入流程。

ADR 0025 为同一实验增加可选的自动初始化。 [自动初始化](0025-automatic-mls-bootstrap.zh.md)

## 决策

在群配置中同时打开 `mlsRejoinCatchup` 和既有移除补取。序号 3 的签名加入为此前被移除的主体授权一台预置的新设备。新设备将持久化的 OpenMLS KeyPackage 发送给配对协调者。协调者在一次 SQLite 事务中生成加入提交和 Welcome。使用同一个包重试可在协调者重启后收到同一份 Welcome。

协调者加入新设备时，为每个群保留此前的一条移除提交。仅向仍活跃且属于签名移除名单的设备提供该提交。向存续设备提供加入提交，并向新增设备提供 Welcome。补取请求均绑定确切的签名哈希，并沿用配对 HTTPS 的身份验证和重试预算。

## 后果

签名名单推进至序号 3 后，存续设备仍可从纪元 1 追赶，先应用移除，再应用加入。新设备使用纪元 3 的 Welcome。此前纪元的应用消息仍不可用，已移除设备无法补取控制消息。初始化继续使用本地管理流程。在本变更前已完成序号 3 的协调者无法取回当时被覆盖的移除提交。 [群聊规格](../specs/0004-group-chat-and-e2ee.zh.md#自动补取-mls-重入提交) · [OpenMLS 成员变更](https://book.openmls.tech/user_manual/add_members.html)
