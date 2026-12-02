import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { NodeStore, StoreError, type NodeStoreOptions, type PendingOutbox } from "./store.js";
import { decisionActionId } from "./agent-policy.js";
import { hasGroupScope } from "./group-membership.js";
import type { LanDiscovery } from "./discovery.js";
import { LiveHub } from "./live.js";
import { startMembershipCatchup } from "./membership-catchup.js";
import { MAILBOX_REQUEST_BYTES, type MlsMailbox, useMlsMailbox } from "./mls-mailbox.js";
import type { MlsRuntime } from "./mls-runtime.js";
import type { PeerExchange } from "./peer-exchange.js";
import { attachPeerLive, PeerLiveSender } from "./peer-live.js";
import { MLS_CONTROL_BYTES } from "./mls-envelope.js";
import { authenticatePeer, createPeerDelivery, deliverOverHttps, DIRECT_DELIVERY_PATH, GROUP_COMMITS_PATH, GROUP_DELIVERY_PATH, MLS_BOOTSTRAP_PATH, MLS_MAILBOX_PATH, MLS_REJOIN_PATH, MLS_REMOVAL_PATH, PEER_HINTS_PATH, peerReceiptDelayMs, readJsonBody as readBody, record } from "./peer-transport.js";

export { isPeerCertificateValid } from "./peer-transport.js";

const MAX_IN_FLIGHT_DELIVERIES = 4;

export interface NodeServerOptions extends NodeStoreOptions {
  store?: NodeStore;
  allowedOrigins?: readonly string[];
  /** Enable the advisory local live channel. REST remains the recovery path. */
  websocket?: boolean;
  peerWss?: boolean;
  discovery?: Pick<LanDiscovery, "snapshot"> | undefined;
  mls?: MlsRuntime | undefined;
  mailbox?: MlsMailbox | undefined;
  peerExchange?: PeerExchange | undefined;
}

