import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { policyRecord } from "./agent-policy.js";

const MAX_HINTS = 64;
const MAX_EVENT_BYTES = 2048;
const STOP_TIMEOUT_MS = 1500;
const DISCOVERY_INTERVAL_MS = 30_000;
const DISCOVERY_JITTER_MS = 5_000;
const RENDEZVOUS_TIMEOUT_MS = 5_000;
export const MAX_DISCOVERY_HINTS_PER_SOURCE = 16;
const MAX_RENDEZVOUS_TTL_MS = 120_000;
const runHelper = promisify(execFile);

interface BoundInterface {
  name: string;
  address: string;
  netmask: string;
}

export interface Hint {
  endpoint: string;
  version: "1";
}

type DiscoveryEvent =
  | { kind: "ready" }
  | { kind: "removed"; instance: string }
  | { kind: "resolved"; instance: string; address: string; port: number };

export function discoveryInterface(setting: string): BoundInterface {
  const matches = Object.entries(networkInterfaces()).flatMap(([name, entries]) => (entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal && (name === setting || entry.address === setting))
    .map(({ address, netmask }) => ({ name, address, netmask })));
  if (matches.length !== 1 || !matches[0]) {
    throw new TypeError("discovery needs a local non-loopback IPv4 address or an interface with one such address");
  }
  return matches[0];
}

export function decodeDiscoveryEvent(line: string): DiscoveryEvent | null {
  if (Buffer.byteLength(line, "utf8") > MAX_EVENT_BYTES) return null;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (typeof value !== "object" || value === null || !("kind" in value)) return null;
  if (value.kind === "ready") return { kind: "ready" };
  if (!("instance" in value) || typeof value.instance !== "string" || value.instance.length > 256
    || !value.instance.endsWith("._linko._tcp.local.")) return null;
  if (value.kind === "removed") return { kind: "removed", instance: value.instance };
  if (value.kind !== "resolved" || !("address" in value) || typeof value.address !== "string" || !isIPv4(value.address)
      || !("port" in value) || typeof value.port !== "number" || !Number.isInteger(value.port)
      || value.port < 1 || value.port > 65535) return null;
  return { kind: "resolved", instance: value.instance, address: value.address, port: value.port };
}

export class DiscoveryHints {
  private readonly hints = new Map<string, string>();

  accept(event: DiscoveryEvent): void {
    if (event.kind === "ready") return;
    const resolved = event.kind === "resolved" ? "https://" + event.address + ":" + event.port : null;
    for (const [endpoint, instance] of this.hints) {
      if (instance === event.instance && endpoint !== resolved) this.hints.delete(endpoint);
    }
    if (resolved !== null && (this.hints.has(resolved) || this.hints.size < MAX_HINTS)) this.hints.set(resolved, event.instance);
  }

  list(): Hint[] {
    return [...this.hints.keys()].sort().map((endpoint) => ({ endpoint, version: "1" }));
  }

  clear(): void { this.hints.clear(); }
}

function defaultHelper(): string {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return fileURLToPath(new URL("../../../native/discovery/target/release/linko-discovery" + suffix, import.meta.url));
}

export interface DiscoveryHint extends Hint {
  expiresAt: number;
}

export function isRoutedIpv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const first = Number(address.split(".")[0]);
  return first > 0 && first < 224 && first !== 127 && !address.startsWith("169.254.");
}

export function decodeDiscoveryHints(packet: unknown, receivedAt: number, maxTtlMs: number): DiscoveryHint[] {
  const hints = policyRecord(packet)?.hints;
  if (!Array.isArray(hints) || hints.length > MAX_DISCOVERY_HINTS_PER_SOURCE) throw new Error("invalid discovery response");
  const byEndpoint = new Map<string, DiscoveryHint>();
  for (const hint of hints as unknown[]) {
    const { address, port, ttlMs } = policyRecord(hint) ?? {};
    if (typeof address !== "string" || !isRoutedIpv4(address) || typeof port !== "number" || !Number.isInteger(port)
      || port < 1 || port > 65_535 || typeof ttlMs !== "number" || !Number.isInteger(ttlMs)
      || ttlMs < 1 || ttlMs > maxTtlMs) throw new Error("invalid discovery hint");
    const endpoint = `https://${address}:${port}`;
    const expiresAt = receivedAt + ttlMs;
    const previous = byEndpoint.get(endpoint);
    byEndpoint.set(endpoint, { endpoint, version: "1", expiresAt: Math.min(expiresAt, previous?.expiresAt ?? expiresAt) });
  }
  return [...byEndpoint.values()];
}

