# 0031 Fresh-device recovery from stale MLS state

Status: accepted

Use same-device state export for a clean offline handover when the capture is the latest state and the original installation stays stopped. Keep an older encrypted export outside all live MLS state directories. A backup may share the current roster sequence with later application traffic. The roster sequence gives no proof that the capture contains the latest MLS ratchet.

If ordinary control catch-up is unavailable, revoke the old device through signed membership and provision a new device ID, signing key, pairing, node database, and MLS state directory. Use the existing OpenMLS Welcome flow to rejoin the same principal. Keep the stale encrypted export sealed. The fresh device receives new-epoch posts and starts with an empty local inbox.

The node reports `rejoin_required` when the first missing control is older than the retained window or an empty local store has no eligible Welcome after bootstrap. The web inbox reports that a new device needs authorization. An incomplete HTTP response leaves the protected body hidden and allows an explicit retry through the existing encrypted read-result cache.

The coordinator identity stays bound to the group. If its latest state is lost, create a new protected group with a new coordinator and fresh keys. Previously accepted history stays in the original group.

The integration exports a real SQLCipher backup, advances the original device, and then lets it fall outside the retained control window. It receives current ciphertext but cannot read or send protected content. The operator revokes it and provisions a fresh device that receives a Welcome and decrypts new content. The stale backup stays byte-identical. [Recovery specification](../specs/0004-group-chat-and-e2ee.md#recovering-from-stale-mls-state)
