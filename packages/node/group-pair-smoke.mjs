import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonicalUnsignedCommitBytes } from "@dsh-linko/group";

const work = mkdtempSync(join(tmpdir(), "linko-group-pair-"));
const lab = "linko-group-" + randomBytes(6).toString("hex");
const image = process.env.LINKO_TEST_NODE_IMAGE ?? "node:24.22.3-bookworm-slim";
const a = { name: lab + "-a", id: "device-a", principal: "person:a" };
const b = { name: lab + "-b", id: "device-b", principal: "person:b" };
const groupId = "group:pair-fixture";
const signer = { principalId: "person:authority", deviceId: "device-authority" };
const authority = generateKeyPairSync("ed25519");
const peerSecret = randomBytes(32).toString("hex");
const containers = new Set();
let hasNetwork = false;
let paused;

function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function ownFile(path, value) {
  writeFileSync(path, value, { mode: 0o600 });
}

function prepareDevice(device) {
  device.directory = join(work, device.id);
  mkdirSync(device.directory);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1", "-subj", "/CN=" + device.name,
    "-keyout", join(device.directory, "tls.key"), "-out", join(device.directory, "tls.crt"),
  ], { stdio: "ignore" });
  const certificate = new X509Certificate(readFileSync(join(device.directory, "tls.crt")));
  device.fingerprint = certificate.fingerprint256;
  const keyPair = generateKeyPairSync("ed25519");
  device.publicKey = keyPair.publicKey.export({ type: "spki", format: "pem" });
  ownFile(join(device.directory, "device.key"), keyPair.privateKey.export({ type: "pkcs8", format: "pem" }));
}

