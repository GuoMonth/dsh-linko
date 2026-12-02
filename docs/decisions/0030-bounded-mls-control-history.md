# 0030 Bounded MLS control history

Status: accepted

The protected two- or three-device profile supports successive removals and fresh-device rejoins through the fixed coordinator. Each change uses one signed roster entry and one OpenMLS epoch. A removal leaves two devices. An addition restores the removed principal on a new provisioned device ID and a public key absent from earlier roster entries. The coordinator remains active through the whole chain.

The coordinator keeps the current control output and the prior eight removal or addition epochs in its local native SQLite transaction. Advancing an epoch prunes older controls. The original epoch-two removal archive from an older installation remains readable within the same window. Application payload keys stay current-epoch only.

A retained device requests the applicable signed next head and verifies the OpenMLS commit against the coordinator. A prospective recipient must be a current member and a member of the roster represented by the artifact. A Welcome goes only to the device added by that epoch and remains bound to the exact original KeyPackage. Added devices cannot retrieve commits preceding their admission. Revoked devices lose access when the coordinator observes the signed removal.

Complete initial bootstrap before recording its first successor. Finish each addition before advancing the signed roster again. When a device misses the retained window or loses its state, it needs a fresh device identity and authorized rejoin. The current sender cannot skip missing epochs or resume an older backup after later operation. [Group specification](../specs/0004-group-chat-and-e2ee.md#bounded-mls-control-history)
