# 0021 MLS rejoin with a fresh device

English | [中文](0021-mls-fresh-device-rejoin.zh.md)

Accepted for the three-device MLS experiment after its supported removal.

ADR 0024 adds the opt-in automatic rejoin and removal history profile. [Automatic rejoin](0024-automatic-mls-rejoin.md)

## Decision

At signed roster sequence 3, the authority can add the previously removed principal under a fresh device ID and a preprovisioned Ed25519 key that differs from every bootstrap device key. Keep the bootstrap public keys in the profile for this check. The old device stays outside the active roster and uses the same access checks as any removed device.

The retained devices apply the removal before rejoin. The new device creates a fresh OpenMLS KeyPackage under the signed addition. The coordinator validates the package against the exact admitted device and its pinned public key. It creates the OpenMLS addition at the next epoch, binds the commit to the signed head, and persists the commit and Welcome with that epoch in one SQLite transaction.

Deliver the commit and Welcome explicitly through the existing loopback workflow. Retained devices apply the commit. The new device joins with its own package and verifies the Welcome's sender, group, epoch, and resulting roster. A retry of the coordinator's exact command returns the same artifacts after a restart.

## Consequences

The new device receives content from the new epoch. Previously accepted events remain at their original audience and history is unavailable to the new MLS state. The removed device still cannot pull membership or decrypt current content. Automatic distribution of addition artifacts and recovery across multiple missed control commits remain release work. [Group specification](../specs/0004-group-chat-and-e2ee.md#mls-rejoin-with-a-fresh-device)
