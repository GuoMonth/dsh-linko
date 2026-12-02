import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalUnsignedCommitBytes } from "@dsh-linko/group";
import { createNodeServer, createPeerServer } from "./dist/server.js";
import { NodeStore } from "./dist/store.js";

const groupId = "group:loopback-scale";
const authority = generateKeyPairSync("ed25519");
const signer = { principalId: "person:authority", deviceId: "device-authority" };

if (process.argv[2] === "--sign-offline-roster") {
  const operations = JSON.parse(readFileSync(0, "utf8"));
  writeFileSync(1, JSON.stringify({
    authority: authority.publicKey.export({ format: "pem", type: "spki" }),
    roster: signedRoster(1, null, operations),
  }));
  process.exit(0);
}

const profiles = process.argv.slice(2).map(Number);
const sizes = profiles.length === 0 ? [2, 50, 200, 500] : profiles;
for (const size of sizes) assert.ok([2, 50, 200, 500].includes(size), "expected a 2, 50, 200, or 500 participant profile");
const directory = mkdtempSync(join(tmpdir(), "linko-group-scale-"));

function certificates() {
  const keyPath = join(directory, "fixture.key");
  const certPath = join(directory, "fixture.crt");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1", "-subj", "/CN=linko-scale",
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  const cert = readFileSync(certPath);
  return { tls: { key: readFileSync(keyPath), cert }, certSha256: new X509Certificate(cert).fingerprint256 };
}

function member(index) {
  const id = String(index).padStart(3, "0");
  return { deviceId: "device-" + id, principalId: "person:" + id, keys: generateKeyPairSync("ed25519") };
}

function signedRoster(sequence, parentHash, operations) {
  const draft = { groupId, sequence, parentHash, signer, operations, commitHash: "pending", signature: "pending" };
  const bytes = Buffer.concat([Buffer.from("linko.group.membership.v1\0"), canonicalUnsignedCommitBytes(draft)]);
  return { ...draft, commitHash: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    signature: sign(null, bytes, authority.privateKey).toString("base64url") };
}

