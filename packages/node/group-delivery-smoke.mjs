import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { canonicalUnsignedCommitBytes } from "@dsh-linko/group";
import { readGroupProfiles } from "./dist/group-membership.js";
import { NodeStore } from "./dist/store.js";

const fanout = process.argv.includes("--fanout");
const catchup = process.argv.includes("--catchup");
const discovery = process.argv.includes("--discovery");
const routed = process.argv.includes("--routed");
const scaleIndex = process.argv.indexOf("--scale");
const scale = scaleIndex < 0 ? undefined : Number(process.argv[scaleIndex + 1]);
if (scale !== undefined && ![2, 50, 200, 500].includes(scale)) {
  throw new Error("expected a 2, 50, 200, or 500 participant profile");
}
const work = mkdtempSync(join(tmpdir(), "linko-group-delivery-"));
const lab = "linko-group-" + randomBytes(6).toString("hex");
const otherLab = lab + "-other";
const image = process.env.LINKO_TEST_NODE_IMAGE ?? "node:24.22.3-bookworm-slim";
const a = { name: lab + "-a", id: "device-a", principal: "person:a" };
const b = { name: lab + "-b", id: "device-b", principal: "person:b" };
const c = { name: lab + "-c", id: "device-c", principal: "person:c" };
const devices = scale === undefined ? (fanout || catchup || discovery || routed ? [a, b, c] : [a, b]) : [a, b];
for (let index = devices.length; scale !== undefined && index < scale; index += 1) {
  devices.push({ name: lab + "-" + index, id: "device-" + index, principal: "person:" + index });
}
const groupId = scale !== undefined ? "group:docker-scale-fixture" : fanout ? "group:fanout-fixture" : "group:pair-fixture";
const membershipPath = "/v1/groups/membership";
const inspectionPath = membershipPath + "?groupId=" + encodeURIComponent(groupId);
const signer = { principalId: "person:authority", deviceId: "device-authority" };
const authority = generateKeyPairSync("ed25519");
const pairingSecrets = new Map();
const containers = new Set();
const networks = [];
const execDocker = promisify(execFile);
let paused;
let discoveryBridge = lab;
let secondBridge = otherLab;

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
  if (discovery || routed) cpSync(buildDiscoveryHelper(), join(app, "linko-discovery"));
  return app;
}

function buildDiscoveryHelper() {
  const architectures = { x64: "x86_64", arm64: "aarch64" };
  const cpu = architectures[process.arch];
  if (process.platform !== "linux" || !cpu) throw new Error("Docker discovery smoke expects Linux x64 or arm64");
  const target = cpu + "-unknown-linux-musl";
  const root = join(import.meta.dirname, "../../native/discovery");
  execFileSync("cargo", ["build", "--locked", "--release", "--manifest-path", join(root, "Cargo.toml"),
    "--target-dir", join(root, "target"), "--target", target], { stdio: "inherit" });
  return join(root, "target", target, "release", "linko-discovery");
}

function pairingSecret(device, peer) {
  const pair = [device.id, peer.id].sort().join(":");
  if (!pairingSecrets.has(pair)) pairingSecrets.set(pair, randomBytes(32).toString("hex"));
  return pairingSecrets.get(pair);
}