function json(res: ServerResponse, status: number, value: unknown, origin?: string, allowedOrigins: readonly string[] = []): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  if (origin !== undefined && allowedOrigins.includes(origin)) { res.setHeader("access-control-allow-origin", origin); res.setHeader("vary", "Origin"); }
  res.end(JSON.stringify(value));
}
function errorResponse(res: ServerResponse, error: unknown, origin?: string, allowedOrigins: readonly string[] = []): void {
  if (error instanceof StoreError) { json(res, error.status, { error: { code: error.code, message: error.message, ...error.details } }, origin, allowedOrigins); return; }
  json(res, 500, { error: { code: "INTERNAL_ERROR", message: "internal server error" } }, origin, allowedOrigins);
}
function wireEvent(item: ReturnType<NodeStore["sync"]>["events"][number], store: NodeStore): Record<string, unknown> {
  const actionId = decisionActionId(item.envelope);
  const actions = Object.entries(item.state.actions);
  const selected = actionId === null ? undefined : item.state.actions[actionId];
  const action = selected?.status ?? actions[0]?.[1].status ?? "requested";
  const actionDecisions = actions
    .filter(([, fact]) => fact.status === "approved" || fact.status === "rejected")
    .sort(([, first], [, second]) => Date.parse(second.updatedAt) - Date.parse(first.updatedAt))
    .slice(0, 6)
    .map(([actionId, fact]) => ({ actionId, status: fact.status, at: fact.updatedAt }));
  const outbound = store.outboxStatus(item.eventId) ?? "confirmed";
  return {
    ...item.envelope,
    eventId: item.eventId,
    cursor: item.cursor,
    originPeerId: item.originPeerId,
    facts: {
      outbound,
      storage: "usable",
      inbox: item.state.delivered ? "delivered" : "absent",
      acknowledgement: item.state.acknowledgedAt === null ? "absent" : "acknowledged",
      action,
      decisionActionId: actionId,
      actionDecisions,
      devices: item.state.devices.map((device) => ({ deviceId: device.deviceId, label: device.deviceId, presentation: device.presentation })),
    },
  };
}
function queryLimit(url: URL): number {
  const raw = url.searchParams.get("limit"); if (!raw) return 100; const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new StoreError("INVALID_INPUT", "limit must be a positive integer"); return value;
}
function localHostAllowed(value: string | undefined): boolean {
  if (!value) return false;
  const host = value.startsWith("[") ? value.slice(1, value.indexOf("]")) : value.split(":")[0];
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
function mutationContentType(req: IncomingMessage): void {
  const [mediaType = ""] = String(req.headers["content-type"] ?? "").split(";", 1);
  if (mediaType.trim().toLowerCase() !== "application/json") throw new StoreError("INVALID_CONTENT_TYPE", "mutations require application/json", 415);
}

async function route(
  req: IncomingMessage, res: ServerResponse, store: NodeStore, allowedOrigins: readonly string[], peerOnly: boolean,
  liveHub: LiveHub | undefined,
  { discovery, mls, mailbox, peerExchange }: Pick<NodeServerOptions, "discovery" | "mls" | "mailbox" | "peerExchange">,
): Promise<void> {
  if (peerOnly) {
    const path = req.url?.split("?", 1)[0];
    if (req.method !== "POST" || (path !== DIRECT_DELIVERY_PATH && path !== GROUP_DELIVERY_PATH
      && path !== GROUP_COMMITS_PATH && path !== PEER_HINTS_PATH && path !== MLS_BOOTSTRAP_PATH
      && path !== MLS_REMOVAL_PATH && path !== MLS_REJOIN_PATH && path !== MLS_MAILBOX_PATH) || (mailbox && path !== MLS_MAILBOX_PATH)) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "peer route not found" } }); return;
    }
    mutationContentType(req);
    const peer = authenticatePeer(store, req.headers.authorization);
    if (path === MLS_MAILBOX_PATH) {
      if (!mailbox) throw new StoreError("MAILBOX_NOT_AVAILABLE", "protected mailbox is unavailable", 404);
      json(res, 200, await mailbox.serve(await readBody(req, MAILBOX_REQUEST_BYTES), peer.peerId));
      return;
    }
    if (path === PEER_HINTS_PATH) {
      if (!peerExchange) throw new StoreError("DISCOVERY_NOT_AVAILABLE", "peer hints are unavailable", 404);
      json(res, 200, peerExchange.serve(peer.peerId, await readBody(req, 1024)));
      return;
    }
    if (path === GROUP_COMMITS_PATH) {
      const cursor = await readBody(req, 4096);
      json(res, 200, store.groups.serveCommits(cursor, store.nodeId, peer.peerId));
      return;
    }
    if (path === MLS_BOOTSTRAP_PATH) {
      if (!mls) throw new StoreError("GROUP_NOT_AVAILABLE", "MLS bootstrap is unavailable to this peer", 404);
      const scope = await readBody(req, 4096);
      json(res, 200, await mls.serveBootstrap(store, scope, peer.peerId));
      return;
    }
    if (path === MLS_REMOVAL_PATH) {
      if (!mls) throw new StoreError("GROUP_NOT_AVAILABLE", "MLS removal is unavailable to this peer", 404);
      const scope = await readBody(req, 4096);
      const removal = store.groups.authorizeMlsRemoval(scope, store.nodeId, peer.peerId);
      const artifact = await mls.exportRemoval(store, removal);
      store.groups.authorizeMlsRemoval(scope, store.nodeId, peer.peerId);
      json(res, 200, artifact);
      return;
    }
    if (path === MLS_REJOIN_PATH) {
      if (!mls) throw new StoreError("GROUP_NOT_AVAILABLE", "MLS rejoin is unavailable to this peer", 404);
      const scope = await readBody(req, MLS_CONTROL_BYTES);
      json(res, 200, await mls.serveRejoin(store, scope, peer.peerId));
      return;
    }
    const body = await readBody(req);
    const input = record(body);
    const grouped = path === GROUP_DELIVERY_PATH;
    const envelope = record(grouped ? input?.envelope : input?.envelope ?? input?.event ?? body);
    if (!envelope || grouped !== hasGroupScope(envelope)) {
      throw new StoreError("INVALID_INPUT", "peer delivery payload does not match the route");
    }
    const result = store.receivePeer(envelope, input?.attemptId, peer.peerId);
    const delayMs = peerReceiptDelayMs();
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    json(res, result.duplicate ? 200 : 201, { eventId: result.eventId, delivery: "confirmed", duplicate: result.duplicate });
    return;
  }
  if (!localHostAllowed(req.headers.host)) throw new StoreError("HOST_NOT_ALLOWED", "local API accepts loopback Host only", 403);
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (origin !== undefined && !allowedOrigins.includes(origin)) throw new StoreError("ORIGIN_NOT_ALLOWED", "Origin is not allowed", 403);
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    if (origin !== undefined) { res.setHeader("access-control-allow-origin", origin); res.setHeader("vary", "Origin"); }
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS"); res.setHeader("access-control-allow-headers", "content-type"); res.end(); return;
  }
  if (req.method === "GET" && url.pathname === "/v1/health") { json(res, 200, { ...store.health(), timestamp: new Date().toISOString() }, origin, allowedOrigins); return; }
  if (req.method === "GET" && url.pathname === "/v1/node") {
    const info = store.nodeInfo();
    if (liveHub) {
      const capabilities = info.capabilities && typeof info.capabilities === "object" ? info.capabilities as Record<string, unknown> : {};
      info.capabilities = { ...capabilities, websocketHints: true };
      const notes: unknown[] = Array.isArray(info.notes) ? info.notes : [];
      info.notes = [...notes, "WebSocket is an advisory live channel; REST cursor sync remains canonical recovery."];
    }
    json(res, 200, info, origin, allowedOrigins); return;
  }
  if (req.method === "GET" && url.pathname === "/v1/peers") { json(res, 200, { peers: store.peers() }, origin, allowedOrigins); return; }
  if (req.method === "GET" && url.pathname === "/v1/discovery") {
    json(res, 200, discovery?.snapshot() ?? { active: false, hints: [] }, origin, allowedOrigins); return;
  }
  if (req.method === "GET" && url.pathname === "/v1/groups/membership") {
    json(res, 200, store.groups.inspect(url.searchParams.get("groupId")), origin, allowedOrigins); return;
  }
  if (req.method === "GET" && url.pathname === "/v1/outbox") {
    const eventId = url.searchParams.get("eventId");
    const limit = url.searchParams.has("limit") ? queryLimit(url) : undefined;
    const items = eventId === null ? store.outbox(limit) : store.outboxForEvent(eventId).slice(0, limit);
    json(res, 200, { items }, origin, allowedOrigins);
    return;
  }
  if (req.method === "GET" && url.pathname === "/v1/sync") { const page = store.sync(url.searchParams.get("cursor") ?? undefined, queryLimit(url)); json(res, 200, { ...page, events: page.events.map((item) => wireEvent(item, store)) }, origin, allowedOrigins); return; }
  if (req.method === "GET" && url.pathname === "/v1/inbox") { json(res, 200, { events: store.inbox(queryLimit(url)).map((item) => wireEvent(item, store)) }, origin, allowedOrigins); return; }
  if (req.method === "GET" && url.pathname.startsWith("/v1/inbox/")) { const eventId = decodeURIComponent(url.pathname.slice("/v1/inbox/".length)); json(res, 200, wireEvent(store.getItem(eventId), store), origin, allowedOrigins); return; }
  if (req.method === "POST") mutationContentType(req);
  if (req.method === "POST" && url.pathname === "/v1/groups/mls-mailbox") {
    if (!mls) throw new StoreError("MLS_NOT_CONFIGURED", "local MLS helper is disabled", 404);
    const result = await useMlsMailbox(store, await readBody(req, 4096));
    json(res, 200, result, origin, allowedOrigins); return;
  }
  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/v1/groups/mls") {
    if (!mls) throw new StoreError("MLS_NOT_CONFIGURED", "local MLS helper is disabled", 404);
    const result = req.method === "GET"
      ? await mls.status(store, url.searchParams.get("groupId"), url.searchParams.get("eventId"))
      : await mls.run(store, jsonBody(await readBody(req, 192 * 1024)));
    json(res, 200, result, origin, allowedOrigins); return;
  }
  if (req.method === "POST" && url.pathname === "/v1/groups/membership") {
    const result = store.groups.import(await readBody(req));
    const status = result.kind === "rejected" || result.kind === "quarantined" ? 409 : result.kind === "pending" ? 202 : 200;
    json(res, status, result, origin, allowedOrigins); return;
  }
  if (req.method === "POST" && url.pathname === "/v1/groups/send") {
    const input = jsonBody(await readBody(req));
    if (input.peerId !== undefined) throw new StoreError("GROUP_SCOPE_INVALID", "the group roster selects the recipient");
    const result = store.sendGroup(input.envelope, input.groupId, input.clientId, input.commandId);
    json(res, 202, { eventId: result.eventId, delivery: result.delivery, duplicate: result.duplicate, event: wireEvent(result.item, store) }, origin, allowedOrigins); return;
  }
  if (req.method === "POST" && url.pathname === "/v1/envelopes") {
    const body = await readBody(req); const input = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const result = store.insertEnvelope(input.envelope ?? input.event ?? body, input.attemptId, input.commandId, input.clientId);
    json(res, result.duplicate ? 200 : 201, { eventId: result.eventId, cursor: result.cursor, duplicate: result.duplicate, attemptId: result.attemptId, delivery: "delivered", event: wireEvent(result.item, store), state: result.item.state }, origin, allowedOrigins); return;
  }
  if (req.method === "POST" && url.pathname === "/v1/send") {
    const body = await readBody(req); const input = jsonBody(body); const result = store.send(input.envelope, input.peerId, input.clientId, input.commandId);
    json(res, 202, { eventId: result.eventId, delivery: result.delivery, duplicate: result.duplicate, event: wireEvent(result.item, store) }, origin, allowedOrigins); return;
  }
  if (req.method === "POST" && url.pathname === "/v1/receipts") {
    const result = store.receipt(await readBody(req)); json(res, 200, { ...result, item: result.item, event: wireEvent(result.item, store) }, origin, allowedOrigins); return;
  }
  json(res, 404, { error: { code: "NOT_FOUND", message: "route not found" } }, origin, allowedOrigins);
}
function jsonBody(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : (() => { throw new StoreError("INVALID_INPUT", "request body must be a JSON object"); })(); }

