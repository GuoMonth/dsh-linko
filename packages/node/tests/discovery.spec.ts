import dns, { type Packet } from "dns-packet";
import { expect, test } from "vitest";
import { DiscoveryHints } from "../src/discovery.js";

const service = "_linko._tcp.local";

function announcement(address: string, ttl: number, instance = "fixture"): Packet {
  const name = instance + "." + service;
  const target = instance + ".local";
  return dns.decode(dns.encode({
    type: "response",
    answers: [
      { name: service, type: "PTR", data: name, ttl },
      { name, type: "SRV", data: { port: 8788, target, weight: 0, priority: 0 }, ttl },
      { name, type: "TXT", data: [Buffer.from("v=1")], ttl },
      { name: target, type: "A", data: address, ttl },
    ],
  }));
}

test("DNS-SD hints deduplicate endpoints, reject third-party addresses, and expire within the local bound", () => {
  const hints = new DiscoveryHints();
  const address = "192.0.2.15";
  hints.accept(announcement(address, 300), "192.0.2.16", "self", 0);
  expect(hints.list(0)).toEqual([]);
  hints.accept(announcement(address, 300), address, "self", 100);
  hints.accept(announcement(address, 300, "new-instance"), address, "self", 200);
  expect(hints.list(200)).toEqual([{ endpoint: "https://192.0.2.15:8788", version: "1", expiresAt: 60_200 }]);
  expect(hints.list(60_200)).toEqual([]);
});

test("a short-lived discovery cache stays bounded and honours matching goodbye records", () => {
  const hints = new DiscoveryHints();
  for (let count = 1; count <= 70; count++) {
    const address = "192.0.2." + count;
    hints.accept(announcement(address, 30), address, "self", 0);
  }
  expect(hints.list(0)).toHaveLength(64);
  hints.accept(announcement("192.0.2.1", 0), "192.0.2.1", "self", 0);
  expect(hints.list(0)).toHaveLength(63);
});
