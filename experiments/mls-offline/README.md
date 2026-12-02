# Offline MLS prototype

English | [中文](README.zh.md)

Run `pnpm group:mls-prototype` with Rust 1.91 or later. This test uses a locked OpenMLS 0.9.2 dependency and an in-memory provider for each of three synthetic devices. It serializes MLS messages across the device boundary and stores the application payload as a private MLS message. [MLS specification](https://www.rfc-editor.org/rfc/rfc9420) · [OpenMLS project](https://openmls.tech/)

## Evidence

- Devices join from a serialized Welcome. An offline remaining member can decrypt a new post after applying the missing commit.
- A removed device cannot decrypt the new epoch even before it receives the removal commit. A member on the new epoch rejects a post from the prior epoch with past epoch retention set to zero.
- A device that rejoins using fresh key material can decrypt a subsequent post. Earlier ciphertext stays unavailable to that new state.

## Integration boundary

The offline test lives in the same Rust crate as the restartable node helper and continues to exercise rejoin in memory. Run `pnpm node:mls-smoke` for signed roster binding, durable state, and ciphertext through the node outbox. [Group specification](../../docs/specs/0004-group-chat-and-e2ee.md#restartable-mls-experiment)
