# Linko roadmap

English | [中文](ROADMAP.zh.md)

This roadmap reduces uncertainty before adding breadth. Every phase needs a fixture, a failure trace, and a review record. A new transport cannot compensate for an undefined state transition.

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

Paired WSS and HTTPS recovery landed on main. Automated two-node acceptance passed on Node.js 24.22.3 and 26.13.1 after the merge. Phase 2 remains open for physical network validation. [PR #3](https://github.com/GuoMonth/dsh-linko/pull/3) · [Transport decision](docs/decisions/0010-wss-live-session-and-recovery.md) · [Main branch CI](https://github.com/GuoMonth/dsh-linko/actions/runs/46592583502)

### Implemented

- Explicitly paired nodes exchange envelopes and delivery receipts over authenticated WSS. HTTPS retries use the same validation, SQLite receive transaction, and event identity.
- Bounded sessions and in-flight deliveries apply backpressure. Heartbeats and receipt deadlines detect failed connections, and reconnects back off per peer.
- The outbox retains pending deliveries and retries uncertain ones. Local clients catch up through REST cursors scoped to the log epoch. When the node requests a cursor reset, the inbox clears its projection and starts a fresh paginated sync.

### Automated acceptance

- `pnpm test` runs the paired TLS fixtures. They cover live delivery in both directions, certificate and bearer rejection, the in-flight limit, oversized messages, heartbeat loss, reconnect backoff, HTTPS-only peers, stalled TLS, and lost receipts that recover without duplicate inbox items or action decisions.
- `pnpm node:recovery-smoke` exercises forced restart over HTTPS. `pnpm node:peer-recovery-smoke` runs the WSS profile in two real processes and exercises crashes before receive and after durable commit, cursor catch-up, and a configured endpoint change without discovery.

### Remaining field acceptance

Exercise firewall blocking, Wi-Fi client isolation, and actual device sleep and resume on representative physical networks. Record the transition from retryable unavailability to recovery after reachability returns. Verify that outbox confirmation and REST catch-up converge without duplicate inbox items or action decisions.

## Phase 3 — Envelope UI and Agent policy

The Phase 3 approval profile is implemented. The node enforces scope and budgets at approval, and the inbox provides a human review and decision trail. [Action policy](docs/specs/0008-action-policy-boundary.md) · [ADR 0012](docs/decisions/0012-local-agent-approval-policy.md)

- The UI renders the cover first, keeps untrusted surfaces inert, and distinguishes human, delegated Agent, autonomous Agent, and system authorship.
- People can inspect the sender, authority, context, audience, exact action, capability, peer scope, and budgets before approving. High-risk requests, commands, and delegations require a matching local grant and an unexpired scope.
- The inbox waits for a matching receipt, shows immediate submission feedback and the node's recent decisions, and retries an uncertain submission under the original action ID. People can cancel confirmation or restore a locally dismissed item. [Web design](packages/web/DESIGN.md)
- The direct-send route and its worker check fan-out and canonical UTF-8 bytes. The Bridge submits scoped requests through the local API. Approval records a decision without starting execution.

Acceptance evidence comes from `pnpm test`, `pnpm contract:smoke`, `pnpm bridge:contract:smoke`, and `pnpm web:smoke`. They cover gate failures, expiry and grant removal, idempotent recovery, exact byte limits, local audit visibility, and the Web and Bridge contracts.

## Phase 4a — Groups over the event log

The paired prototype uses signed membership commits and sends signed human posts between two active devices through the durable outbox. The node keeps each device's read state local. [Group delivery](docs/specs/0004-group-chat-and-e2ee.md#paired-group-delivery-prototype) · [ADR 0013](docs/decisions/0013-paired-group-delivery.md)

The Docker check runs two isolated nodes with separate SQLite databases. It exercises bidirectional delivery, HTTPS fallback, network disconnection, process pause, and receiver crash after commit. It verifies REST cursor catch-up, one inbox item after retries, and stopping a queued delivery after an observed member removal. The Phase 2 field validation remains an exit gate.

- Keep the dependency-free group membership reducer as a domain kernel and define one designated membership signer per group.
- Enforce the 500 active-principal profile at signed version commits; initial profile permits one active device per principal.
- Use bounded direct fan-out and unicast/bounded read receipts.
- Measure 2, 50, 200, and 500 principals at the actual device count.

Exit evidence: cap-boundary concurrency, signer loss, conflict quarantine, reconnect, receipt amplification, and queue limits are reported.

## Phase 4b — Message-layer E2EE

Planned.

- Evaluate an established asynchronous group protocol, with MLS as a candidate.
- Define epoch commits, offline catch-up, stale-sender behavior, removal, rejoin, backup, and user-visible key recovery before integration.
- Keep transport encryption and message-layer E2EE language separate.

Exit evidence: group content is not claimed as E2EE until key lifecycle, removal, offline recovery, and relay ciphertext tests pass.

## Phase 5 — Discovery and bounded exchange

Planned later.

- Add optional mDNS/DNS-SD discovery hints, configured rendezvous, and bounded peer exchange; hints never grant trust or carry message bodies.
- Keep discovery, query expansion, and anti-entropy budgets separate; add no application-layer router or payload flooding.
- Treat the 10,000–20,000 LAN participant envelope as a measurement target, not a supported capacity claim.

Exit evidence: a network budget report covers peer degree, multicast, bytes, duplicates, stale state, queue depth, and recovery on representative LAN/Wi-Fi networks.

## Phase 6 — DeepSeek Harness plugin

Status: replaceable local companion bridge contract complete; host-specific Harness integration remains out of scope.

- Package a dependency-free TypeScript companion bridge with explicit host and local-client faces; it does not copy or depend on DeepSeek Harness source.
- Expose `ask`, `inbox`, `inspect`, `draft`, `approve`, and `reply` through the existing loopback REST contract, plus a JSON CLI adapter.
- Keep network side effects and policy decisions visible through host composition; approval records a receipt and does not execute work.
- Keep non-loopback APIs, peer transport, discovery, signatures, E2EE, LLM prompting, and host scheduling outside this bridge.

Exit evidence: `pnpm bridge:contract:smoke` runs an Agent request through Linko, queries the inbox, inspects it, creates a reply draft, records approval, commits a reply, and checks the CLI adapter. The bridge can be replaced by another client without changing the Linko wire contract.

## Parking lot

No phase or release date is committed for DHT, Merkle synchronization, blockchain consensus, a graph database, QUIC/WebTransport/libp2p, >500-member groups, >1,000-peer operations, or Rust/WASM. Each needs a measured bottleneck, bounded scope, fallback behavior, and a fresh review.
