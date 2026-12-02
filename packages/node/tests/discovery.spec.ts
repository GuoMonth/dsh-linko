import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { decodeDiscoveryEvent, decodeDiscoveryHints, DiscoveryHints, LanDiscovery, liveDiscoveryHints, RendezvousDiscovery } from "../src/discovery.js";

function instance(name: string): string { return name + "._linko._tcp.local."; }

test("only accepts IPv4 endpoints from matching discovery events", () => {
  const value = { kind: "resolved", instance: instance("test"), address: "192.0.2.15", port: 8788 };
  expect(decodeDiscoveryEvent(JSON.stringify({ ...value, trust: "paired" }))).toEqual(value);
  expect(decodeDiscoveryEvent(JSON.stringify({ ...value, address: "example.com" }))).toBeNull();
  expect(decodeDiscoveryEvent(JSON.stringify({ ...value, instance: "service._http._tcp.local." }))).toBeNull();
  expect(decodeDiscoveryEvent(JSON.stringify({ ...value, port: 65536 }))).toBeNull();
  expect(decodeDiscoveryEvent("x".repeat(2049))).toBeNull();
});

test("deduplicates endpoints and applies service changes and removals", () => {
  const hints = new DiscoveryHints();
  const address = "192.0.2.15";
  const original = instance("old");
  const current = instance("current");
  hints.accept({ kind: "resolved", instance: original, address, port: 8788 });
  hints.accept({ kind: "resolved", instance: current, address, port: 8788 });
  hints.accept({ kind: "removed", instance: original });
  expect(hints.list()).toEqual([{ endpoint: "https://192.0.2.15:8788", version: "1" }]);
  hints.accept({ kind: "resolved", instance: current, address, port: 8789 });
  expect(hints.list()).toEqual([{ endpoint: "https://192.0.2.15:8789", version: "1" }]);
  hints.accept({ kind: "removed", instance: current });
  expect(hints.list()).toEqual([]);
});

test("bounds untrusted hints and clears them on discovery shutdown", () => {
  const hints = new DiscoveryHints();
  for (let count = 1; count <= 70; count++) {
    hints.accept({ kind: "resolved", instance: instance("service-" + count), address: "192.0.2." + count, port: 8788 });
  }
  expect(hints.list()).toHaveLength(64);
  hints.clear();
  expect(hints.list()).toEqual([]);
});

test("keeps discovery inactive when the optional helper cannot start", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const link = { name: "fixture", address: "192.0.2.15", netmask: "255.255.255.0" };
  const discovery = new LanDiscovery(link, join(tmpdir(), "missing-linko-helper-" + randomUUID()));
  try {
    discovery.start(8788);
    await expect.poll(() => warning.mock.calls[0]?.[0] === "LAN discovery helper could not start").toBe(true);
    expect(discovery.snapshot()).toEqual({ active: false, hints: [] });
  } finally {
    await discovery.close();
    warning.mockRestore();
  }
});

test("bounds a rendezvous snapshot and keeps the earliest lifetime per endpoint", () => {
  const hint = { address: "192.0.2.15", port: 8788, ttlMs: 2_000 };
  const decode = (hints: unknown[]) => decodeDiscoveryHints({ hints }, 1_000, 120_000);
  expect(decode([hint, { ...hint, ttlMs: 1_000, peerId: "ignored" }])).toEqual([
    { endpoint: "https://192.0.2.15:8788", version: "1", expiresAt: 2_000 },
  ]);
  expect(() => decode(Array.from({ length: 17 }, () => hint))).toThrow(/invalid discovery response/);
  expect(() => decode([{ ...hint, ttlMs: 120_001 }])).toThrow(/invalid discovery hint/);
  expect(() => decode([{ ...hint, address: "node.mesh.test." }])).toThrow(/invalid discovery hint/);
  expect(() => decode([{ ...hint, address: "127.0.0.1" }])).toThrow(/invalid discovery hint/);
  const now = performance.now();
  const stale = decodeDiscoveryHints({ hints: [hint] }, now - 3_000, 120_000);
  const live = decodeDiscoveryHints({ hints: [{ ...hint, address: "192.0.2.16" }] }, now, 120_000);
  expect(liveDiscoveryHints([...stale, ...live, ...live])).toEqual([{ endpoint: "https://192.0.2.16:8788", version: "1" }]);
  expect(() => new RendezvousDiscovery("mesh.test:53", "mesh.test.")).toThrow(/IPv4 DNS server/);
  expect(() => new RendezvousDiscovery("192.0.2.53:53", "mesh.test")).toThrow(/fully qualified/);
});