function runDevice(device, peers, app, groups, { peerWss = true, commits = [], bridge, rendezvousDns } = {}) {
  ownFile(join(device.directory, "groups.json"), JSON.stringify({ groups }));
  ownFile(join(device.directory, "peers.json"), JSON.stringify({ peers: peers.map((peer) => ({
    peerId: peer.id, label: peer.id, endpoint: "https://" + (peer.address ?? peer.name) + ":8788",
    certSha256: peer.fingerprint, bearerSecret: pairingSecret(device, peer),
  })) }));
  if (commits.length > 0) {
    const store = new NodeStore({
      dbPath: join(device.directory, "node.sqlite"), nodeId: device.id,
      groupProfiles: readGroupProfiles(join(device.directory, "groups.json")),
    });
    try {
      for (const commit of commits) assert.equal(store.groups.import(commit).kind, "applied");
    } finally { store.close(); }
  }
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const bridges = [bridge ?? (discovery && device === c ? secondBridge : discoveryBridge)];
  if (discovery && device === a) bridges.push(secondBridge);
  docker("create", "--name", device.name, ...bridges.flatMap((bridge) => ["--network", bridge]), "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    ...(uid === undefined || gid === undefined ? [] : ["--user", uid + ":" + gid]),
    "--mount", "type=bind,source=" + app + ",target=/app,readonly",
    "--mount", "type=bind,source=" + device.directory + ",target=/data",
    "-e", "LINKO_DB=/data/node.sqlite", "-e", "LINKO_NODE_ID=" + device.id,
    "-e", "LINKO_PEERS_FILE=/data/peers.json", "-e", "LINKO_GROUPS_FILE=/data/groups.json",
    "-e", "LINKO_GROUP_SIGNING_KEY=/data/device.key", "-e", "LINKO_TLS_KEY=/data/tls.key",
    "-e", "LINKO_TLS_CERT=/data/tls.crt", "-e", "LINKO_TEST_PEER_ACK_DELAY_MS=" + (fanout || catchup || routed || scale !== undefined ? 0 : 2500),
    "-e", "LINKO_PEER_WSS=" + Number(peerWss),
    ...(discovery || routed ? ["-e", "LINKO_DISCOVERY_INTERFACE=eth0", "-e", "LINKO_DISCOVERY_HELPER=/app/linko-discovery"] : []),
    ...(rendezvousDns ? ["-e", "LINKO_RENDEZVOUS_DNS=" + rendezvousDns, "-e", "LINKO_RENDEZVOUS_DOMAIN=mesh.test."] : []),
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

function requestMembership(device, source, cursor) {
  const code = `
    import { readFileSync } from "node:fs";
    import { GROUP_COMMITS_PATH, postPairedJson } from "/app/dist/peer-transport.js";
    const [sourceId, cursor] = process.argv.slice(1);
    const { peers } = JSON.parse(readFileSync("/data/peers.json", "utf8"));
    const source = peers.find(({ peerId }) => peerId === sourceId);
    try {
      const page = await postPairedJson(source, GROUP_COMMITS_PATH, JSON.parse(cursor), AbortSignal.timeout(3000));
      console.log(JSON.stringify({ hashes: page.commits.map(({ commitHash }) => commitHash) }));
    } catch (error) {
      console.log(JSON.stringify({ error: error.message }));
    }
  `;
  return JSON.parse(docker("exec", device.name, "node", "--input-type=module", "-e", code,
    "--", source.id, JSON.stringify(cursor)));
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
      policy: { requiresApproval: false, ...(scale === undefined ? {} : { fanoutLimit: scale - 1 }) },
    },
  }, expected);
}

function eventJobs(device, eventId) {
  return request(device, "/v1/outbox?eventId=" + encodeURIComponent(eventId)).items;
}

function outbox(device, eventId, peerId) {
  const items = eventJobs(device, eventId);
  return peerId === undefined ? items[0] : items.find((item) => item.peerId === peerId);
}

function inbox(device, eventId) {
  return request(device, "/v1/inbox").events.filter((event) => event.eventId === eventId);
}

function sync(device, cursor) {
  const query = cursor === undefined ? "" : "?cursor=" + encodeURIComponent(cursor);
  return request(device, "/v1/sync" + query);
}

async function confirmed(device, eventId, peerId) {
  return waitFor("durable confirmation for " + (peerId ?? device.id), () => {
    const item = outbox(device, eventId, peerId);
    return item?.status === "confirmed" ? item : undefined;
  });
}

async function testPair(app, groups, membership) {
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
  runDevice(b, [a], app, groups, { peerWss: false });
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
}

