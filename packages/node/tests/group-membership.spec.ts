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
const stranger = generateKeyPairSync("ed25519");
const groupId = "group:test";
const signer = { principalId: "signer", deviceId: "signer-device" };
const profile: GroupProfile = {
  groupId,
  authority: signer,
  authorityKey: authority.publicKey,
  deviceKeys: new Map([["device-a", a.publicKey], ["device-b", b.publicKey], ["stranger", stranger.publicKey]]),
};
const commits = [
  { kind: "add", principalId: "person:a", deviceId: "device-a" },
  { kind: "add", principalId: "person:b", deviceId: "device-b" },
] satisfies MembershipOperation[];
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
  expect(() => sender.requireGroupOutbound(waiting.item.envelope, receiver.nodeId)).toThrowError(expect.objectContaining({ code: "GROUP_NOT_MEMBER" }));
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

test("rejects narrower audiences and expired requests before they create an event or an outbox row", () => {
  const node = start("device-a", { peers: [pairing("device-b")], groupSigningKey: a.privateKey });
  node.groups.import(commit(1, null, commits));
  expect(() => node.sendGroup(message({ audience: "device-a" }), groupId, "test", "audience")).toThrowError(expect.objectContaining({ code: "GROUP_AUDIENCE_MISMATCH" }));
  expect(() => node.sendGroup(message({ policy: { expiresAt: now } }), groupId, "test", "expired")).toThrowError(expect.objectContaining({ code: "GROUP_POST_EXPIRED" }));
  expect(() => node.sendGroup(message({ policy: { fanoutLimit: 0 } }), groupId, "test", "fanout")).toThrowError(expect.objectContaining({ code: "POLICY_FANOUT_LIMIT" }));
  expect(node.inbox()).toEqual([]);
  expect(node.outbox()).toEqual([]);
});

test("bounds pending group jobs and keeps command retries idempotent at the limit", () => {
  const node = start("device-a", { peers: [pairing("device-b")], groupSigningKey: a.privateKey });
  node.groups.import(commit(1, null, commits));
  for (let position = 0; position < 128; position++) {
    node.sendGroup(message(), groupId, "test", "post-" + position);
  }
  expect(() => node.sendGroup(message(), groupId, "test", "overflow")).toThrowError(expect.objectContaining({ code: "GROUP_QUEUE_FULL" }));
  const previous = node.sendGroup(message(), groupId, "test", "post-127");
  expect(previous.duplicate).toBe(true);
  node.markOutboxResult(previous.eventId, true);
  expect(node.sendGroup(message(), groupId, "test", "overflow").duplicate).toBe(false);
});
