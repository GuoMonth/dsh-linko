# Linko local node MVP

English | [中文](README.zh.md)

This package runs one durable Linko node with a SQLite database. The local HTTP API is loopback-only. Paired nodes use a separate TLS listener for WSS delivery and HTTPS retries, with a pinned certificate and a per-peer bearer secret.

## DeepSeek Harness plugin

Install `dsh-linko@0.1.0-alpha.3` into a personal DSH Web profile. DSH registers one Linko bundle and npm resolves the inbox, bridge, and group packages. The plugin starts a local node and inbox on separate loopback ports. Open the **Linko inbox** URL printed at startup or returned by `linko_inbox`. The URL changes when DSH restarts. The profile keeps its SQLite data under `linko/node.sqlite`.

| Tool | Result |
| --- | --- |
| `linko_inbox` | Up to 50 message summaries, with a default of 20, and the browser inbox URL |
| `linko_inspect` | The title, kind, and up to 32,000 UTF-16 code units of inline text for one event |
| `linko_draft` | A proposed reply for one event, returned to the DSH session for review |

Use the Web inbox to record decisions and send messages. Drafts returned to DSH are uncommitted. Tool results may be included in context sent to the configured model provider. Use a profile and provider you trust with the selected inbox data.

For paired delivery, run a standalone node with explicit peer configuration and bind the plugin to its loopback API. Add this row to the DSH profile's `cordis.patch.yml`:

```yaml
- id: linko
  config:
    apiBase: http://127.0.0.1:8787
    webPort: 4173
```

Set `LINKO_ALLOWED_ORIGINS=http://127.0.0.1:4173` on that node. Restart the profile to apply the connection settings. The profile starts the inbox and uses the standalone node for data. For headless DSH profiles that do not need a browser inbox listener, set `inboxWeb: false`. The default managed node has no peers or discovery.

Remove the plugin with `dsh plugin --profile web remove dsh-linko`. DSH releases the managed listeners when the plugin unloads and retains the profile's inbox database.

## Run one node

Install the published alpha with `npm install -g dsh-linko@alpha` and run `linko-node`. For optional discovery or OpenMLS, build the Rust helpers from the matching source version and set the helper paths explicitly.

From a source checkout, use these commands.

```sh
pnpm node:start
pnpm node:smoke
pnpm node:recovery-smoke
pnpm contract:smoke
```

The local API listens on `127.0.0.1:8787` by default. Set `LINKO_PORT`, `LINKO_DB`, `LINKO_NODE_ID`, and `LINKO_ALLOWED_ORIGINS` to change local settings.

## Local live hints

The local node exposes `ws://127.0.0.1:8787/v1/live` by default. A client must connect from an allowed Origin, send `{ "type": "hello", "protocolVersion": "v1" }`, and wait for `ready`. The node then sends small `hint` messages when local state may have changed. Clients recover missed or duplicate hints through `GET /v1/sync`.

## Run two paired nodes

Generate a certificate for each node (use a CA and DNS/IP names appropriate to a real deployment; this short command is for a local two-node check):

```sh
mkdir -p .linko
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout .linko/node-a.key -out .linko/node-a.crt
openssl x509 -in .linko/node-a.crt -noout -fingerprint -sha256
```

Create one owner-readable config for each node, for example `chmod 600 .linko/peers.json`. Set `certSha256` to the other node's certificate fingerprint, with or without colons. Set the same random `bearerSecret` in the two entries for this pairing and use a different secret for each pairing.

```json
{
  "peers": [
    {
      "peerId": "node-b",
      "label": "Node B",
      "endpoint": "https://127.0.0.1:8788",
      "certSha256": "AA:BB:…:FF",
      "bearerSecret": "replace-with-a-random-secret"
    }
  ]
}
```

Start each process with its own DB, node ID, TLS files, and peer config. When both run on one machine, use different local and peer ports. Set both TLS paths to enable the peer listener.

