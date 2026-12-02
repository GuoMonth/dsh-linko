import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalUnsignedCommitBytes, type MembershipOperation } from "@dsh-linko/group";
import { afterEach, expect, test } from "vitest";
import type { GroupProfile } from "../src/group-membership.js";
import { createPeerDelivery, encodePeerFrame } from "../src/peer-transport.js";
import { NodeStore, type NodeStoreOptions } from "../src/store.js";
import type { PeerConfig } from "../src/types.js";

const authority = generateKeyPairSync("ed25519");
const a = generateKeyPairSync("ed25519");
const b = generateKeyPairSync("ed25519");
const c = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const groupId = "group:test";
const signer = { principalId: "signer", deviceId: "signer-device" };
const profile: GroupProfile = {
  groupId,
  authority: signer,
  authorityKey: authority.publicKey,
  deviceKeys: new Map([["device-a", a.publicKey], ["device-b", b.publicKey], ["device-c", c.publicKey], ["stranger", stranger.publicKey]]),
};
const commits = [
  { kind: "add", principalId: "person:a", deviceId: "device-a" },
  { kind: "add", principalId: "person:b", deviceId: "device-b" },
] as const satisfies readonly MembershipOperation[];
const stores = new Set<NodeStore>();
const directories = new Set<string>();
const now = "2026-12-01T00:00:00Z";

function commit(sequence: number, parentHash: string | null, operations: readonly MembershipOperation[]) {
  const draft = { groupId, sequence, parentHash, signer, operations, commitHash: "pending", signature: "pending" };
  const bytes = Buffer.concat([Buffer.from("linko.group.membership.v1\0"), canonicalUnsignedCommitBytes(draft)]);
  return {
    ...draft,
    commitHash: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    signature: sign(null, bytes, authority.privateKey).toString("base64url"),
  };
}

function pairing(peerId: string): PeerConfig {
  return { peerId, label: peerId, endpoint: "https://127.0.0.1:1", certSha256: "f".repeat(64), bearerSecret: "fixture-pairing-" + peerId };
}

function start(nodeId: string, options: NodeStoreOptions = {}): NodeStore {
  const store = new NodeStore({ dbPath: ":memory:", nodeId, groupProfiles: [profile], clock: () => now, ...options });
  stores.add(store);
  return store;
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "message.human",
    cover: { title: "Fixture", preview: "", status: "message", actor: { id: "person:a", kind: "human" } },
    semantic: { intent: "inform", availableActions: [] },
    ...overrides,
  };
}

afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

