import type { IncomingMessage } from "node:http";
import { Agent, request, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect, type PeerCertificate, type TLSSocket } from "node:tls";
import { hasGroupScope } from "./group-membership.js";
import { StoreError } from "./store-error.js";
import type { NodeStore } from "./store.js";
import type { Envelope, PeerConfig } from "./types.js";

export const PEER_MESSAGE_BYTES = 1024 * 1024;
export const DIRECT_DELIVERY_PATH = "/v1/peer/events";
export const GROUP_DELIVERY_PATH = "/v1/peer/group-posts";
export const GROUP_COMMITS_PATH = "/v1/peer/group-commits";
export const PEER_HINTS_PATH = "/v1/peer/discovery-hints";
export const MLS_BOOTSTRAP_PATH = "/v1/peer/mls-bootstrap";
export const MLS_REMOVAL_PATH = "/v1/peer/mls-removal";
export const MLS_REJOIN_PATH = "/v1/peer/mls-rejoin";
export const MLS_MAILBOX_PATH = "/v1/peer/mls-mailbox";
type PeerJsonPath = typeof DIRECT_DELIVERY_PATH | typeof GROUP_DELIVERY_PATH | typeof GROUP_COMMITS_PATH
  | typeof PEER_HINTS_PATH | typeof MLS_BOOTSTRAP_PATH | typeof MLS_REMOVAL_PATH | typeof MLS_REJOIN_PATH | typeof MLS_MAILBOX_PATH;
const TLS_TIMEOUT_MS = 2500;
const HTTPS_TIMEOUT_MS = 4000;

export interface PeerDelivery {
  envelope: Envelope;
  attemptId: string;
}

export function createPeerDelivery(envelope: Envelope, nodeId: string): PeerDelivery {
  return { envelope, attemptId: `peer:${nodeId}:${envelope.id}` };
}

export function encodePeerFrame(delivery: PeerDelivery): string {
  return JSON.stringify({ type: hasGroupScope(delivery.envelope) ? "group-post" : "envelope", ...delivery });
}

export function normalizeFingerprint(value: string): string {
  return value.replaceAll(":", "").replaceAll(" ", "").toLowerCase();
}

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function readJsonBody(message: IncomingMessage, limitBytes = PEER_MESSAGE_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of message) {
    const input: unknown = chunk;
    if (!Buffer.isBuffer(input) && typeof input !== "string") {
      throw new StoreError("INVALID_INPUT", "HTTP body must contain bytes or text");
    }
    const buffer = typeof input === "string" ? Buffer.from(input) : input;
    bytes += buffer.length;
    if (bytes > limitBytes) {
      throw new StoreError("PAYLOAD_TOO_LARGE", `HTTP body exceeds ${limitBytes} bytes`, 413);
    }
    chunks.push(buffer);
  }
  if (bytes === 0) throw new StoreError("INVALID_INPUT", "HTTP body is required");
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new StoreError("INVALID_JSON", "HTTP body must be valid JSON"); }
}

export function authenticatePeer(store: NodeStore, authorization: string | undefined): PeerConfig {
  if (!authorization?.startsWith("Bearer ")) {
    throw new StoreError("UNAUTHORIZED_PEER", "peer authentication failed", 401);
  }
  return store.peerForSecret(authorization.slice("Bearer ".length));
}

// The recovery fixture pauses between the receive transaction and its receipt.
export function peerReceiptDelayMs(): number {
  const delay = Number(process.env.LINKO_TEST_PEER_ACK_DELAY_MS ?? 0);
  return Number.isInteger(delay) && delay > 0 ? delay : 0;
}

export function isPeerCertificateValid(cert: Pick<PeerCertificate, "valid_from" | "valid_to">, now = Date.now()): boolean {
  const validFrom = Date.parse(cert.valid_from ?? "");
  const validTo = Date.parse(cert.valid_to ?? "");
  return Number.isFinite(validFrom) && Number.isFinite(validTo) && validFrom <= now && now <= validTo;
}

/** Hold the TLS socket until the explicit pin passes, before HTTP can write its bearer header. */
export class PinnedPeerAgent extends Agent {
  private readonly connecting = new Set<TLSSocket>();
  private certificate: PeerCertificate | undefined;

  constructor(private readonly peer: PeerConfig) {
    super({ keepAlive: false, maxCachedSessions: 0 });
  }

  get valid(): boolean {
    return this.certificate !== undefined && isPeerCertificateValid(this.certificate);
  }

  override createConnection(_options: RequestOptions, callback?: (error: Error | null, stream: Duplex) => void): undefined {
    if (!callback) throw new Error("pinned TLS requires asynchronous connection setup");
    const endpoint = new URL(this.peer.endpoint);
    const host = endpoint.hostname.replace(/^\[|\]$/g, "");
    const socket = connect({
      host,
      port: Number(endpoint.port || 443),
      ...(isIP(host) ? {} : { servername: host }),
      rejectUnauthorized: false, // The verified pin is the trust anchor for this self-signed profile.
    }, () => {
      const certificate = socket.getPeerCertificate();
      if (!isPeerCertificateValid(certificate)) {
        socket.destroy(new Error("peer certificate is expired or not yet valid"));
      } else if (normalizeFingerprint(certificate.fingerprint256 ?? "") !== normalizeFingerprint(this.peer.certSha256)) {
        socket.destroy(new Error("peer certificate fingerprint mismatch"));
      } else {
        this.certificate = certificate;
        finish(null);
      }
    });
    this.connecting.add(socket);
    const timeout = setTimeout(() => socket.destroy(new Error("peer TLS handshake timed out")), TLS_TIMEOUT_MS);
    const prematureClose = () => finish(new Error("peer TLS connection closed before authentication"));
    const finish = (error: Error | null) => {
      clearTimeout(timeout);
      socket.off("error", finish);
      socket.off("close", prematureClose);
      this.connecting.delete(socket);
      callback(error, socket);
    };
    socket.once("error", finish);
    socket.once("close", prematureClose);
    return undefined;
  }

  override destroy(): void {
    for (const socket of this.connecting) socket.destroy();
    super.destroy();
  }
}

export async function postPairedJson(peer: PeerConfig, path: PeerJsonPath, body: unknown, signal: AbortSignal, replyBytes?: number): Promise<unknown> {
  const agent = new PinnedPeerAgent(peer);
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const outgoing = request(new URL(path, peer.endpoint), {
        agent,
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${peer.bearerSecret}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(HTTPS_TIMEOUT_MS)]),
      }, (response) => {
        const status = response.statusCode ?? 500;
        if (status < 200 || status >= 300) {
          response.destroy();
          reject(new Error(`peer returned ${status}`));
          return;
        }
        readJsonBody(response, replyBytes).then(resolve, reject);
      });
      outgoing.once("error", reject);
      outgoing.end(JSON.stringify(body));
    });
  } finally { agent.destroy(); }
}

export async function deliverOverHttps(peer: PeerConfig, delivery: PeerDelivery, signal: AbortSignal): Promise<void> {
  const path = hasGroupScope(delivery.envelope) ? GROUP_DELIVERY_PATH : DIRECT_DELIVERY_PATH;
  const receipt = record(await postPairedJson(peer, path, delivery, signal));
  if (receipt?.delivery !== "confirmed" || receipt.eventId !== delivery.envelope.id) {
    throw new Error("peer HTTPS receipt does not confirm the sent event");
  }
}
