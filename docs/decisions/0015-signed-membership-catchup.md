# 0015 Signed membership catch-up

English | [中文](0015-signed-membership-catchup.zh.md)

Accepted for the paired delivery profile.

## Decision

Allow a group profile to poll one explicitly configured paired node for signed membership commits. The source authorizes both devices against its current active roster and returns only accepted commits. The receiving node validates the already pinned membership authority and imports each commit through the existing reducer and SQLite journal. The configuration binds a source for transport and leaves the signer as the membership authority.

Limit each page to eight commits and each node to one active catch-up request. Poll each available group every two seconds. Failed requests back off up to 30 seconds. The current durable head anchors the next request. A verified same-sequence fork enters quarantine. A node with a blocked group stops catch-up until explicit repair is available.

## Consequences

The source must be provisioned and have accepted the caller as an active member. An offline or removed member may retain its last observed head. Nodes that have observed a newer head enforce it when accepting posts. Source selection is local configuration, with local signed import available for recovery. [Group specification](../specs/0004-group-chat-and-e2ee.md#signed-membership-catch-up)
