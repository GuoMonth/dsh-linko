import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalUnsignedCommitBytes } from "@dsh-linko/group";
import { DIRECT_DELIVERY_PATH, GROUP_COMMITS_PATH, MLS_BOOTSTRAP_PATH, MLS_MAILBOX_PATH, MLS_REJOIN_PATH, MLS_REMOVAL_PATH, postPairedJson } from "./dist/peer-transport.js";
import { fetchEnvelopes, openProtectedPost } from "../web/dist/api.js";
import { peerGate } from "./smoke-peer-gate.mjs";

const working = mkdtempSync(join(tmpdir(), "linko-mls-smoke-"));
const helper = join(import.meta.dirname, "../../native/mls/target/debug/linko-mls");
const keyring = process.argv.includes("--keyring");
const automatic = !process.argv.includes("--manual") && !keyring;
const automaticRejoin = process.argv.includes("--auto-rejoin");
const automaticBootstrap = process.argv.includes("--auto-bootstrap");
const groupId = "group:protected-fixture";
const signer = { principalId: "person:authority", deviceId: "device-authority" };
const authority = generateKeyPairSync("ed25519");
const replacementLabels = automaticRejoin ? ["b-recovered", "c-v2", "c-v3", "c-v4", "c-v5", "c-v6", "c-v7"] : [];
const devices = ["a", "b", "c", "c-new", ...replacementLabels].map((label) => ({
  id: "device-" + label, principal: "person:" + (label.split("-")[0]), directory: join(working, label),
  keys: generateKeyPairSync("ed25519"),
}));
const [a, b, c, fresh, bRecovered, ...replacements] = devices;
const initialDevices = [a, b, c];
const relay = { id: "device-mailbox", directory: join(working, "mailbox") };
const fixtureNodes = automaticBootstrap ? [...devices, relay] : devices;

function ownFile(path, value) {
  writeFileSync(path, value, { mode: 0o600 });
}

function publicPem(keys) {
  return keys.publicKey.export({ type: "spki", format: "pem" });
}

function storeKeyringKey(device, entry) {
  execFileSync(process.env.LINKO_TEST_SECRET_TOOL ?? "secret-tool", [
    "store", "--label", "Linko isolated integration fixture",
    "application", "dsh-linko", "device", device.id, "entry", entry,
  ], { input: randomBytes(32).toString("base64url"), stdio: ["pipe", "ignore", "pipe"], timeout: 5000 });
}

function prepare(device) {
  mkdirSync(device.directory, { mode: 0o700 });
  if (device !== relay) {
    device.state = join(device.directory, device === fresh ? "mls state #?" : "mls");
    mkdirSync(device.state, { mode: 0o700 });
  }
  device.db = join(device.directory, "node.sqlite");
  if (keyring && device === b) {
    assert.ok(process.env.LINKO_TEST_KEYRING_CONTROL && process.env.DBUS_SESSION_BUS_ADDRESS);
    device.stateKeyringEntry = "state";
    device.readKeyringEntry = "read";
    storeKeyringKey(device, device.stateKeyringEntry);
    storeKeyringKey(device, device.readKeyringEntry);
  } else if (device !== relay) {
    device.readKeyPath = join(device.directory, "read.key");
    ownFile(device.readKeyPath, randomBytes(32));
  }
  if (device === fresh || device === bRecovered) {
    device.stateKeyPath = join(device.directory, "state.key");
    ownFile(device.stateKeyPath, randomBytes(32));
  }
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ed25519", "-nodes", "-days", "1", "-subj", "/CN=" + device.id,
    "-keyout", join(device.directory, "tls.key"), "-out", join(device.directory, "tls.crt"),
  ], { stdio: "ignore" });
  device.pin = new X509Certificate(readFileSync(join(device.directory, "tls.crt"))).fingerprint256;
  if (device !== relay) ownFile(join(device.directory, "group.key"), device.keys.privateKey.export({ type: "pkcs8", format: "pem" }));
  ownFile(join(device.directory, "groups.json"), JSON.stringify({ groups: [{
    groupId,
    authority: { ...signer, publicKey: publicPem(authority) },
    deviceKeys: Object.fromEntries(devices.map((member) => [member.id, publicPem(member.keys)])),
    mlsCoordinatorDeviceId: a.id,
    ...(device === relay ? {} : {
      mlsBootstrapCatchup: automaticBootstrap,
      mlsRemovalCatchup: automatic,
      mlsRejoinCatchup: automaticRejoin,
      ...(device === a ? {} : { membershipSourcePeerId: a.id }),
    }),
  }] }));
}