function authorizeDelivery(store: NodeStore, pending: PendingOutbox): boolean {
  try {
    store.requireOutboundDelivery(pending.envelope, pending.item.peerId);
    return true;
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    store.markOutboxResult(pending.item, false, `${error.code}: ${error.message}`, true);
    return false;
  }
}

async function deliver(pending: PendingOutbox, store: NodeStore, live: PeerLiveSender | undefined, signal: AbortSignal): Promise<void> {
  const { item, envelope, peer } = pending;
  if (!authorizeDelivery(store, pending)) return;
  if (!peer) {
    store.markOutboxResult(item, false, "PEER_NOT_FOUND: peer is not configured", true);
    return;
  }
  const delivery = createPeerDelivery(envelope, store.nodeId);
  store.markSending(item);
  try {
    if (!await live?.send(peer, delivery)) {
      if (signal.aborted || store.isClosed || !authorizeDelivery(store, pending)) return;
      await deliverOverHttps(peer, delivery, signal);
    }
  } catch (error) {
    if (!store.isClosed && !signal.aborted) {
      store.markOutboxResult(item, false, error instanceof Error ? error.message : "peer delivery failed");
    }
    return;
  }
  if (!store.isClosed && !signal.aborted) store.markOutboxResult(item, true);
}

function startDeliveryWorker(store: NodeStore, liveEnabled: boolean): () => void {
  const live = liveEnabled ? new PeerLiveSender() : undefined;
  const shutdown = new AbortController();
  let inFlight = 0;
  const reportError = (error: unknown) => {
    if (!shutdown.signal.aborted) console.error("Peer outbox could not advance", error instanceof Error ? error.message : error);
  };
  const tick = () => {
    if (shutdown.signal.aborted || store.isClosed) return;
    try {
      store.admitGroupOutboxBatch();
      while (inFlight < MAX_IN_FLIGHT_DELIVERIES) {
        const pending = store.nextOutbox();
        if (!pending) return;
        inFlight++;
        // The delivery marks the job sending before its first await. The next
        // selection skips that peer while its attempt is in flight.
        void deliver(pending, store, live, shutdown.signal).catch(reportError).finally(() => { inFlight--; });
      }
    } catch (error) {
      reportError(error);
    }
  };
  const timer = setInterval(tick, 100);
  tick();
  return () => {
    clearInterval(timer);
    shutdown.abort();
    live?.close();
  };
}

