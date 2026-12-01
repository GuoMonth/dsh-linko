# 0012 Local approval policy for scoped Agent actions

English | [中文](0012-local-agent-approval-policy.zh.md)

Status: accepted for Phase 3.

## Decision

The receiving node owns approval policy. An envelope can request a capability for one named action and specify peer targets, expiry, and budgets. The node owner supplies capability grants from an owner-readable file loaded at start. Each grant binds a content-derived event ID, action ID, capability, paired peer scope, byte limit, and expiry. The node checks the grant and the immutable request at the first approval.

Low- and medium-risk review requests can record a local approval without a capability. High-risk requests, commands, and delegations require a scoped action and a matching grant. Rejection of a requested action remains a local terminal decision. Retrying the same committed decision retrieves its recorded result even after the approval window or grant closes.

The node enforces direct-send fan-out and canonical envelope byte budgets before queueing a send and before a queued job reaches the network. The Web inbox displays the selected action, request scope, budgets, and the node's recent decisions. The Bridge can submit a scoped request through the local API.

## Rationale

An unauthenticated actor label or an accepted envelope cannot establish identity or issue a capability. Binding the grant to both the event digest and action allows a local owner to review the exact request without relying on an upstream actor claim. A separate local grant file keeps policy authority out of the peer wire format and makes removal auditable through the operator's configuration review.

## Consequences

- Load grant changes by restarting the node. New approvals fail once the applicable grant expires or has been removed from the loaded policy.
- Approval records a decision. Actual context disclosure, command execution, additional sends, and delegated work require a separate executor contract with reauthorization and resource accounting at execution time.
- SQLite owns committed decisions. Peer delivery receipts report transport acceptance, and the decision audit is available through loopback projections.
- Signed identity, signed delegation, group delivery, and message-layer E2EE remain in their own protocol scope. See [the action approval specification](../specs/0008-action-policy-boundary.md).
