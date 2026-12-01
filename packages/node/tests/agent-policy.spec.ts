import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, expect, test } from "vitest";
import { checkApprovalPolicy, readGrantDocument, type ActionGrant } from "../src/agent-policy.js";
import { reduceActionDecision } from "../src/action-policy.js";
import { createNodeServer } from "../src/server.js";
import { NodeStore, readActionGrants } from "../src/store.js";
import type { Envelope, PeerConfig } from "../src/types.js";

const now = "2030-01-01T12:00:00.000Z";
const deadline = "2030-01-01T13:00:00.000Z";
const actionId = "share-context";
const peer: PeerConfig = {
  peerId: "peer:review", label: "Review", endpoint: "https://127.0.0.1:1",
  certSha256: "a".repeat(64), bearerSecret: "policy-fixture-secret",
};
const directories: string[] = [];
const stores = new Set<NodeStore>();

afterEach(() => {
  for (const store of stores) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  stores.clear();
});

function folder(): string {
  const directory = mkdtempSync(join(tmpdir(), "linko-agent-policy-"));
  directories.push(directory);
  return directory;
}

function openStore(actionGrants: ActionGrant[] = [], dbPath = ":memory:", at = now): NodeStore {
  const store = new NodeStore({ dbPath, actionGrants, clock: () => at, peers: [peer] });
  stores.add(store);
  return store;
}

function scopedPolicy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    risk: "high", requiresApproval: true, expiresAt: deadline, fanoutLimit: 1, byteLimit: 4096,
    action: { actionId, capability: "context.share", peerIds: [peer.peerId], bytes: 64 },
    ...overrides,
  };
}

function requestEnvelope(policy = scopedPolicy(), intent = "request"): Record<string, unknown> {
  return {
    kind: "collaboration.request", nonce: "scoped-request",
    cover: { title: "Share summary", actor: { kind: "agent-autonomous", id: "agent:fixture" } },
    semantic: { intent, availableActions: ["review", actionId] }, policy,
  };
}

function scopedEnvelope(policy = scopedPolicy(), intent = "request"): Envelope {
  return openStore().insertEnvelope(requestEnvelope(policy, intent)).item.envelope;
}

function grant(envelope: Envelope, overrides: Record<string, unknown> = {}): ActionGrant[] {
  return readGrantDocument({ grants: [{
    eventId: envelope.id, actionId, capability: "context.share",
    peerIds: [peer.peerId], maxBytes: 64, expiresAt: deadline, ...overrides,
  }] });
}

test.each([
  ["inform", { risk: "low", requiresApproval: true }, "POLICY_INTENT_DENIED"],
  ["request", { risk: "unknown", requiresApproval: true }, "POLICY_INVALID_RISK"],
  ["request", { risk: "high", requiresApproval: true }, "POLICY_CAPABILITY_REQUIRED"],
  ["command", { risk: "medium", requiresApproval: true }, "POLICY_CAPABILITY_REQUIRED"],
  ["delegate", scopedPolicy(), "POLICY_INTENT_DENIED"],
  ["request", scopedPolicy({ expiresAt: null }), "POLICY_EXPIRY_REQUIRED"],
  ["request", scopedPolicy({ expiresAt: now }), "APPROVAL_EXPIRED"],
  ["request", scopedPolicy({ expiresAt: "2030-02-30T10:00Z" }), "POLICY_INVALID_EXPIRY"],
  ["request", scopedPolicy({ action: { actionId } }), "POLICY_INVALID_ACTION"],
  ["request", scopedPolicy({ fanoutLimit: 0 }), "POLICY_FANOUT_LIMIT"],
  ["request", scopedPolicy({ byteLimit: 63 }), "POLICY_BYTE_LIMIT"],
  ["request", scopedPolicy({ byteLimit: 1.5 }), "POLICY_INVALID_BUDGET"],
] as const)("enforces intent %s and policy shape before approving (%s)", (intent, policy, code) => {
  const envelope = scopedEnvelope(policy, intent);
  const approval = { envelope, eventDigest: envelope.id, actionId, deviceId: "device:local", at: now, previous: null };
  expect(reduceActionDecision({ ...approval, decision: "approved" })).toMatchObject({ ok: false, code });
  expect(reduceActionDecision({ ...approval, decision: "rejected" })).toMatchObject({ ok: true, status: "rejected" });
});

test("local grants bind event, action, capability, paired targets, byte count, and expiry", () => {
  const envelope = scopedEnvelope();
  const check = (grants: ActionGrant[], hasPeer = true) =>
    checkApprovalPolicy(envelope, actionId, Date.parse(now), Date.parse(deadline), { grants, hasPeer: () => hasPeer });

  expect(check(grant(envelope))).toBeNull();
  expect(check([])?.code).toBe("POLICY_CAPABILITY_DENIED");
  expect(check(grant(envelope, { eventId: `sha256:${"e".repeat(64)}` }))?.code).toBe("POLICY_CAPABILITY_DENIED");
  expect(check(grant(envelope, { actionId: "other-action" }))?.code).toBe("POLICY_CAPABILITY_DENIED");
  expect(check(grant(envelope, { capability: "peer.send" }))?.code).toBe("POLICY_CAPABILITY_DENIED");
  expect(check(grant(envelope, { expiresAt: now }))?.code).toBe("POLICY_CAPABILITY_DENIED");
  expect(check(grant(envelope, { peerIds: ["peer:other"] }))?.code).toBe("POLICY_PEER_DENIED");
  expect(check(grant(envelope), false)?.code).toBe("POLICY_PEER_DENIED");
  expect(check(grant(envelope, { maxBytes: 63 }))?.code).toBe("POLICY_BYTE_LIMIT");
});

