# Linko roadmap

English | [中文](ROADMAP.zh.md)

The MVP and prototype milestones through Phase 6 are complete for the profiles described below. The roadmap records reproducible checks, their environments, and the gaps in coverage. Claims about a physical deployment require measurements from that hardware and network.

The verified baseline is commit `1e326d4`. Main branch CI passed on Node.js 24.22.3 and 26.13.1. The larger Docker profiles were run separately on the host described in the measurement notes. [Main branch CI](https://github.com/GuoMonth/dsh-linko/actions/runs/47116095825) · [Docker measurements](packages/node/README.md#docker-capacity-evidence)

## Phase 0 — Cut and pin the contract

Status: baseline complete; changes require review.

- Define the envelope, authorship, independent delivery/read/action facts, and local-node boundary.
- Define the four durable concepts, local operational rows, merge/conflict rules, cursor scope, and crash boundaries.
- Define WSS as the online live session over TCP/TLS, REST cursor sync and SQLite/outbox as canonical recovery, and explicit pairing; routers and switches remain deployment controls.
- Define the 500-principal group profile, its membership-authority proposal, and the separate E2EE gate.
- Keep bilingual entry docs and decisions; make the docs check meaningful enough to catch missing or empty counterparts.

Exit evidence: a reader can name the authoritative event record, the projection function, the cursor scope, and the failure response for a duplicate, conflict, crash, and stale key.

## Phase 1 — Single-node MVP

Status: MVP complete; integration hardening continues.

- Implement one TypeScript node and one SQLite database.
- Implement immutable message events, command/delivery idempotency, local inbox projections, read markers, and approval/action attempts.
- Expose the small local API: health, node info, create/send envelope, scoped sync, peer directory, outbox, and receipt/action commands.
- Provide a human envelope-cover preview, compose/reply flow, and an offline fixture.
- Exercise duplicate delivery, cursor pull, approval expiry, hostile local requests, and the node-to-UI contract.

Exit evidence: `pnpm contract:smoke`, `pnpm smoke`, and `pnpm web:smoke` pass; the real node response passes through the UI parser and an approval does not duplicate the event. Process recovery is tracked and evidenced in Phase 2.

## Phase 2 — Paired two-node transport

The paired WSS and HTTPS recovery prototype is implemented and passes automated acceptance. [PR #3](https://github.com/GuoMonth/dsh-linko/pull/3) · [Transport decision](docs/decisions/0010-wss-live-session-and-recovery.md)

### Implemented

- Explicitly paired nodes exchange envelopes and delivery receipts over authenticated WSS. HTTPS retries use the same validation, SQLite receive transaction, and event identity.
- Bounded sessions and in-flight deliveries apply backpressure. Heartbeats and receipt deadlines detect failed connections, and reconnects back off per peer.
- The outbox retains pending deliveries and retries uncertain ones. Local clients catch up through REST cursors scoped to the log epoch. When the node requests a cursor reset, the inbox clears its projection and starts a fresh paginated sync.

### Automated acceptance

- `pnpm test` runs the paired TLS fixtures. They cover live delivery in both directions, certificate and bearer rejection, the in-flight limit, oversized messages, heartbeat loss, reconnect backoff, HTTPS-only peers, stalled TLS, and lost receipts that recover without duplicate inbox items or action decisions.
- `pnpm node:recovery-smoke` exercises forced restart over HTTPS. `pnpm node:peer-recovery-smoke` runs the WSS profile in two real processes and exercises crashes before receive and after durable commit, cursor catch-up, and a configured endpoint change without discovery.
- The WSS fixture also cuts and restores the peer TCP path while the receiver stays running. It checks retry state, confirmation, and a single entry from the saved cursor. [Paired transport acceptance](docs/specs/0003-lan-sync-and-transport.md#paired-transport-acceptance)
- `pnpm node:routed-discovery-smoke` drops traffic to a paired recipient at a Linux router in Docker. Restoring the route confirms the retry and returns the original event once from the saved REST cursor. [Routed Docker evidence](packages/node/README.md#routed-docker-evidence)

### Coverage limits

Deployment firewall blocking, Wi-Fi client isolation, and sleep and resume on physical devices are unverified. The transport specification describes how to record recovery and deduplication on two physical devices. [Field procedure](docs/specs/0003-lan-sync-and-transport.md#paired-transport-acceptance)

## Phase 3 — Envelope UI and Agent policy

The Phase 3 approval profile landed on main and passed post-merge CI. The node enforces scope and budgets at approval, and the inbox provides a human review and decision trail. [PR #4](https://github.com/GuoMonth/dsh-linko/pull/4) · [Main branch CI](https://github.com/GuoMonth/dsh-linko/actions/runs/46597385620) · [Action policy](docs/specs/0008-action-policy-boundary.md) · [ADR 0012](docs/decisions/0012-local-agent-approval-policy.md)

- The UI renders the cover first, keeps untrusted surfaces inert, and distinguishes human, delegated Agent, autonomous Agent, and system authorship.
- People can inspect the sender, authority, context, audience, exact action, capability, peer scope, and budgets before approving. High-risk requests, commands, and delegations require a matching local grant and an unexpired scope.
- The inbox waits for a matching receipt, shows immediate submission feedback and the node's recent decisions, and retries an uncertain submission under the original action ID. People can cancel confirmation or restore a locally dismissed item. [Web design](packages/web/DESIGN.md)
- The direct-send route and its worker check fan-out and canonical UTF-8 bytes. The Bridge submits scoped requests through the local API. Approval records a decision without starting execution.

Acceptance evidence comes from `pnpm test`, `pnpm contract:smoke`, `pnpm bridge:contract:smoke`, and `pnpm web:smoke`. They cover gate failures, expiry and grant removal, idempotent recovery, exact byte limits, local audit visibility, and the Web and Bridge contracts.

## Phase 4a — Groups over the event log

The group delivery prototype is implemented and passes automated acceptance for per-recipient delivery, signed membership recovery, and the loopback and Docker capacity profiles. [PR #5](https://github.com/GuoMonth/dsh-linko/pull/5) · [PR #6](https://github.com/GuoMonth/dsh-linko/pull/6) · [PR #7](https://github.com/GuoMonth/dsh-linko/pull/7)

### Implemented and verified

- The reducer applies the 500-active-principal cap and one active device per principal. Each post commits one outbox job per remote recipient. Read state stays local.
- `pnpm node:group-pair-smoke` passed in the Node.js 24.22.3 job on main. It verifies bidirectional delivery, HTTPS fallback, recovery after network disconnect and process pause, and a receiver crash after durable commit. REST catch-up returns one inbox item after retries. An observed member removal stops queued delivery. [Main branch CI](https://github.com/GuoMonth/dsh-linko/actions/runs/46600781375)
- `pnpm node:group-fanout-smoke` verifies that an online recipient confirms while another recipient is paused. After sender restart, the confirmed job stays complete and the restarted attempt catches up once on the original event ID.
- `pnpm node:group-catchup-smoke` uses one explicitly paired source for signed membership. Three containers bootstrap, recover missed commits after disconnection, and deliver at the recovered head after restart. The source rejects a paired device's history request after removal, and the remaining member still catches up and receives new posts. [ADR 0015](docs/decisions/0015-signed-membership-catchup.md)
- The loopback fault cases verify delivery after the membership signer exits, concurrent signed joins at 499 participants, and conflict quarantine after SQLite restart. A 501-member commit is refused. [Fault traces](packages/node/README.md#loopback-capacity-evidence)
- The durable outbox admits group plans in bounded batches. `pnpm node:group-scale-smoke` passed at 2, 50, 200, and 500 principals over loopback HTTPS, with a sender restart at 200. [Admission decision](docs/decisions/0020-bounded-group-outbox-admission.md) · [Measurements](packages/node/README.md#loopback-capacity-evidence)
- `pnpm node:group-docker-scale-smoke` verified HTTPS group delivery at 2, 50, 200, and 500 independent containers, each with its own node process and SQLite database. All recipients confirmed and each post produced one inbox entry per recipient. The 200-node run verified recovery after a forced sender restart. [Docker measurements](packages/node/README.md#docker-capacity-evidence)

### Coverage limits

- Capacity at 2, 50, 200, and 500 physical devices is unmeasured. A claim about a physical deployment requires measurements and fault traces at the stated device count. [Group specification](docs/specs/0004-group-chat-and-e2ee.md#evidence-for-deployment-claims)
- Read state stays local. A future shared-receipt profile would use bounded coverage and unicast delivery. [Receipt scope](docs/specs/0004-group-chat-and-e2ee.md#delivery-and-receipts)

## Phase 4b — Message-layer E2EE

The offline experiment uses OpenMLS 0.9.2 to exercise serialized Welcome, missed epoch commits, removal, rejection of old-epoch messages, and rejoin with fresh keys. [Offline experiment](experiments/mls-offline/README.md)

- The opt-in node experiment uses the same OpenMLS version and its SQLite storage provider. `pnpm node:mls-smoke` verifies three paired nodes, forced restart, signed removal, delayed epoch application, and ciphertext in the event store and outbox. [ADR 0017](docs/decisions/0017-restartable-mls-experiment.md)
- An opt-in worker recovers one signed removal commit from the paired coordinator. The real-node fixture restarts the coordinator and an offline recipient, verifies automatic catch-up and denial to the removed device, and checks unread old-epoch ciphertext. [ADR 0018](docs/decisions/0018-automatic-mls-removal-catchup.md)
- Current-epoch reads can retry the same event after a lost response. The fixture forces a SQLite write failure, drops a response after commit, and restarts the recipient. It verifies recovery from encrypted local results and denial of a wire replay under another event ID. [ADR 0019](docs/decisions/0019-retryable-mls-reads.md)
- A removed principal can rejoin on a fresh provisioned device. The node fixture verifies restart, denial of historical decryption to the new device, and continued denial of current content to the original device. [ADR 0021](docs/decisions/0021-mls-fresh-device-rejoin.md)
- An opt-in SQLCipher profile protects the local MLS state database. The fixture restarts an encrypted device and verifies missing and wrong keys fail without modifying the database. [ADR 0022](docs/decisions/0022-sqlcipher-mls-state.md)
- SQLCipher exports both plaintext and encrypted state to verified encrypted copies. The fixture switches the stopped sender and recipient to their exports and checks cached reads and new delivery. [ADR 0023](docs/decisions/0023-encrypted-mls-state-export.md)
- Opt-in MLS rejoin delivers a scoped Welcome to the fresh device. A retained device that missed removal and rejoin recovers both control commits in order after restart. [ADR 0024](docs/decisions/0024-automatic-mls-rejoin.md)
- The web inbox opens received protected posts on request through the local node. The integration checks a pending epoch, successful opening, and an unavailable old epoch. [Web inbox behavior](docs/specs/0004-group-chat-and-e2ee.md#protected-posts-in-the-web-inbox)
- Optional automatic bootstrap transfers initial OpenMLS artifacts over paired HTTPS and waits for offline invitees. The fixture checks durable KeyPackages, Welcome, and delivery after restart. [ADR 0025](docs/decisions/0025-automatic-mls-bootstrap.md)
- Optional Linux Secret Service custody keeps named state and read keys in the OS keyring. A private GNOME keyring fixture covers reads, offline export, and a locked collection. [ADR 0028](docs/decisions/0028-mls-secret-service-custody.md)
- Repeated removals and fresh-device additions use the same coordinator. It keeps eight prior control epochs. The real-node fixture recovers a second replacement after restart and verifies the archive boundary. [ADR 0030](docs/decisions/0030-bounded-mls-control-history.md)
- A stale encrypted backup stays sealed while a fresh authorized device rejoins. The real-node fixture verifies the expired control window, new delivery, and denial of previous ciphertext. [ADR 0031](docs/decisions/0031-stale-mls-state-recovery.md)
- The optional paired ciphertext mailbox stores signed OpenMLS posts on a relay without MLS state. The real-node fixture cuts access to the relay, restarts it, and opens a recovered post while the author is offline. [ADR 0029](docs/decisions/0029-mls-ciphertext-mailbox.md)

The opt-in two- and three-node profile passes automated acceptance for key lifecycle, removal, offline recovery, and relay ciphertext. MLS behavior above three active devices is unverified.

## Phase 5 — Discovery and bounded exchange

The IPv4 discovery prototype passes automated acceptance for local multicast, configured DNS-SD, and bounded peer exchange. Three containers on two isolated bridges verify that the Rust `mdns-sd` helper publishes and browses on the selected interface of a dual-interface node. `pnpm node:discovery-smoke` also checks untrusted hints, empty peer directories, and service withdrawal. [ADR 0016](docs/decisions/0016-lan-discovery-hints.md)

- Configured unicast DNS-SD adds bounded rendezvous hints through a selected resolver using Rust Hickory. The native DNS fixture verifies scope, deduplication, version, and expiry. [ADR 0026](docs/decisions/0026-configured-dns-rendezvous.md)
- The routed Docker fixture exercises DNS-SD deduplication, resolver loss, expiry, and recovery across two subnets. Multicast hints stay on the local link, and the explicitly paired recipient remains reachable during resolver loss. [Routed Docker evidence](packages/node/README.md#routed-docker-evidence)
- Opt-in peer exchange over paired HTTPS shares selected endpoint hints under explicit authorization, lifetime and polling limits. [ADR 0027](docs/decisions/0027-bounded-peer-exchange.md)
- `pnpm node:discovery-scale-smoke` exercises 100, 1,000, 10,000, and 20,000 logical participants. The Node simulation verifies bounded hints, withdrawal, expiry, and recovery. The Rust DNS fixture records query counts and payload bytes over loopback UDP at the same sizes. [Measurements and commands](packages/node/README.md#simulated-discovery-scale)
- Keep discovery, query expansion, and anti-entropy budgets separate; add no application-layer router or payload flooding.

### Coverage limits

Discovery on representative routed LAN and Wi-Fi networks is unmeasured. A field network budget report would record peer degree, multicast, bytes, duplicates, stale hints, queue depth, and recovery. The 10,000–20,000 participant range remains a measurement target.

## Phase 6 — DeepSeek Harness plugin

Status: the local companion bridge and the native DSH Web bundle are implemented.

- Package a dependency-free TypeScript companion bridge with explicit host and local-client faces; it does not copy or depend on DeepSeek Harness source.
- Expose `ask`, `inbox`, `inspect`, `draft`, `approve`, and `reply` through the existing loopback REST contract, plus a JSON CLI adapter.
- Keep network side effects and policy decisions visible through host composition; approval records a receipt and does not execute work.
- Keep non-loopback APIs, peer transport, discovery, signatures, E2EE, LLM prompting, and host scheduling outside this bridge.

Exit evidence: `pnpm bridge:contract:smoke` runs an Agent request through Linko, queries the inbox, inspects it, creates a reply draft, records approval, commits a reply, and checks the CLI adapter. The bridge can be replaced by another client without changing the Linko wire contract.

The native bundle starts the Web inbox and registers three read-and-draft tools. The installed tarball smoke runs the DSH tool pipeline on DSH `0.2.2-rc.5` with Node.js 24.22.3 and `0.2.3-alpha.3` with Node.js 26.13.1. It verifies one bundle registration, tool input and output, the inbox's approval HTTP contract, database recovery, and uninstall. The fixture runs without an external model provider. [Bundle decision](docs/decisions/0032-native-dsh-plugin.md)

## npm alpha distribution

The npm profile packages the node, group dependency, inbox, and companion bridge. CI installs the tarballs with npm on both supported Node.js floors and exercises the installed commands. The alpha workflow verifies the same archives before publishing. Discovery and OpenMLS helpers are configured separately. [Installation](README.md#run-the-npm-alpha) · [Release process](CONTRIBUTING.md#npm-releases)

## Parking lot

No phase or release date is committed for DHT, Merkle synchronization, blockchain consensus, a graph database, QUIC/WebTransport/libp2p, >500-member groups, >1,000-peer operations, or Rust/WASM. Each needs a measured bottleneck, bounded scope, fallback behavior, and a fresh review.
