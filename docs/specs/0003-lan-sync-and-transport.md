# 0003 LAN synchronization and transport

English | [中文](0003-lan-sync-and-transport.zh.md)

Status: draft; the 2026 transport direction is recorded in [ADR 0010](../decisions/0010-wss-live-session-and-recovery.md).

## Baseline

One local node owns one SQLite database. DSH, the human inbox, and CLI adapters use the loopback API with Host and Origin checks. Paired nodes use WSS for live delivery and authenticated HTTPS for outbox recovery. Local clients recover inbox projections from the bounded REST cursor API. Long polling uses the same bounded sync API.

Working unicast IP reachability and permitted ports are prerequisites. No Linko-specific switch/router feature is required. Manual pairing repairs discovery failure, not firewalls, VLAN ACLs, or Wi-Fi client isolation. WebTransport and QUIC are deferred experiments until a measured bottleneck and bounded fallback test exist.

## Pairing and discovery

Establish peer trust through explicit pairing and out-of-band key verification. Endpoint changes preserve peer identity. Optional mDNS/DNS-SD advertisements provide only endpoint and version hints on the local link. Peer trust remains subject to pairing.

Configured DNS rendezvous and explicitly scoped peer exchange provide endpoint hints for routed segments. Delivery needs a permitted IP path. Discovery, task-query expansion, and state synchronization have separate budgets.

The IPv4 LAN prototype opts in by selecting a local non-loopback address on the peer listener's interface. DNS-SD advertises `_linko._tcp.local` with an ephemeral instance name, HTTPS address and port, and protocol version. The node lists up to 64 untrusted hints on loopback `GET /v1/discovery`, deduplicated by endpoint. The `mdns-sd` library schedules queries and announcements and expires records according to DNS-SD lifetimes. Goodbye or expiry removes the hint. If the discovery helper exits, the route reports inactive and clears the hints. Discovery has no write path to the peer directory. [ADR 0016](../decisions/0016-lan-discovery-hints.md)

## Configured DNS rendezvous

Set `LINKO_RENDEZVOUS_DNS` to a numeric IPv4 resolver address and port and `LINKO_RENDEZVOUS_DOMAIN` to the fully qualified operator-managed domain. The node uses the Rust discovery helper to browse `_linko._tcp.<domain>`. The resolver returns only advisory candidates. Pairing and routable IP connectivity remain prerequisites for delivery.

Resolve up to eight in-domain PTR instances per browse using one SRV target, TXT version `v=1`, and up to two usable IPv4 addresses per instance. Include only in-domain targets. Deduplicate by HTTPS endpoint. Each hint expires at the earliest relevant DNS lifetime, with a 120-second maximum. Refresh after startup jitter and then every 30 to 35 seconds after each attempt. The helper caps a browse at four seconds.

On loopback, `GET /v1/discovery` adds `rendezvous: {active, hints}` when configured. Its status is independent of multicast discovery. A failed browse reports inactive and lets existing hints expire. A successful browse replaces the snapshot. Hint collection leaves the paired peer directory unchanged. [Rendezvous decision](../decisions/0026-configured-dns-rendezvous.md)

## Bounded peer exchange

Configure `LINKO_PEER_EXCHANGE_FILE` with an owner-only JSON file. Its `sources` array names up to four paired nodes. The optional `shareWith` object maps up to thirty-two paired reader IDs to at most sixteen configured peer IDs each. Only usable routed IPv4 addresses are shared.

On the paired HTTPS listener, `POST /v1/peer/discovery-hints` accepts an empty JSON object of at most 1 KiB. The node authorizes the paired requester against `shareWith` and returns `{hints: [{address, port, ttlMs}]}`. The snapshot contains no peer labels, credentials or membership data. Readers allow up to 4 KiB of response and at most 60 seconds of lifetime per hint. The route admits one successful snapshot per reader every 20 seconds. Poll sources sequentially with startup jitter and a 30 to 35 second delay after each round.

Loopback `GET /v1/discovery` adds `peerExchange: {active, hints}` when configured. The snapshot deduplicates current endpoints and omits expired hints. Imported hints leave the pairing directory unchanged. Only explicitly configured local shares are eligible for advertisement. [Peer exchange decision](../decisions/0027-bounded-peer-exchange.md)

## Pull contract

Durable committed records are facts; REST is the recovery interface:

```text
GET  /v1/node
GET  /v1/sync?cursor=...&wait=...
POST /v1/envelopes
GET  /v1/objects/{hash}
POST /v1/receipts
```

These are conceptual endpoints, not a frozen wire format. The local admin profile uses loopback Host and Origin checks; the paired non-loopback profile authenticates the separate peer listener and scopes requests to configured peers. POST deduplicates by verified event identity. Sync returns a bounded batch and opaque next token tied to issuing peer, authorized scope, and log epoch. A cursor is not a global message order. Persist the batch and next checkpoint atomically.

The MVP wire shape returns each `events[]` item as the envelope fields plus `eventId`, `cursor`, and a sibling `facts` object. The facts object is a projection; it is not part of the immutable envelope. `POST /v1/receipts` accepts `{ eventId, deviceId?, state, actionId? }`, where `state` is `presented`, `read`, `acknowledged`, `approved`, or `rejected`. Approval and rejection are terminal decisions in this milestone; no receipt starts execution. A real node response must pass through the web parser in the cross-package contract fixture.

The paired delivery profile adds these surfaces.