```sh
LINKO_DB=.linko/a.sqlite LINKO_NODE_ID=node-a LINKO_PEERS_FILE=.linko/peers-a.json \
LINKO_TLS_KEY=.linko/node-a.key LINKO_TLS_CERT=.linko/node-a.crt \
LINKO_PORT=8787 LINKO_PEER_PORT=8788 pnpm node:start
```

The sample certificate is self-signed and its key is generated with the OS cryptographic random source. Linko checks the configured SHA-256 pin and the certificate validity window before sending a bearer header or payload. For renewal, generate a new key and certificate, verify the fingerprint out of band, update the peer config, and restart or explicitly re-pair.

`GET /v1/peers` returns only `peerId` and `label`. `POST /v1/send` accepts `{peerId,envelope,clientId,commandId}`. It writes the local copy and outbox transactionally, retries the same event ID up to eight times with bounded exponential backoff, and deduplicates a command after restart. An exhausted item is visible as `abandoned` and an explicit new command can requeue it. `GET /v1/outbox` exposes delivery status and attempt count.

The outbox prefers `wss://<peer>/v1/peer/live` and retries over authenticated HTTPS when the live connection or receipt fails. Set `LINKO_PEER_WSS=0` to run an HTTPS-only node. Both transports use the same pairing. Peer routes accept delivery, while local administration stays on loopback.

## MVP contract

`GET /v1/sync` returns flattened UI envelopes. Its opaque cursor covers arrivals, receipt/action changes, and outbox changes, and is scoped to the SQLite log epoch. `POST /v1/receipts` accepts `presented`, `read`, `acknowledged`, `approved`, or `rejected`; approval checks the requested action and expiry, and approved/rejected decisions are terminal for this milestone. Immutable envelopes cannot claim `facts`; the node projects those facts from its own durable rows.

