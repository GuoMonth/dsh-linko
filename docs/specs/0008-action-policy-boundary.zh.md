# 0008 动作审批策略边界

[English](0008-action-policy-boundary.md) | 中文

状态：阶段 3 本地审批配置档。 [ADR 0012](../decisions/0012-local-agent-approval-policy.zh.md)

## 审批门槛

节点接受新的 `approved` 回执时，不可变信封必须满足 `policy.requiresApproval === true`，所选 `actionId` 必须出现在 `semantic.availableActions` 中，且已存动作仍处于 `requested` 或 `awaiting_approval`。其他状态转移默认拒绝。策略阻止批准或批准已过期时，节点仍可记录对已请求动作的拒绝。

纯 Reducer 接收信封、事件摘要、动作 ID、此前决定、设备 ID、评估时刻和本地策略，并返回决定或有限的错误码。批准记录本地决定。

## 风险、意图与能力

`request`、`command` 和 `delegate` 可请求批准。`inform` 和 `suggest` 可阅读和确认。旧信封缺省意图或风险时，审批边界使用 `request` 和 `low`。风险取 `low`、`medium` 或 `high`。没有动作方案的低风险和中等风险 `request` 可记录审阅决定。

高风险请求、命令和委派需要有范围的动作方案。凡声明了方案的信封都必须满足同样的约束。将 `policy.action` 设为包含 `actionId`、`capability`、`peerIds` 和 `bytes` 的对象。动作 ID 以 ASCII 字母或数字开头，最多 256 个 ASCII 字符，另允许句点、下划线、冒号和连字符。支持 `peer.send`、`context.share` 和 `agent.delegate`。`agent.delegate` 需与 `delegate` 意图搭配。方案必须包含一至八个互不相同的已配置 Peer ID，以及非负整数的字节数。

所有者提供的授权须匹配事件 ID、动作 ID 和能力。每个方案目标都必须在授权范围内，且仍在配对 Peer 目录中。授权的字节上限和过期时间独立于信封限制。缺少授权或授权到期返回 `POLICY_CAPABILITY_DENIED`，目标未获授权返回 `POLICY_PEER_DENIED`。

## 预算

有范围的方案要求 `policy.fanoutLimit` 和 `policy.byteLimit` 为非负安全整数。分别与不同目标的数量和声明的方案字节数比较。字节上限为 1 MiB，本地授权可设置更低的上限。方案字节数表示拟执行的工作。未来引入执行器时，须核算实际字节并重新检查授权。

直连发送路由和后台投递器对一个实际目标、包含 ID 的规范信封 UTF-8 大小强制检查声明的上限。默认允许一个直连目标和 1 MiB。超限时不会创建新的投递任务。旧数据库中的待投递任务若超出声明上限，会在传输前进入 `rejected` 状态。重试复用原投递任务。

## 过期

`policy.expiresAt` 设置时必须是带时区的 ISO 时间戳。有范围的方案必须过期，旧审阅请求可缺省或使用 `null`。评估时刻达到请求或本地授权的过期时间时，新的批准失败。

## 决策身份

本地动作行把决定绑定到事件摘要、动作 ID、受众、声明的授权者、策略版本和设备。缺少授权者时使用声明的作者，缺少的协议字段存为 null。请求或授权过期以及移除授权后，使用同一绑定重试同一个已提交决定仍返回原记录。不同绑定或相反的终态决定会被拒绝。

`POST /v1/receipts` 接受既有请求格式。若有范围的方案已指明请求动作，节点可推断缺省的动作 ID。本地信封投影在 `facts.decisionActionId` 给出审阅的动作 ID，并在 `facts.actionDecisions` 提供至多六条近期提交的决定。每条记录含 `actionId`、`status` 和 `at`。HTTPS 与 WSS Peer 回执用于确认传输。