async function start(device) {
  const file = (name) => join(device.directory, name);
  const child = spawn(process.execPath, [join(import.meta.dirname, "dist/cli.js")], {
    env: {
      LINKO_NODE_ID: device.id, LINKO_DB: device.db, LINKO_PORT: "0",
      LINKO_PEER_HOST: "127.0.0.1", LINKO_PEER_PORT: "0",
      LINKO_TLS_KEY: file("tls.key"), LINKO_TLS_CERT: file("tls.crt"),
      LINKO_PEERS_FILE: file("peers.json"), LINKO_GROUPS_FILE: file("groups.json"),
      ...(device === relay
        ? { LINKO_MLS_MAILBOX_HELPER: helper, LINKO_MLS_MAILBOX_GROUPS: groupId }
        : { LINKO_GROUP_SIGNING_KEY: file("group.key"), LINKO_MLS_HELPER: helper, LINKO_MLS_STATE_DIR: device.state }),
      ...(device.readKeyPath ? { LINKO_MLS_READ_KEY_FILE: device.readKeyPath } : {}),
      ...(device.stateKeyringEntry ? {
        LINKO_MLS_STATE_KEYRING_ENTRY: device.stateKeyringEntry,
        LINKO_MLS_READ_KEYRING_ENTRY: device.readKeyringEntry, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      } : {}),
      ...(device.stateKeyPath ? { LINKO_MLS_STATE_KEY_FILE: device.stateKeyPath } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  device.child = child;
  device.logs = "";
  device.base = undefined;
  child.stdout.on("data", (part) => {
    device.logs += part.toString();
    device.base = device.logs.match(/Linko local API listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  });
  child.stderr.on("data", (part) => { device.logs += part.toString(); });
  const port = await until("peer listener ready on " + device.id, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("node exited");
    return device.base && device.logs.match(/Linko peer listener on https:\/\/127\.0\.0\.1:(\d+)/)?.[1];
  });
  device.gate.setTarget(Number(port));
  device.gate.allow();
}

async function stop(device, signal = "SIGTERM") {
  device.gate?.block();
  const child = device.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit", { signal: AbortSignal.timeout(6000) });
  child.kill(signal);
  await closed;
}

async function until(label, check, { timeout = 15_000, interval = 50 } = {}) {
  const deadline = performance.now() + timeout;
  let lastError;
  while (performance.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { lastError = error; }
    await delay(interval);
  }
  throw new Error(label + " timed out", { cause: lastError });
}

async function request(device, path, input, status = 200) {
  const response = await fetch(device.base + path, {
    signal: AbortSignal.timeout(6000),
    ...(input === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
  });
  const result = await response.json();
  assert.equal(response.status, status, device.id + " " + path + " " + JSON.stringify(result));
  return result;
}

function membership(sequence, parentHash, operations) {
  const draft = { groupId, sequence, parentHash, signer, operations, commitHash: "pending", signature: "pending" };
  const bytes = Buffer.concat([Buffer.from("linko.group.membership.v1\0"), canonicalUnsignedCommitBytes(draft)]);
  return { ...draft, commitHash: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    signature: sign(null, bytes, authority.privateKey).toString("base64url") };
}

function initialRoster() {
  return membership(1, null, initialDevices.map((device) => ({ kind: "add", principalId: device.principal, deviceId: device.id })));
}

async function control(device, operation, head, input = {}, status = 200) {
  return request(device, "/v1/groups/mls", { groupId, headHash: head.commitHash, operation, ...input }, status);
}

function deliver(device, envelope, commandId, status = 202) {
  return request(device, "/v1/groups/send", { groupId, clientId: "mls-smoke", commandId, envelope }, status);
}

async function observeHead(device, head) {
  await until("signed roster at " + device.id, async () =>
    (await request(device, "/v1/groups/membership?groupId=" + encodeURIComponent(groupId))).headHash === head.commitHash);
}

function mlsStatus(device, eventId) {
  const query = eventId === undefined ? "groupId=" + encodeURIComponent(groupId) : "eventId=" + encodeURIComponent(eventId);
  return request(device, "/v1/groups/mls?" + query);
}

async function observeReady(device, head) {
  // Status uses the same helper as catch-up. Leave time for backoff when
  // a probe overlaps the worker on a slow runner.
  return until("MLS state ready on " + device.id, async () => {
    const status = await mlsStatus(device);
    return status.state === "ready" && status.headHash === head.commitHash;
  }, { timeout: 45_000, interval: 375 });
}

function pullRemoval(device, coordinator, head) {
  return pairedJson(device, coordinator, MLS_REMOVAL_PATH, { groupId, headHash: head.commitHash, sequence: head.sequence });
}

function pullBootstrap(device, source, head) {
  return pairedJson(device, source, MLS_BOOTSTRAP_PATH, { groupId, headHash: head.commitHash, sequence: head.sequence });
}

function pullRejoin(device, coordinator, head, keyPackage) {
  return pairedJson(device, coordinator, MLS_REJOIN_PATH,
    { groupId, headHash: head.commitHash, sequence: head.sequence, keyPackage });
}

function availableRejoin(device, coordinator, head, keyPackage) {
  return until(`MLS rejoin artifact for ${device.id} at sequence ${head.sequence}`,
    () => pullRejoin(device, coordinator, head, keyPackage), { interval: 375 });
}

function pairedJson(device, coordinator, path, body) {
  const { peers } = JSON.parse(readFileSync(join(device.directory, "peers.json"), "utf8"));
  const peer = peers.find(({ peerId }) => peerId === coordinator.id);
  return postPairedJson(peer, path, body, AbortSignal.timeout(4000));
}

async function confirmed(eventId, expectedPeers) {
  await until("outbox confirmation", async () => {
    const { items } = await request(a, "/v1/outbox?eventId=" + encodeURIComponent(eventId));
    return items.filter((item) => item.status === "confirmed").length === expectedPeers.length && items;
  });
  const { items } = await request(a, "/v1/outbox?eventId=" + encodeURIComponent(eventId));
  assert.deepEqual(items.map((item) => item.peerId), expectedPeers);
}

function native(device, head, roster, command, path = join(device.state, "mls.sqlite")) {
  const request = {
    groupId, sequence: head.sequence, headHash: head.commitHash, parentHash: head.parentHash, coordinator: a.id, deviceId: device.id,
    signingSeed: device.keys.privateKey.export({ format: "jwk" }).d,
    stateKey: device.stateKeyPath ? readFileSync(device.stateKeyPath).toString("base64url") : undefined,
    members: roster.map((member) => ({ deviceId: member.id, publicKey: member.keys.publicKey.export({ format: "jwk" }).x })),
    ...command,
  };
  return JSON.parse(execFileSync(helper, [path], { input: JSON.stringify(request), encoding: "utf8", timeout: 5000 }));
}

function nativeOpen(device, head, roster, envelope, eventId) {
  return native(device, head, roster, {
    operation: "open", sender: a.id, ciphertext: envelope.body.ciphertext, eventId,
    readKey: readFileSync(device.readKeyPath).toString("base64url"),
  });
}

function assertCiphertext(device, eventId, ciphertext, content, outbox = false) {
  const db = new DatabaseSync(device.db, { readOnly: true });
  try {
    const query = outbox ? "SELECT e.canonical_json FROM outbox JOIN events e USING(event_id) WHERE e.event_id = ?"
      : "SELECT canonical_json FROM events WHERE event_id = ?";
    const row = db.prepare(query).get(eventId);
    assert.equal(JSON.parse(row.canonical_json).body.ciphertext, ciphertext);
    for (const secret of Object.values(content)) assert.ok(!row.canonical_json.includes(secret));
  } finally { db.close(); }
}

async function loseOpenReply(device, eventId, content) {
  let observed;
  const input = { operation: "open", eventId };
  const proxy = createHttpServer(async (incoming, response) => {
    try {
      if (incoming.method === "GET") {
        const status = await mlsStatus(device, eventId);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(status));
        return;
      }
      observed = await request(device, "/v1/groups/mls", input);
      const bytes = Buffer.from(JSON.stringify(observed));
      response.writeHead(200, { "content-type": "application/json", "content-length": bytes.length });
      await new Promise((resolve, reject) => {
        response.write(bytes.subarray(0, Math.floor(bytes.length / 2)), (error) => error ? reject(error) : resolve());
      });
      response.destroy();
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    }
  });
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  try {
    assert.deepEqual(await openProtectedPost("http://127.0.0.1:" + proxy.address().port, eventId), { state: "retry" });
    assert.deepEqual(observed, { content });
  } finally { await new Promise((resolve) => proxy.close(resolve)); }
}

function cacheRow(device, eventId) {
  const db = new DatabaseSync(join(device.state, "mls.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT sealed FROM opened_messages WHERE event_id = ?").get(eventId);
  } finally { db.close(); }
}

async function verifyRetryableOpen(device, head, eventId, content) {
  const hiddenKey = device.readKeyPath + ".hidden";
  renameSync(device.readKeyPath, hiddenKey);
  try {
    const missing = await control(device, "open", head, { eventId }, 409);
    assert.equal(missing.error.code, "MLS_READ_KEY_UNAVAILABLE");
    assert.equal(cacheRow(device, eventId), undefined);
  } finally { renameSync(hiddenKey, device.readKeyPath); }

  const path = join(device.state, "mls.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TRIGGER test_cache_write_failure BEFORE INSERT ON opened_messages BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    const failed = await control(device, "open", head, { eventId }, 409);
    assert.equal(failed.error.reason, "storage_failed");
    assert.equal(cacheRow(device, eventId), undefined);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS test_cache_write_failure");
    db.close();
  }
  await loseOpenReply(device, eventId, content);
  assert.ok(cacheRow(device, eventId).sealed.length > 0);
  const database = readFileSync(path);
  for (const secret of Object.values(content)) assert.ok(!database.includes(secret));
  await stop(device, "SIGKILL");
  await start(device);

  const originalKey = readFileSync(device.readKeyPath);
  try {
    ownFile(device.readKeyPath, randomBytes(32));
    assert.equal((await control(device, "open", head, { eventId }, 409)).error.reason, "read_key_mismatch");
  } finally { ownFile(device.readKeyPath, originalKey); }
  assert.deepEqual(await control(device, "open", head, { eventId }), { content });
}

async function verifyEncryptedState(head) {
  const path = join(fresh.state, "mls.sqlite");
  const sealed = readFileSync(path);
  assert.notEqual(sealed.subarray(0, 16).toString("ascii"), "SQLite format 3\0");
  assert.throws(() => {
    const ordinary = new DatabaseSync(path, { readOnly: true });
    try { ordinary.prepare("SELECT name FROM sqlite_schema").all(); }
    finally { ordinary.close(); }
  });

  const hidden = fresh.stateKeyPath + ".hidden";
  renameSync(fresh.stateKeyPath, hidden);
  try {
    const missing = await request(fresh, "/v1/groups/mls?groupId=" + encodeURIComponent(groupId), undefined, 409);
    assert.equal(missing.error.code, "MLS_STATE_KEY_UNAVAILABLE");
  } finally { renameSync(hidden, fresh.stateKeyPath); }
  const key = readFileSync(fresh.stateKeyPath);
  try {
    ownFile(fresh.stateKeyPath, randomBytes(32));
    const mismatched = await request(fresh, "/v1/groups/mls?groupId=" + encodeURIComponent(groupId), undefined, 409);
    assert.equal(mismatched.error.reason, "state_unlock_failed");
  } finally { ownFile(fresh.stateKeyPath, key); }
  assert.deepEqual(native(fresh, head, [a, b, fresh], { operation: "status", stateKey: undefined }), { error: "state_key_required" });
  assert.deepEqual(readFileSync(path), sealed);
}

function exportProtectedState(source, destination, keyPath, sourceKey) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "mls-state-export.mjs"), source, destination], {
    env: { LINKO_MLS_EXPORT_KEY_FILE: keyPath, ...(sourceKey ? { LINKO_MLS_STATE_KEY_FILE: sourceKey } : {}) },
    encoding: "utf8", timeout: 10_000,
  });
}

