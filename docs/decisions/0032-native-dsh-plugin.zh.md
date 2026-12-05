# 0032 DSH Web 原生插件

[English](0032-native-dsh-plugin.md) | 中文

状态：DSH Market 发行采用此决策。

`dsh-linko` 节点包提供唯一的 DSH bundle，依赖现有 Bridge、Web 收件箱和群成员包。Bundle 通过现有回环 API 使用 Bridge。Cordis fiber 管理本地监听和工具注册的生命周期。

个人 DSH profile 持有托管 SQLite 数据库。Linko 启动时分配回环端口，移除 bundle 时保留数据库。Profile 也可连接显式配置的独立回环节点以使用配对投递。托管 profile 从空 Peer 目录启动，发现保持停用。

Bundle 提供消息摘要、详情和未提交草稿。审批和发送由人在 Web 收件箱进行。插件面向可信的个人 profile，因为调用会话可能把工具结果发送给配置的模型服务商。审批仍遵循节点现有的[动作策略边界](../specs/0008-action-policy-boundary.zh.md)。
