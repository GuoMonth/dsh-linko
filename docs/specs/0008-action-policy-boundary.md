# 0008 Action approval policy boundary

English | [中文](0008-action-policy-boundary.zh.md)

Status: Phase 3 local approval profile. [ADR 0012](../decisions/0012-local-agent-approval-policy.md)

## Approval gate

The node accepts a new `approved` receipt when the immutable envelope has `policy.requiresApproval === true`, the selected `actionId` is in `semantic.availableActions`, and the stored action is still `requested` or `awaiting_approval`. Other transitions fail closed. The node can record rejection of a requested action while approval is blocked by policy or expiry.

The pure reducer takes the envelope, event digest, action ID, prior decision, device ID, evaluation instant, and local policy. It returns a decision or a bounded error code. Approval records a local decision.

## Risk, intent, and capability

`request`, `command`, and `delegate` may request approval. `inform` and `suggest` remain readable and can be acknowledged. Legacy envelopes with omitted intent or risk use `request` and `low` at the approval boundary. Risk is `low`, `medium`, or `high`. A low- or medium-risk `request` without an action plan can record a review decision.

High-risk requests, commands, and delegations require a scoped action plan. Any envelope that declares a plan must satisfy the same scoped gates. Set `policy.action` to an object containing `actionId`, `capability`, `peerIds`, and `bytes`. The action ID uses up to 256 ASCII characters, starts with a letter or digit, and allows dots, underscores, colons, and hyphens. Capabilities are `peer.send`, `context.share`, and `agent.delegate`. Use `agent.delegate` with `delegate` intent. The plan names one to eight distinct, configured Peer IDs and a non-negative integer byte count.

An owner-provisioned grant must match the event ID, action ID, and capability. Every plan target must belong to the grant and still be in the paired Peer directory. The grant's byte limit and expiry apply independently of the envelope's limits. A missing or expired grant returns `POLICY_CAPABILITY_DENIED`. An unauthorized target returns `POLICY_PEER_DENIED`.

## Budgets

A scoped plan requires non-negative safe integer `policy.fanoutLimit` and `policy.byteLimit`. Compare them with the number of distinct targets and declared plan bytes. The upper byte bound is 1 MiB, and a local grant can impose a lower bound. A plan's byte count describes proposed work. A future executor must meter actual bytes and recheck authorization.

The direct-send route and its worker enforce any declared limits against one actual destination and the UTF-8 size of the canonical envelope including its ID. Defaults are one direct destination and 1 MiB. Admission fails before creating a new delivery job. A pending job from a previous database that exceeds its declared limits becomes `rejected` before transmission. Retries reuse the same delivery job.

## Expiry

`policy.expiresAt` is an ISO timestamp with a time zone when specified. Scoped plans require an expiry. Legacy review requests can omit it or use `null`. A new approval fails when the evaluation instant is equal to or later than the request expiry or the local grant expiry.

## Decision identity

The local action row binds a decision to the event digest, action ID, audience, declared authority, policy version, and device. The current profile falls back to the declared actor for absent authority and stores unavailable protocol fields as null. A retry with the same binding and committed decision returns that record, including after expiry or grant removal. A different binding or opposing terminal decision is rejected.

`POST /v1/receipts` accepts the existing request shape. If a scoped plan names a requested action, the node can infer its ID when omitted. Local envelope projections include the review action ID as `facts.decisionActionId` and at most six recent committed decisions as `facts.actionDecisions`. Each entry contains `actionId`, `status`, and `at`. HTTPS and WSS Peer receipts carry transport acknowledgements.