async function captureMlsBackup(device) {
  await stop(device);
  const directory = join(device.directory, "offline-backup");
  mkdirSync(directory, { mode: 0o700 });
  const source = join(device.state, "mls.sqlite");
  const target = join(directory, "mls.sqlite");
  const keyPath = join(directory, "export.key");
  ownFile(keyPath, randomBytes(32));
  const result = exportProtectedState(source, target, keyPath, device.stateKeyPath);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { exported: true, epochs: 1 });
  const bytes = readFileSync(target);
  assert.notEqual(bytes.subarray(0, 16).toString("ascii"), "SQLite format 3\0");
  return { target, bytes };
}

async function switchToExport(device, head) {
  await stop(device);
  const source = join(device.state, "mls.sqlite");
  const original = readFileSync(source);
  const targetDirectory = join(device.directory, "sealed state #?");
  mkdirSync(targetDirectory, { mode: 0o700 });
  const target = join(targetDirectory, "mls.sqlite");
  const keyPath = join(device.directory, "export.key");
  ownFile(keyPath, randomBytes(32));
  const exportState = (sourceKey, destination = target) => exportProtectedState(source, destination, keyPath, sourceKey);
  if (device.stateKeyPath) {
    const wrong = exportState(keyPath);
    assert.equal(wrong.status, 1);
    assert.equal(wrong.stderr.trim(), "source_unlock_failed");
    assert.equal(existsSync(target), false);
  }
  const refusedSource = exportState(device.stateKeyPath, source);
  assert.equal(refusedSource.status, 1);
  assert.equal(refusedSource.stderr.trim(), "export_exists");
  const result = exportState(device.stateKeyPath);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { exported: true, epochs: 1 });
  const sealed = readFileSync(target);
  const duplicate = exportState(device.stateKeyPath);
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.stderr.trim(), "export_exists");
  assert.deepEqual(readFileSync(target), sealed);
  assert.deepEqual(readFileSync(source), original);
  assert.notEqual(sealed.subarray(0, 16).toString("ascii"), "SQLite format 3\0");
  device.state = targetDirectory;
  device.stateKeyPath = keyPath;
  await start(device);
  await observeReady(device, head);
}

async function verifyRejoin({ removal, bootstrap, oldPackage, oldWelcome, beforeRejoin, beforeEventId }) {
  const rejoin = membership(3, removal.commitHash, [{ kind: "add", principalId: fresh.principal, deviceId: fresh.id }]);
  await request(a, "/v1/groups/membership", rejoin);
  await start(fresh);
  await Promise.all([b, fresh].map((device) => observeHead(device, rejoin)));
  assert.equal((await mlsStatus(fresh)).state, "waiting_mls");
  assert.equal((await control(b, "key_package", rejoin, {}, 409)).error.reason, "bootstrap_required");
  await assert.rejects(pairedJson(c, a, GROUP_COMMITS_PATH, { groupId, sequence: 1, headHash: bootstrap.commitHash }),
    { message: "peer returned 404" });

  const { keyPackage } = await control(fresh, "key_package", rejoin);
  assert.equal((await control(a, "add", rejoin, { keyPackage: oldPackage }, 409)).error.reason, "rejoin_key_mismatch");
  assert.equal((await mlsStatus(a)).state, "waiting_mls");
  const added = await control(a, "add", rejoin, { keyPackage });
  await stop(a, "SIGKILL");
  await start(a);
  assert.deepEqual(await control(a, "add", rejoin, { keyPackage }), added);
  assert.equal((await control(fresh, "join", rejoin, { welcome: oldWelcome }, 409)).error.reason, "welcome_rejected");
  assert.equal((await control(fresh, "join", rejoin, { welcome: added.welcome })).epoch, 3);
  assert.equal((await control(b, "apply", rejoin, { commit: added.commit })).epoch, 3);
  await stop(fresh, "SIGKILL");
  await start(fresh);
  await observeReady(fresh, rejoin);
  await verifyEncryptedState(rejoin);
  assert.deepEqual(nativeOpen(fresh, rejoin, [a, b, fresh], beforeRejoin, beforeEventId), { error: "message_rejected" });
  assert.deepEqual((await request(fresh, "/v1/inbox")).events, []);

  const content = { title: "fresh device confidential cover", text: "post after rejoin" };
  const { envelope } = await control(a, "encrypt", rejoin, { content });
  const result = await deliver(a, envelope, "after-rejoin");
  await confirmed(result.eventId, [b.id, fresh.id]);
  for (const device of [b, fresh]) {
    assert.deepEqual(await control(device, "open", rejoin, { eventId: result.eventId }), { content });
  }
  const readKey = readFileSync(fresh.readKeyPath);
  try {
    ownFile(fresh.readKeyPath, readFileSync(fresh.stateKeyPath));
    assert.equal((await control(fresh, "open", rejoin, { eventId: result.eventId }, 409)).error.code, "MLS_KEY_REUSE");
  } finally { ownFile(fresh.readKeyPath, readKey); }
  const legacyState = join(a.state, "mls.sqlite");
  const legacyBytes = readFileSync(legacyState);
  assert.deepEqual(native(a, rejoin, [a, b, fresh], {
    operation: "status", stateKey: readFileSync(fresh.stateKeyPath).toString("base64url"),
  }), { error: "state_migration_required" });
  assert.deepEqual(readFileSync(legacyState), legacyBytes);
  assert.deepEqual(await control(fresh, "open", rejoin, { eventId: result.eventId }), { content });
  assert.deepEqual(nativeOpen(c, bootstrap, initialDevices, envelope, result.eventId), { error: "message_rejected" });
  await switchToExport(a, rejoin);
  await switchToExport(fresh, rejoin);
  assert.deepEqual(await control(fresh, "open", rejoin, { eventId: result.eventId }), { content });
  const afterExport = { text: "post after offline encrypted handover" };
  const sealed = (await control(a, "encrypt", rejoin, { content: afterExport })).envelope;
  const moved = await deliver(a, sealed, "after-export");
  await confirmed(moved.eventId, [b.id, fresh.id]);
  assert.deepEqual(await control(fresh, "open", rejoin, { eventId: moved.eventId }), { content: afterExport });
  console.log("A fresh device rejoined the same principal, survived restart, and decrypted only post-join content");
  console.log("SQLCipher protected the fresh device's MLS state and refused missing and wrong keys without modifying either database");
  console.log("SQLCipher exported plaintext and encrypted MLS state for an offline handover without rewriting the source");
}

