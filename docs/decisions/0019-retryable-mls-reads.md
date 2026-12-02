# 0019 Retryable MLS reads

English | [中文](0019-retryable-mls-reads.zh.md)

Accepted for current-epoch reads in the MLS experiment.

## Decision

On first open, verify and decrypt the received message with OpenMLS. Seal the local read result using the AES-256-GCM and randomness APIs of the existing OpenMLS RustCrypto provider. The MLS receive state and sealed result commit in the same SQLite transaction. The authenticated binding includes the local device, group, signed head and sequence, event ID, paired sender, MLS ciphertext digest, and expiry.

Use a separate application key for each node. The operator supplies 32 random bytes in an owner-only regular file. The helper binds the key fingerprint on the first successful read. A missing or different key fails before consuming a message. The key stays outside SQLite and passes to the local helper through stdin. An installation that loses the key must recover the original bytes to open cached results.

## Consequences

Reuse a result for the same event and current roster for 15 minutes. Keep at most 128 results per node, each from an application payload of at most 64 KiB. When the budget fills, leave unread MLS state intact and return a retryable cache-full error. Expired results are ignored and pruned when admitting new reads. Applying a new MLS head deletes that group's results for older heads. The signed roster check continues to deny old-epoch opens even while the helper is catching up.

The cache protects read results when only SQLite is copied. The retry window starts with the first committed encrypted result. Messages already consumed by older versions remain consumed. The experimental key file and MLS epoch storage still require separate local protection, backup, and recovery design. [Group specification](../specs/0004-group-chat-and-e2ee.md#retryable-mls-reads) · [OpenMLS RustCrypto](https://docs.rs/openmls_rust_crypto/0.6.0/openmls_rust_crypto/struct.RustCrypto.html)