async function listen(server) {
  await once(server.listen(0, "127.0.0.1"), "listening");
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function until(label, check) {
  const deadline = performance.now() + 90_000;
  while (performance.now() < deadline) {
    const result = check();
    if (result) return result;
    await delay(50);
  }
  throw new Error(label + " timed out");
}

async function verifyProfile(count, { tls, certSha256 }) {
  const [sender, ...recipients] = Array.from({ length: count }, (_, index) => member(index));
  const all = [sender, ...recipients];
  const additions = all.map(({ deviceId, principalId }) => ({ kind: "add", deviceId, principalId }));
  const offline = count === 2
    ? JSON.parse(execFileSync(process.execPath, [import.meta.filename, "--sign-offline-roster"], {
      input: JSON.stringify(additions), encoding: "utf8", timeout: 5000,
    })) : null;
  const verifyKey = offline ? createPublicKey(offline.authority) : authority.publicKey;
  const initial = offline ? offline.roster : signedRoster(1, null, additions.slice(0, 250));
  const commits = additions.length <= 250 ? [initial] : [initial, signedRoster(2, initial.commitHash, additions.slice(250))];
  const groupProfiles = [{ groupId, authority: signer, authorityKey: verifyKey,
    deviceKeys: new Map(all.map(({ deviceId, keys }) => [deviceId, keys.publicKey])) }];
  const peers = [];
  const metrics = { connections: 0, live: 0, peakConnections: 0, bytesRead: 0, bytesWritten: 0, requests: 0 };
  const timing = new Map();
  let sentAt = 0;
  let source;
  let local;
  try {
    const endpoints = await Promise.all(recipients.map(async (recipient) => {
      const bearerSecret = randomBytes(24).toString("hex");
      const peer = { peerId: sender.deviceId, label: sender.deviceId, endpoint: "https://127.0.0.1:1", certSha256, bearerSecret };
      const store = new NodeStore({ dbPath: ":memory:", nodeId: recipient.deviceId,
        groupSigningKey: recipient.keys.privateKey, groupProfiles, peers: [peer] });
      for (const commit of commits) assert.equal(store.groups.import(commit).kind, "applied");
      const server = createPeerServer({ store, peerWss: false, tls });
      peers.push({ server, store });
      server.on("secureConnection", (socket) => {
        metrics.connections++;
        metrics.live++;
        metrics.peakConnections = Math.max(metrics.peakConnections, metrics.live);
        socket.once("close", () => {
          metrics.live--;
          metrics.bytesRead += socket.bytesRead;
          metrics.bytesWritten += socket.bytesWritten;
        });
      });
      server.on("request", (_request, response) => {
        metrics.requests++;
        response.once("finish", () => {
          if (response.statusCode >= 200 && response.statusCode < 300 && !timing.has(recipient.deviceId)) {
            timing.set(recipient.deviceId, performance.now() - sentAt);
          }
        });
      });
      const port = await listen(server);
      return { peerId: recipient.deviceId, label: recipient.deviceId, endpoint: "https://127.0.0.1:" + port, certSha256, bearerSecret };
    }));
    const options = { dbPath: join(directory, "sender-" + count + ".sqlite"), nodeId: sender.deviceId,
      groupSigningKey: sender.keys.privateKey, groupProfiles, peers: endpoints };
    source = new NodeStore(options);
    for (const commit of commits) assert.equal(source.groups.import(commit).kind, "applied");
    local = createNodeServer({ store: source, peerWss: false, websocket: false });
    const port = await listen(local);
    if (count === 2) {
      const parent = commits.at(-1);
      const next = signedRoster(parent.sequence + 1, parent.commitHash, [
        { kind: "remove", principalId: recipients[0].principalId, deviceId: recipients[0].deviceId },
      ]);
      const rejected = await fetch("http://127.0.0.1:" + port + "/v1/groups/membership", {
        method: "POST", signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      });
      const result = await rejected.json();
      assert.equal(rejected.status, 409);
      assert.equal(result.reason, "invalid-signature");
      assert.equal(result.headHash, parent.commitHash);
    }
    const envelope = {
      kind: "message.human",
      cover: { title: "Scale fixture", preview: "", actor: { kind: "human", id: sender.principalId }, status: "message" },
      semantic: { intent: "inform", availableActions: [] },
      policy: { fanoutLimit: count - 1 },
    };
    sentAt = performance.now();
    const reply = await fetch("http://127.0.0.1:" + port + "/v1/groups/send", {
      method: "POST", signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId, envelope, clientId: "capacity", commandId: "group-" + count }),
    });
    const result = await reply.json();
    assert.equal(reply.status, 202, JSON.stringify(result));
    const eventId = result.eventId;
    let peakActive = 0;
    let peakDeferred = 0;
    let peakSending = 0;
    const sample = () => {
      const jobs = source.outboxForEvent(eventId);
      const deferred = jobs.filter((job) => job.admissionPending).length;
      const sending = jobs.filter((job) => job.status === "sending").length;
      const active = jobs.filter((job) => !job.admissionPending && ["queued", "sending", "retry_wait"].includes(job.status)).length;
      peakActive = Math.max(peakActive, active);
      peakDeferred = Math.max(peakDeferred, deferred);
      peakSending = Math.max(peakSending, sending);
      assert.ok(active <= 128, "ready admission exceeded 128");
      assert.ok(sending <= 4, "sender exceeded four in-flight jobs");
      return jobs;
    };
    assert.equal(sample().length, count - 1);
    let resumeMs;
    if (count === 200) {
      const first = await until("a confirmed delivery while other jobs remain deferred", () => {
        const jobs = sample();
        return jobs.some((job) => job.admissionPending) && jobs.find((job) => job.status === "confirmed");
      });
      const interruptedAt = performance.now();
      await close(local);
      source.close();
      source = new NodeStore(options);
      local = createNodeServer({ store: source, peerWss: false, websocket: false });
      await listen(local);
      await until("all recipients confirm after sender restart", () => sample().every((job) => job.status === "confirmed"));
      assert.deepEqual(source.outboxForEvent(eventId).find((job) => job.peerId === first.peerId), first);
      resumeMs = Math.round(performance.now() - interruptedAt);
    } else {
      await until("all recipients confirm", () => sample().every((job) => job.status === "confirmed"));
    }
    if (count > 129) assert.ok(peakDeferred > 0);
    for (const { store } of peers) assert.deepEqual(store.inbox().map((item) => item.eventId), [eventId]);
    assert.equal(timing.size, count - 1);
    await until("receiver sockets close", () => metrics.live === 0);
    if (offline) console.log(JSON.stringify({
      groupFault: "offline-authority", authorizedRosterSequence: initial.sequence, recipientsConfirmed: timing.size,
    }));
    const sorted = [...timing.values()].sort((a, b) => a - b);
    console.log(JSON.stringify({
      participants: count, recipientsConfirmed: timing.size,
      p95ReceiptMs: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1]),
      elapsedMs: Math.round(performance.now() - sentAt), resumeMs,
      peakActive, peakDeferred, peakSending, httpsRequests: metrics.requests,
      tlsConnections: metrics.connections, peakTlsConnections: metrics.peakConnections,
      tlsSocketBytesRead: metrics.bytesRead, tlsSocketBytesWritten: metrics.bytesWritten,
    }));
  } finally {
    await close(local);
    source?.close();
    await Promise.all(peers.map(async ({ server, store }) => { await close(server); store.close(); }));
  }
}

