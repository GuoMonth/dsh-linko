# 0004 Group chat capacity and end-to-end encryption

English | [中文](0004-group-chat-and-e2ee.zh.md)

The paired delivery prototype uses a designated membership authority. The roadmap records separate evidence for group delivery and message-layer encryption.

## Count the actual participants

The first profile caps a group at 500 active member principals, including human, Agent, and service principals. Propose one active device per principal initially, so the device/key-leaf budget is also 500. Multiple devices require a separate device cap and measurements. This is a product bound, not performance or security evidence.

A local “reject the 501st join” check cannot enforce a hard cap under partitions: two admins seeing 499 members can each admit one, producing 501. Do not ship that rule as sufficient.

## Membership authority proposal

The simplest proposed model is one designated membership signer per group, with a signed version and parent hash. Concurrent proposals are queued or rejected against the current version. Validating clients reject an over-cap commit or a broken parent chain.

Membership writes are centralized within each group. If the signer is offline, existing members can exchange messages and membership changes wait. Authority transfer, backup recovery, automatic election, multi-admin consensus, and failover remain outside the paired prototype.

A valid commit records the authority and roster. Activation requires the provisioned device keys. Missing parents remain pending. Conflicting children stop membership-dependent operations.

## Delivery and receipts

Start with bounded direct fan-out through a connection pool. A 500-member group can require 499 deliveries for one post; LAN bandwidth does not eliminate that cost. Do not establish 500 persistent connections at every node.

Membership, post permission, authorship, Agent delegation, context access, and approval are separate checks. A removed device cannot produce newly authorized group events. Historical valid messages remain auditable.

Private read state stays local by default. Optional shared receipts use bounded event coverage per device and unicast to the author or a specified aggregator. Do not broadcast per-message, per-device read updates to every member. Notification grouping and unread state are separate from network receipts.

