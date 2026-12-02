# 0024 Automatic MLS rejoin catch-up

English | [中文](0024-automatic-mls-rejoin.zh.md)

Accepted for the three-device MLS experiment and its signed removal and rejoin.

ADR 0025 adds optional automatic bootstrap to the same experiment. [Automatic bootstrap](0025-automatic-mls-bootstrap.md)

## Decision

Enable automatic rejoin per group with `mlsRejoinCatchup` and the existing removal catch-up setting. The signed sequence 3 addition authorizes one preprovisioned replacement for the removed principal. The fresh device sends its persisted OpenMLS KeyPackage to the paired coordinator. The coordinator generates the addition and Welcome in one SQLite transaction. A retry with the same package receives the same Welcome after a restart.

The coordinator keeps one prior removal commit per group when it adds the fresh device. Serve that commit only to a still-active device that belonged to the signed removal roster. Serve the new commit to retained devices and the Welcome to the added member. All pulls bind to the exact signed hash and use the existing paired HTTPS identity and retry budget.

## Consequences

A retained device can start at epoch 1 after the signed roster reaches sequence 3. It applies the removal before the addition. The fresh device starts from the Welcome at epoch 3. Application messages from earlier epochs remain unavailable, and a removed device cannot pull either artifact. Bootstrap still uses the local admin workflow. Coordinators that already completed sequence 3 before this change cannot recover a removal commit that was overwritten. [Group specification](../specs/0004-group-chat-and-e2ee.md#automatic-mls-rejoin-catch-up) · [OpenMLS membership changes](https://book.openmls.tech/user_manual/add_members.html)