```text
GET  /v1/peers
POST /v1/send                 { peerId, envelope, clientId, commandId }
GET  /v1/outbox
POST /v1/peer/events          (HTTPS peer listener only)
GET  /v1/peer/live            (WSS upgrade on the peer listener only)
```

`/v1/send` commits the local envelope and its outbox row together. A retry uses the same `clientId` and `commandId`; the receiver stores the same event identity at least once and returns a duplicate response when appropriate. The sender has a finite retry budget and exposes `abandoned` rather than retrying forever; a new explicit command can requeue the same event. The peer listener has no local-admin routes, requires the configured bearer secret, and checks the configured certificate pin on outbound connections. The local admin listener stays on loopback. A peer directory exposes labels only, never secrets.

Successful HTTPS peer delivery returns `{ eventId, delivery: "confirmed", duplicate }` after the receive transaction commits. The receiving node exposes projections and action history through its loopback API.

Expired tokens or changed log epochs trigger an explicit bounded snapshot-plus-delta recovery. An incompatible protocol version produces a version error; a snapshot cannot fix protocol incompatibility. Missing dependencies remain bounded pending work. See [state and storage](0005-state-and-storage.md).

## WSS live session

The peer HTTPS origin also serves WSS at `/v1/peer/live`. The sender validates the configured SHA-256 pin and certificate validity before the upgrade sends the bearer credential. The receiver authorizes the bearer against a configured peer and requires the `linko.peer.v1` subprotocol. Each sending direction authenticates the destination separately. The inbound socket accepts envelopes from that peer and returns receipts for those envelopes.

The sender sends a UTF-8 JSON message `{ type: "envelope", envelope, attemptId }` with the same content-derived envelope ID and attempt ID that it uses with HTTPS. Once the shared receive transaction has committed, the receiver returns `{ type: "receipt", eventId, attemptId, duplicate }`. The sender confirms the outbox item only when both identities match. Read markers and action decisions stay local. A live receipt cannot advance a REST checkpoint.

Each node admits up to 16 inbound and 16 outbound sessions, with one session per configured peer in each direction. Each session allows one envelope awaiting a receipt, up to 1 MiB of message or queued payload, and 64 incoming messages or ping/pong frames in a one-second window. The heartbeat sends a ping every 3 seconds and closes the session at the next tick if no pong arrives. Idle sessions expire after 30 seconds without delivery activity.

A live delivery has a 4-second receipt deadline. If the connection or receipt fails, the same outbox attempt can retry the event once over pinned HTTPS. A failed live connection backs off per peer using jitter over half to all of a cap that doubles from 500 ms to 30 seconds. Durable outbox retries retain their existing budget. Recipient clients resume `GET /v1/sync` from their last durably saved local cursor. The peer listener authorizes delivery; local cursor and administration routes stay on loopback.

## Delivery and availability

Persist an event and delivery job before sending. Commit verified receive/dedupe/inbox state before reporting delivery. Response loss causes retry of the same event. This is at-least-once transmission with idempotent local insertion, not exactly-once external effects.

A sender, recipient cache, or explicitly authorized mailbox must retain an online copy for retrieval. If all eligible holders are offline or have deleted content, show delayed or unavailable status. Protected groups can explicitly copy a post to a paired ciphertext mailbox with bounded retention and quotas. [Ciphertext mailbox](0004-group-chat-and-e2ee.md#ciphertext-mailbox)

Simple cursor pull and explicit missing dependencies are sufficient initially. Per-actor ranges, digests, peer exchange, and selective replication need their own measured extension; Merkle synchronization is not assumed.

## Bounds and evidence

Before transport implementation, specify numeric connection, queue, batch, retry, pending-dependency, and object limits with overload errors. A hop limit alone is not storm control. Known-recipient delivery uses unicast; group fan-out uses a bounded connection pool.

The design targets up to 20,000 participants without full-mesh connections or network-wide payload broadcast. Group traffic is tested separately. Claims about discovery capacity on physical networks require both the 100/1,000/10,000/20,000 simulation results and measurements on representative wired and Wi-Fi networks.

The discovery simulations cover all four logical participant counts. They apply the bounded node projections to isolated logical links and drive scoped DNS lookups through Rust Hickory over a loopback UDP socket. Field measurements of multicast, peer degree, bytes, duplicates, stale hints, queue depth, and recovery remain uncollected. [Simulation measurements](../../packages/node/README.md#simulated-discovery-scale)

The transport test plan includes ordinary TCP, disabled mDNS, IP change, sleeping devices, firewall rejection, half-open sessions, reconnect storms, response loss, old cursors, missing bodies, and restart recovery. The roadmap records the scenarios exercised and the remaining coverage gaps. [Verified transport profile](../../ROADMAP.md#phase-2--paired-two-node-transport)

## Paired transport acceptance

Run `pnpm node:peer-recovery-smoke` for the repeatable two-process test. A loopback TCP proxy cuts established peer connections and rejects new connections while the receiver's admin API stays available. The sender records `retry_wait`. Reopening the proxy lets the sender confirm and the receiver fetch one event from its saved cursor.

For field acceptance, pair two physical devices and record a receiver checkpoint from `GET /v1/sync`. Repeat the test separately with the peer port blocked by the deployment firewall, with Wi-Fi client isolation, and with the receiver asleep. After restoring reachability, check confirmation through `GET /v1/outbox?eventId=…` and resume from the saved cursor. Record device and network setup, time to retry and confirm, event IDs, and any duplicate inbox entries or action decisions.
