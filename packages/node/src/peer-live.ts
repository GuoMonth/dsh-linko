import type { Server } from "node:https";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { hasGroupScope } from "./group-membership.js";
import { authenticatePeer, encodePeerFrame, PEER_MESSAGE_BYTES, peerReceiptDelayMs, PinnedPeerAgent, record, type PeerDelivery } from "./peer-transport.js";
import type { NodeStore } from "./store.js";
import type { PeerConfig } from "./types.js";

const LIVE_PATH = "/v1/peer/live";
const LIVE_PROTOCOL = "linko.peer.v1";
const MAX_SESSIONS = 16;
const RECEIPT_TIMEOUT_MS = 4000;
const HEARTBEAT_MS = 3000;
const IDLE_MS = 30_000;
const FRAMES_PER_SECOND = 64;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
const SOCKET_OPTIONS = {
  perMessageDeflate: false,
  autoPong: false,
  maxPayload: PEER_MESSAGE_BYTES,
  maxFragments: 256,
  maxBufferedChunks: 256,
};

function decode(raw: RawData, binary: boolean): Record<string, unknown> | null {
  if (binary || !Buffer.isBuffer(raw)) return null;
  try { return record(JSON.parse(raw.toString("utf8"))); }
  catch { return null; }
}

function canWrite(socket: WebSocket, bytes: number): boolean {
  return socket.readyState === WebSocket.OPEN && socket.bufferedAmount + bytes <= PEER_MESSAGE_BYTES;
}

function watchSocket(socket: WebSocket, usable: () => boolean): () => boolean {
  let windowStart = performance.now();
  let frames = 0;
  let waitingForPong = false;
  const consume = () => {
    const now = performance.now();
    if (now - windowStart >= 1000) { frames = 0; windowStart = now; }
    if (++frames <= FRAMES_PER_SECOND) return true;
    socket.terminate();
    return false;
  };
  socket.on("pong", () => { if (consume()) waitingForPong = false; });
  socket.on("ping", (data) => {
    if (!consume()) return;
    if (canWrite(socket, data.length)) socket.pong(data);
    else socket.terminate();
  });
  const heartbeat = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (waitingForPong || !usable() || !canWrite(socket, 0)) { socket.terminate(); return; }
    waitingForPong = true;
    socket.ping();
  }, HEARTBEAT_MS);
  heartbeat.unref();
  socket.once("close", () => clearInterval(heartbeat));
  return consume;
}

/** A paired inbound socket can publish envelopes and receive their receipts. */
export function attachPeerLive(server: Server, store: NodeStore): () => void {
  const listener = new WebSocketServer({
    ...SOCKET_OPTIONS,
    noServer: true,
    clientTracking: false,
    handleProtocols: (protocols) => protocols.has(LIVE_PROTOCOL) ? LIVE_PROTOCOL : false,
  });
  const sessions = new Map<string, WebSocket>();
  let closing = false;
  server.on("upgrade", (request, connection, head) => {
    const reject = (status: string) => {
      connection.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => connection.destroy());
    };
    connection.on("error", () => connection.destroy());
    if (closing) { reject("503 Service Unavailable"); return; }
    if (request.url !== LIVE_PATH) { reject("404 Not Found"); return; }
    if (request.headers.origin !== undefined) { reject("403 Forbidden"); return; }
    let peer: PeerConfig;
    try { peer = authenticatePeer(store, request.headers.authorization); }
    catch { reject("401 Unauthorized"); return; }
    if (request.headers["sec-websocket-protocol"] !== LIVE_PROTOCOL) { reject("426 Upgrade Required"); return; }
    if (sessions.has(peer.peerId) || sessions.size >= MAX_SESSIONS) { reject("503 Service Unavailable"); return; }
    listener.handleUpgrade(request, connection, head, (socket) => {
      sessions.set(peer.peerId, socket);
      let busy = false;
      let delay: NodeJS.Timeout | undefined;
      let lastActivity = performance.now();
      const consume = watchSocket(socket, () => performance.now() - lastActivity < IDLE_MS);
      socket.on("error", () => socket.terminate());
      socket.once("close", () => {
        clearTimeout(delay);
        sessions.delete(peer.peerId);
      });
      socket.on("message", (raw, binary) => {
        if (!consume()) return;
        if (busy) { socket.terminate(); return; }
        const message = decode(raw, binary);
        const envelope = record(message?.envelope);
        if (typeof envelope?.id !== "string" || message?.type !== (hasGroupScope(envelope) ? "group-post" : "envelope")
          || typeof message.attemptId !== "string" || message.attemptId.length === 0 || message.attemptId.length > 4096) {
          socket.terminate();
          return;
        }
        busy = true;
        lastActivity = performance.now();
        try {
          const accepted = store.receivePeer(envelope, message.attemptId, peer.peerId);
          const receipt = JSON.stringify({
            type: "receipt", eventId: accepted.eventId, attemptId: accepted.attemptId, duplicate: accepted.duplicate,
          });
          const acknowledge = () => {
            if (!canWrite(socket, Buffer.byteLength(receipt))) { socket.terminate(); return; }
            socket.send(receipt, (error) => {
              busy = false;
              if (error) socket.terminate();
            });
          };
          const delayMs = peerReceiptDelayMs();
          if (delayMs > 0) delay = setTimeout(acknowledge, delayMs);
          else acknowledge();
        } catch { socket.terminate(); }
      });
    });
  });
  return () => {
    if (closing) return;
    closing = true;
    for (const socket of sessions.values()) socket.terminate();
    listener.close();
  };
}