WSS receipts confirm the receive transaction. Local read markers and action decisions remain in the node database. For protocol details, see the [transport specification](../../docs/specs/0003-lan-sync-and-transport.md#wss-live-session).

`pnpm node:recovery-smoke` runs two real node processes against temporary SQLite databases and a self-signed HTTPS peer. It durably receives an event, kills the sending node before the peer acknowledgement, restarts it, and checks that the outbox retries and the peer still has one event. It also restarts the receiving node, resumes a cursor after a read change, and checks that both nodes converge on the same event set. The fixture uses the unset-by-default `LINKO_TEST_PEER_ACK_DELAY_MS` process setting only to place the forced-exit boundary after durable peer receipt.

`pnpm node:peer-recovery-smoke` runs the WSS profile and also exercises a receiving process stopped before commit, resumption from a REST checkpoint, and reconfiguration to a new endpoint with the same pairing.

## Paired group prototype

Run `pnpm node:group-pair-smoke` with a local Linux Docker daemon and OpenSSL. The test creates an internal bridge network, a temporary SQLite directory for each node, and disposable keys. It drives the loopback API with `docker exec` and removes its containers and network on exit. It exercises HTTPS fallback, a disconnected Peer, a paused receiver, a crash after a durable write with a lost receipt, and member removal.

Run `pnpm node:group-fanout-smoke` to test one sender and two recipients. It pauses one recipient, waits for the online recipient to confirm, restarts the sender, and checks that only the unconfirmed job retries. Use `GET /v1/outbox?eventId=…` to inspect each recipient's status. Existing outbox rows migrate on startup and retain their results.

An event can have more recipients than the 128 active job threshold. Inspect `admissionPending` on a queued job to see whether it is still waiting for capacity. Any larger audience still needs an explicit `policy.fanoutLimit`. [Admission decision](../../docs/decisions/0020-bounded-group-outbox-admission.md)

Run `pnpm node:group-catchup-smoke` to exercise signed bootstrap and resumption after a disconnect. To enable catch-up, set `membershipSourcePeerId` on the group entry to the node ID of a paired source whose current roster includes the local device. Continue importing authority-signed commits at that source.

For manual setup, explicitly pair the participating nodes and use a distinct bearer secret for each pair. Set `LINKO_GROUPS_FILE` to a mode-`0600` JSON file with a `groups` array. An entry contains `groupId`, an `authority` object with `principalId`, `deviceId`, and PEM `publicKey`, and a `deviceKeys` object mapping node IDs to PEM public keys. Set `LINKO_GROUP_SIGNING_KEY` to each node's own mode-`0600` Ed25519 private key file. Import the same signed membership commit on each node, then send through the loopback group route. The protocol specifies the signed bytes and API shapes. [Group specification](../../docs/specs/0004-group-chat-and-e2ee.md#paired-group-delivery-prototype)

### Loopback capacity evidence

Run `pnpm node:group-scale-smoke` for 2, 50, 200, and 500 principals, or pass the supported sizes you want to run. The fixture uses a persistent SQLite sender and independent in-memory SQLite recipients with real loopback HTTPS listeners in one process. The 200-member run reopens the sender and its database while jobs are still deferred.

In the two-member fault case, a dedicated membership signer process signs the initial roster and exits. The fixture provisions only its public key on the running nodes. The local membership API rejects a change signed by a different key, then the existing members deliver and confirm a group post over TLS. In the 500-member fault case, the local API refuses a signed 501-member plan and receives two conflicting signed joins against a 499-member parent. One join reaches 500. The sibling is quarantined, and after a SQLite restart the group send API refuses to enqueue a post under the conflicting head.

One Linux x64 run on an AMD Ryzen 9 9950X with Node.js 24.22.3 and one small post per profile recorded the following results. The byte counts come from receiver TLS sockets. Queue peaks are sampled.

| Principals | Receipts | Receipt p95 | Total | Peak active / deferred | TLS connections / peak | Socket read / written bytes |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 1 | 107 ms | 112 ms | 1 / 0 | 1 / 1 | 979 / 299 |
| 50 | 49 | 1,218 ms | 1,329 ms | 49 / 0 | 49 / 4 | 48,020 / 14,651 |
| 200 | 199 | 4,795 ms | 5,015 ms | 128 / 71 | 199 / 4 | 195,219 / 59,501 |
| 500 | 499 | 11,964 ms | 12,610 ms | 128 / 371 | 499 / 4 | 489,519 / 149,201 |

The 200-member sender finished 4,845 ms after restart began. Every run observed one HTTPS request per confirmed recipient and one inbox item per recipient.

### Docker capacity evidence

Run `pnpm node:group-docker-scale-smoke 2` on a Linux Docker host with OpenSSL. Select 2, 50, 200, or 500 participants. Each participant runs the compiled Node CLI in its own container with a persistent SQLite database and a distinct signing key and TLS certificate. The sender pairs with each recipient over a disposable internal bridge. The test provisions the signed roster before sending, confirms all recipient outbox entries, and verifies one inbox item per recipient for each post. At 200 participants it also kills and restarts the sender during a second post and verifies that a completed job stays confirmed.

The fixture records queue peaks and the p95 and maximum times from outbox creation to confirmation. It samples outbox state about every 75 ms. It counts delivery attempts, TCP passive opens in the recipient namespaces, and ingress and egress bytes from `eth0` counters around the first post. The interface totals include protocol overhead and bridge traffic. Capacity on representative physical devices and networks remains unmeasured. [Evidence for physical capacity claims](../../docs/specs/0004-group-chat-and-e2ee.md#evidence-for-deployment-claims)

One run on Linux x64 with an AMD Ryzen 9 9950X, Docker 29.10.0, and `node:24.22.3-bookworm-slim` recorded the following results.

| Containers | Confirmed jobs | Receipt p95 | Last receipt | Peak active / deferred / sending | Recipient TCP opens |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 1 | 109 ms | 109 ms | 1 / 0 / 0 | 1 |
| 50 | 49 | 1,154 ms | 1,247 ms | 49 / 0 / 0 | 49 |
| 200 | 199 | 4,747 ms | 4,946 ms | 128 / 71 / 4 | 199 |
| 500 | 499 | 11,871 ms | 12,470 ms | 128 / 371 / 4 | 499 |

| Containers | Sender RX / TX bytes | Total recipient RX / TX bytes |
| ---: | ---: | ---: |
| 2 | 3,510 / 3,231 | 3,361 / 3,294 |
| 50 | 161,066 / 161,418 | 260,202 / 161,066 |
| 200 | 653,175 / 656,265 | 2,311,569 / 653,595 |
| 500 | 1,650,437 / 1,659,711 | 12,099,147 / 1,652,789 |

Each profile recorded one delivery attempt per confirmed recipient for the first post. In the 200-container fault case, all jobs for the second post were confirmed 5,114 ms after the sender restart began.

## Optional LAN discovery

Build the Rust `mdns-sd` helper with `pnpm node:discovery:build`. The default executable is `native/discovery/target/release/linko-discovery`, with an `.exe` suffix on Windows. Use `LINKO_DISCOVERY_HELPER` to select an executable at another path.

Set `LINKO_DISCOVERY_INTERFACE` to a local non-loopback IPv4 address or the name of an interface with one such address. The TLS peer listener must listen on that address or on `0.0.0.0`. The helper advertises that address and the listener's actual HTTPS port. Loopback `GET /v1/discovery` returns `active` and up to 64 hints with an `endpoint` and `version`. The library tracks DNS-SD lifetimes and removes expired or withdrawn services. If the helper is unavailable or exits, discovery becomes inactive and the peer listener remains available. Pair using the normal certificate and bearer configuration.

`pnpm node:discovery-smoke` checks multicast hints on the selected interface of a dual-interface node, an empty peer directory, and graceful service withdrawal. The test uses three containers on two isolated Docker bridges. Install the matching Linux musl Rust target before running it. [Rust setup](../../CONTRIBUTING.md#rust-toolchain)

## Configured DNS rendezvous

To browse a managed zone with the same Rust discovery helper, set `LINKO_RENDEZVOUS_DNS=192.0.2.53:53` and `LINKO_RENDEZVOUS_DOMAIN=mesh.example.` using the address and fully qualified domain of your resolver. Publish records like these in that zone.

```dns
_linko._tcp.mesh.example.          60 IN PTR office._linko._tcp.mesh.example.
office._linko._tcp.mesh.example.   60 IN SRV 0 0 8788 node.mesh.example.
office._linko._tcp.mesh.example.   60 IN TXT "v=1"
node.mesh.example.                 60 IN A   192.0.2.10
```

Read `GET /v1/discovery` on loopback to inspect the `rendezvous` snapshot. Its hints age out according to DNS lifetimes. Pair endpoints using the usual certificate and bearer configuration. [Rendezvous protocol](../../docs/specs/0003-lan-sync-and-transport.md#configured-dns-rendezvous)

### Routed Docker evidence

Run `pnpm node:routed-discovery-smoke` on a Linux Docker host with OpenSSL and the Linux musl Rust target. The fixture starts three Linko nodes, a Linux router, and a CoreDNS authority on two disposable internal bridges. It uses `mdns-sd` for local discovery and Hickory for routed DNS-SD. The reader sees its local mDNS neighbor and deduplicates two DNS records for a remote endpoint. The configured peer directory still contains one explicitly paired recipient. [CoreDNS zone serving](https://coredns.io/plugins/file/)

The fixture pauses the DNS authority, waits for the routed hint to expire and the resolver to show unavailable, and delivers a post to the pinned recipient while DNS is unavailable. It then resumes DNS and checks hint recovery. A route that drops traffic to the recipient forces an outbox retry. After the route is restored, the recipient resumes from its saved REST cursor and sees the post once. The test prints times for DNS hint expiry, DNS recovery, and delivery after route restoration.

On Linux x64 with Docker 29.10.0 and Node.js 24.22.3, the hint expired after 14,963 ms and returned 32,422 ms after the resolver resumed. Delivery confirmed after two attempts, 233 ms after the route was restored.

## Bounded peer exchange

Set `LINKO_PEER_EXCHANGE_FILE` to an owner-only JSON file such as this one. The IDs refer to entries in the paired node configuration. The node serves shares through its TLS peer listener.

```json
{
  "sources": ["device:trusted-source"],
  "shareWith": { "device:reader": ["device:known-endpoint"] }
}
```

Inspect the advisory `peerExchange` snapshot through loopback `GET /v1/discovery`. The normal explicit pairing process establishes trust for any advertised endpoint. [Peer exchange protocol](../../docs/specs/0003-lan-sync-and-transport.md#bounded-peer-exchange)

## Simulated discovery scale

Run `pnpm node:discovery-scale-smoke` for the Node simulation. It replays native discovery records for each logical participant in isolated links of 100. The fixture injects duplicate announcements, withdraws an endpoint, and rediscovers it at a changed port. The real `DiscoveryHints` projection holds at most 64 unique hints. The peer exchange fixture serves at most 32 authorized readers per source and 16 hints per response. It checks early retry throttling, expiry, and recovery through the production decoding and filtering functions.

Run the scoped DNS catalog fixture with `cargo test --locked --manifest-path native/discovery/Cargo.toml scoped_rendezvous_catalog_at_scale -- --nocapture`. It registers ten logical participants per DNS domain and browses each domain once through Rust Hickory over real loopback UDP. The largest run saw eight valid endpoints and 25 queries per browse. UDP payload bytes include queries and replies. The Node column counts simulated resolution records headed for the local projection.

| Logical participants | Logical links | DNS domains | DNS queries | DNS UDP payload bytes | Simulated resolution records |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 1 | 10 | 250 | 35,870 | 19,800 |
| 1,000 | 10 | 100 | 2,500 | 363,920 | 198,000 |
| 10,000 | 100 | 1,000 | 25,000 | 3,696,620 | 1,980,000 |
| 20,000 | 200 | 2,000 | 50,000 | 7,457,620 | 3,960,000 |

Every simulated client recovered its withdrawn endpoint and an expired exchange view. Representative wired and Wi-Fi measurements remain pending for multicast volume, contention, and link recovery. [Discovery roadmap](../../ROADMAP.md#phase-5--discovery-and-bounded-exchange)

## Restartable MLS experiment

Run `pnpm node:mls-smoke` on Linux or macOS with Rust, a C compiler for bundled SQLite, and OpenSSL for test certificates. It launches three paired nodes on loopback with separate temporary databases and exercises bootstrap and a signed removal. Use `pnpm node:mls:build` to build the helper independently.

Configure a new group with `mlsCoordinatorDeviceId` in all profiles. Set `LINKO_MLS_HELPER` to the built `native/mls/target/debug/linko-mls` and `LINKO_MLS_STATE_DIR` to an existing owner-only directory. Use a separate directory per device. The node uses the configured group signing key and the helper stores state in `mls.sqlite` in that directory.

Send JSON to loopback `POST /v1/groups/mls`. Include `groupId`, the current signed `headHash`, and `operation` for each command except `open`.

| Operation | Input and result |
| --- | --- |
| `key_package` | Each invitee returns a bootstrap `keyPackage`. |
| `create` | The coordinator supplies the invitees' `packages` and returns `welcome`. |
| `join` | Each invitee supplies that `welcome` and receives its `epoch`. |
| `remove` | The coordinator applies a newly accepted signed removal and returns `commit`. |
| `add` | The coordinator supplies the fresh device's `keyPackage` at the signed rejoin head and receives `commit` and `welcome`. |
| `apply` | Retained devices apply that `commit` after accepting the new roster and receive their `epoch`. |
| `encrypt` | Supply JSON `content` of up to 64 KiB. Submit the returned `envelope` unchanged through `POST /v1/groups/send`. Reuse that envelope and command ID for a delivery retry. |
| `open` | Supply `operation` and the received `eventId`. The current epoch returns `content`. Retry with the same ID within 15 minutes. |

To enable opening received posts, set `LINKO_MLS_READ_KEY_FILE` to a private 32-byte key file separate from `mls.sqlite`. For a new installation, generate the file once with `(umask 077; openssl rand -out /path/to/read.key 32)` in an owner-only directory. Preserve the original file across restarts. The node continues to run with the file absent and explicitly rejects open until the key is available. [Read retry protocol](../../docs/specs/0004-group-chat-and-e2ee.md#retryable-mls-reads)

To protect a new native state database, generate a distinct key with `(umask 077; openssl rand -out /path/to/state.key 32)` and set `LINKO_MLS_STATE_KEY_FILE` before the first MLS operation. Retain the same key across restarts. The helper rejects a configuration change that attempts to open an existing plaintext file in encrypted mode. [Encrypted state protocol](../../docs/specs/0004-group-chat-and-e2ee.md#encrypted-mls-state)

On Linux, the native helper can read the state and read-result keys from an unlocked Secret Service collection. Set `LINKO_MLS_STATE_KEYRING_ENTRY` and `LINKO_MLS_READ_KEYRING_ENTRY` with distinct entry names and keep the configured session bus available to the node. To provision a new state key for device `device-a`, run this command in that session. Use a separate generated key and entry for read results.

```sh
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' |
  secret-tool store --label 'Linko device-a MLS state' application dsh-linko device device-a entry state-v1
```

For an existing encrypted installation, import its original 32-byte key by base64url-encoding the existing file and sending that text to the same `secret-tool` command. Use new entry names for newly generated keys. Run `pnpm node:mls-keyring-smoke` on Linux with `dbus-run-session`, `gnome-keyring-daemon`, `gdbus`, and `secret-tool` installed to verify a dedicated test collection. [Key custody protocol](../../docs/specs/0004-group-chat-and-e2ee.md#linux-secret-service-key-custody)

For an offline migration or handover, cleanly stop the node and run `pnpm node:mls:export-state SOURCE_MLS_DB TARGET_MLS_DB` with an owner-only target directory and `LINKO_MLS_EXPORT_KEY_FILE` or `LINKO_MLS_EXPORT_KEYRING_ENTRY`. When an entry is configured, set `LINKO_NODE_ID` to the device that owns it and make that session bus available. Use `mls.sqlite` as the target filename if that directory will become `LINKO_MLS_STATE_DIR`. Once moving to the new directory and its state key, keep the old installation stopped and retain the original node identity and read key. [Export protocol](../../docs/specs/0004-group-chat-and-e2ee.md#offline-encrypted-mls-export)

If the original installation processed newer MLS traffic after capture, keep the encrypted backup offline. Stop the affected device and import its signed removal on the coordinator. Wait for the coordinator to apply the removal. Set up the replacement with a new node ID, signing key, pairing, `LINKO_DB`, and empty `LINKO_MLS_STATE_DIR`. Import the signed addition for the same principal and wait for `GET /v1/groups/mls?groupId=…` to report `ready`. When the fixed coordinator loses its latest state, create a new group and bootstrap with a fresh coordinator. [Stale-state recovery](../../docs/specs/0004-group-chat-and-e2ee.md#recovering-from-stale-mls-state)

The coordinator and recipients can repeat their latest exact control command after restart. A delayed recipient accepts the current signed roster, then applies the matching MLS commit before opening the new epoch. The experiment retains zero past application epochs. Inspect `error.reason` to distinguish missing state, an epoch mismatch, and a rejected MLS message. [Decision](../../docs/decisions/0017-restartable-mls-experiment.md)

For automatic bootstrap, set `mlsBootstrapCatchup: true` on the coordinator and invitees and pair them before importing the first signed roster. Check `GET /v1/groups/mls?groupId=…` for readiness on each device before advancing the roster. The smoke command verifies that an offline invitee can join after the coordinator and another invitee restart. [Bootstrap protocol](../../docs/specs/0004-group-chat-and-e2ee.md#automatic-mls-bootstrap)

For automatic removal recovery, set `mlsRemovalCatchup: true` on the coordinator and recipients. Explicitly pair each recipient with the coordinator and keep its usual signed membership source or import the signed roster locally. After bootstrap, use the signed membership API for the one supported removal. The coordinator prepares the commit and retained devices pull it from the coordinator. Use `GET /v1/groups/mls?groupId=…` or `GET /v1/groups/mls?eventId=…` to inspect readiness. The smoke command exercises both automatic recovery and manual import. [Recovery protocol](../../docs/specs/0004-group-chat-and-e2ee.md#automatic-mls-removal-catch-up)

To rejoin the removed principal, provision a distinct device ID, signing key, and pairing. Keep the old public key in group configuration. Once retained devices have applied the removal, import the signed addition at sequence 3. Generate the new device's KeyPackage, then transfer the coordinator's rejoin commit and Welcome through the local admin API. `pnpm node:mls-smoke` verifies the new device and coordinator across restart. [Rejoin protocol](../../docs/specs/0004-group-chat-and-e2ee.md#mls-rejoin-with-a-fresh-device)

For automatic rejoin, set `mlsRejoinCatchup: true` together with removal catch-up on the participating devices. Pair the fresh device with the coordinator before importing the signed addition. The new device registers its KeyPackage and joins through the paired Welcome response. A retained device can restart after both signed changes and apply them in order. The smoke fixture verifies this path with separate node processes and databases. [Automatic rejoin protocol](../../docs/specs/0004-group-chat-and-e2ee.md#automatic-mls-rejoin-catch-up)

For a later replacement, import one signed removal and wait until the coordinator applies it. Provision a new device ID and key, import the following signed addition, and wait for the coordinator and new device to become ready before another roster change. An authorized retained device can catch up within the eight-epoch control window. After missing that window, replace its identity and use a fresh state directory. [Control history](../../docs/specs/0004-group-chat-and-e2ee.md#bounded-mls-control-history)

## Local capability grants

Inspect the exact request in the inbox, including its event ID, action ID, capability, peer scope, and byte count. To allow approval, put a grant in an owner-readable JSON file such as `.linko/action-policy.json`. Replace the example event ID, peer, and expiry with those for the request.

```json
{
  "grants": [
    {
      "eventId": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "actionId": "share-summary",
      "capability": "context.share",
      "peerIds": ["peer:review"],
      "maxBytes": 4096,
      "expiresAt": "2030-01-01T13:00:00Z"
    }
  ]
}
```

Set mode `0600` and start the node with `LINKO_ACTION_POLICY_FILE=.linko/action-policy.json`. The file can contain up to 256 grants. The node loads the file at startup. To revoke a grant, remove its entry and restart. Expiry and revocation block new approvals and preserve prior audit records. [Policy specification](../../docs/specs/0008-action-policy-boundary.md)

## Optional MLS ciphertext mailbox

Run a dedicated paired TLS node. Configure `LINKO_MLS_MAILBOX_HELPER` with the absolute path to the same Rust `linko-mls` binary and set `LINKO_MLS_MAILBOX_GROUPS` to one to four comma-separated protected group IDs. Provide each group's public keys and coordinator ID through `LINKO_GROUPS_FILE`. Import the signed roster and subsequent commits through the local membership API. Pair each participating member explicitly. Use a dedicated `LINKO_DB` and omit the MLS state directory and group signing key.

A member with local MLS enabled can call `POST /v1/groups/mls-mailbox` on its loopback API. To copy a post from the outbox, send `{"operation":"put","groupId":"group:example","relayPeerId":"device:relay","recipientId":"device:b","eventId":"sha256:…"}`. The `stored` response records a relay copy. To recover available copies on the recipient, send `{"operation":"pull","groupId":"group:example","relayPeerId":"device:relay"}`. The response lists locally stored event IDs. If `acknowledged` is false, repeat the pull to let the relay remove the pending copies. Repeat the pull to process further pages. Open recovered posts through the normal MLS Inbox flow.

The relay may observe routing metadata. An offline relay leaves direct delivery available and its copies remain subject to expiry. The Node integration runs a real relay with no MLS keys, checks the SQLite records, and verifies recovery while the author is offline. [Ciphertext mailbox specification](../../docs/specs/0004-group-chat-and-e2ee.md#ciphertext-mailbox)
