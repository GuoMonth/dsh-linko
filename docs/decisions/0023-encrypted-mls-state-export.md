# 0023 Encrypted MLS state export

English | [中文](0023-encrypted-mls-state-export.zh.md)

Accepted for offline MLS database handover and migration.

## Decision

Use SQLCipher's export function to copy a plaintext or encrypted MLS database to a new encrypted file. Require a distinct destination path and provision an owner-only destination key file. Attach the source read-only and verify that it contains the MLS journal and provider schema. Write to a protected temporary file in the destination directory. Reopen it with the destination key, check SQLite integrity and the MLS journal, synchronize it to storage, and publish it without overwriting an existing path.

The operator cleanly stops the node before export. A same-device handover uses the latest MLS state, the same node database and identity, and the original read-result key. Keep the original node stopped when the exported state takes over. The source database stays available for inspection and migration evidence.

## Consequences

The command supports both encryption of legacy state and an encrypted copy under a separate state key. Offline archives preserve state as of export. If the device continued operating after that point, use the fresh-device rejoin workflow instead of resuming the older MLS ratchets. The verified handover fixture covers recovery of a current saved result and delivery after switching both sender and recipient to encrypted exports. Retention, custody of backup keys, and recovery from outdated archives remain release work. [Group specification](../specs/0004-group-chat-and-e2ee.md#offline-encrypted-mls-export) · [SQLCipher export](https://www.zetetic.net/sqlcipher/sqlcipher-api/#sqlcipher_export)