async function testFanout() {
  const warmup = post(a, "warmup");
  await confirmed(a, warmup.eventId, b.id);
  await confirmed(a, warmup.eventId, c.id);
  const pausedCheckpoint = sync(b).nextCursor;
  const onlineCheckpoint = sync(c).nextCursor;

  // Pause the first queued recipient with a live session. The second
  // recipient must confirm while the first attempt is still outstanding.
  docker("pause", b.name);
  paused = b;
  const pending = post(a, "offline-recipient");
  const online = await confirmed(a, pending.eventId, c.id);
  assert.equal(online.attempts, 1);
  const stalled = outbox(a, pending.eventId, b.id);
  assert.equal(stalled.status, "sending");
  assert.equal(stalled.attempts, 1);
  assert.equal(inbox(a, pending.eventId)[0].facts.outbound, "sending");
  const delivered = sync(c, onlineCheckpoint);
  assert.deepEqual(delivered.events.map((event) => event.eventId), [pending.eventId]);
  console.log("Three-node group delivery confirmed the online recipient while another attempt was still in flight");

  docker("kill", "--signal", "KILL", a.name);
  docker("start", a.name);
  await waitFor("sender restart", () => request(a, "/v1/health").nodeId === a.id);
  assert.deepEqual(outbox(a, pending.eventId, c.id), online);
  const retry = post(a, "offline-recipient");
  assert.equal(retry.duplicate, true);
  assert.equal(retry.eventId, pending.eventId);

  docker("unpause", b.name);
  paused = undefined;
  const recovered = await confirmed(a, pending.eventId, b.id);
  assert.ok(recovered.attempts >= 2);
  assert.deepEqual(outbox(a, pending.eventId, c.id), online);
  assert.equal(eventJobs(a, pending.eventId).length, 2);
  assert.equal(inbox(a, pending.eventId)[0].facts.outbound, "confirmed");
  assert.deepEqual(sync(b, pausedCheckpoint).events.map((event) => event.eventId), [pending.eventId]);
  assert.deepEqual(sync(c, delivered.nextCursor).events, []);
  assert.equal(inbox(b, pending.eventId).length, 1);
  assert.equal(inbox(c, pending.eventId).length, 1);
  console.log("Sender restart retried only the unconfirmed recipient and both inboxes kept one copy of the same event");
}

async function testCatchup(membership) {
  for (const device of [b, c]) {
    await waitFor("signed bootstrap at " + device.id, () => request(device, inspectionPath).headHash === membership.commitHash);
  }
  docker("network", "disconnect", lab, b.name);
  const removed = signedCommit(2, membership.commitHash, [{ kind: "remove", principalId: c.principal, deviceId: c.id }]);
  const restored = signedCommit(3, removed.commitHash, [{ kind: "add", principalId: c.principal, deviceId: c.id }]);
  request(a, membershipPath, removed);
  request(a, membershipPath, restored);
  assert.equal(request(b, inspectionPath).headHash, membership.commitHash);
  docker("network", "connect", lab, b.name);
  for (const device of [b, c]) {
    await waitFor("missing signed commits at " + device.id, () => request(device, inspectionPath).headHash === restored.commitHash);
  }
  docker("kill", "--signal", "KILL", b.name);
  docker("start", b.name);
  await waitFor("durable caught-up head", () => request(b, inspectionPath).headHash === restored.commitHash);

  const sent = post(a, "after-member-catchup");
  for (const device of [b, c]) {
    await confirmed(a, sent.eventId, device.id);
    assert.equal(inbox(device, sent.eventId).length, 1);
  }
  console.log("Three nodes bootstrapped signed membership, recovered two missing commits after a network cut, and delivered at the restored head");

  const cursor = { groupId, sequence: 0, headHash: null };
  assert.deepEqual(requestMembership(b, a, cursor), { hashes: [membership.commitHash, removed.commitHash, restored.commitHash] });
  const revoked = signedCommit(4, restored.commitHash, [{ kind: "remove", principalId: b.principal, deviceId: b.id }]);
  assert.equal(request(a, membershipPath, revoked).headHash, revoked.commitHash);
  assert.deepEqual(requestMembership(b, a, cursor), { error: "peer returned 404" });
  assert.equal(request(b, inspectionPath).headHash, restored.commitHash);
  await waitFor("remaining recipient applies revocation", () => request(c, inspectionPath).headHash === revoked.commitHash);
  const afterRevocation = post(a, "after-member-revocation");
  await confirmed(a, afterRevocation.eventId, c.id);
  assert.deepEqual(eventJobs(a, afterRevocation.eventId).map((item) => item.peerId), [c.id]);
  assert.equal(inbox(c, afterRevocation.eventId).length, 1);
  assert.deepEqual(inbox(b, afterRevocation.eventId), []);
  console.log("An authenticated removed device lost access to signed history and new delivery while the remaining member caught up");
}

function addressOn(device, bridge) {
  return docker("inspect", "--format", "{{(index .NetworkSettings.Networks " + JSON.stringify(bridge) + ").IPAddress}}", device.name);
}