interface PendingReceipt {
  delivery: PeerDelivery;
  frame: string;
  timer: NodeJS.Timeout;
  resolve: () => void;
  reject: (error: Error) => void;
}

class OutboundSession {
  private readonly agent: PinnedPeerAgent;
  private readonly socket: WebSocket;
  private pending: PendingReceipt | undefined;
  private lastActivity = performance.now();

  constructor(peer: PeerConfig, closed: () => void) {
    this.agent = new PinnedPeerAgent(peer);
    const endpoint = new URL(LIVE_PATH, peer.endpoint);
    endpoint.protocol = "wss:";
    const socket = new WebSocket(endpoint, LIVE_PROTOCOL, {
      ...SOCKET_OPTIONS,
      agent: this.agent,
      followRedirects: false,
      headers: { authorization: `Bearer ${peer.bearerSecret}` },
    });
    this.socket = socket;
    const consume = watchSocket(socket, () => this.agent.valid && performance.now() - this.lastActivity < IDLE_MS);
    socket.once("open", () => this.write());
    socket.on("error", (error) => this.fail(error));
    socket.once("close", () => {
      this.fail(new Error("peer live session closed before receipt"));
      this.agent.destroy();
      closed();
    });
    socket.on("message", (raw, binary) => {
      if (!consume()) return;
      const receipt = decode(raw, binary);
      const pending = this.pending;
      if (!pending || receipt?.type !== "receipt" || receipt.eventId !== pending.delivery.envelope.id
        || receipt.attemptId !== pending.delivery.attemptId || typeof receipt.duplicate !== "boolean") {
        this.fail(new Error("invalid peer live receipt"));
        this.close();
        return;
      }
      this.pending = undefined;
      clearTimeout(pending.timer);
      this.lastActivity = performance.now();
      pending.resolve();
    });
  }

  send(delivery: PeerDelivery, frame: string): Promise<void> {
    if (this.pending || this.socket.readyState > WebSocket.OPEN) {
      return Promise.reject(new Error("peer live session is unavailable"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error("peer live receipt timed out"));
        this.close();
      }, RECEIPT_TIMEOUT_MS);
      this.pending = { delivery, frame, timer, resolve, reject };
      this.lastActivity = performance.now();
      if (this.socket.readyState === WebSocket.OPEN) this.write();
    });
  }

  close(): void {
    this.socket.terminate();
    this.agent.destroy();
  }

  private write(): void {
    const pending = this.pending;
    if (!pending) return;
    if (!this.agent.valid || !canWrite(this.socket, Buffer.byteLength(pending.frame))) {
      this.fail(new Error("peer live session cannot accept the frame"));
      this.close();
      return;
    }
    this.socket.send(pending.frame, (error) => {
      if (!error) return;
      this.fail(error);
      this.close();
    });
  }

  private fail(error: Error): void {
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.reject(error);
  }
}

export class PeerLiveSender {
  private readonly sessions = new Map<string, OutboundSession>();
  private readonly backoffs = new Map<string, { failures: number; retryAt: number }>();
  private closed = false;

  async send(peer: PeerConfig, delivery: PeerDelivery): Promise<boolean> {
    if (this.closed) return false;
    let session = this.sessions.get(peer.peerId);
    const backoff = this.backoffs.get(peer.peerId);
    if (!session && (this.sessions.size >= MAX_SESSIONS || (backoff && backoff.retryAt > performance.now()))) return false;
    const frame = encodePeerFrame(delivery);
    if (Buffer.byteLength(frame) > PEER_MESSAGE_BYTES) return false;
    try {
      if (!session) {
        const connection = new OutboundSession(peer, () => this.unavailable(peer.peerId, connection));
        this.sessions.set(peer.peerId, connection);
        session = connection;
      }
      await session.send(delivery, frame);
      if (this.sessions.get(peer.peerId) === session) this.backoffs.delete(peer.peerId);
      return true;
    } catch {
      this.unavailable(peer.peerId, session);
      session?.close();
      return false;
    }
  }

  close(): void {
    this.closed = true;
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.backoffs.clear();
  }

  private unavailable(peerId: string, session: OutboundSession | undefined): void {
    if (this.closed || this.sessions.get(peerId) !== session) return;
    this.sessions.delete(peerId);
    const failures = Math.min((this.backoffs.get(peerId)?.failures ?? 0) + 1, 16);
    const cap = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** (failures - 1));
    this.backoffs.set(peerId, { failures, retryAt: performance.now() + cap * (0.5 + Math.random() * 0.5) });
  }
}
