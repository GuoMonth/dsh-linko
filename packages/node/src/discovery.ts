import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const MAX_HINTS = 64;
const MAX_EVENT_BYTES = 2048;
const STOP_TIMEOUT_MS = 1500;

interface BoundInterface {
  name: string;
  address: string;
  netmask: string;
}

interface Hint {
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