test("verifies the signed roster and device signature before accepting a new post or a duplicate", () => {
  const sender = start("device-a", { peers: [pairing("device-b")], groupSigningKey: a.privateKey });
  const receiver = start("device-b", { peers: [pairing("device-a"), pairing("stranger")], groupSigningKey: b.privateKey });
  const roster = commit(1, null, commits);
  sender.groups.import(roster);
  const sent = sender.sendGroup(message(), groupId, "test", "one");
  const envelope = sent.item.envelope;
  expect(envelope).toMatchObject({ audience: groupId, group: { groupId, sequence: 1, headHash: roster.commitHash } });
  expect(JSON.parse(encodePeerFrame(createPeerDelivery(envelope, sender.nodeId)))).toMatchObject({ type: "group-post" });
  expect(() => receiver.receivePeer(envelope, "missing-roster", sender.nodeId)).toThrowError(expect.objectContaining({ code: "GROUP_HEAD_REQUIRED" }));
  expect(receiver.inbox()).toEqual([]);
  expect(receiver.groups.import({ ...roster, commitHash: "sha256:" + "0".repeat(64) })).toMatchObject({ reason: "invalid-signature" });
  receiver.groups.import(roster);
  const { id: _id, ...unsignedId } = envelope;
  expect(() => receiver.receivePeer({ ...unsignedId, nonce: "changed" }, "tampered", sender.nodeId)).toThrowError(expect.objectContaining({ code: "GROUP_SIGNATURE_INVALID" }));
  expect(() => receiver.receivePeer(envelope, "unrelated-peer", "stranger")).toThrowError(expect.objectContaining({ code: "GROUP_SIGNATURE_INVALID" }));
  expect(() => receiver.insertEnvelope(envelope)).toThrowError(expect.objectContaining({ code: "GROUP_SEND_REQUIRED" }));
  expect(() => sender.send(envelope, "device-b", "test", "direct")).toThrowError(expect.objectContaining({ code: "GROUP_SEND_REQUIRED" }));
  expect(receiver.receivePeer(envelope, "first", sender.nodeId)).toMatchObject({ eventId: sent.eventId, duplicate: false });
  expect(receiver.receivePeer(envelope, "retry", sender.nodeId)).toMatchObject({ eventId: sent.eventId, duplicate: true });
  expect(receiver.inbox()).toHaveLength(1);

  const waiting = sender.sendGroup(message({ nonce: "later" }), groupId, "test", "later");
  const removal = commit(2, roster.commitHash, [{ kind: "remove", principalId: "person:a", deviceId: sender.nodeId }]);
  for (const node of [sender, receiver]) node.groups.import(removal);
  expect(receiver.receivePeer(envelope, "prior", sender.nodeId)).toMatchObject({ eventId: sent.eventId, duplicate: true });
  expect(() => receiver.receivePeer(waiting.item.envelope, "late", sender.nodeId)).toThrowError(expect.objectContaining({ code: "GROUP_PAIR_REQUIRED" }));
  expect(() => sender.requireOutboundDelivery(waiting.item.envelope, receiver.nodeId)).toThrowError(expect.objectContaining({ code: "GROUP_NOT_MEMBER" }));
  expect(sender.sendGroup(message(), groupId, "test", "one")).toMatchObject({ eventId: sent.eventId, duplicate: true });
  expect(receiver.inbox()).toHaveLength(1);
});

test("preserves missing parents and quarantined conflicts across a SQLite restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "linko-roster-test-"));
  directories.add(directory);
  const options = { dbPath: join(directory, "node.sqlite"), peers: [pairing("device-b")], groupSigningKey: a.privateKey };
  const first = commit(1, null, commits);
  const second = commit(2, first.commitHash, [{ kind: "replace", principalId: "person:b", oldDeviceId: "device-b", newDeviceId: "stranger" }]);
  const conflict = commit(2, first.commitHash, [{ kind: "remove", principalId: "person:b" }]);
  let node = start("device-a", options);
  expect(node.groups.import(second)).toMatchObject({ kind: "pending", pending: 1, headHash: null });
  node.close();
  node = start("device-a", options);
  expect(node.groups.inspect(groupId)).toMatchObject({ pending: 1, headHash: null });
  expect(node.groups.import(first)).toMatchObject({ kind: "applied", pending: 0, headHash: second.commitHash });
  expect(node.groups.import(conflict)).toMatchObject({ kind: "quarantined", blocked: { acceptedHash: second.commitHash } });
  const blocked = node.groups.inspect(groupId);
  node.close();
  node = start("device-a", options);
  expect(node.groups.inspect(groupId)).toEqual(blocked);
  expect(() => node.sendGroup(message(), groupId, "test", "blocked")).toThrowError(expect.objectContaining({ code: "GROUP_MEMBERSHIP_BLOCKED" }));
});

test("requires a fresh provisioned ID and key for the removed principal's signed MLS rejoin", () => {
  const initial = commit(1, null, [...commits, { kind: "add", principalId: "person:c", deviceId: "device-c" }]);
  const removed = commit(2, initial.commitHash, [{ kind: "remove", principalId: "person:c", deviceId: "device-c" }]);
  for (const attempt of [
    { principalId: "person:c", deviceId: "stranger", key: stranger.publicKey, expected: "stranger" },
    { principalId: "person:c", deviceId: "device-c", key: stranger.publicKey, expected: null },
    { principalId: "person:c", deviceId: "stranger", key: c.publicKey, expected: null },
    { principalId: "person:other", deviceId: "stranger", key: stranger.publicKey, expected: null },
  ]) {
    const deviceKeys = new Map(profile.deviceKeys);
    deviceKeys.set(attempt.deviceId, attempt.key);
    const node = start("device-a", { groupProfiles: [{ ...profile, deviceKeys, mlsCoordinatorDeviceId: "device-a" }] });
    node.groups.import(initial);
    node.groups.import(removed);
    const addition = commit(3, removed.commitHash, [{ kind: "add", principalId: attempt.principalId, deviceId: attempt.deviceId }]);
    expect(node.groups.import(addition).kind).toBe("applied");
    expect(node.groups.mlsRoster(groupId, "device-a", addition.commitHash).rejoinDeviceId).toBe(attempt.expected);
  }
});