export function liveDiscoveryHints(hints: Iterable<DiscoveryHint>): Hint[] {
  const now = performance.now();
  const endpoints = new Set<string>();
  for (const { endpoint, expiresAt } of hints) if (expiresAt > now) endpoints.add(endpoint);
  return [...endpoints].sort().map((endpoint) => ({ endpoint, version: "1" }));
}

export class DiscoveryPoller {
  private readonly shutdown = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private pending: Promise<void> | undefined;

  constructor(private readonly refresh: (signal: AbortSignal) => Promise<void>) {}

  start(): void {
    if (this.timer || this.shutdown.signal.aborted) return;
    this.schedule(randomInt(DISCOVERY_JITTER_MS));
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.pending = this.refresh(this.shutdown.signal).finally(() => {
        this.pending = undefined;
        if (!this.shutdown.signal.aborted) this.schedule(DISCOVERY_INTERVAL_MS + randomInt(DISCOVERY_JITTER_MS));
      });
    }, delay);
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.shutdown.abort();
    await this.pending;
  }
}

export class RendezvousDiscovery {
  private readonly poller = new DiscoveryPoller((signal) => this.refresh(signal));
  private hints: DiscoveryHint[] = [];
  private active = false;

  constructor(private readonly server: string, private readonly domain: string, private readonly helper = defaultHelper()) {
    const [, address, port] = /^(\d+\.\d+\.\d+\.\d+):([1-9]\d{0,4})$/.exec(server) ?? [];
    const labels = domain.slice(0, -1).split(".");
    if (!address || !isIPv4(address) || Number(port) > 65_535 || !domain.endsWith(".") || domain.length > 220
      || labels.length < 2 || !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
      throw new TypeError("rendezvous requires an IPv4 DNS server with a port and a fully qualified domain");
    }
  }

  start(): void { this.poller.start(); }

  snapshot(): { active: boolean; hints: Hint[] } {
    return { active: this.active, hints: liveDiscoveryHints(this.hints) };
  }

  async close(): Promise<void> {
    this.active = false;
    this.hints = [];
    await this.poller.close();
  }

  private async refresh(signal: AbortSignal): Promise<void> {
    try {
      const { stdout } = await runHelper(resolve(this.helper), ["--rendezvous", this.server, this.domain], {
        env: {}, signal, timeout: RENDEZVOUS_TIMEOUT_MS, maxBuffer: 8192, encoding: "utf8",
      });
      if (signal.aborted) return;
      const packet: unknown = JSON.parse(stdout);
      this.hints = decodeDiscoveryHints(packet, performance.now(), MAX_RENDEZVOUS_TTL_MS);
      this.active = true;
    } catch {
      this.active = false;
    }
  }
}

export class LanDiscovery {
  private readonly hints = new DiscoveryHints();
  private child: ChildProcessWithoutNullStreams | undefined;
  private closing: Promise<void> | undefined;
  private active = false;

  constructor(private readonly link: BoundInterface, private readonly helper = defaultHelper()) {}

  snapshot(): { active: boolean; hints: Hint[] } {
    return { active: this.active, hints: this.hints.list() };
  }

  start(port: number): void {
    if (this.child || this.closing) return;
    const { name, address, netmask } = this.link;
    const label = "linko-" + randomBytes(12).toString("hex");
    const child = spawn(resolve(this.helper), [name, address, netmask, String(port), label], { env: {}, windowsHide: true });
    this.child = child;
    child.stderr.pipe(process.stderr, { end: false });
    child.stdin.on("error", () => { /* The child exit handler reports failures. */ });
    const messages = createInterface({ input: child.stdout, crlfDelay: Infinity });
    messages.on("line", (line) => {
      if (this.child !== child || this.closing) return;
      const event = decodeDiscoveryEvent(line);
      if (!event) return;
      if (event.kind === "ready") this.active = true;
      else if (this.active) this.hints.accept(event);
    });
    let startupError = false;
    child.on("error", (error) => {
      startupError = true;
      console.warn("LAN discovery helper could not start", error.message);
    });
    child.on("close", (code, signal) => {
      messages.close();
      this.child = undefined;
      this.active = false;
      this.hints.clear();
      if (!this.closing && !startupError) console.warn("LAN discovery helper exited", signal ?? code);
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.active = false;
    this.hints.clear();
    const child = this.child;
    this.closing = child ? new Promise<void>((resolveClose) => {
      const timeout = setTimeout(() => { child.kill("SIGKILL"); }, STOP_TIMEOUT_MS);
      child.once("close", () => { clearTimeout(timeout); resolveClose(); });
      child.stdin.end();
    }) : Promise.resolve();
    return this.closing;
  }
}