test("an approval persists once across restart, expiry, and revocation, with the same retry binding", async () => {
  const dbPath = join(folder(), "node.sqlite");
  const initial = openStore([], dbPath);
  const event = initial.insertEnvelope(requestEnvelope()).item.envelope;
  const another = initial.insertEnvelope({
    ...requestEnvelope(scopedPolicy({ expiresAt: "2030-01-02T12:00:00Z" })), nonce: "ungranted",
  }).item.envelope;
  const original = { eventId: event.id, state: "approved", deviceId: "device:fixture" };
  expect(() => initial.receipt(original)).toThrow(expect.objectContaining({ code: "POLICY_CAPABILITY_DENIED" }));
  initial.close();

  const approvedStore = openStore(grant(event), dbPath);
  expect(() => approvedStore.receipt({ ...original, actionId: "review" })).toThrow(
    expect.objectContaining({ code: "POLICY_ACTION_MISMATCH" }),
  );
  const confirmed = approvedStore.receipt(original);
  expect(confirmed).toMatchObject({ state: "approved", actionId });
  expect(confirmed.item.state.actions[actionId]?.status).toBe("approved");
  expect(approvedStore.outbox()).toEqual([]);
  const checkpoint = approvedStore.sync().nextCursor;
  approvedStore.close();

  const reopened = openStore([], dbPath, deadline);
  expect(reopened.receipt(original)).toMatchObject({ state: "approved", actionId });
  expect(reopened.sync(checkpoint).events).toEqual([]);
  expect(() => reopened.receipt({ ...original, eventId: another.id })).toThrow(
    expect.objectContaining({ code: "POLICY_CAPABILITY_DENIED" }),
  );
  expect(() => reopened.receipt({ ...original, deviceId: "device:other" })).toThrow(
    expect.objectContaining({ code: "ACTION_IDENTITY_MISMATCH" }),
  );

  const server = createNodeServer({ store: reopened });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing loopback address");
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/inbox/${event.id}`);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ eventId: event.id, facts: {
      decisionActionId: actionId, action: "approved", actionDecisions: [{ actionId, status: "approved", at: now }],
    } });
  } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});

test("the owner-only policy file is validated before loading", () => {
  const path = join(folder(), "policy.json");
  writeFileSync(path, JSON.stringify({ grants: [] }), { mode: 0o600 });
  expect(readActionGrants(path)).toEqual([]);
  writeFileSync(path, JSON.stringify({ grants: [{ capability: "invalid" }] }));
  expect(() => readActionGrants(path)).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
  const publicPath = join(folder(), "public.json");
  writeFileSync(publicPath, JSON.stringify({ grants: [] }), { mode: 0o644 });
  expect(() => readActionGrants(publicPath)).toThrow(expect.objectContaining({ code: "CONFIG_PERMISSIONS" }));
});

test("direct send enforces actual UTF-8 bytes and fan-out, before creating an outbox item", () => {
  const store = openStore();
  const message = {
    kind: "message.human", nonce: "budget", createdAt: now, inlineBody: "字".repeat(300),
    policy: { fanoutLimit: 1, byteLimit: 2000 },
  };
  const stored = store.insertEnvelope(message).item.envelope;
  const byteLength = Buffer.byteLength(JSON.stringify(stored), "utf8");
  expect(byteLength).toBeGreaterThan(JSON.stringify(stored).length);
  const constrained = (byteLimit: number, fanoutLimit = 1) => ({ ...message, policy: { fanoutLimit, byteLimit } });
  expect(() => store.send(constrained(byteLength - 1), peer.peerId, "fixture", "over-budget")).toThrow(
    expect.objectContaining({ code: "POLICY_BYTE_LIMIT" }),
  );
  expect(() => store.send(constrained(byteLength, 0), peer.peerId, "fixture", "no-peers")).toThrow(
    expect.objectContaining({ code: "POLICY_FANOUT_LIMIT" }),
  );
  expect(store.outbox()).toEqual([]);

  const allowed = store.send(constrained(byteLength), peer.peerId, "fixture", "within-budget");
  const replay = store.send(constrained(byteLength), peer.peerId, "fixture", "within-budget");
  expect(replay).toMatchObject({ eventId: allowed.eventId, duplicate: true });
  expect(store.outbox()).toHaveLength(1);
});

test("a pending job from an older database is checked before any network attempt", () => {
  const store = openStore();
  const event = store.insertEnvelope({ kind: "message.human", policy: { fanoutLimit: 0 } });
  store.db.prepare("INSERT INTO outbox(event_id, peer_id, status, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)")
    .run(event.eventId, peer.peerId, now, now);
  const server = createNodeServer({ store });
  try {
    expect(store.outbox()).toMatchObject([{ eventId: event.eventId, status: "rejected", attempts: 0 }]);
  } finally { server.close(); }
});
