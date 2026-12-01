import assert from "node:assert/strict";
import { createNodeServer } from "./dist/server.js";

const server = createNodeServer({ dbPath: ":memory:", nodeId: "node:contract" });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const base = `http://127.0.0.1:${address.port}`;

async function request(path, options) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options?.headers ?? {}) },
  });
  const body = await response.json();
  assert.equal(response.ok, true, JSON.stringify(body));
  return body;
}

try {
  const created = await request("/v1/envelopes", {
    method: "POST",
    body: JSON.stringify({
      kind: "message.note",
      cover: { title: "Cross-package contract", preview: "The UI must see this cover." },
      semantic: { intent: "request", availableActions: ["approve", "reject"] },
      policy: { requiresApproval: true },
    }),
  });
  const page = await request("/v1/sync");
  assert.equal((await fetch(`${base}/v1/node`, { headers: { origin: "http://127.0.0.1:4173" } })).headers.get("access-control-allow-origin"), "http://127.0.0.1:4173");
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].id, created.eventId);
  assert.equal(typeof page.events[0].cover.title, "string");
  assert.ok(Array.isArray(page.events[0].facts.devices));

  const model = await import(new URL("../../packages/web/dist/model.js", import.meta.url));
  const parsed = model.parseEnvelopeBatch(page);
  assert.equal(parsed.envelopes.length, 1);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.envelopes[0].id, created.eventId);

  const receipt = await request("/v1/receipts", {
    method: "POST",
    body: JSON.stringify({ eventId: created.eventId, actionId: "approve", state: "approved", deviceId: "device:web" }),
  });
  assert.equal(receipt.item.eventId, created.eventId);
  assert.equal(receipt.item.state.actions.approve.status, "approved");

  const scoped = await request("/v1/envelopes", {
    method: "POST",
    body: JSON.stringify({
      kind: "collaboration.request",
      cover: { title: "Scoped action", actor: { kind: "agent-autonomous", id: "agent:fixture" } },
      semantic: { intent: "request", availableActions: ["review", "share-summary"] },
      policy: {
        risk: "high", requiresApproval: true, expiresAt: new Date(Date.now() + 60_000).toISOString(),
        fanoutLimit: 1, byteLimit: 4096,
        action: { actionId: "share-summary", capability: "context.share", peerIds: ["peer:review"], bytes: 64 },
      },
    }),
  });
  const scopedEvent = model.parseEnvelope(scoped.event);
  assert.equal(scopedEvent.facts.decisionActionId, "share-summary");
  assert.equal(scopedEvent.policy.action.capability, "context.share");
  const { postReceipt } = await import(new URL("../../packages/web/dist/api.js", import.meta.url));
  const decision = { eventId: scoped.eventId, actionId: scopedEvent.facts.decisionActionId, deviceId: "device:web" };
  const blocked = await postReceipt(base, { ...decision, state: "approved" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "POLICY_CAPABILITY_DENIED");
  const rejected = await postReceipt(base, { ...decision, state: "rejected" });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.value.envelope.facts.action, "rejected");
  assert.deepEqual(rejected.value.envelope.facts.actionDecisions.map(({ actionId, status }) => ({ actionId, status })), [
    { actionId: "share-summary", status: "rejected" },
  ]);

  console.log("Cross-package contract smoke passed: node sync, approval, and scoped action denial and audit");
} finally {
  await new Promise((resolve) => server.close(resolve));
}