async function verifyAutomaticRejoin({ bootstrap, removal, publishedRemoval, oldPackage, unread, unreadEnvelope }) {
  assert.deepEqual(native(b, bootstrap, initialDevices, { operation: "status" }),
    { result: { sequence: 1, headHash: bootstrap.commitHash } });
  const rejoin = membership(3, removal.commitHash, [{ kind: "add", principalId: fresh.principal, deviceId: fresh.id }]);
  await request(a, "/v1/groups/membership", rejoin);
  await until("coordinator awaits the fresh device", async () => (await mlsStatus(a)).state === "waiting_mls");
  await assert.rejects(pullRejoin(c, a, rejoin, oldPackage), { message: "peer returned 404" });
  await assert.rejects(pullRejoin(b, a, rejoin, oldPackage), { message: "peer returned 400" });
  await assert.rejects(pullRejoin(fresh, a, rejoin), { message: "peer returned 400" });
  await assert.rejects(pullRejoin(fresh, a, rejoin, oldPackage), { message: "peer returned 409" });
  await assert.rejects(pullRejoin(b, a, { ...rejoin, commitHash: removal.commitHash }), { message: "peer returned 409" });
  await assert.rejects(pullRemoval(fresh, a, removal), { message: "peer returned 409" });

  const members = [a, b, fresh];
  const rejoinDeviceId = fresh.id;
  const { keyPackage } = native(fresh, rejoin, members, { operation: "key_package", rejoinDeviceId }).result;
  const archive = new DatabaseSync(join(a.state, "mls.sqlite"));
  try {
    archive.exec(`PRAGMA busy_timeout = 1500;
      CREATE TRIGGER refuse_removal_archive BEFORE INSERT ON mls_control_archive
      BEGIN SELECT RAISE(ABORT, 'injected removal archive failure'); END;`);
    assert.deepEqual(native(a, rejoin, members, { operation: "add", rejoinDeviceId, keyPackage }), { error: "storage_failed" });
    assert.deepEqual(native(a, rejoin, members, { operation: "status" }),
      { result: { sequence: 2, headHash: removal.commitHash } });
  } finally {
    archive.exec("DROP TRIGGER IF EXISTS refuse_removal_archive");
    archive.close();
  }

  await start(fresh);
  await observeReady(fresh, rejoin);
  await assert.rejects(pullRejoin(fresh, a, rejoin, oldPackage), { message: "peer returned 409" });
  const welcome = await availableRejoin(fresh, a, rejoin, keyPackage);
  assert.deepEqual(Object.keys(welcome).sort(), ["groupId", "headHash", "sequence", "welcome"]);
  const addition = await availableRejoin(b, a, rejoin);
  assert.deepEqual(Object.keys(addition).sort(), ["commit", "groupId", "headHash", "sequence"]);
  assert.equal(addition.headHash, rejoin.commitHash);
  assert.equal(addition.sequence, 3);
  assert.deepEqual(await pullRemoval(b, a, removal), publishedRemoval);
  await stop(a, "SIGKILL");
  await stop(fresh, "SIGKILL");
  const legacy = new DatabaseSync(join(a.state, "mls.sqlite"));
  try {
    legacy.exec(`BEGIN IMMEDIATE;
      INSERT INTO removal_controls (group_id, head_hash, output)
        SELECT group_id, head_hash, output FROM mls_control_archive WHERE sequence = 2;
      DELETE FROM mls_control_archive WHERE sequence = 2;
      COMMIT;`);
  } finally { legacy.close(); }
  await start(a);
  const archivedRemoval = await until("archived removal is available", () => pullRemoval(b, a, removal));
  assert.deepEqual(archivedRemoval, publishedRemoval);
  assert.deepEqual(await availableRejoin(b, a, rejoin), addition);
  assert.deepEqual(await availableRejoin(fresh, a, rejoin, keyPackage), welcome);
  await assert.rejects(pullRemoval(c, a, removal), { message: "peer returned 404" });

  await Promise.all([b, fresh].map(start));
  await Promise.all([b, fresh].map((device) => observeReady(device, rejoin)));
  assert.equal((await mlsStatus(b, unread.eventId)).state, "old_epoch");
  assert.deepEqual(nativeOpen(fresh, rejoin, members, unreadEnvelope, unread.eventId), { error: "message_rejected" });
  assert.deepEqual((await request(fresh, "/v1/inbox")).events, []);

  const content = { text: "delivered after two missed roster changes" };
  const { envelope } = await control(a, "encrypt", rejoin, { content });
  const sent = await deliver(a, envelope, "after-automatic-rejoin");
  await confirmed(sent.eventId, [b.id, fresh.id]);
  for (const device of [b, fresh]) {
    assert.deepEqual(await control(device, "open", rejoin, { eventId: sent.eventId }), { content });
  }
  assert.deepEqual(nativeOpen(c, bootstrap, initialDevices, envelope, sent.eventId), { error: "message_rejected" });
  console.log("A failed removal archive write rolled back the addition and the same KeyPackage joined on retry");
  console.log("A retained device caught up across removal and rejoin after restarting, and the fresh device joined through its scoped Welcome");
  await verifyHistoricalControls(rejoin, oldPackage);
}