export function createNodeServer(options: NodeServerOptions = {}): Server {
  const store = options.store ?? new NodeStore(options);
  const allowedOrigins = options.allowedOrigins ?? (process.env.LINKO_ALLOWED_ORIGINS?.split(",").map((value) => value.trim()).filter(Boolean) ?? ["http://127.0.0.1:4173", "http://localhost:4173"]);
  const liveHub = options.websocket === false ? undefined : new LiveHub({ allowedOrigins, hostAllowed: localHostAllowed, nodeInfo: () => ({ nodeId: store.nodeId, logEpoch: store.logEpoch }) });
  const server = createServer((req, res) => { route(req, res, store, allowedOrigins, false, liveHub, options).catch((error: unknown) => errorResponse(res, error, typeof req.headers.origin === "string" ? req.headers.origin : undefined, allowedOrigins)); });
  liveHub?.attach(server);
  const unsubscribe = liveHub ? store.onCommit(() => liveHub.notify()) : () => {};
  const stopDelivery = startDeliveryWorker(store, options.peerWss !== false);
  const stopCatchup = startMembershipCatchup(store, options.mls);
  const close = server.close.bind(server);
  server.close = (callback) => {
    stopDelivery();
    stopCatchup();
    unsubscribe();
    liveHub?.close();
    return close(callback);
  };
  server.on("close", () => { if (!options.store) store.close(); });
  return server;
}

/** A separate TLS listener for authenticated peer HTTPS and WSS ingress. */
export function createPeerServer(options: NodeServerOptions & { tls: { key: string | Buffer; cert: string | Buffer } }): HttpsServer {
  const store = options.store ?? new NodeStore(options);
  const server = createHttpsServer({ key: options.tls.key, cert: options.tls.cert }, (req, res) => { route(req, res, store, [], true, undefined, options).catch((error: unknown) => errorResponse(res, error)); });
  const closeLive = options.peerWss === false || options.mailbox ? undefined : attachPeerLive(server, store);
  const close = server.close.bind(server);
  server.close = (callback) => {
    closeLive?.();
    return close(callback);
  };
  server.on("close", () => { if (!options.store) store.close(); });
  return server;
}
