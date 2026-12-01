# Offline MLS prototype

English | [中文](README.zh.md)

Run `pnpm group:mls-prototype` with Rust 1.91 or later. This test uses a locked OpenMLS 0.9.2 dependency and an in-memory provider for each of three synthetic devices. It serializes MLS messages across the device boundary and stores the application payload as a private MLS message. [MLS specification](https://www.rfc-editor.org/rfc/rfc9420) · [OpenMLS project](https://openmls.tech/)

## Evidence

- Devices join from a serialized Welcome. An offline remaining member can decrypt a new post after applying the missing commit.
- A removed device cannot decrypt the new epoch even before it receives the removal commit. A member on the new epoch rejects a post from the prior epoch with past epoch retention set to zero.
- A device that rejoins using fresh key material can decrypt a subsequent post. Earlier ciphertext stays unavailable to that new state.

## Integration boundary

OpenMLS is a candidate. Selecting the runtime implementation still requires deciding how a signed Linko roster version authorizes an MLS commit and how nodes persist protected epoch state across restart. Recovery must cover missing key packages and commits, the selected stale-sender policy, backup and storage, and ciphertext through outbox or relay paths. The prototype operates on synthetic payloads in memory. [Group specification](../../docs/specs/0004-group-chat-and-e2ee.md#encryption-decision-gate)