function stageApplication() {
  const app = join(work, "app");
  const modules = join(app, "node_modules");
  const group = join(import.meta.dirname, "../group");
  const groupModule = join(modules, "@dsh-linko/group");
  mkdirSync(groupModule, { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module" }));
  cpSync(join(import.meta.dirname, "dist"), join(app, "dist"), { recursive: true });
  cpSync(dirname(fileURLToPath(import.meta.resolve("ws/package.json"))), join(modules, "ws"), { recursive: true });
  cpSync(join(group, "dist"), join(groupModule, "dist"), { recursive: true });
  cpSync(join(group, "package.json"), join(groupModule, "package.json"));
  return app;
}

function runDevice(device, peer, app, groups, peerWss = true) {
  ownFile(join(device.directory, "groups.json"), JSON.stringify({ groups }));
  ownFile(join(device.directory, "peers.json"), JSON.stringify({ peers: [{
    peerId: peer.id, label: peer.id, endpoint: "https://" + peer.name + ":8788",
    certSha256: peer.fingerprint, bearerSecret: peerSecret,
  }] }));
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  docker("create", "--name", device.name, "--network", lab, "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    ...(uid === undefined || gid === undefined ? [] : ["--user", uid + ":" + gid]),
    "--mount", "type=bind,source=" + app + ",target=/app,readonly",
    "--mount", "type=bind,source=" + device.directory + ",target=/data",
    "-e", "LINKO_DB=/data/node.sqlite", "-e", "LINKO_NODE_ID=" + device.id,
    "-e", "LINKO_PEERS_FILE=/data/peers.json", "-e", "LINKO_GROUPS_FILE=/data/groups.json",
    "-e", "LINKO_GROUP_SIGNING_KEY=/data/device.key", "-e", "LINKO_TLS_KEY=/data/tls.key",
    "-e", "LINKO_TLS_CERT=/data/tls.crt", "-e", "LINKO_TEST_PEER_ACK_DELAY_MS=2500", "-e", "LINKO_PEER_WSS=" + Number(peerWss),
    image, "node", "/app/dist/cli.js");
  containers.add(device);
  docker("start", device.name);
}

// The admin API stays on loopback. Use exec to issue requests in each namespace.
function request(device, path, input, expected = 200) {
  const code = `
    const [path, input] = process.argv.slice(1);
    const response = await fetch("http://127.0.0.1:8787" + path, {
      signal: AbortSignal.timeout(3000),
      ...(input === "" ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: input }),
    });
    console.log(JSON.stringify({ status: response.status, body: await response.json() }));
  `;
  const { status, body } = JSON.parse(docker("exec", device.name, "node", "--input-type=module", "-e", code,
    "--", path, input === undefined ? "" : JSON.stringify(input)));
  assert.equal(status, expected, device.id + " " + path + " " + JSON.stringify(body));
  return body;
}

async function waitFor(label, check, timeoutMs = 25_000) {
  const deadline = performance.now() + timeoutMs;
  let lastError;
  while (performance.now() < deadline) {
    try {
      const found = check();
      if (found) return found;
    } catch (error) { lastError = error; }
    await delay(75);
  }
  throw new Error(label + " timed out", { cause: lastError });
}

function signedCommit(sequence, parentHash, operations) {
  const draft = { groupId, sequence, parentHash, signer, operations, commitHash: "pending", signature: "pending" };
  const bytes = Buffer.concat([Buffer.from("linko.group.membership.v1\0"), canonicalUnsignedCommitBytes(draft)]);
  return { ...draft, commitHash: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    signature: sign(null, bytes, authority.privateKey).toString("base64url") };
}

function post(device, commandId, expected = 202, author = device.principal) {
  return request(device, "/v1/groups/send", {
    groupId, clientId: "group-smoke", commandId,
    envelope: {
      kind: "message.human",
      cover: { title: commandId, preview: "group fixture", actor: { kind: "human", id: author }, status: "message" },
      semantic: { intent: "inform", availableActions: [] },
      policy: { requiresApproval: false },
    },
  }, expected);
}

function outbox(device, eventId) {
  return request(device, "/v1/outbox").items.find((item) => item.eventId === eventId);
}

function inbox(device, eventId) {
  return request(device, "/v1/inbox").events.filter((event) => event.eventId === eventId);
}

function sync(device, cursor) {
  const query = cursor === undefined ? "" : "?cursor=" + encodeURIComponent(cursor);
  return request(device, "/v1/sync" + query);
}

async function confirmed(device, eventId) {
  return waitFor("durable confirmation for " + device.id, () => {
    const item = outbox(device, eventId);
    return item?.status === "confirmed" ? item : undefined;
  });
}

try {
  const app = stageApplication();
  prepareDevice(a);
  prepareDevice(b);
  const groups = [{
    groupId,
    authority: { ...signer, publicKey: authority.publicKey.export({ type: "spki", format: "pem" }) },
    deviceKeys: { [a.id]: a.publicKey, [b.id]: b.publicKey },
  }];
  docker("network", "create", "--internal", lab);
  hasNetwork = true;
  runDevice(a, b, app, groups);
  runDevice(b, a, app, groups);
  for (const device of [a, b]) await waitFor(device.id + " startup", () => request(device, "/v1/health").nodeId === device.id);

  const membership = signedCommit(1, null, [a, b].map((device) => ({ kind: "add", principalId: device.principal, deviceId: device.id })));
  const membershipPath = "/v1/groups/membership";
  const inspectionPath = membershipPath + "?groupId=" + encodeURIComponent(groupId);
  assert.equal(request(a, membershipPath, { ...membership, signature: "forged" }, 409).reason, "invalid-signature");
  assert.equal(post(a, "missing-roster", 409).error.code, "GROUP_HEAD_REQUIRED");
  for (const device of [a, b]) assert.equal(request(device, membershipPath, membership).headHash, membership.commitHash);
  assert.equal(post(a, "wrong-author", 403, b.principal).error.code, "GROUP_POST_INVALID");

  const initial = post(a, "first");
  const reply = post(b, "reply");
  await confirmed(a, initial.eventId);
  await confirmed(b, reply.eventId);
  assert.equal(inbox(b, initial.eventId)[0]?.originPeerId, a.id);
  assert.equal(inbox(a, reply.eventId)[0]?.originPeerId, b.id);
  assert.equal(post(a, "first").eventId, initial.eventId);
  request(b, "/v1/receipts", { eventId: initial.eventId, state: "read", deviceId: b.id });
  assert.deepEqual(inbox(a, initial.eventId)[0].facts.devices, []);
  console.log("Paired group delivery passed with signed roster, both directions, stable command ID, and private read state");

  const checkpoint = sync(b).nextCursor;
  docker("network", "disconnect", lab, b.name);
  const partitioned = post(a, "partition-and-crash");
  await waitFor("outbox retry across a network partition", () => outbox(a, partitioned.eventId)?.status === "retry_wait");
  assert.equal(inbox(b, partitioned.eventId).length, 0);
  const reconnectStart = performance.now();
  docker("network", "connect", lab, b.name);
  await waitFor("receiver commit after reconnect", () => inbox(b, partitioned.eventId).length === 1);
  assert.equal(outbox(a, partitioned.eventId).status, "sending");
  docker("kill", "--signal", "KILL", b.name);
  assert.notEqual(outbox(a, partitioned.eventId).status, "confirmed");
  docker("start", b.name);
  const recovered = await confirmed(a, partitioned.eventId);
  assert.ok(recovered.attempts >= 3);
  assert.equal(request(b, inspectionPath).headHash, membership.commitHash);
  assert.deepEqual(sync(b, checkpoint).events.map((event) => event.eventId), [partitioned.eventId]);
  assert.equal(inbox(b, partitioned.eventId).length, 1);
  console.log("Network partition and crash after commit converged in " + Math.round(performance.now() - reconnectStart)
    + " ms after reconnection with " + recovered.attempts + " delivery attempts");

  docker("pause", b.name);
  paused = b;
  const asleep = post(a, "paused-device");
  await waitFor("outbox retry with a paused recipient", () => outbox(a, asleep.eventId)?.status === "retry_wait");
  const resumeStart = performance.now();
  docker("unpause", b.name);
  paused = undefined;
  await confirmed(a, asleep.eventId);
  assert.equal(inbox(b, asleep.eventId).length, 1);
  console.log("Paused recipient converged in " + Math.round(performance.now() - resumeStart) + " ms after resuming");

  docker("rm", "-f", b.name);
  containers.delete(b);
  runDevice(b, a, app, groups, false);
  await waitFor("HTTPS-only recipient startup", () => request(b, "/v1/health").nodeId === b.id);
  const fallback = post(a, "https-only-recipient");
  await confirmed(a, fallback.eventId);
  assert.equal(inbox(b, fallback.eventId).length, 1);
  console.log("Group delivery reached the HTTPS-only recipient");

  docker("network", "disconnect", lab, b.name);
  const revoked = post(a, "revoked-before-retry");
  const removal = signedCommit(2, membership.commitHash, [{ kind: "remove", principalId: b.principal, deviceId: b.id }]);
  assert.equal(request(a, membershipPath, removal).headHash, removal.commitHash);
  await waitFor("queued post stopped after removal", () => outbox(a, revoked.eventId)?.status === "rejected");
  docker("network", "connect", lab, b.name);
  assert.equal(inbox(b, revoked.eventId).length, 0);
  assert.equal(post(a, "new-post-after-removal", 409).error.code, "GROUP_PAIR_REQUIRED");
  assert.equal(post(a, "revoked-before-retry").duplicate, true);
  console.log("Observed member removal stopped pending delivery and prevented a new group post");
} catch (error) {
  for (const device of containers) {
    try { console.error(docker("logs", device.name)); } catch { /* Preserve the original failure. */ }
  }
  throw error;
} finally {
  if (paused) docker("unpause", paused.name);
  if (containers.size > 0) docker("rm", "-f", ...Array.from(containers, (device) => device.name));
  if (hasNetwork) docker("network", "rm", lab);
  rmSync(work, { recursive: true, force: true });
}
