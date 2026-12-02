import { readFileSync, statSync } from "node:fs";
import { policyRecord } from "./agent-policy.js";
import { decodeDiscoveryHints, DiscoveryPoller, isRoutedIpv4, liveDiscoveryHints, MAX_DISCOVERY_HINTS_PER_SOURCE, type DiscoveryHint, type Hint } from "./discovery.js";
import { PEER_HINTS_PATH, postPairedJson } from "./peer-transport.js";
import { StoreError } from "./store-error.js";
import type { PeerConfig } from "./types.js";

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_SOURCES = 4;
const MAX_READERS = 32;
const MAX_REPLY_BYTES = 4096;
const HINT_TTL_MS = 60_000;
const MIN_REQUEST_INTERVAL_MS = 20_000;

interface SharedHint {
  readonly address: string;
  readonly port: number;
  readonly ttlMs: number;
}

interface ExchangeConfig {
  readonly sources: readonly PeerConfig[];
  readonly shares: ReadonlyMap<string, readonly SharedHint[]>;
}

function configuredPeers(value: unknown, maximum: number, peers: ReadonlyMap<string, PeerConfig>): PeerConfig[] {
  if (!Array.isArray(value) || value.length > maximum) throw new TypeError("peer exchange has an invalid peer list");
  const seen = new Set<string>();
  return (value as unknown[]).map((id) => {
    const peer = typeof id === "string" ? peers.get(id) : undefined;
    if (!peer || seen.has(peer.peerId)) throw new TypeError("peer exchange requires distinct configured peers");
    seen.add(peer.peerId);
    return peer;
  });
}

export function readPeerExchange(path: string, pairedPeers: readonly PeerConfig[]): ExchangeConfig {
  const metadata = statSync(path);
  if (!metadata.isFile() || metadata.size > MAX_CONFIG_BYTES || (metadata.mode & 0o077) !== 0) {
    throw new TypeError("peer exchange configuration must be a regular owner-only file of at most 64 KiB");
  }
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const config = policyRecord(parsed);
  const readers = policyRecord(config?.shareWith ?? {});
  if (!config || !readers || Object.keys(readers).length > MAX_READERS) throw new TypeError("invalid peer exchange configuration");
  const peers = new Map(pairedPeers.map((peer) => [peer.peerId, peer]));
  const sources = configuredPeers(config.sources ?? [], MAX_SOURCES, peers);
  const shares = new Map<string, readonly SharedHint[]>();
  for (const [reader, candidates] of Object.entries(readers)) {
    if (!peers.has(reader)) throw new TypeError("peer exchange readers require explicit pairing");
    const endpoints = configuredPeers(candidates, MAX_DISCOVERY_HINTS_PER_SOURCE, peers);
    const hints = endpoints.map((peer) => {
      const endpoint = new URL(peer.endpoint);
      const address = endpoint.hostname;
      if (!isRoutedIpv4(address)) throw new TypeError("shared peer endpoints require a routable IPv4 address");
      return { address, port: Number(endpoint.port || 443), ttlMs: HINT_TTL_MS };
    });
    shares.set(reader, hints);
  }
  return { sources, shares };
}

export class PeerExchange {
  private readonly poller = new DiscoveryPoller((signal) => this.refresh(signal));
  private readonly snapshots = new Map<string, DiscoveryHint[]>();
  private readonly lastRequest = new Map<string, number>();
  private reachable = false;

  constructor(private readonly config: ExchangeConfig) {}

  start(): void { if (this.config.sources.length > 0) this.poller.start(); }

  async close(): Promise<void> {
    await this.poller.close();
    this.snapshots.clear();
    this.reachable = false;
  }

  snapshot(): { active: boolean; hints: Hint[] } {
    return { active: this.reachable, hints: liveDiscoveryHints([...this.snapshots.values()].flat()) };
  }

  serve(peerId: string, input: unknown): { hints: readonly SharedHint[] } {
    const hints = this.config.shares.get(peerId);
    if (!hints) throw new StoreError("DISCOVERY_NOT_AVAILABLE", "peer hints are unavailable", 404);
    const scope = policyRecord(input);
    if (!scope || Object.keys(scope).length > 0) throw new StoreError("INVALID_INPUT", "peer discovery requires an empty object");
    const now = performance.now();
    const previous = this.lastRequest.get(peerId);
    if (previous !== undefined && now - previous < MIN_REQUEST_INTERVAL_MS) {
      throw new StoreError("DISCOVERY_RATE_LIMIT", "peer discovery refresh is rate limited", 429);
    }
    this.lastRequest.set(peerId, now);
    return { hints };
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    let reachable = false;
    for (const peer of this.config.sources) {
      if (signal.aborted) return;
      try {
        const reply = await postPairedJson(peer, PEER_HINTS_PATH, {}, signal, MAX_REPLY_BYTES);
        if (signal.aborted) return;
        this.snapshots.set(peer.peerId, decodeDiscoveryHints(reply, performance.now(), HINT_TTL_MS));
        reachable = true;
      } catch {
        // Existing hints from this source retain their original expiry.
      }
    }
    if (!signal.aborted) this.reachable = reachable;
  }
}
