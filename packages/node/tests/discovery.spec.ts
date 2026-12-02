import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { decodeDiscoveryEvent, DiscoveryHints, LanDiscovery } from "../src/discovery.js";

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
