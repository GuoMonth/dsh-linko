# 0029 MLS ciphertext mailbox

Status: accepted

A group can use a dedicated paired relay to hold encrypted posts for a temporarily unreachable member. The relay uses the existing HTTPS pin and bearer pairing, a copy of the group's public keys, and manually imported signed membership. The operator grants service to at most four named protected groups. The dedicated peer listener serves mailbox requests only. The relay has no group signing key, MLS state, or read-cache key.

Members explicitly copy an authored post for one recipient. The relay authenticates the paired sender, checks both devices against the current signed roster, verifies the post signature, and uses the existing Rust OpenMLS parser to check that the wire message is a private application message for the same group and epoch. The relay can observe the group, epoch, sender, recipient, event ID, size, and timing. The parser checks the wire structure. The recipient authenticates and opens the ciphertext using its group state.

The relay stores up to 128 copies total and 32 per recipient. Copies expire after 15 minutes. A repeated upload keeps the original expiry while that copy is present. The relay purges expired copies and copies from older, missing, or quarantined heads while it runs. Promptly import signed membership changes so the relay applies withdrawals. Stopping the relay preserves its SQLite files. A new startup checks retention before serving requests.

A recipient pulls up to two copies, verifies the signed origin and roster locally, and inserts the post through normal peer delivery. It acknowledges the mailbox copy only after local SQLite commits. Pulls may repeat after an interrupted response and the event ID keeps the inbox unique. The mailbox's storage response and cleanup acknowledgement do not update the sender's direct outbox. Direct retries remain independent. No relay discovery, automatic posting, forwarding, or additional gossip is introduced.

The automated fixture runs a separate relay with no group signing key or MLS state. It checks outage, restart, expiry, revoked recipients, and recovery while the author is offline. It inspects the relay database and opens the recovered ciphertext on the recipient before direct delivery resumes. [Group specification](../specs/0004-group-chat-and-e2ee.md#ciphertext-mailbox)