function selectDiscoveryBridge() {
  const address = docker("exec", a.name, "node", "--input-type=module", "-e", `
    import { networkInterfaces } from "node:os";
    console.log(networkInterfaces().eth0.find((entry) => entry.family === "IPv4").address);
  `);
  if (address === addressOn(a, secondBridge)) [discoveryBridge, secondBridge] = [secondBridge, discoveryBridge];
  assert.equal(address, addressOn(a, discoveryBridge), "eth0 must attach to one of the fixture bridges");
}

async function testDiscovery() {
  const addresses = [a, b].map((device) => addressOn(device, discoveryBridge));
  const otherAddress = addressOn(a, secondBridge);
  assert.ok(otherAddress && otherAddress !== addresses[0]);
  docker("exec", c.name, "node", "--input-type=module", "-e", `
    import { connect } from "node:net";
    import { once } from "node:events";
    const socket = connect(8788, process.argv[1]);
    try { await once(socket, "connect", { signal: AbortSignal.timeout(3000) }); }
    finally { socket.destroy(); }
  `, "--", otherAddress);
  await waitFor("mDNS active on the second bridge", () => request(c, "/v1/discovery").active);
  for (const [index, device] of [a, b].entries()) {
    const endpoint = "https://" + addresses[1 - index] + ":8788";
    const discovered = await waitFor("multicast hint at " + device.id, () => {
      const result = request(device, "/v1/discovery");
      return result.active && result.hints.find((hint) => hint.endpoint === endpoint);
    });
    assert.equal(discovered.version, "1");
    assert.deepEqual(request(device, "/v1/discovery").hints.map((hint) => hint.endpoint), [endpoint]);
    assert.deepEqual(request(device, "/v1/peers").peers, []);
    const forgedSend = request(device, "/v1/send", {
      peerId: endpoint, clientId: "discovery", commandId: "still-unpaired", envelope: {},
    }, 404);
    assert.equal(forgedSend.error.code, "PEER_NOT_FOUND");
  }
  assert.deepEqual(request(c, "/v1/discovery"), { active: true, hints: [] });
  assert.deepEqual(request(c, "/v1/peers").peers, []);
  docker("stop", "--time", "5", b.name);
  await waitFor("goodbye removes the stopped peer", () => request(a, "/v1/discovery").hints.length === 0);
  console.log("Rust discovery helpers exchanged hints on the selected bridge, excluded a reachable second bridge, and removed a stopped peer");
}

const routerImage = "busybox:1.37.0@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
const dnsImage = "coredns/coredns:1.15.0@sha256:0a9d8c8ddf34347eb59aad9a8784f0710de88d6d112726d11d271f9bc6daca26";

function addRoute(device, destinationBridge, gateway) {
  const subnet = docker("network", "inspect", "--format", "{{(index .IPAM.Config 0).Subnet}}", destinationBridge);
  docker("run", "--rm", "--network", "container:" + device.name, "--cap-drop", "ALL", "--cap-add", "NET_ADMIN",
    "--security-opt", "no-new-privileges", routerImage, "ip", "route", "add", subnet, "via", gateway);
}

function startRendezvousDns(address) {
  const directory = join(work, "dns");
  mkdirSync(directory);
  ownFile(join(directory, "Corefile"), "mesh.test:1053 {\n  file /zones/mesh.zone\n}\n");
  ownFile(join(directory, "mesh.zone"), [
    "$ORIGIN mesh.test.", "$TTL 15", "@ IN SOA ns hostmaster (1 60 60 60 15)", "@ IN NS ns",
    "ns IN A " + address, "node IN A " + address,
    "_linko._tcp IN PTR primary._linko._tcp", "_linko._tcp IN PTR duplicate._linko._tcp",
    "primary._linko._tcp IN SRV 0 0 8788 node", 'primary._linko._tcp IN TXT "v=1"',
    "duplicate._linko._tcp IN SRV 0 0 8788 node", 'duplicate._linko._tcp IN TXT "v=1"', "",
  ].join("\n"));
  const dns = { name: lab + "-dns" };
  docker("create", "--name", dns.name, "--network", otherLab, "--cap-drop", "ALL", "--cap-add", "NET_BIND_SERVICE",
    "--security-opt", "no-new-privileges", "--user", process.getuid() + ":" + process.getgid(),
    "--mount", "type=bind,source=" + directory + ",target=/zones,readonly", dnsImage, "-conf", "/zones/Corefile");
  containers.add(dns);
  docker("start", dns.name);
  return dns;
}

