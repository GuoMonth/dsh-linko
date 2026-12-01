import { randomBytes } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";
import dns, { type Answer, type Packet } from "dns-packet";

const MULTICAST_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;
const SERVICE = "_linko._tcp.local";
const VERSION = "v=1";
const TTL_SECONDS = 60;
const ANNOUNCE_MS = 30_000;
const PACKET_BYTES = 1200;
const MAX_HINTS = 64;

interface Hint {
  endpoint: string;
  version: string;
  expiresAt: number;
}

export function discoveryAddress(setting: string): string {
  const interfaces = Object.entries(networkInterfaces());
  const matches = interfaces.flatMap(([name, entries]) => (entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal && (name === setting || entry.address === setting))
    .map((entry) => entry.address));
  if (new Set(matches).size !== 1 || matches[0] === undefined) {
    throw new TypeError("discovery needs a local non-loopback IPv4 address or an interface with one such address");
  }
  return matches[0];
}

function sameName(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export class DiscoveryHints {
  private readonly hints = new Map<string, Hint>();

  private expire(now: number): void {
    for (const [endpoint, hint] of this.hints) {
      if (hint.expiresAt <= now) this.hints.delete(endpoint);
    }
  }

  accept(packet: Packet, senderAddress: string, self: string, now: number): void {
    const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
    if (packet.type !== "response" || records.length > 32) return;
    this.expire(now);
    for (const pointer of records) {
      if (pointer.type !== "PTR" || !sameName(pointer.name, SERVICE) || sameName(pointer.data, self)) continue;
      if (!pointer.data.toLowerCase().endsWith("." + SERVICE)) continue;
      const service = records.find((entry) => entry.type === "SRV" && sameName(entry.name, pointer.data));
      const version = records.find((entry) => entry.type === "TXT" && sameName(entry.name, pointer.data));
      if (service?.type !== "SRV" || version?.type !== "TXT" || version.data.length !== 1
          || version.data[0]?.toString() !== VERSION || service.data.port < 1 || !service.data.target.toLowerCase().endsWith(".local")) continue;
      const address = records.find((entry) => entry.type === "A" && sameName(entry.name, service.data.target));
      if (address?.type !== "A" || address.data !== senderAddress) continue;
      const endpoint = "https://" + address.data + ":" + service.data.port;
      const lifetime = Math.min(pointer.ttl ?? 0, service.ttl ?? 0, version.ttl ?? 0, address.ttl ?? 0, TTL_SECONDS);
      if (lifetime === 0) this.hints.delete(endpoint);
      else if (lifetime > 0 && (this.hints.has(endpoint) || this.hints.size < MAX_HINTS)) {
        this.hints.set(endpoint, { endpoint, version: "1", expiresAt: now + lifetime * 1000 });
      }
    }
  }

  list(now: number): Hint[] {
    this.expire(now);
    return [...this.hints.values()].sort((left, right) => left.endpoint.localeCompare(right.endpoint));
  }

  clear(): void { this.hints.clear(); }
}

export class LanDiscovery {
  private readonly label = "linko-" + randomBytes(12).toString("hex");
  private readonly instance = this.label + "." + SERVICE;
  private readonly host = this.label + ".local";
  private readonly hints = new DiscoveryHints();
  private socket: Socket | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private replyTimer: ReturnType<typeof setTimeout> | undefined;
  private active = false;
  private windowStarted = 0;
  private packetsInWindow = 0;
  private lastAnswer = -Infinity;

  constructor(private readonly address: string) {}

  snapshot(): { active: boolean; hints: Hint[] } {
    return { active: this.active, hints: this.hints.list(Date.now()) };
  }

  start(port: number): void {
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;
    const records: Answer[] = [
      { type: "PTR", name: SERVICE, data: this.instance, ttl: TTL_SECONDS },
      { type: "SRV", name: this.instance, data: { port, target: this.host, priority: 0, weight: 0 }, ttl: TTL_SECONDS, flush: true },
      { type: "TXT", name: this.instance, data: [Buffer.from(VERSION)], ttl: TTL_SECONDS, flush: true },
      { type: "A", name: this.host, data: this.address, ttl: TTL_SECONDS, flush: true },
    ];
    const announcement = dns.encode({ type: "response", flags: dns.AUTHORITATIVE_ANSWER, answers: records });
    const query = dns.encode({ type: "query", questions: [{ type: "PTR", name: SERVICE }] });
    const send = (data: Buffer) => socket.send(data, MDNS_PORT, MULTICAST_ADDRESS, (error) => {
      if (error && this.socket === socket) this.stopWithError(error);
    });
    const announce = () => { send(announcement); send(query); };
    const reply = () => {
      this.replyTimer = undefined;
      if (this.socket !== socket) return;
      this.lastAnswer = performance.now();
      send(announcement);
    };
    socket.on("error", (error) => {
      if (this.socket === socket) this.stopWithError(error);
    });
    socket.on("message", (data, sender) => {
      if (!this.active || !this.withinBudget(data, sender)) return;
      let packet: Packet;
      try { packet = dns.decode(data); } catch { return; }
      if (packet.type === "response") {
        this.hints.accept(packet, sender.address, this.instance, Date.now());
      } else if (sender.address !== this.address && this.replyTimer === undefined && packet.questions?.some(({ name, type }) =>
        records.some((entry) => sameName(name, entry.name) && type === entry.type))) {
        const remaining = 1000 - (performance.now() - this.lastAnswer);
        if (remaining <= 0) reply();
        else this.replyTimer = setTimeout(reply, Math.ceil(remaining));
      }
    });
    socket.bind(MDNS_PORT, "0.0.0.0", () => {
      if (this.socket !== socket) return;
      try {
        socket.addMembership(MULTICAST_ADDRESS, this.address);
        socket.setMulticastInterface(this.address);
        socket.setMulticastTTL(255);
        this.active = true;
        announce();
        this.timer = setInterval(announce, ANNOUNCE_MS);
      } catch (error) {
        this.stopWithError(error);
      }
    });
  }

  private withinBudget(data: Buffer, sender: RemoteInfo): boolean {
    if (sender.port !== MDNS_PORT || data.length < 12 || data.length > PACKET_BYTES) return false;
    const now = performance.now();
    if (now - this.windowStarted >= 1000) {
      this.windowStarted = now;
      this.packetsInWindow = 0;
    }
    return ++this.packetsInWindow <= 64;
  }

  private stopWithError(error: unknown): void {
    console.warn("LAN discovery stopped", error instanceof Error ? error.message : error);
    this.close();
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.active = false;
    clearInterval(this.timer);
    clearTimeout(this.replyTimer);
    this.replyTimer = undefined;
    this.hints.clear();
    socket?.close();
  }
}