async function verifyHistoricalControls(startHead, oldPackage) {
  let head = startHead;
  let active = fresh;
  let boundaryRemoval;
  let boundaryAddition;
  let boundaryCommit;
  let finalKeyPackage;
  let finalWelcome;
  const backup = await captureMlsBackup(b);

  for (const replacement of replacements) {
    await stop(active, "SIGKILL");
    const removed = membership(head.sequence + 1, head.commitHash, [
      { kind: "remove", principalId: active.principal, deviceId: active.id },
    ]);
    await request(a, "/v1/groups/membership", removed);
    await observeReady(a, removed);
    const added = membership(removed.sequence + 1, removed.commitHash, [
      { kind: "add", principalId: replacement.principal, deviceId: replacement.id },
    ]);
    await request(a, "/v1/groups/membership", added);
    if (replacement === replacements.at(-1)) {
      const packageRequest = { operation: "key_package", rejoinDeviceId: replacement.id };
      finalKeyPackage = native(replacement, added, [a, b, replacement], packageRequest).result.keyPackage;
    }
    await start(replacement);
    await Promise.all([a, replacement].map((device) => observeReady(device, added)));
    if (replacement === replacements.at(-1)) finalWelcome = await availableRejoin(replacement, a, added, finalKeyPackage);
    if (replacement === replacements[0]) {
      await stop(a, "SIGKILL");
      await start(a);
      await start(b);
      await observeReady(b, added);
      const content = { text: "Current post after a second removal and replacement" };
      const { envelope } = await control(a, "encrypt", added, { content });
      const sent = await deliver(a, envelope, "after-second-automatic-rejoin");
      await confirmed(sent.eventId, [b.id, replacement.id]);
      for (const device of [b, replacement]) {
        assert.deepEqual(await control(device, "open", added, { eventId: sent.eventId }), { content });
      }
      await stop(b);
    }
    if (replacement === replacements[1]) {
      boundaryRemoval = removed;
      boundaryAddition = added;
      boundaryCommit = await availableRejoin(b, a, added);
    }
    head = added;
    active = replacement;
  }

  await assert.rejects(pullRemoval(b, a, boundaryRemoval), { message: "peer returned 409" });
  assert.deepEqual(await availableRejoin(b, a, boundaryAddition), boundaryCommit);
  await assert.rejects(pullRejoin(active, a, boundaryAddition), { message: "peer returned 409" });
  await assert.rejects(pullRejoin(fresh, a, boundaryAddition), { message: "peer returned 404" });
  const archive = new DatabaseSync(join(a.state, "mls.sqlite"), { readOnly: true });
  try {
    const rows = archive.prepare("SELECT sequence FROM mls_control_archive ORDER BY sequence").all();
    assert.deepEqual(rows.map(({ sequence }) => sequence), [7, 8, 9, 10, 11, 12, 13, 14]);
    assert.deepEqual(archive.prepare("SELECT head_hash FROM removal_controls").all(), []);
  } finally { archive.close(); }

  await start(b);
  await observeHead(b, head);
  const staleStatus = await until("the stale device needs a fresh identity", async () => {
    const status = await mlsStatus(b);
    return status.state === "rejoin_required" && status;
  });
  assert.equal(staleStatus.mlsSequence, 5);
  const staleContent = { text: "Protected post while the authorized device lacks old control epochs" };
  const { envelope: staleEnvelope } = await control(a, "encrypt", head, { content: staleContent });
  const stalePost = await deliver(a, staleEnvelope, "while-device-needs-rejoin");
  await confirmed(stalePost.eventId, [b.id, active.id]);
  assert.deepEqual(await openProtectedPost(b.base, stalePost.eventId), { state: "rejoin_required" });
  assert.equal((await control(b, "encrypt", head, { content: staleContent }, 409)).error.reason, "epoch_mismatch");
  await stop(b);

  const next = membership(head.sequence + 1, head.commitHash, [{ kind: "remove", principalId: b.principal, deviceId: b.id }]);
  await request(a, "/v1/groups/membership", next);
  await observeReady(a, next);
  assert.deepEqual(await availableRejoin(active, a, head, finalKeyPackage), finalWelcome);
  await assert.rejects(pullRejoin(active, a, head, oldPackage), { message: "peer returned 409" });
  await assert.rejects(pullRejoin(b, a, head), { message: "peer returned 404" });
  console.log("A retained device recovered a second replacement after restart and the coordinator served eight prior control transitions");
  const rejoined = membership(next.sequence + 1, next.commitHash, [
    { kind: "add", principalId: bRecovered.principal, deviceId: bRecovered.id },
  ]);
  await request(a, "/v1/groups/membership", rejoined);
  await start(bRecovered);
  await Promise.all([a, active, bRecovered].map((device) => observeReady(device, rejoined)));
  await assert.rejects(pullRemoval(bRecovered, a, next), { message: "peer returned 409" });
  assert.deepEqual((await request(bRecovered, "/v1/inbox")).events, []);
  assert.deepEqual(nativeOpen(bRecovered, rejoined, [a, active, bRecovered], staleEnvelope, stalePost.eventId),
    { error: "message_rejected" });

  const latestContent = { text: "Protected post after recovery on an independent device" };
  const { envelope } = await control(a, "encrypt", rejoined, { content: latestContent });
  const sent = await deliver(a, envelope, "after-stale-backup-recovery");
  await confirmed(sent.eventId, [bRecovered.id, active.id]);
  assert.deepEqual(await control(bRecovered, "open", rejoined, { eventId: sent.eventId }), { content: latestContent });
  assert.deepEqual(readFileSync(backup.target), backup.bytes);
  console.log("An expired MLS device rejoined with a fresh identity, denied old ciphertext, and left the stale SQLCipher backup untouched");
}

async function verifyKeyringHandover(bootstrap, eventId, content) {
  await stop(b);
  const source = join(b.state, "mls.sqlite");
  const original = readFileSync(source);
  assert.notEqual(original.subarray(0, 16).toString("ascii"), "SQLite format 3\0");
  const originalEntry = b.stateKeyringEntry;
  b.stateKeyringEntry = "unavailable";
  await start(b);
  const statusPath = "/v1/groups/mls?groupId=" + encodeURIComponent(groupId);
  await until("missing keyring entry is refused", async () =>
    (await request(b, statusPath, undefined, 409)).error.reason === "keyring_entry_unavailable");
  await stop(b);
  assert.deepEqual(readFileSync(source), original);

  const targetDirectory = join(b.directory, "keyring-export");
  mkdirSync(targetDirectory, { mode: 0o700 });
  const target = join(targetDirectory, "mls.sqlite");
  const exportEntry = "exported-state";
  storeKeyringKey(b, exportEntry);
  const result = execFileSync(process.execPath, [join(import.meta.dirname, "mls-state-export.mjs"), source, target], {
    env: {
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, LINKO_NODE_ID: b.id,
      LINKO_MLS_STATE_KEYRING_ENTRY: originalEntry, LINKO_MLS_EXPORT_KEYRING_ENTRY: exportEntry,
    },
    encoding: "utf8", timeout: 10_000,
  });
  assert.deepEqual(JSON.parse(result), { exported: true, epochs: 1 });
  assert.deepEqual(readFileSync(source), original);
  b.state = targetDirectory;
  b.stateKeyringEntry = exportEntry;
  await start(b);
  await observeReady(b, bootstrap);
  assert.deepEqual(await control(b, "open", bootstrap, { eventId }), { content });

  const readEntry = b.readKeyringEntry;
  await stop(b);
  b.readKeyringEntry = exportEntry;
  await start(b);
  await observeReady(b, bootstrap);
  assert.equal((await control(b, "open", bootstrap, { eventId }, 409)).error.reason, "key_reuse");
  await stop(b);
  b.readKeyringEntry = readEntry;
  await start(b);
  await observeReady(b, bootstrap);

  execFileSync("gdbus", [
    "call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets",
    "--method", "org.freedesktop.Secret.Service.Lock", "['/org/freedesktop/secrets/collection/login']",
  ], { stdio: "ignore", timeout: 5000 });
  const sealed = readFileSync(target);
  await until("locked keyring stays closed", async () =>
    (await control(b, "open", bootstrap, { eventId }, 409)).error.reason === "keyring_entry_locked");
  assert.deepEqual(readFileSync(target), sealed);
  console.log("The isolated Secret Service protected MLS state and read keys through restart, offline export, and collection lock");
}