async function testRouted(app, groups) {
  const router = { name: lab + "-router" };
  docker("create", "--name", router.name, "--network", lab, "--network", otherLab, "--cap-drop", "ALL",
    "--cap-add", "NET_ADMIN", "--security-opt", "no-new-privileges", "--sysctl", "net.ipv4.ip_forward=1",
    routerImage, "sleep", "300");
  containers.add(router);
  docker("start", router.name);
  const frontGateway = addressOn(router, lab);
  const backGateway = addressOn(router, otherLab);

  const membership = signedCommit(1, null, [a, b].map((device) => ({ kind: "add", principalId: device.principal, deviceId: device.id })));
  runDevice(b, [a], app, groups, { bridge: otherLab, commits: [membership] });
  addRoute(b, lab, backGateway);
  b.address = addressOn(b, otherLab);
  const dns = startRendezvousDns(b.address);
  addRoute(dns, lab, backGateway);
  runDevice(c, [], app, [], { bridge: lab });
  runDevice(a, [b], app, groups, { bridge: lab, commits: [membership], rendezvousDns: addressOn(dns, otherLab) + ":1053" });
  addRoute(a, otherLab, frontGateway);

  const bEndpoint = "https://" + b.address + ":8788";
  const cEndpoint = "https://" + addressOn(c, lab) + ":8788";
  const discoveryAt = (device) => request(device, "/v1/discovery");
  const rendezvousReady = () => {
    const result = discoveryAt(a).rendezvous;
    return result.active && result.hints.length > 0 && result;
  };
  const local = await waitFor("mDNS on the reader subnet", () => {
    const result = discoveryAt(a);
    return result.active && result.hints.some(({ endpoint }) => endpoint === cEndpoint) && result.hints;
  });
  assert.deepEqual(local.map(({ endpoint }) => endpoint), [cEndpoint]);
  await waitFor("mDNS on the recipient subnet", () => discoveryAt(b).active);
  assert.deepEqual(discoveryAt(b).hints, []);
  const hint = await waitFor("routed DNS hints", rendezvousReady, 50_000);
  assert.deepEqual(hint.hints.map(({ endpoint }) => endpoint), [bEndpoint]);
  const peers = request(a, "/v1/peers").peers;
  assert.deepEqual(peers.map(({ peerId }) => peerId), [b.id]);

  docker("pause", dns.name);
  paused = dns;
  const dnsLostAt = performance.now();
  await waitFor("rendezvous hint expiry", () => discoveryAt(a).rendezvous.hints.length === 0, 20_000);
  const dnsExpiryMs = Math.round(performance.now() - dnsLostAt);
  await waitFor("resolver reported unavailable", () => !discoveryAt(a).rendezvous.active, 42_000);
  assert.deepEqual(discoveryAt(a).hints.map(({ endpoint }) => endpoint), [cEndpoint]);
  const sent = post(a, "routed-without-dns");
  await confirmed(a, sent.eventId, b.id);
  assert.equal(inbox(b, sent.eventId).length, 1);
  const dnsRestoredAt = performance.now();
  docker("unpause", dns.name);
  paused = undefined;
  const restored = await waitFor("DNS hints after resume", rendezvousReady, 45_000);
  const dnsRecoveryMs = Math.round(performance.now() - dnsRestoredAt);
  assert.deepEqual(restored.hints.map(({ endpoint }) => endpoint), [bEndpoint]);
  assert.deepEqual(request(a, "/v1/peers").peers, peers);

  const checkpoint = sync(b).nextCursor;
  docker("exec", router.name, "ip", "route", "add", "blackhole", b.address + "/32");
  const blocked = post(a, "routed-blackhole");
  await waitFor("retry while the router drops traffic", () => outbox(a, blocked.eventId, b.id)?.status === "retry_wait");
  assert.deepEqual(sync(b, checkpoint).events, []);
  const routeRestoredAt = performance.now();
  docker("exec", router.name, "ip", "route", "del", "blackhole", b.address + "/32");
  const confirmedJob = await confirmed(a, blocked.eventId, b.id);
  const routeRecoveryMs = Math.round(performance.now() - routeRestoredAt);
  assert.ok(confirmedJob.attempts >= 2);
  assert.deepEqual(sync(b, checkpoint).events.map(({ eventId }) => eventId), [blocked.eventId]);
  assert.equal(inbox(b, blocked.eventId).length, 1);
  console.log(JSON.stringify({ dnsExpiryMs, dnsRecoveryMs, routeRecoveryMs, routeDeliveryAttempts: confirmedJob.attempts,
    localMdnsHints: local.length, routedDnsHints: hint.hints.length, pairedPeers: peers.length }));
}

