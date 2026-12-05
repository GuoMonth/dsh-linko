import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export const name = "linko-acceptance";
export const inject = ["tools"];

const resultPrefix = "Linko DSH acceptance: ";
const eventTitle = "Linko installation smoke";
const eventBody = "Please review this local test message.";

export async function apply(ctx) {
  const mode = process.env.LINKO_DSH_SMOKE_MODE;
  const ready = AbortSignal.timeout(20_000);
  let definitions;
  do {
    try {
      definitions = typeof ctx.tools.getAll === "function" ? ctx.tools.getAll() : ctx.tools.definitions();
      if (mode === "removed" || definitions.some(({ name }) => name === "linko_draft")) break;
    } catch (error) {
      if (error.name !== "ToolRegistryUnavailableError") throw error;
    }
    await delay(25, undefined, { signal: ready });
  } while (true);
  const names = definitions.map(({ name }) => name).filter((name) => name.startsWith("linko_")).sort();
  if (mode === "removed") {
    assert.deepEqual(names, []);
    console.log(resultPrefix + "{}");
    return;
  }

  assert.deepEqual(names, ["linko_draft", "linko_inbox", "linko_inspect"]);
  const call = async (name, args, errorExpected = false) => {
    const batch = await ctx.tools.execute({
      signal: AbortSignal.timeout(5000),
      calls: [{ type: "tool-call", id: name, name, arguments: JSON.stringify(args) }],
    });
    const [{ result }] = batch.results;
    assert.equal(result.isError, errorExpected, JSON.stringify(result));
    if (!errorExpected) {
      assert.deepEqual(JSON.parse(result.content[0].text), result.value);
      return result.value;
    }
  };
  const { inboxUrl, events } = await call("linko_inbox", {});
  const web = new URL(inboxUrl);
  const api = new URL(web.searchParams.get("api"));
  assert.equal(web.hostname, "127.0.0.1");
  assert.equal(api.hostname, "127.0.0.1");
  const request = async (url, expected, options = {}) => {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, expected, url.toString());
    return response;
  };
  assert.match(await (await request(web, 200)).text(), /app\.js/);
  assert.match((await request(new URL("/app.js", web), 200)).headers.get("content-type"), /javascript/);
  const { nodeId } = await (await request(new URL("/v1/health", api), 200)).json();
  if (mode === "restart") {
    assert.deepEqual(events.map(({ title }) => title), [eventTitle]);
    console.log(resultPrefix + JSON.stringify({ api: api.origin, web: web.origin, nodeId, eventId: events[0].id }));
    return;
  }

  assert.deepEqual(events, []);
  await call("linko_inbox", { limit: 51 }, true);
  await call("linko_inspect", {}, true);
  const seed = await request(new URL("/v1/envelopes", api), 201, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ envelope: {
      kind: "collaboration.request",
      cover: { title: eventTitle, preview: eventBody, actor: { kind: "agent-autonomous", id: "agent:fixture" } },
      semantic: { intent: "request", availableActions: ["approve", "reject"] },
      policy: { risk: "medium", requiresApproval: true, expiresAt: null },
      inlineBody: eventBody,
    } }),
  });
  const { eventId } = await seed.json();
  const listed = await call("linko_inbox", { limit: 1 });
  assert.deepEqual(listed.events, [{ id: eventId, title: eventTitle, kind: "collaboration.request" }]);
  const inspected = await call("linko_inspect", { eventId });
  assert.equal(inspected.body, eventBody);
  assert.equal(inspected.truncated, false);
  const draft = await call("linko_draft", { eventId, body: "Here is a proposed reply." });
  assert.equal(draft.title, "Re: " + eventTitle);
  assert.equal(draft.body, "Here is a proposed reply.");
  assert.deepEqual((await call("linko_inbox", {})).events, listed.events);

  const item = new URL("/v1/inbox/" + encodeURIComponent(eventId), api);
  assert.equal((await (await request(item, 200)).json()).facts.action, "requested");
  const decision = await request(new URL("/v1/receipts", api), 200, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: web.origin },
    body: JSON.stringify({ eventId, state: "approved", actionId: "approve", deviceId: "device:fixture" }),
  });
  assert.equal(decision.headers.get("access-control-allow-origin"), web.origin);
  assert.equal((await (await request(item, 200)).json()).facts.action, "approved");
  await request(item, 403, { headers: { Origin: "http://127.0.0.1:1" } });
  console.log(resultPrefix + JSON.stringify({ api: api.origin, web: web.origin, nodeId, eventId }));
}