function mailboxRows() {
  const database = new DatabaseSync(relay.db, { readOnly: true });
  try { return database.prepare("SELECT * FROM mls_mailbox ORDER BY rowid").all(); }
  finally { database.close(); }
}

function mailboxWire({ facts: _facts, eventId: _eventId, cursor: _cursor, originPeerId: _origin, ...envelope }) {
  return envelope;
}

async function verifyMailbox(bootstrap) {
  await start(relay);
  await request(relay, "/v1/groups/membership", bootstrap);
  const mailboxPath = "/v1/groups/mls-mailbox";
  const mailboxRequest = (device, body, status = 200) =>
    request(device, mailboxPath, { relayPeerId: relay.id, groupId, ...body }, status);
  const relayRequest = (device, body) => pairedJson(device, relay, MLS_MAILBOX_PATH, { groupId, ...body });

  await assert.rejects(pairedJson(a, relay, DIRECT_DELIVERY_PATH, { envelope: { cover: { title: "Unprotected" } } }),
    { message: "peer returned 404" });
  await assert.rejects(relayRequest(fresh, { operation: "pull" }), { message: "peer returned 404" });
  await assert.rejects(pairedJson(b, c, MLS_MAILBOX_PATH, { groupId, operation: "pull" }), { message: "peer returned 404" });
  b.gate.block();
  relay.gate.block();
  const content = { text: "Private content retrieved from the isolated relay" };
  const { envelope } = await control(a, "encrypt", bootstrap, { content });
  const sent = await deliver(a, envelope, "offline-mailbox");
  const post = { operation: "put", eventId: sent.eventId, recipientId: b.id };
  const pull = { operation: "pull" };
  const inboxPath = "/v1/inbox/" + encodeURIComponent(sent.eventId);
  assert.equal((await mailboxRequest(a, post, 503)).error.code, "MAILBOX_UNAVAILABLE");
  assert.equal((await mailboxRequest(b, pull, 503)).error.code, "MAILBOX_UNAVAILABLE");
  await request(b, inboxPath, undefined, 404);
  assert.equal(mailboxRows().length, 0);

  relay.gate.allow();
  assert.deepEqual(await mailboxRequest(a, post), { stored: true, eventId: sent.eventId });
  const rows = mailboxRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].recipient_id, b.id);
  assert.equal(rows[0].sender_id, a.id);
  const stored = JSON.parse(rows[0].envelope_json);
  assert.equal(stored.body.ciphertext, envelope.body.ciphertext);
  assert.ok(!rows[0].envelope_json.includes(content.text));
  assert.ok(!existsSync(join(relay.directory, "group.key")) && !existsSync(join(relay.directory, "mls")));
  assert.deepEqual((await request(relay, "/v1/inbox")).events, []);
  await assert.rejects(relayRequest(c, { operation: "put", recipientId: b.id, envelope: stored }), { message: "peer returned 403" });
  assert.deepEqual(await mailboxRequest(c, pull), { eventIds: [], acknowledged: true });
  await relayRequest(c, { operation: "ack", eventIds: [sent.eventId] });
  assert.deepEqual(await mailboxRequest(a, post), { stored: true, eventId: sent.eventId });
  assert.deepEqual(mailboxRows(), rows);

  await stop(relay, "SIGKILL");
  await start(relay);
  await stop(a);
  const fetched = { posts: [{ senderId: a.id, envelope: stored }] };
  assert.deepEqual(await relayRequest(b, pull), fetched);
  assert.deepEqual(await relayRequest(b, pull), fetched);
  const savedCursor = (await request(b, "/v1/sync")).nextCursor;
  assert.deepEqual(await mailboxRequest(b, pull), { eventIds: [sent.eventId], acknowledged: true });
  assert.equal((await request(b, inboxPath)).originPeerId, a.id);
  assert.deepEqual(await control(b, "open", bootstrap, { eventId: sent.eventId }), { content });
  assert.deepEqual(await mailboxRequest(b, pull), { eventIds: [], acknowledged: true });
  assert.deepEqual(mailboxRows(), []);

  b.gate.allow();
  await start(a);
  await confirmed(sent.eventId, [b.id, c.id]);
  const events = (await request(b, "/v1/sync?cursor=" + encodeURIComponent(savedCursor))).events;
  assert.deepEqual(events.map((event) => event.eventId), [sent.eventId]);
  assert.deepEqual(await mailboxRequest(a, post), { stored: true, eventId: sent.eventId });
  const expired = new DatabaseSync(relay.db);
  try { expired.prepare("UPDATE mls_mailbox SET expires_at = 1 WHERE event_id = ?").run(sent.eventId); }
  finally { expired.close(); }
  assert.deepEqual(await mailboxRequest(b, pull), { eventIds: [], acknowledged: true });

  // The normal signer can produce a protected-looking envelope. The relay
  // validates the OpenMLS wire format before SQLite receives the bytes.
  b.gate.block();
  c.gate.block();
  const invalid = await deliver(a, {
    ...envelope, body: { ...envelope.body, ciphertext: Buffer.from("not an MLS private message").toString("base64url") },
  }, "mailbox-invalid-ciphertext");
  await assert.rejects(relayRequest(a, { operation: "put", recipientId: b.id, envelope: mailboxWire(invalid.event) }),
    { message: "peer returned 409" });

  const copies = [];
  for (let index = 0; index <= 32; index += 1) {
    const next = await control(a, "encrypt", bootstrap, { content: { text: `Mailbox quota message ${index}` } });
    const message = await deliver(a, next.envelope, "mailbox-quota-" + index);
    copies.push({ operation: "put", recipientId: b.id, envelope: mailboxWire(message.event) });
  }
  for (const copy of copies.slice(0, 32)) await relayRequest(a, copy);
  await assert.rejects(relayRequest(a, copies[32]), { message: "peer returned 429" });
  assert.deepEqual(await relayRequest(a, copies[0]), { stored: true, eventId: copies[0].envelope.id });
  assert.equal(mailboxRows().length, 32);
  b.gate.allow();
  c.gate.allow();

  assert.deepEqual(await mailboxRequest(a, { ...post, recipientId: c.id }), { stored: true, eventId: sent.eventId });
  const removal = membership(2, bootstrap.commitHash, [{ kind: "remove", principalId: c.principal, deviceId: c.id }]);
  await request(relay, "/v1/groups/membership", removal);
  await assert.rejects(relayRequest(c, pull), { message: "peer returned 404" });
  assert.deepEqual(await mailboxRequest(b, pull), { eventIds: [], acknowledged: true });
  assert.deepEqual(mailboxRows(), []);
  console.log("A dedicated relay stored only signed OpenMLS ciphertext, survived restart, and recovered once while the direct sender was offline");
}