async function networkCounters() {
  const counters = [];
  for (let start = 0; start < devices.length; start += 16) {
    const batch = await Promise.allSettled(devices.slice(start, start + 16).map(async (device) => {
      const { stdout } = await execDocker("docker", ["exec", device.name, "cat",
        "/sys/class/net/eth0/statistics/rx_bytes", "/sys/class/net/eth0/statistics/tx_bytes", "/proc/net/snmp"],
      { encoding: "utf8", timeout: 10_000 });
      const [rx, tx, ...snmp] = stdout.trim().split("\n");
      const [labels, values] = snmp.filter((line) => line.startsWith("Tcp:")).map((line) => line.trim().split(/\s+/));
      const passiveOpens = Number(values[labels.indexOf("PassiveOpens")]);
      const metrics = { rxBytes: Number(rx), txBytes: Number(tx), passiveOpens };
      assert.ok(Object.values(metrics).every((value) => Number.isSafeInteger(value) && value >= 0), device.id);
      return metrics;
    }));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      counters.push(result.value);
    }
  }
  return counters;
}

async function testScale() {
  const recipients = devices.slice(1);
  const source = new DatabaseSync(join(a.directory, "node.sqlite"), { readOnly: true, timeout: 1000 });
  const outboxRows = source.prepare(`
    SELECT peer_id, status, attempts, created_at, updated_at FROM outbox WHERE event_id = ? ORDER BY peer_id
  `);
  const seenEvents = [];
  const peaks = { active: 0, deferred: 0, sending: 0 };
  const sample = (eventId) => {
    const jobs = outboxRows.all(eventId);
    const active = jobs.filter(({ status }) => ["queued", "sending", "retry_wait"].includes(status)).length;
    const deferred = jobs.filter(({ status }) => status === "deferred").length;
    const sending = jobs.filter(({ status }) => status === "sending").length;
    peaks.active = Math.max(peaks.active, active);
    peaks.deferred = Math.max(peaks.deferred, deferred);
    peaks.sending = Math.max(peaks.sending, sending);
    return jobs;
  };
  const waitForAll = (eventId) => waitFor("all group receipts", () => {
    const rows = sample(eventId);
    return rows.length === recipients.length && rows.every(({ status }) => status === "confirmed") && rows;
  }, 60_000);
  try {
    const before = await networkCounters();
    const { eventId } = post(a, "docker-scale");
    seenEvents.push(eventId);
    const jobs = await waitForAll(eventId);
    const elapsed = jobs.map((job) => Date.parse(job.updated_at) - Date.parse(job.created_at)).sort((left, right) => left - right);
    assert.ok(elapsed.every((value) => Number.isFinite(value) && value >= 0));
    const after = await networkCounters();
    const deltas = after.map((entry, index) => ({
      rxBytes: entry.rxBytes - before[index].rxBytes,
      txBytes: entry.txBytes - before[index].txBytes,
      passiveOpens: entry.passiveOpens - before[index].passiveOpens,
    }));
    assert.ok(deltas.every((entry) => Object.values(entry).every((value) => value >= 0)));
    const recipientTcpOpens = deltas.slice(1).reduce((sum, entry) => sum + entry.passiveOpens, 0);
    assert.ok(recipientTcpOpens >= recipients.length);
    assert.ok(peaks.active <= 128 && peaks.sending <= 4);
    if (recipients.length > 128) assert.ok(peaks.deferred > 0);
    console.log(JSON.stringify({
      participants: devices.length, recipientsConfirmed: jobs.length,
      p95ReceiptMs: elapsed[Math.ceil(elapsed.length * 0.95) - 1], elapsedMs: elapsed.at(-1),
      peakActive: peaks.active, peakDeferred: peaks.deferred, peakSending: peaks.sending,
      deliveryAttempts: jobs.reduce((sum, job) => sum + job.attempts, 0), recipientTcpOpens,
      senderRxBytes: deltas[0].rxBytes, senderTxBytes: deltas[0].txBytes,
      recipientRxBytes: deltas.slice(1).reduce((sum, entry) => sum + entry.rxBytes, 0),
      recipientTxBytes: deltas.slice(1).reduce((sum, entry) => sum + entry.txBytes, 0),
    }));

    if (scale === 200) {
      const interrupted = post(a, "docker-scale-restart");
      seenEvents.push(interrupted.eventId);
      const settled = await waitFor("a confirmed job alongside deferred work", () => {
        const rows = sample(interrupted.eventId);
        return rows.some(({ status }) => status === "deferred") && rows.find(({ status }) => status === "confirmed");
      });
      const restartStarted = performance.now();
      docker("kill", "--signal", "KILL", a.name);
      docker("start", a.name);
      const recovered = await waitForAll(interrupted.eventId);
      assert.deepEqual(recovered.find((job) => job.peer_id === settled.peer_id), settled);
      console.log(JSON.stringify({ participants: devices.length, restartRecoveryMs: Math.round(performance.now() - restartStarted),
        recipientsConfirmed: recovered.length }));
    }

    for (const recipient of recipients) {
      const database = new DatabaseSync(join(recipient.directory, "node.sqlite"), { readOnly: true, timeout: 1000 });
      try {
        const inboxRows = database.prepare("SELECT event_id FROM inbox ORDER BY delivered_at").all();
        assert.deepEqual(inboxRows.map((row) => row.event_id), seenEvents, recipient.id);
      } finally { database.close(); }
    }
  } finally { source.close(); }
}

