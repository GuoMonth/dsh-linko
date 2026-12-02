import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";

const root = join(import.meta.dirname, "..", "..");
const wss = process.argv.includes("--wss");
const work = mkdtempSync(join(tmpdir(), "linko-recovery-"));
const certDir = join(work, "cert");
mkdirSync(certDir);
const keyPath = join(certDir, "node-b.key");
const certPath = join(certDir, "node-b.crt");
const aDb = join(work, "node-a.sqlite");
const bDb = join(work, "node-b.sqlite");
const aPeers = join(work, "peers-a.json");
const bPeers = join(work, "peers-b.json");
const secret = "recovery-fixture-secret-123";
const event = {
  kind: "message.human",
  cover: { title: "forced restart", preview: "durable recovery", actor: { kind: "human", id: "person:fixture" }, status: "message" },
  semantic: { intent: "inform", availableActions: [] },
  policy: { requiresApproval: false },
  nonce: "recovery-fixture-nonce",
  createdAt: new Date().toISOString(),
};

function freePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
async function peerGate(targetPort) {
  const sockets = new Set();
  let enabled = true;
  const server = net.createServer((client) => {
    if (!enabled) { client.destroy(); return; }
    const peer = net.connect(targetPort, "127.0.0.1");
    const close = () => { client.destroy(); peer.destroy(); };
    for (const socket of [client, peer]) {
      sockets.add(socket);
      socket.on("error", close);
      socket.once("close", () => { sockets.delete(socket); close(); });
    }
    client.pipe(peer).pipe(client);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return {
    port: server.address().port,
    block() {
      enabled = false;
      for (const socket of sockets) socket.destroy();
    },
    allow() { enabled = true; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
function fingerprint(path) {
  const output = execFileSync("openssl", ["x509", "-in", path, "-noout", "-fingerprint", "-sha256"], { encoding: "utf8" });
  return output.trim().split("=")[1].replaceAll(":", "");
}
function makeCertificate() {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  chmodSync(keyPath, 0o600);
  return fingerprint(certPath);
}
function writePeers(path, peer) {
  writeFileSync(path, JSON.stringify({ peers: [peer] }));
  chmodSync(path, 0o600);
}
function startNode(env) {
  const child = spawn(process.execPath, [join(root, "packages/node/dist/cli.js")], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.debugOutput = () => output;
  return child;
}
async function waitFor(check, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label} timed out${lastError ? `: ${lastError.message}` : ""}`);
}
async function request(base, path, options = {}) {
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5000), ...options, headers: { "content-type": "application/json", ...(options.headers ?? {}) } });
  const body = await response.json();
  assert.equal(response.ok, true, `${response.status}: ${JSON.stringify(body)}`);
  return body;
}
function stopHard(child) {
  if (child?.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
}
async function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => child.once("exit", resolve));
}

let nodeA;
let nodeB;
let networkGate;
try {
  const certSha256 = makeCertificate();
  const [aPort, bPort, bPeerPort] = await Promise.all([freePort(), freePort(), freePort()]);
  networkGate = wss ? await peerGate(bPeerPort) : undefined;
  const peerB = { peerId: "node-b", label: "Node B", endpoint: `https://127.0.0.1:${networkGate?.port ?? bPeerPort}`, certSha256, bearerSecret: secret };
  const peerA = { peerId: "node-a", label: "Node A", endpoint: "https://127.0.0.1:1", certSha256, bearerSecret: secret };
  writePeers(aPeers, peerB);
  writePeers(bPeers, peerA);
  const aEnv = { LINKO_DB: aDb, LINKO_NODE_ID: "node-a", LINKO_PORT: String(aPort), LINKO_PEERS_FILE: aPeers, LINKO_PEER_WSS: wss ? "1" : "0" };
  const bEnv = { LINKO_DB: bDb, LINKO_NODE_ID: "node-b", LINKO_PORT: String(bPort), LINKO_PEER_PORT: String(bPeerPort), LINKO_PEER_HOST: "127.0.0.1", LINKO_PEERS_FILE: bPeers, LINKO_TLS_KEY: keyPath, LINKO_TLS_CERT: certPath, LINKO_TEST_PEER_ACK_DELAY_MS: "1000", LINKO_PEER_WSS: wss ? "1" : "0" };
  nodeB = startNode(bEnv);
  nodeA = startNode(aEnv);
  const baseA = `http://127.0.0.1:${aPort}`;
  const baseB = `http://127.0.0.1:${bPort}`;
  await waitFor(async () => (await request(baseA, "/v1/health")).nodeId === "node-a", "node A startup");
  await waitFor(async () => (await request(baseB, "/v1/health")).nodeId === "node-b", "node B startup");

  const sent = await request(baseA, "/v1/send", { method: "POST", body: JSON.stringify({ peerId: "node-b", envelope: event, clientId: "fixture", commandId: "forced-restart" }) });
  assert.equal(sent.delivery, "queued");
  const eventId = sent.eventId;
  await waitFor(async () => (await request(baseB, "/v1/inbox")).events.some((item) => item.eventId === eventId), "node B durable receipt");
  await waitFor(async () => (await request(baseA, "/v1/outbox")).items.some((item) => item.eventId === eventId && item.status === "sending"), "node A in-flight outbox");
  stopHard(nodeA);
  await exited(nodeA);

  nodeA = startNode(aEnv);
  await waitFor(async () => (await request(baseA, "/v1/health")).nodeId === "node-a", "node A restart");
  const recovered = await waitFor(async () => {
    const item = (await request(baseA, "/v1/outbox")).items.find((candidate) => candidate.eventId === eventId);
    return item?.status === "confirmed" ? item : null;
  }, "outbox confirmation after restart");
  assert.ok(recovered.attempts >= 2, `expected a retry after forced exit, got ${recovered.attempts} attempts`);

  const beforeRestart = await request(baseB, "/v1/sync?limit=1");
  assert.equal(beforeRestart.events.length, 1);
  assert.equal(beforeRestart.events[0].eventId, eventId);
  stopHard(nodeB);
  await exited(nodeB);
  nodeB = startNode(bEnv);
  await waitFor(async () => (await request(baseB, "/v1/health")).nodeId === "node-b", "node B restart");
  const read = await request(baseB, "/v1/receipts", { method: "POST", body: JSON.stringify({ eventId, deviceId: "device:fixture", state: "read" }) });
  assert.equal(read.item.eventId, eventId);
  const afterRestart = await request(baseB, `/v1/sync?cursor=${encodeURIComponent(beforeRestart.nextCursor)}`);
  assert.equal(afterRestart.events.length, 1);
  assert.equal(afterRestart.events[0].eventId, eventId);
  assert.equal(afterRestart.events[0].facts.devices[0].presentation, "read");
  const convergenceA = await request(baseA, "/v1/sync");
  const convergenceB = await request(baseB, "/v1/sync");
  assert.deepEqual(convergenceA.events.map((item) => item.eventId), convergenceB.events.map((item) => item.eventId));

  if (wss) {
    async function send(nonce) {
      return request(baseA, "/v1/send", {
        method: "POST",
        body: JSON.stringify({ peerId: "node-b", envelope: { ...event, nonce }, clientId: "fixture", commandId: nonce }),
      });
    }
    async function outboxItem(eventId) {
      return (await request(baseA, "/v1/outbox")).items.find((candidate) => candidate.eventId === eventId);
    }
    const warmup = await send("reconnected");
    await waitFor(async () => (await outboxItem(warmup.eventId))?.status === "confirmed", "delivery on the reopened connection");
    const checkpoint = await request(baseB, `/v1/sync?cursor=${encodeURIComponent(afterRestart.nextCursor)}`);
    assert.deepEqual(checkpoint.events.map((item) => item.eventId), [warmup.eventId]);

    // Pause the receiver before the next write, then kill it mid-attempt.
    // Linux CI uses a real stopped process; other platforms stop before sending.
    if (process.platform === "win32") {
      stopHard(nodeB);
      await exited(nodeB);
    } else {
      process.kill(nodeB.pid, "SIGSTOP");
    }
    const second = await send("before-receive");
    await waitFor(async () => {
      const item = await outboxItem(second.eventId);
      return item?.status === "sending" || item?.status === "retry_wait";
    }, "delivery started before receiver commit");
    stopHard(nodeB);
    await exited(nodeB);
    nodeB = startNode(bEnv);
    await waitFor(async () => (await outboxItem(second.eventId))?.status === "confirmed", "delivery after receiver crash");
    const catchup = await request(baseB, `/v1/sync?cursor=${encodeURIComponent(checkpoint.nextCursor)}`);
    assert.deepEqual(catchup.events.map((item) => item.eventId), [second.eventId]);
    assert.equal((await request(baseB, "/v1/inbox")).events.length, 3);

    networkGate.block();
    const blocked = await send("blocked-peer-port");
    await waitFor(async () => (await outboxItem(blocked.eventId))?.status === "retry_wait", "outbox waits while TCP is blocked");
    const isolated = await request(baseB, `/v1/sync?cursor=${encodeURIComponent(catchup.nextCursor)}`);
    assert.deepEqual(isolated.events, []);
    networkGate.allow();
    await waitFor(async () => (await outboxItem(blocked.eventId))?.status === "confirmed", "outbox recovers when TCP reopens");
    const reopened = await request(baseB, `/v1/sync?cursor=${encodeURIComponent(catchup.nextCursor)}`);
    assert.deepEqual(reopened.events.map((item) => item.eventId), [blocked.eventId]);
    assert.equal((await request(baseB, "/v1/inbox")).events.filter((item) => item.eventId === blocked.eventId).length, 1);
    console.log("Peer listener stayed healthy during TCP isolation and REST caught up exactly once when it reopened");

    stopHard(nodeA);
    stopHard(nodeB);
    await Promise.all([exited(nodeA), exited(nodeB)]);
    const movedHost = process.platform === "linux" ? "127.0.0.2" : "127.0.0.1";
    const movedPort = await freePort(movedHost);
    writePeers(aPeers, { ...peerB, endpoint: `https://${movedHost}:${movedPort}` });
    nodeB = startNode({ ...bEnv, LINKO_PEER_HOST: movedHost, LINKO_PEER_PORT: String(movedPort) });
    nodeA = startNode(aEnv);
    await waitFor(async () => (await request(baseA, "/v1/health")).nodeId === "node-a", "sender with updated endpoint");
    const moved = await send("moved-endpoint");
    await waitFor(async () => (await outboxItem(moved.eventId))?.status === "confirmed", "delivery to the changed endpoint");
    const movedCatchup = await request(baseB, `/v1/sync?cursor=${encodeURIComponent(reopened.nextCursor)}`);
    assert.deepEqual(movedCatchup.events.map((item) => item.eventId), [moved.eventId]);
    assert.equal(movedCatchup.events[0].originPeerId, "node-a");
  }
  console.log(`Node ${wss ? "WSS" : "HTTPS"} recovery smoke passed: forced exit, outbox retry, durable cursor, and convergence`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (nodeA?.debugOutput) console.error(nodeA.debugOutput());
  if (nodeB?.debugOutput) console.error(nodeB.debugOutput());
  process.exitCode = 1;
} finally {
  stopHard(nodeA);
  stopHard(nodeB);
  await Promise.all([nodeA && exited(nodeA), nodeB && exited(nodeB)]);
  await networkGate?.close();
  rmSync(work, { recursive: true, force: true });
}