test("rejects narrower audiences and expired requests before they create an event or an outbox row", () => {
  const node = start("device-a", { peers: [pairing("device-b")], groupSigningKey: a.privateKey });
  node.groups.import(commit(1, null, commits));
  expect(() => node.sendGroup(message({ audience: "device-a" }), groupId, "test", "audience")).toThrowError(expect.objectContaining({ code: "GROUP_AUDIENCE_MISMATCH" }));
  expect(() => node.sendGroup(message({ policy: { expiresAt: now } }), groupId, "test", "expired")).toThrowError(expect.objectContaining({ code: "GROUP_POST_EXPIRED" }));
  expect(() => node.sendGroup(message({ policy: { fanoutLimit: 0 } }), groupId, "test", "fanout")).toThrowError(expect.objectContaining({ code: "POLICY_FANOUT_LIMIT" }));
  expect(node.inbox()).toEqual([]);
  expect(node.outbox()).toEqual([]);
});

test("requires complete pairing and gives excess recipients durable admission slots", () => {
  const roster = commit(1, null, [...commits, { kind: "add", principalId: "person:c", deviceId: "device-c" }]);
  const peerB = pairing("device-b");
  const peerC = pairing("device-c");
  const missingPeer = start("device-a", { peers: [peerB], groupSigningKey: a.privateKey });
  missingPeer.groups.import(roster);
  expect(() => missingPeer.sendGroup(message(), groupId, "test", "missing")).toThrowError(expect.objectContaining({ code: "PEER_NOT_FOUND" }));
  expect(missingPeer.inbox()).toEqual([]);
  expect(missingPeer.outbox()).toEqual([]);

  const node = start("device-a", { peers: [peerB, peerC], groupSigningKey: a.privateKey });
  node.groups.import(roster);
  expect(() => node.sendGroup(message({ policy: { fanoutLimit: 1 } }), groupId, "test", "fanout")).toThrowError(expect.objectContaining({ code: "POLICY_FANOUT_LIMIT" }));
  const first = node.send(message(), peerB.peerId, "test", "direct");
  for (let position = 0; position < 63; position++) {
    node.sendGroup(message(), groupId, "test", "post-" + position);
  }
  const accepted = node.sendGroup(message(), groupId, "test", "overflow");
  expect(node.outboxForEvent(accepted.eventId).filter(({ admissionPending }) => admissionPending)).toHaveLength(1);
  const previous = node.sendGroup(message(), groupId, "test", "post-62");
  expect(previous.duplicate).toBe(true);
  const direct = { eventId: first.eventId, peerId: peerB.peerId };
  node.markSending(direct);
  node.markOutboxResult(direct, true);
  node.admitGroupOutboxBatch();
  expect(node.sendGroup(message(), groupId, "test", "overflow")).toMatchObject({ eventId: accepted.eventId, duplicate: true });
  expect(node.outboxForEvent(accepted.eventId).filter(({ admissionPending }) => admissionPending)).toHaveLength(0);
  expect(node.outboxForEvent(accepted.eventId).map(({ peerId }) => peerId)).toEqual(["device-b", "device-c"]);
});