async function verifyAutomaticBootstrap() {
  await Promise.all([a, b].map(start));
  const bootstrap = initialRoster();
  await request(a, "/v1/groups/membership", bootstrap);
  await observeHead(b, bootstrap);
  const publishedPackage = await until("initial KeyPackage is available", () => pullBootstrap(a, b, bootstrap));
  assert.deepEqual(Object.keys(publishedPackage).sort(), ["groupId", "headHash", "keyPackage", "sequence"]);
  assert.equal(publishedPackage.headHash, bootstrap.commitHash);
  assert.equal(publishedPackage.sequence, 1);
  assert.deepEqual(native(a, bootstrap, initialDevices, { operation: "status" }),
    { result: { sequence: 0, headHash: null } });
  await assert.rejects(pullBootstrap(b, a, bootstrap), { message: "peer returned 409" });
  await assert.rejects(pullBootstrap(fresh, a, bootstrap), { message: "peer returned 404" });

  await stop(b, "SIGKILL");
  await stop(a, "SIGKILL");
  await start(a);
  await start(b);
  assert.deepEqual(await until("initial KeyPackage survived restart", () => pullBootstrap(a, b, bootstrap)), publishedPackage);
  await start(c);
  await Promise.all(initialDevices.map((device) => observeReady(device, bootstrap)));
  await assert.rejects(pullBootstrap(b, c, bootstrap), { message: "peer returned 404" });
  await assert.rejects(pullBootstrap(b, a, { ...bootstrap, commitHash: "sha256:" + "a".repeat(64) }),
    { message: "peer returned 409" });
  const welcome = await until("initial Welcome is available", () => pullBootstrap(b, a, bootstrap));
  assert.deepEqual(Object.keys(welcome).sort(), ["groupId", "headHash", "sequence", "welcome"]);
  assert.equal(welcome.headHash, bootstrap.commitHash);
  assert.equal(welcome.sequence, 1);
  await stop(a, "SIGKILL");
  await start(a);
  assert.deepEqual(await until("initial Welcome survived restart", () => pullBootstrap(b, a, bootstrap)), welcome);

  const content = { text: "delivered after automatic MLS bootstrap" };
  const { envelope } = await control(a, "encrypt", bootstrap, { content });
  const sent = await deliver(a, envelope, "after-automatic-bootstrap");
  await confirmed(sent.eventId, [b.id, c.id]);
  for (const device of [b, c]) {
    assert.deepEqual(await control(device, "open", bootstrap, { eventId: sent.eventId }), { content });
  }
  await verifyMailbox(bootstrap);
  const removal = membership(2, bootstrap.commitHash, [{ kind: "remove", principalId: c.principal, deviceId: c.id }]);
  await request(a, "/v1/groups/membership", removal);
  await assert.rejects(pullBootstrap(b, a, bootstrap), { message: "peer returned 409" });
  await assert.rejects(pullBootstrap(c, a, bootstrap), { message: "peer returned 404" });
  console.log("Initial KeyPackages and Welcome survived restart, and three paired devices bootstrapped without manual MLS control");
}

