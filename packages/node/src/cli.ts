#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { readGroupProfiles, readGroupSigningKey } from "./group-membership.js";
import { mlsKeySource } from "./mls-key-file.js";
import { MlsMailbox } from "./mls-mailbox.js";
import { MlsRuntime } from "./mls-runtime.js";
import { createNodeServer, createPeerServer } from "./server.js";
import { NodeStore, readActionGrants, readPeerConfig } from "./store.js";

const localPort = Number(process.env.LINKO_PORT ?? process.argv[2] ?? 8787);
const peerPort = Number(process.env.LINKO_PEER_PORT ?? 8788);
// The local API is an admin surface. Keep it loopback-only; the peer listener
// below is the only surface that may bind to a LAN interface.
const localHost = "127.0.0.1";
const peerHost = process.env.LINKO_PEER_HOST ?? "0.0.0.0";
for (const [name, port] of [["LINKO_PORT", localPort], ["LINKO_PEER_PORT", peerPort]] as const) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`${name} must be a TCP port between 0 and 65535`);
}
const peers = process.env.LINKO_PEERS_FILE ? readPeerConfig(process.env.LINKO_PEERS_FILE) : [];
const actionGrants = process.env.LINKO_ACTION_POLICY_FILE ? readActionGrants(process.env.LINKO_ACTION_POLICY_FILE) : [];
const groupProfiles = process.env.LINKO_GROUPS_FILE ? readGroupProfiles(process.env.LINKO_GROUPS_FILE) : [];
const groupSigningKey = process.env.LINKO_GROUP_SIGNING_KEY ? readGroupSigningKey(process.env.LINKO_GROUP_SIGNING_KEY) : undefined;
const mlsHelper = process.env.LINKO_MLS_HELPER;
const mlsDirectory = process.env.LINKO_MLS_STATE_DIR;
if (Boolean(mlsHelper) !== Boolean(mlsDirectory)) {
  throw new Error("LINKO_MLS_HELPER and LINKO_MLS_STATE_DIR must be provided together");
}
const mls = mlsHelper && mlsDirectory
  ? new MlsRuntime(mlsHelper, mlsDirectory, groupSigningKey, {
    read: mlsKeySource(process.env.LINKO_MLS_READ_KEY_FILE, process.env.LINKO_MLS_READ_KEYRING_ENTRY),
    state: mlsKeySource(process.env.LINKO_MLS_STATE_KEY_FILE, process.env.LINKO_MLS_STATE_KEYRING_ENTRY),
  })
  : undefined;
if (!mls && groupProfiles.some((profile) => profile.mlsBootstrapCatchup || profile.mlsRemovalCatchup)) {
  throw new Error("MLS catch-up requires the local MLS helper");
}
const store = new NodeStore({ peers, actionGrants, groupProfiles, groupSigningKey });
const keyPath = process.env.LINKO_TLS_KEY;
const certPath = process.env.LINKO_TLS_CERT;
if ((keyPath && !certPath) || (!keyPath && certPath)) throw new Error("LINKO_TLS_KEY and LINKO_TLS_CERT must be provided together");
const mailboxGroups = process.env.LINKO_MLS_MAILBOX_GROUPS;
const mailboxHelper = process.env.LINKO_MLS_MAILBOX_HELPER;
if ((mailboxGroups === undefined) !== (mailboxHelper === undefined)) {
  throw new Error("LINKO_MLS_MAILBOX_GROUPS and LINKO_MLS_MAILBOX_HELPER must be configured together");
}
if (mailboxGroups !== undefined && (!mailboxHelper || !keyPath || !certPath || mls || groupSigningKey)) {
  throw new Error("the dedicated MLS mailbox needs TLS and a validator without local MLS state or a signing key");
}
const mailbox = mailboxGroups !== undefined && mailboxHelper
  ? new MlsMailbox(store, mailboxHelper, mailboxGroups.split(",").map((value) => value.trim())) : undefined;
const peerWss = process.env.LINKO_PEER_WSS !== "0" && !mailbox;
const discoverySetting = process.env.LINKO_DISCOVERY_INTERFACE;
const lanDiscovery = discoverySetting === undefined ? undefined : await import("./discovery.js").then(({ discoveryInterface, LanDiscovery }) => {
  const link = discoveryInterface(discoverySetting);
  if (!keyPath || !certPath || (peerHost !== "0.0.0.0" && peerHost !== link.address)) {
    throw new Error("discovery requires the TLS peer listener on the selected IPv4 interface");
  }
  return new LanDiscovery(link, process.env.LINKO_DISCOVERY_HELPER);
});
const rendezvousServer = process.env.LINKO_RENDEZVOUS_DNS;
const rendezvousDomain = process.env.LINKO_RENDEZVOUS_DOMAIN;
if ((rendezvousServer === undefined) !== (rendezvousDomain === undefined)) {
  throw new Error("LINKO_RENDEZVOUS_DNS and LINKO_RENDEZVOUS_DOMAIN must be configured together");
}
const rendezvous = rendezvousServer !== undefined && rendezvousDomain !== undefined
  ? await import("./discovery.js").then(({ RendezvousDiscovery }) =>
    new RendezvousDiscovery(rendezvousServer, rendezvousDomain, process.env.LINKO_DISCOVERY_HELPER))
  : undefined;
const exchangePath = process.env.LINKO_PEER_EXCHANGE_FILE;
const peerExchange = exchangePath ? await import("./peer-exchange.js").then(({ PeerExchange, readPeerExchange }) =>
  new PeerExchange(readPeerExchange(exchangePath, peers))) : undefined;
const discovery = {
  snapshot: () => ({
    ...(lanDiscovery?.snapshot() ?? { active: false, hints: [] }),
    ...(rendezvous ? { rendezvous: rendezvous.snapshot() } : {}),
    ...(peerExchange ? { peerExchange: peerExchange.snapshot() } : {}),
  }),
};
const localServer = createNodeServer({ store, peerWss, discovery, mls });
const peerServer = keyPath && certPath ? createPeerServer({ store, peerWss, mls, mailbox, peerExchange, tls: { key: readFileSync(keyPath), cert: readFileSync(certPath) } }) : null;

let closed = false;
function shutdown(): void {
  if (closed) return;
  closed = true;
  mailbox?.close();
  const discoveryStopped = Promise.all([lanDiscovery?.close(), rendezvous?.close(), peerExchange?.close()]);
  let remaining = peerServer ? 2 : 1;
  const done = () => {
    remaining -= 1;
    if (remaining === 0) {
      store.close();
      void discoveryStopped.then(() => process.exit(0));
    }
  };
  localServer.close(done);
  peerServer?.close(done);
}
localServer.listen(localPort, localHost, () => {
  const address = localServer.address();
  const actualPort = typeof address === "object" && address ? address.port : localPort;
  console.log(`Linko local API listening on http://${localHost}:${actualPort}`);
  rendezvous?.start();
  peerExchange?.start();
  if (peerServer) peerServer.listen(peerPort, peerHost, () => {
    const address = peerServer.address();
    const actualPort = typeof address === "object" && address ? address.port : peerPort;
    console.log(`Linko peer listener on https://${peerHost}:${actualPort}${peerWss ? " with WSS" : ""}`);
    lanDiscovery?.start(actualPort);
  });
  else console.log("Peer HTTPS listener disabled; set LINKO_TLS_KEY and LINKO_TLS_CERT to enable paired transport.");
  console.log("REST cursor sync and the durable outbox provide recovery.");
});
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