test("bounds admission for two 500-member plans and recovers without replacing identities or skipping revocation", () => {
  const directory = mkdtempSync(join(tmpdir(), "linko-outbox-plan-"));
  directories.add(directory);
  const remote = Array.from({ length: 499 }, (_, index) => {
    const id = String(index).padStart(3, "0");
    return { deviceId: "device-peer-" + id, principalId: "person:peer-" + id, key: generateKeyPairSync("ed25519").publicKey };
  });
  const deviceKeys = new Map([["device-a", a.publicKey]]);
  for (const { deviceId, key } of remote) deviceKeys.set(deviceId, key);
  const options = {
    dbPath: join(directory, "node.sqlite"),
    groupProfiles: [{ ...profile, deviceKeys }],
    peers: remote.map(({ deviceId }) => pairing(deviceId)),
    groupSigningKey: a.privateKey,
  };
  const operations = [commits[0], ...remote.map(({ deviceId, principalId }) => ({ kind: "add", deviceId, principalId } as const))];
  const initial = commit(1, null, operations.slice(0, 250));
  const full = commit(2, initial.commitHash, operations.slice(250));
  const input = message({ policy: { fanoutLimit: 499 } });
  let node = start("device-a", options);
  node.groups.import(initial);
  expect(node.groups.import(full)).toMatchObject({ sequence: 2, kind: "applied" });
  const first = node.sendGroup(input, groupId, "test", "first-plan");
  const second = node.sendGroup(input, groupId, "test", "second-plan");
  const firstJobs = node.outboxForEvent(first.eventId);
  const secondJobs = node.outboxForEvent(second.eventId);
  expect(firstJobs).toHaveLength(499);
  expect(firstJobs.filter(({ admissionPending }) => admissionPending)).toHaveLength(371);
  expect(secondJobs).toHaveLength(499);
  expect(secondJobs.every(({ admissionPending }) => admissionPending)).toBe(true);
  expect(() => node.sendGroup(input, groupId, "test", "overflow")).toThrowError(expect.objectContaining({ code: "GROUP_QUEUE_FULL" }));
  expect(node.inbox().map(({ eventId }) => eventId)).toEqual([second.eventId, first.eventId]);
  for (const job of firstJobs.slice(0, 40)) {
    node.markSending(job);
    node.markOutboxResult(job, true);
  }
  node.admitGroupOutboxBatch();
  const planned = node.outboxForEvent(first.eventId);
  expect(planned.filter(({ admissionPending }) => admissionPending)).toHaveLength(339);
  expect(node.outboxForEvent(second.eventId)).toEqual(secondJobs);
  node.close();

  node = start("device-a", options);
  expect(node.outboxForEvent(first.eventId)).toEqual(planned);
  expect(node.sendGroup(input, groupId, "test", "first-plan")).toMatchObject({ eventId: first.eventId, duplicate: true });
  expect(node.outboxStatus(first.eventId)).toBe("queued");
  const revoked = remote[0];
  assert(revoked);
  node.groups.import(commit(3, full.commitHash, [{ kind: "remove", deviceId: revoked.deviceId, principalId: revoked.principalId }]));
  node.admitGroupOutboxBatch();
  const next = node.nextOutbox();
  assert(next);
  expect(next.item.eventId).toBe(first.eventId);
  expect(() => node.requireOutboundDelivery(next.envelope, next.item.peerId)).toThrowError(expect.objectContaining({ code: "GROUP_HEAD_MISMATCH" }));
  node.markOutboxResult(next.item, false, "GROUP_HEAD_MISMATCH", true);
  expect(node.outboxForEvent(first.eventId).find(({ peerId }) => peerId === next.item.peerId)).toMatchObject({ status: "rejected", attempts: 0 });
  expect(node.outboxForEvent(first.eventId).filter(({ status }) => status === "confirmed")).toHaveLength(40);
});

