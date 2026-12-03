# 0013 Paired group delivery

English | [中文](0013-paired-group-delivery.zh.md)

Accepted for the two-device prototype. The subsequent decision extends the outbox to multiple recipients. [ADR 0014](0014-per-recipient-outbox.md)

## Decision

Reuse the deterministic membership reducer behind a local SQLite journal. Each node pins one Ed25519 membership authority per group and replays signed commits in arrival order. Operators import commits on each node. The authority key and identity remain bound to the group in the database. Existing members can exchange posts against the current head while the signer is unavailable.

Bind each post to the group's exact head, audience, and active sending device. The sender signs the post with its provisioned Ed25519 device key. The recipient checks that signature and matches the author to the device authenticated by the paired session. Once a node learns of a new head or a conflict, it stops pending posts against the old state. Private read facts stay local.

Use the current event log, cursor, and outbox. Each group post has one remote job. The WSS frame and HTTPS route explicitly distinguish the group profile so direct-only peers cannot acknowledge group posts through their ordinary receive path.

## Consequences

Manual membership import and the two-device roster define the initial verification surface. Automatic membership distribution and multi-device fan-out need separate recovery and budget evidence. The prototype protects transport with paired TLS and authenticates membership and posts with signatures. Message-layer confidentiality remains the Phase 4b gate.

The Docker fixture exercises isolated process and network faults on one host. Deployment capacity claims require measurements at the stated device counts on representative physical networks. [Group specification](../specs/0004-group-chat-and-e2ee.md#evidence-for-deployment-claims)
