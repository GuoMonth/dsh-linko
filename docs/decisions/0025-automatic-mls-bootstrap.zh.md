# 0025 自动初始化 MLS 群

[English](0025-automatic-mls-bootstrap.md) | 中文

适用于可选的两至三设备 MLS 实验。

## 决策

在各参与设备上启用 `mlsBootstrapCatchup`。预置 Ed25519 设备公钥与显式配对，再导入签发者的第一份签名名单。协调者按设备 ID 顺序向每台受邀设备获取一个 OpenMLS KeyPackage。受邀设备将包持久化，直至 OpenMLS 消费。协调者在同一事务中创建群并保存 Welcome 与首个 MLS 纪元。

受邀设备通过配对 HTTPS 向协调者补取 Welcome。确切的签名版本和双方设备角色共同决定可取的消息。协调者请求受邀设备的 KeyPackage，受邀设备请求 Welcome。请求沿用成员补取任务和重试预算。

## 后果

受邀设备离线时，协调者等待该设备的包再创建群。协调者和受邀设备重启后可取回同一份待用的包或已提交的 Welcome。各参与设备完成初始化后，再推进签名名单。名单推进后，首次初始化的消息入口关闭。手动初始化继续使用本地管理流程。 [群聊规格](../specs/0004-group-chat-and-e2ee.zh.md#自动初始化-mls-群) · [OpenMLS KeyPackage](https://book.openmls.tech/user_manual/create_key_package.html)