try {
  const app = stageApplication();
  for (const device of devices) prepareDevice(device);
  const groups = [{
    groupId,
    authority: { ...signer, publicKey: authority.publicKey.export({ type: "spki", format: "pem" }) },
    deviceKeys: Object.fromEntries(devices.map((device) => [device.id, device.publicKey])),
  }];
  for (const bridge of discovery || routed ? [lab, otherLab] : [lab]) {
    docker("network", "create", "--internal", bridge);
    networks.push(bridge);
  }
  const commits = [];
  if (scale !== undefined) {
    for (let offset = 0; offset < devices.length; offset += 250) {
      const operations = devices.slice(offset, offset + 250).map((device) => ({ kind: "add", principalId: device.principal, deviceId: device.id }));
      commits.push(signedCommit(commits.length + 1, commits.at(-1)?.commitHash ?? null, operations));
    }
  }
  const standardDevices = routed ? [] : devices;
  for (const device of standardDevices) {
    const peers = discovery ? [] : scale !== undefined && device !== a ? [a] : devices.filter((peer) => peer !== device);
    const profiles = catchup && device !== a
      ? groups.map((group) => ({ ...group, membershipSourcePeerId: a.id }))
      : groups;
    runDevice(device, peers, app, discovery ? [] : profiles, { peerWss: scale === undefined, commits });
    if (discovery && device === a) selectDiscoveryBridge();
  }
  for (const device of standardDevices) await waitFor(device.id + " startup", () => request(device, "/v1/health").nodeId === device.id);

  if (routed) {
    await testRouted(app, groups);
  } else if (scale !== undefined) {
    await testScale();
  } else if (discovery) {
    await testDiscovery();
  } else {
    assert.deepEqual(request(a, "/v1/discovery"), { active: false, hints: [] });
    const membership = signedCommit(1, null, devices.map((device) => ({ kind: "add", principalId: device.principal, deviceId: device.id })));
    assert.equal(request(a, membershipPath, { ...membership, signature: "forged" }, 409).reason, "invalid-signature");
    assert.equal(post(a, "missing-roster", 409).error.code, "GROUP_HEAD_REQUIRED");
    for (const device of catchup ? [a] : devices) assert.equal(request(device, membershipPath, membership).headHash, membership.commitHash);
    assert.equal(post(a, "wrong-author", 403, b.principal).error.code, "GROUP_POST_INVALID");

    if (catchup) await testCatchup(membership);
    else if (fanout) await testFanout();
    else await testPair(app, groups, membership);
  }
} catch (error) {
  for (const device of scale === undefined ? containers : [...containers].slice(0, 3)) {
    try { console.error(docker("logs", device.name)); } catch { /* Preserve the original failure. */ }
  }
  throw error;
} finally {
  if (paused) docker("unpause", paused.name);
  if (containers.size > 0) docker("rm", "-f", ...Array.from(containers, (device) => device.name));
  for (const bridge of networks) docker("network", "rm", bridge);
  rmSync(work, { recursive: true, force: true });
}
