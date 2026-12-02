import { execFile } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { policyRecord } from "./agent-policy.js";
import { MLS_CONTROL_HISTORY, type MlsBootstrap, type MlsRejoin, type MlsRemoval } from "./group-membership.js";
import { MLS_CONTROL_BYTES, MLS_ENVELOPE_FORMAT, mlsCiphertext, mlsEnvelope } from "./mls-envelope.js";
import { mlsHelperEnvironment, readMlsKeyFile, type MlsKeySource } from "./mls-key-file.js";
import { MLS_BOOTSTRAP_PATH, MLS_REJOIN_PATH, MLS_REMOVAL_PATH, postPairedJson } from "./peer-transport.js";
import { StoreError } from "./store-error.js";
import type { NodeStore } from "./store.js";

const MAX_REQUEST = 192 * 1024;
const operations = ["key_package", "create", "join", "remove", "add", "apply", "encrypt"];

export class MlsRuntime {
  private busy = false;
  private readonly statePath: string;
  private readonly key: KeyObject;

  constructor(
    private readonly helper: string,
    directory: string,
    key: KeyObject | undefined,
    private readonly keySources: { read?: MlsKeySource; state?: MlsKeySource } = {},
  ) {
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
      const post = this.receivedPost(store, input.eventId);
      groupId = post.groupId;
      headHash = post.headHash;
      command = { operation: "open", ciphertext: post.ciphertext, sender: post.sender, eventId: post.eventId };
    } else {
      command = this.command(input);
    }
    const { roster, result } = await this.operate(store, groupId, headHash, command);
    if (input.operation === "encrypt") {
      if (!mlsCiphertext(result.ciphertext)) throw new StoreError("MLS_HELPER_FAILED", "MLS returned an invalid ciphertext", 503);
      return { envelope: mlsEnvelope(roster.principalId, roster.headHash, result.ciphertext) };
    }
    return result;
  }

  private receivedPost(store: NodeStore, eventId: unknown) {
    if (typeof eventId !== "string") throw new StoreError("INVALID_INPUT", "an inbox event ID is required");
    const item = store.getItem(eventId);
    const body = policyRecord(item.envelope.body);
    const group = policyRecord(item.envelope.group);
    if (item.originPeerId === null || !mlsCiphertext(body?.ciphertext) || body?.format !== MLS_ENVELOPE_FORMAT
      || typeof group?.groupId !== "string" || typeof group.sequence !== "number" || typeof group.headHash !== "string") {
      throw new StoreError("MLS_RECEIVED_POST_REQUIRED", "a received protected group post is required", 409);
    }
    return { eventId: item.eventId, groupId: group.groupId, sequence: group.sequence, headHash: group.headHash, ciphertext: body.ciphertext, sender: item.originPeerId };
  }

  async status(store: NodeStore, groupId: string | null, eventId: string | null): Promise<Record<string, unknown>> {
    if ((groupId === null) === (eventId === null)) {
      throw new StoreError("INVALID_INPUT", "MLS status needs a group ID or an inbox event ID");
    }
    const post = eventId === null ? undefined : this.receivedPost(store, eventId);
    const { groupId: id, headHash, sequence, blocked } = store.groups.inspectMls(post?.groupId ?? groupId);
    const scope = { groupId: id, sequence, headHash };
    if (blocked) return { ...scope, state: "blocked" };
    if (headHash === null || (post && post.sequence > sequence)) return { ...scope, state: "waiting_roster" };
    if (post && post.sequence < sequence) return { ...scope, state: "old_epoch" };
    if (post && post.headHash !== headHash) return { ...scope, state: "blocked" };
    const { roster, result } = await this.operate(store, id, headHash, { operation: "status" });
    const mlsSequence = result.sequence;
    if (typeof mlsSequence !== "number" || !Number.isSafeInteger(mlsSequence) || mlsSequence < 0) {
      throw new StoreError("MLS_HELPER_FAILED", "MLS returned an invalid sequence", 503);
    }
    if (mlsSequence < sequence) {
      const hasWelcome = mlsSequence === 0 && (roster.rejoinDeviceId === store.nodeId || store.groups.mlsJoiningControl(id, store.nodeId) !== null);
      const needsRejoin = mlsSequence === 0 ? sequence > 1 && !hasWelcome : sequence - mlsSequence > MLS_CONTROL_HISTORY + 1;
      return { ...scope, mlsSequence, state: needsRejoin ? "rejoin_required" : "waiting_mls" };
    }
    const state = mlsSequence === sequence && result.headHash === headHash ? "ready" : "blocked";
    return { ...scope, mlsSequence, state };
  }

  async catchUp(store: NodeStore, groupId: string, settledHead: string | null, signal: AbortSignal): Promise<string | null> {
    const current = store.groups.inspectMls(groupId);
    if (signal.aborted || current.blocked || !current.headHash || current.headHash === settledHead
      || !current.members.some((member) => member.deviceId === store.nodeId)) return settledHead;
    const bootstrap = store.groups.mlsBootstrap(groupId, store.nodeId);
    const currentRemoval = store.groups.mlsRemoval(groupId, store.nodeId, current.sequence);
    const currentRejoin = store.groups.mlsRejoin(groupId, store.nodeId, current.sequence);
    if (!bootstrap && !currentRemoval && !currentRejoin) return settledHead;
    const { result } = await this.operate(store, groupId, current.headHash, { operation: "status" });
    if (result.sequence === current.sequence && result.headHash === current.headHash) return current.headHash;
    if (signal.aborted) return null;
    if (result.sequence === 0 && result.headHash === null) {
      if (bootstrap) return this.applyBootstrap(store, bootstrap, signal);
      const joining = store.groups.mlsJoiningControl(groupId, store.nodeId);
      if (joining && await this.applyRejoin(store, joining, true, signal) && joining.headHash === current.headHash) return joining.headHash;
      return null;
    }
    if (typeof result.sequence !== "number" || !Number.isSafeInteger(result.sequence) || result.sequence < 1
      || result.sequence >= current.sequence) return null;
    if (current.sequence - result.sequence > MLS_CONTROL_HISTORY + 1) return current.headHash;
    const nextSequence = result.sequence + 1;
    const removal = nextSequence === current.sequence ? currentRemoval : store.groups.mlsRemoval(groupId, store.nodeId, nextSequence);
    if (removal && result.headHash === removal.parentHash) {
      await this.applyRemoval(store, removal, signal);
      return !signal.aborted && current.headHash === removal.headHash ? removal.headHash : null;
    }
    const rejoin = nextSequence === current.sequence ? currentRejoin : store.groups.mlsRejoin(groupId, store.nodeId, nextSequence);
    if (rejoin && rejoin.coordinator !== store.nodeId && rejoin.deviceId !== store.nodeId && result.headHash === rejoin.parentHash) {
      return await this.applyRejoin(store, rejoin, false, signal) && current.headHash === rejoin.headHash ? rejoin.headHash : null;
    }
    return null;
  }

  private async applyBootstrap(store: NodeStore, bootstrap: MlsBootstrap, signal: AbortSignal): Promise<string | null> {
    const { groupId, sequence, headHash, coordinator, invitees } = bootstrap;
    const scope = { groupId, sequence, headHash };
    const pull = async (peerId: string, field: "keyPackage" | "welcome") => {
      const reply = policyRecord(await postPairedJson(store.peer(peerId), MLS_BOOTSTRAP_PATH, scope, signal, MLS_CONTROL_BYTES));
      if (reply?.groupId !== groupId || reply.sequence !== sequence || reply.headHash !== headHash || !mlsCiphertext(reply[field])
        || Object.hasOwn(reply, field === "welcome" ? "keyPackage" : "welcome")) {
        throw new StoreError("MLS_BOOTSTRAP_INVALID", "peer MLS bootstrap did not match the signed head and device role", 409);
      }
      return reply[field];
    };
    if (coordinator === store.nodeId) {
      const packages: string[] = [];
      for (const deviceId of invitees) {
        if (signal.aborted) return null;
        packages.push(await pull(deviceId, "keyPackage"));
      }
      if (signal.aborted) return null;
      await this.operate(store, groupId, headHash, { operation: "create", packages });
    } else {
      const welcome = await pull(coordinator, "welcome");
      if (signal.aborted) return null;
      await this.operate(store, groupId, headHash, { operation: "join", welcome });
    }
    return headHash;
  }

  async serveBootstrap(store: NodeStore, input: unknown, peerId: string): Promise<Record<string, unknown>> {
    const { groupId, headHash, sequence, coordinator } = store.groups.authorizeMlsBootstrap(input, store.nodeId, peerId);
    const isCoordinator = coordinator === store.nodeId;
    const operation = isCoordinator ? "export_bootstrap" : "key_package";
    const field = isCoordinator ? "welcome" : "keyPackage";
    const { result } = await this.operate(store, groupId, headHash, { operation });
    store.groups.authorizeMlsBootstrap(input, store.nodeId, peerId);
    if (!mlsCiphertext(result[field])) throw new StoreError("MLS_HELPER_FAILED", "MLS returned an invalid bootstrap artifact", 503);
    return { groupId, sequence, headHash, [field]: result[field] };
  }

  private async applyRemoval(store: NodeStore, removal: MlsRemoval, signal: AbortSignal) {
    const { groupId, headHash, sequence, coordinator } = removal;
    if (coordinator === store.nodeId) {
      await this.operate(store, groupId, headHash, { operation: "remove" }, sequence);
      return;
    }
    const scope = { groupId, sequence, headHash };
    const reply = policyRecord(await postPairedJson(store.peer(coordinator), MLS_REMOVAL_PATH, scope, signal, MLS_CONTROL_BYTES));
    if (reply?.groupId !== groupId || reply.sequence !== sequence || reply.headHash !== headHash || !mlsCiphertext(reply.commit)) {
      throw new StoreError("MLS_REMOVAL_INVALID", "peer MLS removal did not match the signed head", 409);
    }
    if (!signal.aborted) await this.operate(store, groupId, headHash, { operation: "apply", commit: reply.commit }, sequence);
  }

  private async applyRejoin(store: NodeStore, { groupId, headHash, sequence, coordinator }: MlsRejoin, joining: boolean, signal: AbortSignal): Promise<boolean> {
    let keyPackage: string | undefined;
    if (joining) {
      const { result } = await this.operate(store, groupId, headHash, { operation: "key_package" }, sequence);
      if (!mlsCiphertext(result.keyPackage)) throw new StoreError("MLS_HELPER_FAILED", "MLS returned an invalid KeyPackage", 503);
      keyPackage = result.keyPackage;
    }
    if (signal.aborted) return false;
    const reply = policyRecord(await postPairedJson(store.peer(coordinator), MLS_REJOIN_PATH,
      { groupId, sequence, headHash, keyPackage }, signal, MLS_CONTROL_BYTES));
    const field = joining ? "welcome" : "commit";
    if (reply?.groupId !== groupId || reply.sequence !== sequence || reply.headHash !== headHash
      || !mlsCiphertext(reply[field]) || Object.hasOwn(reply, joining ? "commit" : "welcome")) {
      throw new StoreError("MLS_REJOIN_INVALID", "peer MLS rejoin did not match the signed head and device role", 409);
    }
    if (signal.aborted) return false;
    await this.operate(store, groupId, headHash, { operation: joining ? "join" : "apply", [field]: reply[field] }, sequence);
    return true;
  }

  async serveRejoin(store: NodeStore, input: unknown, peerId: string): Promise<Record<string, unknown>> {
    const { groupId, sequence, headHash, deviceId } = store.groups.authorizeMlsRejoin(input, store.nodeId, peerId);
    const keyPackage = policyRecord(input)?.keyPackage;
    const joining = deviceId === peerId;
    if (joining ? !mlsCiphertext(keyPackage) : keyPackage !== undefined) {
      throw new StoreError("INVALID_INPUT", "only the joining device may submit its encoded KeyPackage", 400);
    }
    const command = joining ? { operation: "add", keyPackage } : { operation: "export_addition" };
    const { result } = await this.operate(store, groupId, headHash, command, sequence);
    store.groups.authorizeMlsRejoin(input, store.nodeId, peerId);
    const field = joining ? "welcome" : "commit";
    if (!mlsCiphertext(result[field])) throw new StoreError("MLS_HELPER_FAILED", "MLS returned an invalid rejoin artifact", 503);
    return { groupId, sequence, headHash, [field]: result[field] };
  }

  async exportRemoval(store: NodeStore, { groupId, sequence, headHash }: MlsRemoval): Promise<Record<string, unknown>> {
    const { result } = await this.operate(store, groupId, headHash, { operation: "export_removal" }, sequence);
    if (!mlsCiphertext(result.commit)) throw new StoreError("MLS_REMOVAL_UNAVAILABLE", "MLS removal is unavailable", 409);
    return { groupId, sequence, headHash, commit: result.commit };
  }

  private async operate(store: NodeStore, groupId: unknown, headHash: unknown, command: Record<string, unknown>, controlSequence?: number) {
    if (store.isClosed) throw new StoreError("MLS_HELPER_FAILED", "node is closing", 503);
    const { principalId, ...roster } = store.groups.mlsRoster(groupId, store.nodeId, headHash, controlSequence);
    const jwk = this.key.export({ format: "jwk" });
    if (!jwk.d || !jwk.x || roster.members.find((member) => member.deviceId === store.nodeId)?.publicKey !== jwk.x) {
      throw new StoreError("GROUP_SIGNING_KEY_REQUIRED", "MLS requires the provisioned local signing key", 403);
    }
    const reading = command.operation === "open";
    const readKeyringEntry = reading ? this.keySources.read?.keyringEntry : undefined;
    const stateKeyringEntry = this.keySources.state?.keyringEntry;
    const readKey = reading && readKeyringEntry === undefined ? readMlsKeyFile(this.keySources.read?.file, "read") : undefined;
    const stateKey = this.keySources.state?.file ? readMlsKeyFile(this.keySources.state.file, "state") : undefined;
    if (readKey !== undefined && readKey === stateKey) {
      throw new StoreError("MLS_KEY_REUSE", "MLS state and read keys must differ", 409);
    }
    const result = await this.call({
      ...roster, ...command, readKey, stateKey, readKeyringEntry, stateKeyringEntry,
      deviceId: store.nodeId, signingSeed: jwk.d,
    });
    if (store.isClosed) throw new StoreError("MLS_HELPER_FAILED", "node is closing", 503);
    store.groups.mlsRoster(groupId, store.nodeId, headHash, controlSequence);
    return { roster: { ...roster, principalId }, result };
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
    if (operation === "add") {
      if (!mlsCiphertext(input.keyPackage)) throw new StoreError("INVALID_INPUT", "add requires a serialized KeyPackage");
      return { operation, keyPackage: input.keyPackage };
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
          env: mlsHelperEnvironment(command.readKeyringEntry !== undefined || command.stateKeyringEntry !== undefined),
          timeout: 5000, killSignal: "SIGKILL", maxBuffer: MAX_REQUEST,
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