async function verifyProtectedGroup() {
  await Promise.all(initialDevices.map(start));
  assert.equal((await mlsStatus(b)).state, "waiting_roster");

  const bootstrap = initialRoster();
  await request(a, "/v1/groups/membership", bootstrap);
  await Promise.all([b, c].map((device) => observeHead(device, bootstrap)));
  assert.equal((await mlsStatus(b)).state, "waiting_mls");
  if (automatic) await assert.rejects(pullRemoval(b, a, bootstrap), { message: "peer returned 409" });

  const bPackage = (await control(b, "key_package", bootstrap)).keyPackage;
  assert.equal((await control(b, "key_package", bootstrap)).keyPackage, bPackage);
  const cPackage = (await control(c, "key_package", bootstrap)).keyPackage;
  const impostor = { ...c, keys: generateKeyPairSync("ed25519") };
  const forgedPackage = native(impostor, bootstrap, [a, b, impostor], { operation: "key_package" }, join(working, "impostor.sqlite")).result.keyPackage;
  const rejected = await control(a, "create", bootstrap, { packages: [bPackage, forgedPackage] }, 409);
  assert.equal(rejected.error.reason, "roster_mismatch");
  const { welcome } = await control(a, "create", bootstrap, { packages: [bPackage, cPackage] });
  assert.equal((await control(a, "create", bootstrap, { packages: [bPackage, cPackage] })).welcome, welcome);
  for (const device of [b, c]) assert.equal((await control(device, "join", bootstrap, { welcome })).epoch, 1);

  const initial = { title: "confidential first cover", text: "confidential first body", surface: "confidential first surface" };
  const { envelope } = await control(a, "encrypt", bootstrap, { content: initial });
  const plaintext = { ...envelope, body: initial };
  const fallback = await deliver(a, plaintext, "refuse-plaintext", 409);
  assert.equal(fallback.error.code, "MLS_CIPHERTEXT_REQUIRED");
  const visible = { ...envelope, cover: { ...envelope.cover, title: initial.title } };
  assert.equal((await deliver(a, visible, "refuse-preview", 409)).error.code, "MLS_CIPHERTEXT_REQUIRED");
  const first = await deliver(a, envelope, "initial");
  assert.equal((await deliver(a, envelope, "initial")).eventId, first.eventId);
  await confirmed(first.eventId, [b.id, c.id]);
  assert.equal((await mlsStatus(b, first.eventId)).state, "ready");
  assertCiphertext(a, first.eventId, envelope.body.ciphertext, initial, true);
  assertCiphertext(b, first.eventId, envelope.body.ciphertext, initial);
  if (keyring) {
    // Exercise custody without polling MLS state during automatic bootstrap.
    assert.deepEqual(await control(b, "open", bootstrap, { eventId: first.eventId }), { content: initial });
    await verifyKeyringHandover(bootstrap, first.eventId, initial);
    return;
  }

  await stop(a, "SIGKILL");
  await stop(b, "SIGKILL");
  await Promise.all([a, b].map(start));
  assert.equal((await control(a, "create", bootstrap, { packages: [bPackage, cPackage] })).welcome, welcome);
  assert.equal((await control(b, "join", bootstrap, { welcome })).epoch, 1);
  await verifyRetryableOpen(b, bootstrap, first.eventId, initial);
  const replay = await deliver(a, envelope, "aliased-ciphertext");
  assert.notEqual(replay.eventId, first.eventId);
  await confirmed(replay.eventId, [b.id, c.id]);
  assert.equal((await control(b, "open", bootstrap, { eventId: replay.eventId }, 409)).error.reason, "message_rejected");
  assert.equal(cacheRow(b, replay.eventId), undefined);
  const stale = (await control(a, "encrypt", bootstrap, { content: { text: "draft under old epoch" } })).envelope;
  const unreadContent = { text: "unread previous epoch" };
  const unreadEnvelope = (await control(a, "encrypt", bootstrap, { content: unreadContent })).envelope;
  const unread = await deliver(a, unreadEnvelope, "unread-before-removal");
  await confirmed(unread.eventId, [b.id, c.id]);

  await stop(b, "SIGKILL");
  const removal = membership(2, bootstrap.commitHash, [{ kind: "remove", principalId: c.principal, deviceId: c.id }]);
  await request(a, "/v1/groups/membership", removal);
  assert.equal((await deliver(a, stale, "refuse-stale", 409)).error.code, "GROUP_HEAD_MISMATCH");
  let commit;
  let publishedRemoval;
  let wrongCommit;
  if (automatic) {
    await observeReady(a, removal);
    const beforeCrash = await until("persisted removal is served", () => pullRemoval(b, a, removal));
    await stop(a, "SIGKILL");
    await start(a);
    const afterCrash = await until("persisted removal is served after restart", () => pullRemoval(b, a, removal));
    publishedRemoval = afterCrash;
    assert.deepEqual(afterCrash, beforeCrash);
    assert.deepEqual(await pullRemoval(b, a, removal), afterCrash);
    assert.equal(afterCrash.headHash, removal.commitHash);
    assert.equal(afterCrash.sequence, removal.sequence);
    assert.equal(typeof afterCrash.commit, "string");
    await assert.rejects(pullRemoval(b, a, { ...removal, commitHash: "sha256:" + "a".repeat(64) }),
      { message: "peer returned 409" });
    await assert.rejects(pullRemoval(c, a, removal), { message: "peer returned 404" });
  } else {
    await assert.rejects(pullRemoval(b, a, removal), { message: "peer returned 404" });
    const forkedState = join(working, "wrong-head.sqlite");
    ownFile(forkedState, readFileSync(join(a.state, "mls.sqlite")));
    const unrelatedHash = "sha256:" + "a".repeat(64);
    assert.deepEqual(native(a, { ...removal, parentHash: unrelatedHash }, [a, b], { operation: "remove" }, forkedState),
      { error: "epoch_mismatch" });
    const wrongHead = { ...removal, commitHash: unrelatedHash };
    wrongCommit = native(a, wrongHead, [a, b], { operation: "remove" }, forkedState).result.commit;
    assert.equal((await mlsStatus(a)).state, "waiting_mls");
    assert.equal((await control(a, "encrypt", removal, { content: initial }, 409)).error.reason, "epoch_mismatch");
    ({ commit } = await control(a, "remove", removal));
    assert.equal((await control(a, "remove", removal)).commit, commit);
  }
  if (automaticRejoin) {
    await verifyAutomaticRejoin({ bootstrap, removal, publishedRemoval, oldPackage: cPackage, unread, unreadEnvelope });
  } else {
    await start(b);
    await observeHead(b, removal);
    if (automatic) {
      await observeReady(b, removal);
      await assert.rejects(pullRemoval(a, b, removal), { message: "peer returned 404" });
      await stop(b, "SIGKILL");
      await start(b);
      await observeReady(b, removal);
    }
    assert.equal((await mlsStatus(b, unread.eventId)).state, "old_epoch");
    assert.deepEqual(await openProtectedPost(b.base, unread.eventId), { state: "old_epoch" });
    assert.equal((await control(b, "open", removal, { eventId: unread.eventId }, 409)).error.code, "GROUP_HEAD_MISMATCH");
    assertCiphertext(b, unread.eventId, unreadEnvelope.body.ciphertext, unreadContent);
    const latest = { title: "new epoch cover", text: "new epoch protected body", surface: "new epoch private surface" };
    const next = (await control(a, "encrypt", removal, { content: latest })).envelope;
    const sent = await deliver(a, next, "after-removal");
    await confirmed(sent.eventId, [b.id]);
    assertCiphertext(a, sent.eventId, next.body.ciphertext, latest, true);
    assertCiphertext(b, sent.eventId, next.body.ciphertext, latest);
    const browserInbox = await fetchEnvelopes(b.base, null);
    assert.equal(browserInbox.ok, true);
    const protectedPost = browserInbox.value.envelopes.find(({ id }) => id === sent.eventId);
    assert.equal(protectedPost?.protection, "mls");
    assert.equal(protectedPost.inlineBody, null);
    assert(!JSON.stringify(protectedPost).includes(next.body.ciphertext));
    assert(!JSON.stringify(protectedPost).includes(latest.text));
    if (!automatic) {
      assert.equal((await mlsStatus(b, sent.eventId)).state, "waiting_mls");
      assert.deepEqual(await openProtectedPost(b.base, sent.eventId), { state: "waiting_mls" });
      assert.equal((await control(b, "open", removal, { eventId: sent.eventId }, 409)).error.reason, "epoch_mismatch");
      assert.equal((await control(b, "apply", removal, { commit: wrongCommit }, 409)).error.reason, "commit_rejected");
      assert.equal((await control(b, "apply", removal, { commit })).epoch, 2);
      assert.equal((await control(b, "apply", removal, { commit })).epoch, 2);
      assert.equal((await control(b, "apply", removal, { commit: wrongCommit }, 409)).error.reason, "epoch_control_conflict");
    }
    assert.equal((await mlsStatus(b, sent.eventId)).state, "ready");
    assert.equal(cacheRow(b, first.eventId), undefined);
    const browserOpen = await openProtectedPost(b.base, sent.eventId);
    assert.equal(browserOpen.state, "opened");
    assert.deepEqual(JSON.parse(browserOpen.text), latest);
    assert.deepEqual((await control(b, "open", removal, { eventId: sent.eventId })).content, latest);
    assert.deepEqual(nativeOpen(c, bootstrap, initialDevices, next, sent.eventId), { error: "message_rejected" });
    if (automatic) {
      await verifyRejoin({ removal, bootstrap, oldPackage: cPackage, oldWelcome: welcome, beforeRejoin: next, beforeEventId: sent.eventId });
    }
  }
  const { events } = await request(c, "/v1/inbox");
  assert.deepEqual(events.map((event) => event.eventId).sort(), [first.eventId, replay.eventId, unread.eventId].sort());
  console.log("Opening recovered after a partial response and restart, and a failed cache write rolled back the MLS read");
  console.log("Three paired nodes kept cover, body, and surface ciphertext in the durable event and outbox records");
  console.log("OpenMLS recovered after node crashes, applied a missed epoch, and denied stale drafts, replay, and removed-device decryption");
  if (automatic && !automaticRejoin) console.log("The retained node automatically recovered the published removal after both restarts and removed peers could not pull it");
}

try {
  for (const device of fixtureNodes) {
    prepare(device);
    device.gate = await peerGate();
  }
  const secrets = new Map();
  for (const device of fixtureNodes) {
    const peers = fixtureNodes.filter((peer) => peer !== device).map((peer) => {
      const pair = [device.id, peer.id].sort().join(":");
      if (!secrets.has(pair)) secrets.set(pair, randomBytes(32).toString("hex"));
      return { peerId: peer.id, label: peer.id, endpoint: "https://127.0.0.1:" + peer.gate.port,
        certSha256: peer.pin, bearerSecret: secrets.get(pair) };
    });
    ownFile(join(device.directory, "peers.json"), JSON.stringify({ peers }));
  }
  if (automaticBootstrap) await verifyAutomaticBootstrap();
  else await verifyProtectedGroup();
} catch (error) {
  for (const device of fixtureNodes) if (device.logs) console.error(device.id, device.logs);
  throw error;
} finally {
  await Promise.allSettled(fixtureNodes.map((device) => stop(device, "SIGKILL")));
  await Promise.allSettled(fixtureNodes.map((device) => device.gate?.close()));
  rmSync(working, { recursive: true, force: true });
}
