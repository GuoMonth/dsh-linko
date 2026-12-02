# 0028 MLS key custody with Secret Service

English | [中文](0028-mls-secret-service-custody.zh.md)

Accepted as optional Linux key custody for local MLS state and retryable reads.

## Decision

Resolve named MLS keys in the native helper through the Freedesktop Secret Service. Use the Rust Secret Service client and its encrypted D-Bus session. An entry is scoped by the Linko application, local device ID, and operator-provisioned entry name. Its secret holds the base64url encoding of exactly 32 random bytes. Configure one source per key and keep the state key independent from the read-result key.

The Rust helper resolves a key inside the process that uses it. Keep the key out of the Node process and preserve the local helper's bounded execution. Select exactly one unlocked item. Missing, locked, ambiguous, and malformed entries fail before a key-dependent operation writes state. The operator unlocks collections through their own desktop or session workflow.

## Evidence

The Linux fixture uses a private D-Bus session and a dedicated GNOME keyring. It verifies encrypted state and read results, missing-entry handling, an encrypted export to a separately provisioned entry, and refusal while the collection is locked. Owner-only key files remain available for existing and headless installations. [Group specification](../specs/0004-group-chat-and-e2ee.md#linux-secret-service-key-custody) · [Secret Service API](https://specifications.freedesktop.org/secret-service/latest/) · [Rust Secret Service client](https://crates.io/crates/secret-service/6.0.0)
