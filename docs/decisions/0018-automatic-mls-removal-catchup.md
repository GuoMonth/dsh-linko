# 0018 Automatic MLS removal catch-up

English | [中文](0018-automatic-mls-removal-catchup.zh.md)

Accepted for the opt-in three-to-two-device MLS experiment.

ADR 0019 adds local read retries at the current epoch. [Retryable reads](0019-retryable-mls-reads.md)

## Decision

Enable automatic recovery per group with `mlsRemovalCatchup`. Bootstrap KeyPackages and Welcome through the local admin API. Once the coordinator has joined epoch 1 and accepts the signed removal of one other device at sequence 2, it uses OpenMLS to create the removal commit. Save the commit in the same SQLite transaction as the new MLS epoch. Restart reads the same result from storage.

Retained devices pull the single persisted commit from the configured coordinator through paired, certificate-pinned HTTPS. Only the active coordinator serves it, and only to another active provisioned member requesting the exact current signed head. The request carries no key material. The response contains one MLS commit and its public signed-head coordinates. A receiving node checks the current roster and previous durable MLS head, then applies only the matching commit through OpenMLS. Use the existing membership worker's concurrency and retry budget.

## Consequences

Advertise local readiness separately from transport acceptance. An unread previous-epoch message stays in the event store as ciphertext and is marked unreadable when the node learns the new signed roster. Preserve the experiment's one-time open behavior for the current epoch. Manual control remains available for setup and inspection. Reliable repeated reads, automatic bootstrap and later roster changes, key recovery, and relay validation remain separate release gates. [Group specification](../specs/0004-group-chat-and-e2ee.md#automatic-mls-removal-catch-up)
