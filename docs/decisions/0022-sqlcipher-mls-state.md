# 0022 SQLCipher for MLS state

English | [中文](0022-sqlcipher-mls-state.zh.md)

Accepted as an opt-in storage profile for the MLS helper.

ADR 0023 specifies verified offline export and handover. [Encrypted export](0023-encrypted-mls-state-export.md)

ADR 0028 adds optional Linux keyring custody for the same SQLCipher key. [Secret Service custody](0028-mls-secret-service-custody.md)

## Decision

Use rusqlite with bundled SQLCipher and vendored OpenSSL for page encryption. OpenMLS keeps using its SQLite provider on the same connection as the signed-head journal and read cache. A protected installation opens a new state file with a separately provisioned 32-byte key from an owner-only file. Supply the key through the helper's stdin, validate it before migrations or writes, and keep it distinct from the read-result key.

Recognize existing plaintext SQLite state by its file header. Continue supporting that format when no state key is configured. A configured key against an existing plaintext file returns a migration-required error and preserves the file. A protected file with a missing or incorrect key returns an unlock error and preserves its bytes.

## Consequences

A copy of the protected MLS database can be opened only with the state key. Protect the state key file, group device signing key, and other credentials separately. Verified encrypted export and restore, backup retention, and recovery from lost keys remain release work. [Group specification](../specs/0004-group-chat-and-e2ee.md#encrypted-mls-state) · [SQLCipher API](https://www.zetetic.net/sqlcipher/sqlcipher-api/) · [rusqlite features](https://docs.rs/crate/rusqlite/0.37.0/features)
