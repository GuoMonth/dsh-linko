import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { PeerExchange, readPeerExchange } from "../src/peer-exchange.js";
import { PeerLiveSender } from "../src/peer-live.js";
import { deliverOverHttps, PEER_HINTS_PATH, PEER_MESSAGE_BYTES, postPairedJson, readJsonBody, record } from "../src/peer-transport.js";
import { createNodeServer, createPeerServer } from "../src/server.js";
import { NodeStore } from "../src/store.js";
import type { PeerConfig } from "../src/types.js";

const secret = "peer-live-fixture-secret";
const servers = new Set<Server>();
const stores = new Set<NodeStore>();
const sockets = new Set<WebSocket>();
let directory: string;

function certificate(name: string): { key: Buffer; cert: Buffer; pin: string } {
  const keyPath = join(directory, `${name}.key`);
  const certPath = join(directory, `${name}.crt`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${name}`, "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  const cert = readFileSync(certPath);
  return { cert, key: readFileSync(keyPath), pin: new X509Certificate(cert).fingerprint256 };
}
let tlsA: ReturnType<typeof certificate>;
let tlsB: ReturnType<typeof certificate>;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "linko-peer-live-"));
  tlsA = certificate("node-a");
  tlsB = certificate("node-b");
});

afterAll(() => { rmSync(directory, { recursive: true, force: true }); });
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const socket of sockets) socket.terminate();
  await Promise.all([...servers].map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
  for (const store of stores) store.close();
  sockets.clear();
  servers.clear();
  stores.clear();
});

async function listen(server: Server, port = 0): Promise<number> {
  servers.add(server);
  const listening = once(server, "listening");
  server.listen(port, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no TCP address");
  return address.port;
}
function peer(peerId: string, port: number, pin: string): PeerConfig {
  return { peerId, label: peerId, endpoint: `https://127.0.0.1:${port}`, certSha256: pin, bearerSecret: secret };
}
function store(nodeId: string, peers: PeerConfig[] = []): NodeStore {
  const instance = new NodeStore({ dbPath: ":memory:", nodeId, peers });
  stores.add(instance);
  return instance;
}
function envelope(title: string): Record<string, unknown> {
  return {
    kind: "collaboration.request",
    cover: { title, preview: title, actor: { kind: "human", id: "person:fixture" }, status: "needs-human-approval" },
    semantic: { intent: "request", availableActions: ["approve"] },
    policy: { requiresApproval: true },
  };
}
function send(from: NodeStore, to: string, command: string): string {
  return from.send(envelope(command), to, "fixture", command).eventId;
}
function observePeer(server: ReturnType<typeof createPeerServer>): { upgrades: number; posts: number } {
  const counts = { upgrades: 0, posts: 0 };
  server.on("upgrade", () => { counts.upgrades++; });
  server.on("request", () => { counts.posts++; });
  return counts;
}
function connect(port: number, options: { token?: string; protocol?: string; autoPong?: boolean } = {}): WebSocket {
  const socket = new WebSocket(`wss://127.0.0.1:${port}/v1/peer/live`, options.protocol ?? "linko.peer.v1", {
    ca: tlsB.cert,
    headers: { authorization: `Bearer ${options.token ?? secret}` },
    autoPong: options.autoPong ?? true,
  });
  socket.on("error", () => {});
  sockets.add(socket);
  return socket;
}

test("paired nodes reuse one pinned WSS connection in each direction and confirm durable receipts", async () => {
  const reservation = createServer();
  const portA = await listen(reservation);
  const nodeB = store("node-b", [peer("node-a", portA, tlsA.pin)]);
  const serverB = createPeerServer({ store: nodeB, tls: tlsB });
  const countsB = observePeer(serverB);
  const portB = await listen(serverB);
  const nodeA = store("node-a", [peer("node-b", portB, tlsB.pin)]);
  const serverA = createPeerServer({ store: nodeA, tls: tlsA });
  const countsA = observePeer(serverA);
  await new Promise<void>((resolve) => { reservation.close(() => resolve()); });
  servers.delete(reservation);
  await listen(serverA, portA);
  await Promise.all([listen(createNodeServer({ store: nodeA })), listen(createNodeServer({ store: nodeB }))]);

  const first = send(nodeA, "node-b", "first");
  const second = send(nodeA, "node-b", "second");
  const reply = send(nodeB, "node-a", "reply");
  await expect.poll(() => [nodeA.outboxStatus(first), nodeA.outboxStatus(second), nodeB.outboxStatus(reply)]).toEqual([
    "confirmed", "confirmed", "confirmed",
  ]);
  expect(countsA).toEqual({ upgrades: 1, posts: 0 });
  expect(countsB).toEqual({ upgrades: 1, posts: 0 });
  expect(nodeA.getItem(reply).originPeerId).toBe("node-b");
  expect(nodeB.getItem(first).originPeerId).toBe("node-a");
  expect(nodeB.getItem(second).state.actions.approve?.status).toBe("requested");
});

test("exchanges only explicitly shared hints on pinned HTTPS without pairing or forwarding them", { timeout: 10_000 }, async () => {
  const reader = peer("node-a", 1, tlsA.pin);
  const unrelated = { ...peer("unrelated", 1, tlsA.pin), bearerSecret: "unrelated-fixture-pairing" };
  const candidate = {
    ...peer("candidate", 1, tlsA.pin),
    endpoint: "https://192.0.2.15:8788", bearerSecret: "candidate-fixture-pairing",
  };
  const publisherPeers = [reader, unrelated, candidate];
  const publishPath = join(directory, "publisher-exchange.json");
  writeFileSync(publishPath, JSON.stringify({ shareWith: { "node-a": ["candidate"] } }), { mode: 0o600 });
  const publisher = new PeerExchange(readPeerExchange(publishPath, publisherPeers));
  const publisherStore = store("node-b", publisherPeers);
  const publisherPort = await listen(createPeerServer({ store: publisherStore, tls: tlsB, peerExchange: publisher }));
  const source = peer("node-b", publisherPort, tlsB.pin);
  const query = (from: PeerConfig, input: unknown = {}) =>
    postPairedJson(from, PEER_HINTS_PATH, input, AbortSignal.timeout(6_000), 4096);
  await expect(query({ ...source, bearerSecret: "unpaired-fixture-secret" })).rejects.toThrow("peer returned 401");
  await expect(query({ ...source, bearerSecret: unrelated.bearerSecret })).rejects.toThrow("peer returned 404");
  await expect(query(source, { groupHistory: true })).rejects.toThrow("peer returned 400");

  const readerPath = join(directory, "reader-exchange.json");
  writeFileSync(readerPath, JSON.stringify({ sources: ["node-b"] }), { mode: 0o600 });
  const importing = new PeerExchange(readPeerExchange(readerPath, [source]));
  const readerStore = store("node-a", [source]);
  try {
    const readerPort = await listen(createPeerServer({ store: readerStore, tls: tlsA, peerExchange: importing }));
    const localPort = await listen(createNodeServer({ store: readerStore, discovery: {
      snapshot: () => ({ active: false, hints: [], peerExchange: importing.snapshot() }),
    } }));
    importing.start();
    const local = (path: string) => fetch(`http://127.0.0.1:${localPort}${path}`).then((response) => response.json());
    await expect.poll(() => local("/v1/discovery"), { timeout: 8_000 }).toEqual({
      active: false, hints: [],
      peerExchange: { active: true, hints: [{ endpoint: "https://192.0.2.15:8788", version: "1" }] },
    });
    const paired = record(await local("/v1/peers"))?.peers;
    expect(paired).toHaveLength(1);
    expect(paired).toMatchObject([{ peerId: "node-b" }]);
    await expect(query(source)).rejects.toThrow("peer returned 429");
    await expect(query(peer("node-a", readerPort, tlsA.pin))).rejects.toThrow("peer returned 404");
  } finally {
    await Promise.all([publisher.close(), importing.close()]);
  }
});

test("a lost WSS receipt falls back to HTTPS without another inbox item or action decision", async () => {
  const receiver = store("node-b", [peer("node-a", 1, tlsA.pin)]);
  const ingress = createPeerServer({ store: receiver, tls: tlsB });
  const counts = observePeer(ingress);
  const port = await listen(ingress);
  const sender = store("node-a", [peer("node-b", port, tlsB.pin)]);
  let dropped = false;
  let checkpoint: string | undefined;
  ingress.on("upgrade", (_request, socket) => {
    receiver.onCommit(() => {
      if (dropped) return;
      const first = receiver.inbox()[0];
      if (!first) return;
      dropped = true;
      receiver.receipt({ eventId: first.eventId, actionId: "approve", state: "approved", deviceId: "device:fixture" });
      checkpoint = receiver.sync().nextCursor;
      socket.destroy();
    });
  });
  await listen(createNodeServer({ store: sender }));

  const eventId = send(sender, "node-b", "uncertain");
  await expect.poll(() => sender.outboxStatus(eventId)).toBe("confirmed");
  expect(dropped).toBe(true);
  expect(counts).toEqual({ upgrades: 1, posts: 1 });
  expect(receiver.inbox().map((item) => item.eventId)).toEqual([eventId]);
  expect(receiver.getItem(eventId).state.actions.approve?.status).toBe("approved");
  expect(checkpoint).toBeTypeOf("string");
  expect(receiver.sync(checkpoint).events).toEqual([]);
  const publicReceipt = await new Promise<unknown>((resolve, reject) => {
    const request = httpsRequest(`https://127.0.0.1:${port}/v1/peer/events`, {
      ca: tlsB.cert,
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    }, (response) => { readJsonBody(response).then(resolve, reject); });
    request.once("error", reject);
    request.end(JSON.stringify({ envelope: sender.getItem(eventId).envelope }));
  });
  expect(publicReceipt).toEqual({ eventId, delivery: "confirmed", duplicate: true });
});

test("a pin mismatch keeps HTTP and WSS credentials and payload off the TLS connection", async () => {
  const remote = createHttpsServer(tlsB);
  let requests = 0;
  remote.on("request", () => { requests++; });
  remote.on("upgrade", () => { requests++; });
  const port = await listen(remote);
  const config = peer("node-b", port, tlsA.pin);
  const sent = store("node-a").insertEnvelope(envelope("private")).item.envelope;
  const delivery = { envelope: sent, attemptId: "fixture" };
  const live = new PeerLiveSender();
  try {
    await expect(live.send(config, delivery)).resolves.toBe(false);
    await expect(deliverOverHttps(config, delivery, AbortSignal.timeout(1000))).rejects.toThrow("fingerprint mismatch");
    expect(requests).toBe(0);
  } finally { live.close(); }
});

test("a receipt for another event cannot confirm delivery on either transport", async () => {
  const remote = createHttpsServer(tlsB, (_request, response) => {
    response.end(JSON.stringify({ delivery: "confirmed", eventId: "another-event" }));
  });
  const listener = new WebSocketServer({ noServer: true, clientTracking: false });
  remote.on("upgrade", (request, connection, head) => {
    listener.handleUpgrade(request, connection, head, (socket) => {
      sockets.add(socket);
      socket.on("message", () => {
        socket.send(JSON.stringify({ type: "receipt", eventId: "another-event", attemptId: "fixture", duplicate: false }));
      });
    });
  });
  const config = peer("node-b", await listen(remote), tlsB.pin);
  const delivery = { envelope: store("node-a").insertEnvelope(envelope("receipt")).item.envelope, attemptId: "fixture" };
  const live = new PeerLiveSender();
  try {
    await expect(live.send(config, delivery)).resolves.toBe(false);
    await expect(deliverOverHttps(config, delivery, AbortSignal.timeout(1000))).rejects.toThrow("does not confirm");
  } finally {
    live.close();
    listener.close();
  }
});

test("a listener using the legacy direct delivery routes cannot confirm a group post", async () => {
  const delivery = {
    attemptId: "fixture",
    envelope: { id: "group-fixture", group: { groupId: "test", sequence: 1 }, groupSignature: "fixture" },
  };
  let legacyDeliveries = 0;
  const remote = createHttpsServer(tlsB, (request, response) => {
    if (request.url === "/v1/peer/events") {
      legacyDeliveries++;
      response.end(JSON.stringify({ delivery: "confirmed", eventId: delivery.envelope.id }));
    } else {
      response.writeHead(404).end();
    }
  });
  const listener = new WebSocketServer({ noServer: true, clientTracking: false });
  remote.on("upgrade", (request, connection, head) => {
    listener.handleUpgrade(request, connection, head, (socket) => {
      sockets.add(socket);
      socket.on("message", (raw) => {
        if (!Buffer.isBuffer(raw) || record(JSON.parse(raw.toString("utf8")))?.type !== "envelope") {
          socket.terminate();
          return;
        }
        legacyDeliveries++;
        socket.send(JSON.stringify({ type: "receipt", eventId: delivery.envelope.id, attemptId: delivery.attemptId, duplicate: false }));
      });
    });
  });
  const config = peer("node-b", await listen(remote), tlsB.pin);
  const live = new PeerLiveSender();
  try {
    await expect(live.send(config, delivery)).resolves.toBe(false);
    await expect(deliverOverHttps(config, delivery, AbortSignal.timeout(1000))).rejects.toThrow("peer returned 404");
    expect(legacyDeliveries).toBe(0);
  } finally {
    live.close();
    listener.close();
  }
});

test("unauthenticated, incompatible, duplicate, and oversized sessions are rejected", async () => {
  const receiver = store("node-b", [peer("node-a", 1, tlsA.pin)]);
  const port = await listen(createPeerServer({ store: receiver, tls: tlsB }));
  async function expectRejected(socket: WebSocket, status: number): Promise<void> {
    const received = await new Promise<number | undefined>((resolve) => {
      socket.once("unexpected-response", (outgoing, response) => {
        outgoing.destroy();
        socket.terminate();
        resolve(response.statusCode);
      });
    });
    expect(received).toBe(status);
  }
  await expectRejected(connect(port, { token: "unknown" }), 401);
  await expectRejected(connect(port, { protocol: "linko.peer.v99" }), 426);
  const valid = connect(port);
  await once(valid, "open", { signal: AbortSignal.timeout(1000) });
  await expectRejected(connect(port), 503);
  const closed = once(valid, "close", { signal: AbortSignal.timeout(2000) });
  valid.send("x".repeat(PEER_MESSAGE_BYTES + 1));
  await expect(closed).resolves.toEqual([1009, expect.any(Buffer)]);
  expect(receiver.inbox()).toEqual([]);
});

test("a peer that stops responding to pings loses its session", { timeout: 9000 }, async () => {
  const receiver = store("node-b", [peer("node-a", 1, tlsA.pin)]);
  const port = await listen(createPeerServer({ store: receiver, tls: tlsB }));
  const idle = connect(port, { autoPong: false });
  await once(idle, "open", { signal: AbortSignal.timeout(1000) });
  await once(idle, "ping", { signal: AbortSignal.timeout(4000) });
  await once(idle, "close", { signal: AbortSignal.timeout(4000) });
  const replacement = connect(port);
  await once(replacement, "open", { signal: AbortSignal.timeout(1000) });
});

test("pipelined envelopes exceed the one-receipt window", async () => {
  vi.stubEnv("LINKO_TEST_PEER_ACK_DELAY_MS", "1000");
  const receiver = store("node-b", [peer("node-a", 1, tlsA.pin)]);
  const port = await listen(createPeerServer({ store: receiver, tls: tlsB }));
  const source = store("node-a");
  const first = source.insertEnvelope(envelope("first")).item.envelope;
  const second = source.insertEnvelope(envelope("second")).item.envelope;
  const socket = connect(port);
  await once(socket, "open", { signal: AbortSignal.timeout(1000) });
  const disconnected = once(socket, "close", { signal: AbortSignal.timeout(2000) });
  socket.send(JSON.stringify({ type: "envelope", envelope: first, attemptId: "first" }));
  socket.send(JSON.stringify({ type: "envelope", envelope: second, attemptId: "second" }));
  await disconnected;
  expect(receiver.inbox().map((item) => item.eventId)).toEqual([first.id]);
});

test("an endpoint that accepts TCP but never speaks TLS leaves delivery retryable", { timeout: 8500 }, async () => {
  let connections = 0;
  const blocked = createServer((socket) => {
    connections++;
    socket.resume();
  });
  const port = await listen(blocked);
  const sender = store("node-a", [peer("node-b", port, tlsB.pin)]);
  let failure: { connections: number; message: string | undefined } | undefined;
  sender.onCommit(() => {
    const item = sender.outbox()[0];
    if (failure === undefined && item?.status === "retry_wait") failure = { connections, message: item.lastError };
  });
  await listen(createNodeServer({ store: sender }));
  send(sender, "node-b", "blocked");
  await expect.poll(() => failure?.message, { timeout: 6500 }).toContain("TLS handshake timed out");
  await expect.poll(() => failure?.connections).toBe(2);
});

test("a failed upgrade backs off while an HTTPS-only peer still accepts delivery", async () => {
  const receiver = store("node-b", [peer("node-a", 1, tlsA.pin)]);
  const server = createPeerServer({ store: receiver, tls: tlsB, peerWss: false });
  const counts = observePeer(server);
  server.on("upgrade", (_request, socket) => { socket.destroy(); });
  const config = peer("node-b", await listen(server), tlsB.pin);
  const sender = store("node-a", [config]);
  const envelope = sender.insertEnvelope({ kind: "message.human" }).item.envelope;
  const delivery = { envelope, attemptId: "old-peer" };
  const live = new PeerLiveSender();
  try {
    await expect(live.send(config, delivery)).resolves.toBe(false);
    await expect(live.send(config, delivery)).resolves.toBe(false);
    expect(counts.upgrades).toBe(1);
  } finally { live.close(); }
  await listen(createNodeServer({ store: sender }));
  const eventId = send(sender, "node-b", "fallback");
  await expect.poll(() => sender.outboxStatus(eventId)).toBe("confirmed");
  expect(counts.posts).toBe(1);
  expect(receiver.inbox().map((item) => item.eventId)).toEqual([eventId]);
});