test("migrates legacy delivery rows and retries only interrupted jobs", () => {
  const directory = mkdtempSync(join(tmpdir(), "linko-outbox-upgrade-"));
  directories.add(directory);
  const peer = pairing("device-b");
  const options = { dbPath: join(directory, "node.sqlite"), peers: [peer], groupSigningKey: a.privateKey };
  const node = start("device-a", options);
  node.groups.import(commit(1, null, commits));
  const direct = node.send(message(), peer.peerId, "test", "legacy-direct");
  const group = node.sendGroup(message(), groupId, "test", "legacy-group");
  const directJob = { eventId: direct.eventId, peerId: peer.peerId };
  node.markSending(directJob);
  node.markOutboxResult(directJob, true);
  node.markSending({ eventId: group.eventId, peerId: peer.peerId });
  const checkpoint = node.sync().nextCursor;
  node.db.exec(`
    ALTER TABLE outbox RENAME TO outbox_current;
    CREATE TABLE outbox (
      event_id TEXT PRIMARY KEY REFERENCES events(event_id), peer_id TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO outbox SELECT * FROM outbox_current ORDER BY rowid;
    DROP TABLE outbox_current;
  `);
  node.close();

  const restarted = start("device-a", options);
  expect(restarted.outboxForEvent(direct.eventId)).toEqual([{ ...directJob, status: "confirmed", attempts: 1, nextAttemptAt: null }]);
  expect(restarted.outboxForEvent(group.eventId)).toMatchObject([{ peerId: peer.peerId, status: "retry_wait", attempts: 1 }]);
  expect(restarted.sync(checkpoint).events.map(({ eventId }) => eventId)).toEqual([group.eventId]);
  expect(restarted.sendGroup(message(), groupId, "test", "legacy-group")).toMatchObject({ eventId: group.eventId, duplicate: true });
});

test("paired catch-up accepts consecutive signed pages and blocks a verified fork", () => {
  const source = start("device-a");
  const follower = start("device-b");
  const first = commit(1, null, commits);
  source.groups.import(first);
  const genesis = { groupId, sequence: 0, headHash: null };
  const bootstrap = source.groups.serveCommits(genesis, source.nodeId, follower.nodeId);
  follower.groups.applyPage(genesis, bootstrap);
  expect(follower.groups.cursor(groupId)?.headHash).toBe(first.commitHash);
  expect(() => source.groups.serveCommits(genesis, source.nodeId, "stranger")).toThrowError(
    expect.objectContaining({ code: "GROUP_NOT_AVAILABLE" }),
  );

  const correct = commit(2, first.commitHash, [{ kind: "add", principalId: "person:c", deviceId: "device-c" }]);
  const fork = commit(2, first.commitHash, [{ kind: "add", principalId: "person:d", deviceId: "stranger" }]);
  source.groups.import(correct);
  follower.groups.import(fork);
  const cursor = { groupId, sequence: 2, headHash: fork.commitHash };
  expect(() => follower.groups.applyPage(cursor, { commits: [{ ...correct, signature: "forged" }] })).toThrow("invalid-signature");
  expect(follower.groups.cursor(groupId)).toEqual(cursor);
  follower.groups.applyPage(cursor, source.groups.serveCommits(cursor, source.nodeId, follower.nodeId));
  expect(follower.groups.cursor(groupId)).toBeNull();
  expect(follower.groups.inspect(groupId).blocked?.sequence).toBe(2);

  source.groups.import(commit(3, correct.commitHash, [{ kind: "remove", principalId: "person:b", deviceId: "device-b" }]));
  expect(() => source.groups.serveCommits(genesis, source.nodeId, follower.nodeId)).toThrowError(
    expect.objectContaining({ code: "GROUP_NOT_AVAILABLE" }),
  );
});

test("membership history is returned in bounded contiguous pages", () => {
  const source = start("device-a");
  const follower = start("device-b");
  let last = commit(1, null, commits);
  source.groups.import(last);
  for (let sequence = 2; sequence <= 10; sequence++) {
    const kind = sequence % 2 === 0 ? "add" : "remove";
    last = commit(sequence, last.commitHash, [{ kind, principalId: "person:c", deviceId: "device-c" }]);
    source.groups.import(last);
  }
  const genesis = { groupId, sequence: 0, headHash: null };
  const page = source.groups.serveCommits(genesis, source.nodeId, follower.nodeId);
  expect(page.commits).toHaveLength(8);
  follower.groups.applyPage(genesis, page);
  const head = follower.groups.cursor(groupId);
  if (!head) throw new Error("expected an accepted head");
  expect(head.sequence).toBe(8);
  follower.groups.applyPage(head, source.groups.serveCommits(head, source.nodeId, follower.nodeId));
  expect(follower.groups.cursor(groupId)).toEqual({ groupId, sequence: 10, headHash: last.commitHash });
});