Protected groups can opt into a selected paired mailbox. A reachable authorized copy is required for retrieval. The profile discloses routing metadata and defines quotas, expiry, and access rules. [Ciphertext mailbox](#ciphertext-mailbox)

## Paired group delivery prototype

Each installation provisions the same group ID, membership authority identity and Ed25519 public key, and Ed25519 public keys for participating device IDs. A device ID is the local node ID and its peer ID in the paired node's configuration. Groups start with an empty roster. Operators import signed commits on each node through loopback `POST /v1/groups/membership`. The signature input is the reducer's canonical unsigned UTF-8 bytes prefixed with `linko.group.membership.v1\0`, where `\0` is one NUL byte. The commit hash is `sha256:` followed by the lowercase hex SHA-256 of those same bytes. Signatures use unpadded base64url. `GET /v1/groups/membership?groupId=…` shows the local roster, head, pending count, and conflict evidence. The journal preserves arrival order across restarts.

`POST /v1/groups/send` takes `groupId`, `envelope`, `clientId`, and `commandId`. A post requires the sender and at least one other active device. The sender derives every remote recipient from the current roster and requires explicit pairing and provisioned keys for the full roster. It is a human message with `inform` intent and no actions. The node adds the current membership head and sequence under `group` and signs the canonical unsigned envelope digest with its configured device key. The digest is the event ID before `groupSignature` is added. The signature input is `linko.group.post.v1\0` followed by that digest as UTF-8. The receiver checks the signature, authenticated peer, current membership of both devices, and the cited head. Missing or conflicting membership blocks new posts. An exact signed retry from the original peer can confirm a post already accepted before a membership change.

The signed audience names the group. An optional expiry applies to new posts at enqueue, delivery, and receipt. The durable outbox sends one copy to each remote recipient using a WSS `group-post` frame or authenticated HTTPS `POST /v1/peer/group-posts`. The post and all recipient jobs commit atomically. The default fan-out budget allows two remote recipients. An explicit `policy.fanoutLimit` applies to the whole recipient set. The sender rechecks the current roster and head before starting a queued delivery. An already-started transfer can be refused by a recipient that has observed the change. Previously accepted posts remain local history. New members receive posts at the current head as it advances. Each node keeps read state locally.

`GET /v1/outbox?eventId=…` lists the local delivery job for each recipient of the event. Confirmation and retry apply to each job independently. The event shows aggregate `confirmed` when all jobs are confirmed. Pending jobs take precedence in the order `sending`, `retry_wait`, then `queued`. Once all jobs settle, `rejected` takes precedence over `abandoned`. The worker starts up to four deliveries at once, with at most one per peer. [ADR 0014](../decisions/0014-per-recipient-outbox.md)

## Bounded group admission

Group jobs beyond the active threshold wait in the durable outbox. Group admission keeps the number of active queued, sending, or retrying jobs within 128 and counts existing direct jobs against that threshold. The worker admits older deferred rows first, up to 32 per pass. Outbox inspection reports a deferred job as `queued` with `admissionPending: true`, zero attempts, and a null next attempt. The node persists up to 1,000 such deferred rows and returns `GROUP_QUEUE_FULL` without creating a post when the plan exceeds that budget. Restart preserves both the deferred jobs and existing delivery results. [Admission decision](../decisions/0020-bounded-group-outbox-admission.md)

## Signed membership catch-up

A group can name one explicitly paired `membershipSourcePeerId` in its local profile. Without a source, operators import every commit locally. With a source, the node pulls from its durable accepted head over authenticated, certificate-pinned HTTPS. A source serves only while it and the requester are active, provisioned group devices. Current members can receive the signed membership history needed to validate the chain, including prior roster changes. Group posts, read state, and key material stay outside this route.

`POST /v1/peer/group-commits` takes `groupId`, `sequence`, and `headHash`. Sequence zero requires a null head. A source returns up to eight accepted successors in `commits`. A source behind the requester returns an empty page. If their hashes diverge at the requested sequence, the source sends its signed commit at that sequence for local conflict verification. Blocked sources stop serving and blocked recipients stop pulling. The client verifies every signature and uses the same SQLite import as the operator route. An unavailable source leaves local state intact. The worker uses one request at a time with bounded retry delay. [ADR 0015](../decisions/0015-signed-membership-catchup.md)

## Encryption decision gate

Authenticated TLS sessions are not message-layer E2EE. A transport-only group prototype must be labeled as such and is not the protected-content release. Non-recipient storage must receive only ciphertext. Meaningful cover text, body, and human surface need the same audience protection; routing metadata remains visible.

Evaluate an established implementation of a reviewed protocol, with MLS as a candidate. Do not invent cryptography, assume MLS transports messages, or claim that it resolves concurrent membership commits automatically. MLS integration must agree with the selected membership ordering and authority.

Before integration, define bounded epoch/commit retention, missed-commit delivery, stale-sender policy, rejoin/Welcome behavior, backup, and user-visible key-recovery states. If keys or required commits are missing, protected sends remain blocked with an explanation; there is no plaintext fallback. Offline catch-up is conditional on authorized retained content and key history.

Removal protects content encrypted under new keys after remaining senders adopt them. It cannot protect content that an unaware offline sender still encrypts with old keys, erase cached plaintext, or retract old ciphertext. New members receive post-join content by default; history sharing is a separate explicit decision.

## Restartable MLS experiment

A new group can set `mlsCoordinatorDeviceId` for two or three active devices. The persisted group binding includes the coordinator. The local admin API prepares KeyPackages, imports or advances MLS state, and seals and opens application messages. The epoch follows the signed roster sequence. The experiment exercises bootstrap and the next signed removal using explicitly transferred control artifacts.

The group delivery route accepts the encrypted envelope returned by the admin API. The fixed cover and signed routing fields remain visible. Store the encrypted envelope in the existing event and outbox records. Refuse a protected post with a plaintext cover or body, a mismatched signed head, or a legacy unprotected envelope. A recipient with the signed roster and a missing MLS commit can durably receive the ciphertext, then open it after applying the commit. The transport receipt records durable acceptance of ciphertext. Resolve the current MLS epoch and verify the paired origin before releasing plaintext on loopback. [MLS experiment decision](../decisions/0017-restartable-mls-experiment.md) · [Local operation](../../packages/node/README.md#restartable-mls-experiment)

## Automatic MLS bootstrap

Set `mlsBootstrapCatchup` on the configured coordinator and the one or two invited devices. Pair the coordinator with each invitee and accept the sequence 1 signed roster. The coordinator asks the invitees for their persisted KeyPackages in device ID order, then creates the first MLS epoch with all packages. Invitees obtain the saved Welcome and join through OpenMLS. An unavailable invitee delays bootstrap and the worker retries with its existing backoff.

On the paired listener, `POST /v1/peer/mls-bootstrap` takes `{groupId, sequence, headHash}` for the current signed bootstrap. As the authenticated requester, the coordinator receives the responding invitee's `keyPackage`. An invitee receives the coordinator's `welcome`. Replies echo the exact scope and return one artifact within 97 KiB. When membership advances, the bootstrap artifacts become unavailable through this route. [Bootstrap decision](../decisions/0025-automatic-mls-bootstrap.md)

## Automatic MLS removal catch-up

Set `mlsRemovalCatchup` to `true` on participating MLS profiles to enable recovery. The three-to-two-device profile supports the transition from signed bootstrap at sequence 1 to one removal at sequence 2. The coordinator prepares and stores the removal after accepting that signed head. A retained device first accepts the same signed head and verifies its previous durable MLS head matches the signed parent. Missing bootstrap state requires the local Welcome workflow.

On the paired HTTPS listener, `POST /v1/peer/mls-removal` takes `{groupId, sequence, headHash}` and returns those fields plus a single encoded `commit`. The source is the configured coordinator. It rechecks current membership and the signed head before returning a committed result. Removed devices and non-coordinator sources receive no artifact. An unavailable or mismatched head has no partial response. The requester bounds the reply to 97 KiB, shares one in-flight catch-up operation per node with membership history, and retries with the existing backoff.

Loopback `GET /v1/groups/mls` accepts either `groupId` or the `eventId` of a received protected post. It reports `waiting_roster` before a signed roster is available, `waiting_mls` while the helper can catch up, `rejoin_required` when a fresh device is needed, `ready` at the matching epoch, and `blocked` for a known fork or inconsistent head. A received post at an older signed head reports `old_epoch`, even when still unread. Its ciphertext remains in the event log. `ready` indicates the epoch can attempt an open. OpenMLS still checks individual messages and rejects replay. [Recovery decision](../decisions/0018-automatic-mls-removal-catchup.md)

## Retryable MLS reads

On loopback, `POST /v1/groups/mls` with `operation: "open"` accepts a received protected `eventId`. The node checks the current signed roster and the original paired origin. A successful first open atomically commits the MLS receive state and locally encrypted result. Within 15 minutes the same event can return the same content after a lost response or process restart. OpenMLS still rejects another event that replays the same wire message.

Set `LINKO_MLS_READ_KEY_FILE` to a regular, owner-only file containing a separately generated 32-byte key. When the key is missing or unusable, open reports `MLS_READ_KEY_UNAVAILABLE`. A different key reports `read_key_mismatch` as the operation's reason. A failed write rolls back consumption. The helper admits up to 128 cached results per node, never evicts live results to admit a new read, and reports `read_cache_full` before consumption when the budget is exhausted. An expired result can no longer restore its content through open. [Local read decision](../decisions/0019-retryable-mls-reads.md)

## MLS rejoin with a fresh device

The experiment supports signed bootstrap, one removal, and a signed addition of the removed principal on a fresh device at sequence 3. Keep the three bootstrap public keys configured and provision the added device and its distinct key on the peers before rejoin. For a manual rejoin, the retained devices first apply the removal at sequence 2. Accept the signed addition on all devices that will participate in the new epoch.

The admitted device generates a KeyPackage using `key_package`. The coordinator calls `add` with that `keyPackage` and the current signed head. The helper checks the package for the admitted device and returns the persisted `commit` and `welcome`. Transfer them through the loopback workflow. Retained devices call `apply`, and the admitted device calls `join`. The sender can encrypt again once its MLS state matches the signed addition. The new device decrypts only post-join content. The removed device remains unauthorized. [Rejoin decision](../decisions/0021-mls-fresh-device-rejoin.md)

## Automatic MLS rejoin catch-up

Set `mlsRejoinCatchup` alongside `mlsRemovalCatchup` on participating profiles. After signed sequence 3 is accepted, the fresh device sends `{groupId, sequence, headHash, keyPackage}` to `POST /v1/peer/mls-rejoin` on the paired coordinator. A successful reply echoes the scope and includes only the encoded `welcome`. Repeat the same package if delivery is uncertain. A retained peer omits `keyPackage` and gets the encoded addition `commit` when it is available. The coordinator rechecks both signed membership and the device's role before releasing either artifact. Requests and replies are bounded to 97 KiB and use the existing worker budget.

The coordinator retains the single removal artifact when committing the addition and serves it through the existing removal route to devices active at both signed heads. Retained devices at epoch 1 recover sequence 2 before applying sequence 3. The admitted device starts directly at sequence 3. Earlier application epochs stay unavailable. A coordinator that completed the addition on older software may lack the earlier removal artifact. [Automatic rejoin decision](../decisions/0024-automatic-mls-rejoin.md)

## Bounded MLS control history

Once the paired bootstrap is ready, the same coordinator may apply successive single-device removals and fresh-device additions. Each addition restores the last removed principal with a new provisioned device and a key unused in the group's accepted roster history. Complete each addition before advancing the signed roster again.

The coordinator retains the current removal or addition output and up to eight preceding control epochs. Requesters use their own pinned TLS pairing, applicable signed head, and exact next sequence. A retained device receives only the applicable MLS commit. The original joining device can retrieve its matching Welcome while it is still an active member and the head is within the retained range. Requesters outside either the current or requested roster cannot fetch control. A device that misses the window must return with a fresh authorized identity. The archive carries no application message keys. [Control history decision](../decisions/0030-bounded-mls-control-history.md)

## Recovering from stale MLS state

`GET /v1/groups/mls` returns `rejoin_required` for a current roster member when its first missing control falls outside the retained window. It also reports this state after bootstrap when an empty local state has no eligible Welcome. Older signed messages still report `old_epoch`. The node continues to accept authorized current ciphertext while retaining the protected send and open gates.

Use a new provisioned identity and independent local state after revoking the affected device. Start the replacement with the signed addition and its OpenMLS Welcome. Keep a stale SQLCipher copy sealed and offline. If the fixed coordinator has lost its latest state, bootstrap a new group. [Recovery decision](../decisions/0031-stale-mls-state-recovery.md)

## Protected posts in the web inbox

The inbox shows the fixed cover from sync. Opening a protected received post requires an explicit reader action. The inbox checks the local MLS status by event ID and attempts a read when the node reports the matching epoch ready. It displays pending roster or epoch recovery, a blocked head, an old epoch, and local unavailability.

Keep decrypted content in memory while its message stays selected. Clear it when the reader switches messages, shows the composer, loses the node, or leaves the page. Render the content as text. Protected group sending uses the local MLS admin workflow.

## Encrypted MLS state

Set `LINKO_MLS_STATE_KEY_FILE` to an owner-only, separately generated 32-byte file to open a new `mls.sqlite` with SQLCipher. The key must differ from the read-result key. The helper verifies the database key before accessing the OpenMLS provider. With a configured but unavailable file the local operation reports `MLS_STATE_KEY_UNAVAILABLE`. Without a key for an encrypted database it reports `state_key_required`. With an incorrect key it reports `state_unlock_failed`.

When key configuration meets an existing plaintext file, the helper reports `state_migration_required`. Use the explicit offline export workflow below to encrypt a copy. The option covers the native MLS state database. The node event log continues to hold the existing signed ciphertext envelope. [Storage decision](../decisions/0022-sqlcipher-mls-state.md)

## Linux Secret Service key custody

On Linux, set `LINKO_MLS_STATE_KEYRING_ENTRY` or `LINKO_MLS_READ_KEYRING_ENTRY` to use the named Secret Service item in place of the corresponding key file. The helper looks up attributes `application=dsh-linko`, `device=<local device ID>`, and `entry=<configured name>` on the specified session bus. The item contains a base64url-encoded 32-byte key. A configured file and keyring entry for the same purpose are a configuration error.

The helper rejects unavailable sessions, missing or locked entries, ambiguous matches, malformed keys, and reuse of the state key for reading. It resolves the configured key before changing MLS state. For offline export, `LINKO_MLS_EXPORT_KEYRING_ENTRY` selects the target key and `LINKO_NODE_ID` supplies the owning device ID. Unlock the collection before running these operations. [Key custody decision](../decisions/0028-mls-secret-service-custody.md)

## Offline encrypted MLS export

`pnpm node:mls:export-state SOURCE_MLS_DB TARGET_MLS_DB` creates a verified encrypted copy in an owner-only target directory. Select the target key with `LINKO_MLS_EXPORT_KEY_FILE` or `LINKO_MLS_EXPORT_KEYRING_ENTRY`. For an encrypted source, provide `LINKO_MLS_STATE_KEY_FILE` or `LINKO_MLS_STATE_KEYRING_ENTRY`. The command opens the source read-only and refuses an existing target. A failed unlock leaves no target file. Existing databases keep their bytes.

For a same-device handover, stop the source cleanly and keep it stopped after capture. Start the replacement process with the exported `mls.sqlite`, its target key, the original node database and identity, and the original read-result key. Devices that have used a later state should rejoin with a fresh device identity. [Export decision](../decisions/0023-encrypted-mls-state-export.md)

## Ciphertext mailbox

An operator can designate a paired relay for up to four protected groups. The relay uses a current signed membership copy and selects one recipient per upload. Members may copy their own signed MLS posts from the outbox, including after a direct delivery attempt fails. The relay verifies the sender and recipient against the current roster, validates the signed envelope and private MLS application wire format, and stores only the protected envelope and routing fields. The relay peer listener exposes only the mailbox route. Import subsequent signed roster changes on the relay.

The relay keeps a copy for up to 15 minutes while the membership head is current and unquarantined. It accepts up to 32 copies per recipient and 128 total. A recipient requests its own page of up to two copies and verifies each sender, roster, and signature before local durable insertion. The recipient acknowledges a copy after insertion. The same event ID drives mailbox and direct delivery deduplication. Failed relay requests leave the existing direct outbox and locally accepted inbox entries intact. [Mailbox decision](../decisions/0029-mls-ciphertext-mailbox.md) · [Operator setup](../../packages/node/README.md#optional-mls-ciphertext-mailbox)

## Evidence for deployment claims

The repository reports the group delivery and E2EE profiles separately. Delivery has loopback and Docker results at 2, 50, 200, and 500 principals. The opt-in MLS profile has two- and three-node integration results. [Roadmap evidence](../../ROADMAP.md#phase-4a--groups-over-the-event-log)

A physical capacity claim for the 500 profile needs tests at 2, 50, 200, and 500 actual devices. Record p95 latency, sender and receiver bytes, queue depth, connection count, receipt amplification, recovery time, and the hardware, traffic, retention, and network assumptions. Include fault traces for concurrent joins at the cap, signer loss, conflicting versions, offline members, stale keys, device replacement, removals, late messages, denied history, partial body fetch, and failure of any relay in the tested profile.
