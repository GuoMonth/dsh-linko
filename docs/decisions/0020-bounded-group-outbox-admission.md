# 0020 Bounded group outbox admission

English | [中文](0020-bounded-group-outbox-admission.zh.md)

Accepted for paired group delivery.

## Decision

At send time, resolve the complete recipient list from the post's signed roster. Commit the event and one outbox row per paired recipient in the existing SQLite transaction. The first part can enter the active queue when space is available. Store the rest as deferred rows in the same outbox, keyed by event and recipient. A retried command returns its original event without adding jobs.

Allow up to 128 active queued, retrying, or sending jobs when admitting group work. Count existing direct jobs against that threshold. Hold up to 1,000 deferred group rows per node. Reject a plan atomically when its deferred rows would exceed that budget. Admit older deferred rows first. The worker admits up to 32 per pass and retains the previous four-delivery and one-per-peer concurrency limits.

## Consequences

Unadmitted jobs appear as queued with `admissionPending: true`. Admission uses the persisted rows after restart. Actual delivery still requires the event's signed roster head to match, an active recipient, and a valid post. A membership update therefore stops attempts against the old head. Confirmed jobs stay confirmed. A local scale fixture measures up to 500 distinct SQLite-backed peers over loopback HTTPS. [Group specification](../specs/0004-group-chat-and-e2ee.md#bounded-group-admission)
