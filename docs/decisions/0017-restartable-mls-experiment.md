# 0017 Restartable MLS experiment

English | [中文](0017-restartable-mls-experiment.zh.md)

Accepted for an opt-in prototype with two or three paired devices.

ADR 0018 adds automatic delivery for the supported signed removal. [Removal catch-up](0018-automatic-mls-removal-catchup.md)

ADR 0019 adds a bounded encrypted retry window for the open operation. [Retryable reads](0019-retryable-mls-reads.md)

## Decision

Use OpenMLS for KeyPackages, Welcome, epoch changes, and private application messages. Use its SQLite storage provider to persist group state. A local Rust helper shares a SQLite transaction between OpenMLS and the signed roster head. Persist the latest control request and response in that transaction so an identical retry can recover a lost Welcome or removal commit.

Provision a new group with an MLS coordinator drawn from its active devices. Keep one signed authority for the roster. The node supplies the verified roster, provisioned Ed25519 public keys, and local signing key through private helper stdin. The coordinator creates epoch 1 for signed roster sequence 1. Welcome validation checks the coordinator, group, epoch, and exact roster. Existing devices apply the next removal commit only after accepting the corresponding signed roster. The commit authenticates the roster head as MLS associated data. Validate the resulting roster before committing any state. Transfer KeyPackages, Welcome, and commits explicitly between the local admin APIs during this experiment.

Protect the whole application payload, including meaningful cover fields and human surfaces. The transport carries a fixed cover, routing metadata, and an opaque MLS private message. Preserve the existing group signature, paired transport, SQLite event log, and per-recipient outbox. Bind the encrypted message to the roster head, and match the MLS sender to the paired origin when opening it. A protected group requires the opaque envelope shape and rejects plaintext submissions through the group route.

## Consequences

First validate missed control delivery and decryption after process restart with real paired nodes. Keep only the current application epoch. The experimental open operation consumes a message once and returns the content through loopback. The node and helper persist neither opened content nor the original draft. Response loss can therefore consume a message. The experiment relies on an owner-only local state directory for key material. Production key protection, history rendering and recovery, addition and rejoin through the node, automatic commit recovery, and relay storage remain release gates. [Group specification](../specs/0004-group-chat-and-e2ee.md#restartable-mls-experiment) · [OpenMLS storage](https://book.openmls.tech/user_manual/persistence.html)