async function verifyCapBoundary() {
  const members = Array.from({ length: 501 }, (_, index) => member(index));
  const additions = members.map(({ deviceId, principalId }) => ({ kind: "add", deviceId, principalId }));
  const first = signedRoster(1, null, additions.slice(0, 250));
  const precap = signedRoster(2, first.commitHash, additions.slice(250, 499));
  const cap = additions.slice(499);
  const overflow = signedRoster(3, precap.commitHash, cap);
  const contenders = cap.map((candidate) => signedRoster(3, precap.commitHash, [candidate]));
  const options = {
    dbPath: join(directory, "cap-fork.sqlite"),
    nodeId: members[0].deviceId,
    groupSigningKey: members[0].keys.privateKey,
    groupProfiles: [{
      groupId, authority: signer, authorityKey: authority.publicKey,
      deviceKeys: new Map(members.map(({ deviceId, keys }) => [deviceId, keys.publicKey])),
    }],
  };
  let store = new NodeStore(options);
  let admin = createNodeServer({ store, websocket: false, peerWss: false });
  try {
    for (const commit of [first, precap]) assert.equal(store.groups.import(commit).kind, "applied");
    let base = "http://127.0.0.1:" + await listen(admin);
    const post = async (path, body) => {
      const response = await fetch(base + path, {
        method: "POST", signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    };
    const tooMany = await post("/v1/groups/membership", overflow);
    assert.equal(tooMany.status, 409);
    assert.equal(tooMany.data.reason, "over-cap");
    assert.equal(tooMany.data.members.length, 499);
    assert.equal(tooMany.data.headHash, precap.commitHash);

    const attempts = await Promise.all(contenders.map((commit) => post("/v1/groups/membership", commit)));
    const accepted = attempts.find(({ data }) => data.kind === "applied");
    const conflict = attempts.find(({ data }) => data.kind === "quarantined");
    assert.equal(accepted?.status, 200);
    assert.equal(conflict?.status, 409);
    assert.equal(conflict.data.members.length, 500);
    assert.equal(conflict.data.headHash, accepted.data.headHash);
    assert.equal(conflict.data.blocked.acceptedHash, accepted.data.headHash);

    await close(admin);
    store.close();
    store = new NodeStore(options);
    admin = createNodeServer({ store, websocket: false, peerWss: false });
    base = "http://127.0.0.1:" + await listen(admin);
    const response = await fetch(base + "/v1/groups/membership?groupId=" + encodeURIComponent(groupId));
    assert.equal(response.status, 200);
    const persisted = await response.json();
    assert.equal(persisted.headHash, accepted.data.headHash);
    assert.deepEqual(persisted.blocked, conflict.data.blocked);
    const blocked = await post("/v1/groups/send", {
      groupId, clientId: "capacity", commandId: "quarantined-at-cap",
      envelope: {
        kind: "message.human",
        cover: { title: "Cap conflict", actor: { kind: "human", id: members[0].principalId }, status: "message" },
        semantic: { intent: "inform", availableActions: [] },
      },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error.code, "GROUP_MEMBERSHIP_BLOCKED");
    assert.deepEqual(store.outbox(), []);
    console.log(JSON.stringify({
      groupFault: "concurrent-join-at-cap",
      membershipBefore: 499, membershipAfter: persisted.members.length,
      overflowStatus: tooMany.status, acceptedStatus: accepted.status, conflictingStatus: conflict.status,
      groupSendAfterRestartStatus: blocked.status,
    }));
  } finally {
    await close(admin);
    store.close();
  }
}

try {
  const fixture = certificates();
  for (const count of sizes) await verifyProfile(count, fixture);
  if (sizes.includes(500)) await verifyCapBoundary();
} finally {
  rmSync(directory, { recursive: true, force: true });
}
