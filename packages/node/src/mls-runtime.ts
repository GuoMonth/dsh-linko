import { execFile } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { policyRecord } from "./agent-policy.js";
import { MLS_ENVELOPE_FORMAT, mlsCiphertext, mlsEnvelope } from "./mls-envelope.js";
import { StoreError } from "./store-error.js";
import type { NodeStore } from "./store.js";

const MAX_REQUEST = 192 * 1024;
const operations = ["key_package", "create", "join", "remove", "apply", "encrypt"];

export class MlsRuntime {
  private busy = false;
  private readonly statePath: string;
  private readonly key: KeyObject;

  constructor(private readonly helper: string, directory: string, key: KeyObject | undefined) {
    const state = lstatSync(directory);
    if (!state.isDirectory() || (state.mode & 0o077) !== 0 || state.uid !== process.getuid?.()) {
      throw new TypeError("MLS state must use a private directory owned by this user");
    }
    if (key?.type !== "private" || key.asymmetricKeyType !== "ed25519") {
      throw new TypeError("MLS requires a configured Ed25519 group signing key");
    }
    this.statePath = resolve(join(directory, "mls.sqlite"));
    this.key = key;
  }

  async run(store: NodeStore, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    let groupId = input.groupId;
    let headHash = input.headHash;
    let command: Record<string, unknown>;
    if (input.operation === "open") {
      if (typeof input.eventId !== "string") throw new StoreError("INVALID_INPUT", "open requires an inbox event ID");
      const item = store.getItem(input.eventId);
      const body = policyRecord(item.envelope.body);
      const group = policyRecord(item.envelope.group);
      if (item.originPeerId === null || !mlsCiphertext(body?.ciphertext) || body?.format !== MLS_ENVELOPE_FORMAT) {
        throw new StoreError("MLS_RECEIVED_POST_REQUIRED", "open requires a received protected group post", 409);
      }
      groupId = group?.groupId;
      headHash = group?.headHash;
      command = { operation: "open", ciphertext: body.ciphertext, sender: item.originPeerId };
    } else {
      command = this.command(input);
    }
    const { principalId, ...roster } = store.groups.mlsRoster(groupId, store.nodeId, headHash);
    const jwk = this.key.export({ format: "jwk" });
    if (!jwk.d || !jwk.x || roster.members.find((member) => member.deviceId === store.nodeId)?.publicKey !== jwk.x) {
      throw new StoreError("GROUP_SIGNING_KEY_REQUIRED", "MLS requires the provisioned local signing key", 403);
    }
    const result = await this.call({ ...roster, ...command, deviceId: store.nodeId, signingSeed: jwk.d });
    store.groups.mlsRoster(groupId, store.nodeId, headHash);
    if (input.operation === "encrypt") {
      if (!mlsCiphertext(result.ciphertext)) throw new StoreError("MLS_HELPER_FAILED", "MLS returned an invalid ciphertext", 503);
      return { envelope: mlsEnvelope(principalId, roster.headHash, result.ciphertext) };
    }
    return result;
  }

  private command(input: Record<string, unknown>): Record<string, unknown> {
    const operation = input.operation;
    if (typeof operation !== "string" || !operations.includes(operation)) {
      throw new StoreError("INVALID_INPUT", "unknown MLS operation");
    }
    if (operation === "create") {
      const packages = input.packages;
      if (!Array.isArray(packages) || packages.length < 1 || packages.length > 2 || !packages.every(mlsCiphertext)) {
        throw new StoreError("INVALID_INPUT", "create requires one or two encoded KeyPackages");
      }
      return { operation, packages };
    }
    if (operation === "join" || operation === "apply") {
      const field = operation === "join" ? "welcome" : "commit";
      if (!mlsCiphertext(input[field])) throw new StoreError("INVALID_INPUT", "operation requires a serialized MLS message");
      return { operation, [field]: input[field] };
    }
    if (operation === "encrypt") {
      const bytes = JSON.stringify(input.content);
      if (bytes === undefined || Buffer.byteLength(bytes, "utf8") > 64 * 1024) {
        throw new StoreError("INVALID_INPUT", "encrypt requires a JSON payload of at most 64 KiB");
      }
      return { operation, content: input.content };
    }
    return { operation };
  }

  private async call(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const data = JSON.stringify(command);
    if (Buffer.byteLength(data, "utf8") > MAX_REQUEST) throw new StoreError("INVALID_INPUT", "MLS request exceeds 192 KiB", 413);
    if (this.busy) throw new StoreError("MLS_BUSY", "another MLS operation is running", 409);
    this.busy = true;
    try {
      return await new Promise((accept, reject) => {
        const fail = () => reject(new StoreError("MLS_HELPER_FAILED", "MLS helper could not complete the operation", 503));
        const child = execFile(resolve(this.helper), [this.statePath], {
          env: {}, timeout: 5000, killSignal: "SIGKILL", maxBuffer: MAX_REQUEST,
        }, (error, stdout) => {
          if (error) { fail(); return; }
          let response: Record<string, unknown> | null;
          try { response = policyRecord(JSON.parse(stdout)); } catch { fail(); return; }
          if (typeof response?.error === "string" && /^[a-z_]+$/.test(response.error)) {
            reject(new StoreError("MLS_OPERATION_REJECTED", "MLS operation was rejected", 409, { reason: response.error }));
            return;
          }
          const result = policyRecord(response?.result);
          if (result) accept(result);
          else fail();
        });
        child.stdin?.on("error", fail);
        child.stdin?.end(data);
      });
    } finally {
      this.busy = false;
    }
  }
}
