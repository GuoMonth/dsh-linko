import assert from "node:assert/strict";
import { decodeDiscoveryEvent, decodeDiscoveryHints, DiscoveryHints, liveDiscoveryHints } from "./dist/discovery.js";
import { PeerExchange } from "./dist/peer-exchange.js";

const participantsPerLink = 100;
const linkHintLimit = 64;
const maxReaders = 32;
const maxSharedHints = 16;
const exchangeLifetime = 60_000;
const port = 8788;

function logicalLink(index) {
  return Array.from({ length: participantsPerLink }, (_, offset) => {
    const address = `10.74.${index}.${offset + 1}`;
    const instance = `node-${offset}._linko._tcp.local.`;
    const wire = JSON.stringify({ kind: "resolved", instance, address, port });
    const resolution = decodeDiscoveryEvent(wire);
    assert.ok(resolution);
    return { address, instance, resolution, bytes: Buffer.byteLength(wire) + 1 };
  });
}

function endpoint(address, endpointPort = port) {
  return `https://${address}:${endpointPort}`;
}

function exerciseLink(nodes, summary) {
  for (const viewer of nodes) {
    const peers = nodes.filter((node) => node !== viewer);
    const hints = new DiscoveryHints();
    for (const peer of peers) {
      hints.accept(peer.resolution);
      hints.accept(peer.resolution);
      summary.resolutionRecords += 2;
      summary.resolutionRecordBytes += peer.bytes * 2;
    }

    const entries = hints.list().map((hint) => hint.endpoint);
    assert.equal(entries.length, linkHintLimit);
    assert.equal(new Set(entries).size, entries.length);
    assert.ok(!entries.includes(endpoint(viewer.address)));
    assert.deepEqual(entries, peers.slice(0, linkHintLimit).map((peer) => endpoint(peer.address)).sort());
    summary.peakLinkHints = Math.max(summary.peakLinkHints, entries.length);
    summary.duplicateAnnouncements += peers.length;

    const moved = peers[0];
    const removed = decodeDiscoveryEvent(JSON.stringify({ kind: "removed", instance: moved.instance }));
    assert.ok(removed);
    hints.accept(removed);
    const withdrawn = hints.list().map((hint) => hint.endpoint);
    assert.equal(withdrawn.length, linkHintLimit - 1);
    assert.ok(!withdrawn.includes(endpoint(moved.address)));
    summary.withdrawals += 1;

    const changedPort = port + 1;
    hints.accept({ ...moved.resolution, port: changedPort });
    const restored = hints.list().map((hint) => hint.endpoint);
    assert.equal(restored.length, linkHintLimit);
    assert.ok(restored.includes(endpoint(moved.address, changedPort)));
    assert.ok(!restored.includes(endpoint(moved.address)));
    summary.rediscoveries += 1;
  }
}

function exerciseExchange(readers, candidates, summary) {
  const shared = candidates.slice(0, maxSharedHints - 1).map(({ address }) => ({ address, port, ttlMs: exchangeLifetime }));
  shared.push({ ...shared[0], ttlMs: exchangeLifetime / 2 });
  for (let start = 0; start < readers.length; start += maxReaders) {
    const allowed = readers.slice(start, start + maxReaders).map(({ address }) => address);
    const exchange = new PeerExchange({ sources: [], shares: new Map(allowed.map((id) => [id, shared])) });
    summary.peakExchangeReaders = Math.max(summary.peakExchangeReaders, allowed.length);
    assert.throws(() => exchange.serve("outside-the-configured-readers", {}), { code: "DISCOVERY_NOT_AVAILABLE" });

    for (const reader of allowed) {
      const response = exchange.serve(reader, {});
      const bytes = Buffer.byteLength(JSON.stringify(response));
      assert.ok(bytes <= 4096);
      summary.exchangeReads += 1;
      summary.exchangeJsonBytes += bytes;
      summary.peakExchangeHints = Math.max(summary.peakExchangeHints, response.hints.length);
      assert.throws(() => exchange.serve(reader, {}), { code: "DISCOVERY_RATE_LIMIT" });
      summary.rateLimitedRetries += 1;

      const now = performance.now();
      const expired = decodeDiscoveryHints(response, now - exchangeLifetime - 1, exchangeLifetime);
      assert.deepEqual(liveDiscoveryHints(expired), []);
      summary.expiredExchangeViews += 1;
      const fresh = decodeDiscoveryHints(response, now, exchangeLifetime);
      assert.equal(fresh.length, maxSharedHints - 1);
      assert.equal(fresh[0].expiresAt, now + exchangeLifetime / 2);
      assert.deepEqual(liveDiscoveryHints(fresh).map((hint) => hint.endpoint),
        shared.slice(0, -1).map(({ address }) => endpoint(address)).sort());
      summary.refreshedExchangeViews += 1;
    }
  }
}

for (const participants of [100, 1_000, 10_000, 20_000]) {
  const started = performance.now();
  const links = Array.from({ length: participants / participantsPerLink }, (_, index) => logicalLink(index));
  const summary = {
    participants, logicalLinks: links.length, peakLinkHints: 0, resolutionRecords: 0, resolutionRecordBytes: 0,
    duplicateAnnouncements: 0, withdrawals: 0, rediscoveries: 0, exchangeReads: 0, exchangeJsonBytes: 0,
    peakExchangeReaders: 0, peakExchangeHints: 0, rateLimitedRetries: 0, expiredExchangeViews: 0, refreshedExchangeViews: 0,
  };
  for (const [index, link] of links.entries()) {
    exerciseLink(link, summary);
    exerciseExchange(link, links[(index + 1) % links.length], summary);
  }
  assert.equal(summary.rediscoveries, participants);
  assert.equal(summary.refreshedExchangeViews, participants);
  console.log(JSON.stringify({ ...summary, elapsedMs: Math.round(performance.now() - started) }));
}
