# 0014 Per-recipient group delivery jobs

English | [中文](0014-per-recipient-outbox.zh.md)

Accepted for the direct group delivery prototype.

ADR 0020 extends admission to plans that exceed the active queue. [Bounded admission](0020-bounded-group-outbox-admission.md)

## Decision

Resolve every remote recipient from the active roster at the post's signed membership head. Require a provisioned device key and explicit pairing for each recipient. Commit the signed post and all recipient jobs together. The same event ID and bytes go to each recipient. Membership changes still enter each node through the signed local import in [ADR 0013](0013-paired-group-delivery.md).

Give each job the SQLite key (event ID, peer ID). A recipient's receipt, retry schedule, or rejection changes its own job. After restart, interrupted jobs retry and confirmed jobs stay confirmed. The worker starts at most four deliveries at once and at most one per peer.

The default fan-out limit is two remote recipients. A larger signed fan-out budget can authorize more recipients when every job fits in the node's pending queue budget of 128. Admission is atomic. An observed membership head change stops pending work against the old head.

## Evidence

The three-node fixture pauses one recipient, confirms delivery to the other, then restarts the sender and resumes the paused recipient. It checks that the confirmed delivery stays complete and the paused recipient catches up once on the original event ID. Phase 4a records capacity benchmarks and gaps in physical coverage. [Roadmap evidence](../../ROADMAP.md#phase-4a--groups-over-the-event-log)
