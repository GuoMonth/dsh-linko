import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  applyCommit,
  applyCommits,
  createGroupState,
  DEFAULT_MAX_COMMIT_BYTES,
  MAX_ACTIVE_PRINCIPALS,
  parseMembershipCommit,
  type CommitVerifier,
  type GroupState,
  type SignedMembershipCommit,
  type SignerIdentity,
} from "@dsh-linko/group";
import { MAX_ENVELOPE_BYTES, policyRecord, policyTimestamp } from "./agent-policy.js";
import { requireMessageProtection } from "./mls-envelope.js";
import { StoreError } from "./store-error.js";
import type { Envelope } from "./types.js";

const membershipDomain = Buffer.from("linko.group.membership.v1\0");
const postDomain = "linko.group.post.v1\0";
const sha256Id = /^sha256:[a-f0-9]{64}$/;
const MEMBERSHIP_PAGE_SIZE = 8;
export const MLS_CONTROL_HISTORY = 8;
export const MEMBERSHIP_PAGE_BYTES = MEMBERSHIP_PAGE_SIZE * DEFAULT_MAX_COMMIT_BYTES + 1024;

export interface GroupProfile {
  readonly groupId: string;
  readonly authority: SignerIdentity;
  readonly authorityKey: KeyObject;
  readonly deviceKeys: ReadonlyMap<string, KeyObject>;
  readonly membershipSourcePeerId?: string;
  readonly mlsCoordinatorDeviceId?: string;
  readonly mlsBootstrapCatchup?: boolean;
  readonly mlsRemovalCatchup?: boolean;
  readonly mlsRejoinCatchup?: boolean;
}

interface Membership {
  state: GroupState;
  readonly verifyCommit: CommitVerifier;
  readonly deviceKeys: ReadonlyMap<string, KeyObject>;
  readonly sourcePeerId?: string;
  readonly mlsCoordinatorDeviceId?: string;
  readonly mlsBootstrapCatchup: boolean;
  readonly mlsRemovalCatchup: boolean;
  readonly mlsRejoinCatchup: boolean;
}

export interface MembershipCursor {
  groupId: string;
  sequence: number;
  headHash: string | null;
}

interface GroupScope {
  groupId: string;
  sequence: number;
  headHash: string;
}

export interface MlsRemoval extends GroupScope {
  parentHash: string;
  coordinator: string;
}

export interface MlsBootstrap extends GroupScope {
  coordinator: string;
  invitees: readonly string[];
}

export interface MlsRejoin extends GroupScope {
  parentHash: string;
  coordinator: string;
  deviceId: string;
}

type DeliveryRoster = { local: SignerIdentity; recipients: readonly SignerIdentity[]; scope: GroupScope };

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

function privateFile(path: string): string {
  const metadata = statSync(path);
  if (!metadata.isFile() || metadata.size > MAX_ENVELOPE_BYTES || (metadata.mode & 0o077) !== 0) {
    throw new TypeError("group configuration and signing key files must be regular owner-only files of at most 1 MiB");
  }
  return readFileSync(path, "utf8");
}

function publicKey(value: unknown): KeyObject {
  if (typeof value !== "string" || !value.startsWith("-----BEGIN PUBLIC KEY-----")) throw new TypeError("expected a PEM public key");
  const key = createPublicKey(value);
  if (key.asymmetricKeyType !== "ed25519") throw new TypeError("group keys must use Ed25519");
  return key;
}

function publicKeyDer(key: KeyObject): Buffer {
  return key.export({ type: "spki", format: "der" });
}

export function readGroupProfiles(path: string): GroupProfile[] {
  const document: unknown = JSON.parse(privateFile(path));
  const groups = policyRecord(document)?.groups;
  if (!Array.isArray(groups) || groups.length > 32) throw new TypeError("expected at most 32 group profiles");
  const entries: unknown[] = groups;
  return entries.map((entry) => {
    const value = policyRecord(entry);
    const authority = policyRecord(value?.authority);
    if (!identifier(value?.groupId) || !identifier(authority?.principalId) || !identifier(authority?.deviceId)) {
      throw new TypeError("group profile requires a groupId and authority identity");
    }
    const authorityKey = publicKey(authority.publicKey);
    const source = value.membershipSourcePeerId;
    if (source !== undefined && !identifier(source)) throw new TypeError("invalid membershipSourcePeerId");
    const devices = policyRecord(value.deviceKeys);
    if (!devices || Object.keys(devices).length > MAX_ACTIVE_PRINCIPALS) throw new TypeError("invalid group deviceKeys");
    const deviceKeys = new Map<string, KeyObject>();
    const keys = new Set([publicKeyDer(authorityKey).toString("base64")]);
    for (const [deviceId, pem] of Object.entries(devices)) {
      if (!identifier(deviceId) || deviceId === authority.deviceId) throw new TypeError("invalid group deviceId");
      const key = publicKey(pem);
      const der = publicKeyDer(key).toString("base64");
      if (keys.has(der)) throw new TypeError("each group device and authority requires a distinct key");
      keys.add(der);
      deviceKeys.set(deviceId, key);
    }
    const coordinator = value.mlsCoordinatorDeviceId;
    if (coordinator !== undefined && (!identifier(coordinator) || !deviceKeys.has(coordinator))) {
      throw new TypeError("MLS coordinator must name a provisioned group device");
    }
    const mlsBootstrapCatchup = value.mlsBootstrapCatchup;
    if (mlsBootstrapCatchup !== undefined && (typeof mlsBootstrapCatchup !== "boolean" || (mlsBootstrapCatchup && coordinator === undefined))) {
      throw new TypeError("MLS bootstrap catch-up requires a configured coordinator");
    }
    const mlsRemovalCatchup = value.mlsRemovalCatchup;
    if (mlsRemovalCatchup !== undefined && (typeof mlsRemovalCatchup !== "boolean" || (mlsRemovalCatchup && coordinator === undefined))) {
      throw new TypeError("MLS removal catch-up requires a configured coordinator");
    }
    const mlsRejoinCatchup = value.mlsRejoinCatchup;
    if (mlsRejoinCatchup !== undefined && (typeof mlsRejoinCatchup !== "boolean" || (mlsRejoinCatchup && !mlsRemovalCatchup))) {
      throw new TypeError("MLS rejoin catch-up requires removal catch-up");
    }
    return {
      groupId: value.groupId,
      authority: { principalId: authority.principalId, deviceId: authority.deviceId },
      authorityKey,
      deviceKeys,
      ...(source === undefined ? {} : { membershipSourcePeerId: source }),
      ...(coordinator === undefined ? {} : { mlsCoordinatorDeviceId: coordinator }),
      ...(mlsBootstrapCatchup === undefined ? {} : { mlsBootstrapCatchup }),
      ...(mlsRemovalCatchup === undefined ? {} : { mlsRemovalCatchup }),
      ...(mlsRejoinCatchup === undefined ? {} : { mlsRejoinCatchup }),
    };
  });
}

export function readGroupSigningKey(path: string): KeyObject {
  const key = createPrivateKey(privateFile(path));
  if (key.asymmetricKeyType !== "ed25519") throw new TypeError("group signing key must use Ed25519");
  return key;
}

function verifies(key: KeyObject, bytes: Uint8Array, signature: unknown): boolean {
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  const decoded = Buffer.from(signature, "base64url");
  return decoded.toString("base64url") === signature && verify(null, bytes, key, decoded);
}

function membershipVerifier(key: KeyObject): CommitVerifier {
  return ({ commit, unsignedBytes }) => {
    const bytes = Buffer.concat([membershipDomain, unsignedBytes]);
    const hash = "sha256:" + createHash("sha256").update(bytes).digest("hex");
    return hash === commit.commitHash && verifies(key, bytes, commit.signature) ? "verified" : "invalid";
  };
}

function scopeOf(envelope: Envelope): GroupScope {
  const scope = policyRecord(envelope.group);
  if (!identifier(scope?.groupId) || typeof scope.sequence !== "number" || !Number.isSafeInteger(scope.sequence)
      || scope.sequence < 1 || typeof scope.headHash !== "string" || !sha256Id.test(scope.headHash)) {
    throw new StoreError("GROUP_SCOPE_INVALID", "group post must name a signed membership head");
  }
  return { groupId: scope.groupId, sequence: scope.sequence, headHash: scope.headHash };
}

function parseMembershipCursor(value: unknown): MembershipCursor {
  const input = policyRecord(value);
  const sequence = input?.sequence;
  const headHash = input?.headHash;
  if (!identifier(input?.groupId) || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0
      || (sequence === 0 ? headHash !== null : typeof headHash !== "string" || !sha256Id.test(headHash))) {
    throw new StoreError("GROUP_CURSOR_INVALID", "membership cursor needs a group, sequence, and matching hash");
  }
  return { groupId: input.groupId, sequence, headHash: typeof headHash === "string" ? headHash : null };
}

export function hasGroupScope(envelope: Record<string, unknown>): boolean {
  return Object.hasOwn(envelope, "group") || Object.hasOwn(envelope, "groupSignature");
}

export function requireHumanPost(envelope: Envelope, principalId: string, groupId: string, now: string): void {
  const actor = policyRecord(policyRecord(envelope.cover)?.actor);
  const declaredActor = policyRecord(envelope.actor);
  const semantic = policyRecord(envelope.semantic);
  const policy = policyRecord(envelope.policy);
  if (envelope.kind !== "message.human" || actor?.kind !== "human" || actor.id !== principalId
      || (envelope.actor !== undefined && (declaredActor?.kind !== "human" || declaredActor.id !== principalId))
      || semantic?.intent !== "inform" || !Array.isArray(semantic.availableActions) || semantic.availableActions.length !== 0
      || (policy?.requiresApproval !== undefined && policy.requiresApproval !== false) || policy?.action !== undefined) {
    throw new StoreError("GROUP_POST_INVALID", "group posts require the active human author, inform intent, and no actions", 403);
  }
  if (envelope.audience !== groupId
      || [policy?.audience, policyRecord(envelope.seal)?.audience].some((audience) => audience !== undefined && audience !== groupId)) {
    throw new StoreError("GROUP_AUDIENCE_MISMATCH", "group post audience must match its group");
  }
  if (policy?.expiresAt !== undefined && policy.expiresAt !== null) {
    const expiresAt = policyTimestamp(policy.expiresAt);
    if (expiresAt === null) throw new StoreError("GROUP_EXPIRY_INVALID", "group post expiry must be a valid timestamp");
    if (expiresAt <= Date.parse(now)) throw new StoreError("GROUP_POST_EXPIRED", "group post expired", 409);
  }
}

function view(state: GroupState) {
  return {
    groupId: state.groupId,
    sequence: state.sequence,
    headHash: state.headHash,
    members: state.members,
    pending: state.pending.length,
    blocked: state.blocked,
  };
}

export class GroupMemberships {
  private readonly groups = new Map<string, Membership>();
  private readonly signingPublicKey: Buffer | undefined;

  constructor(private readonly db: DatabaseSync, profiles: readonly GroupProfile[], private readonly signingKey?: KeyObject) {
    this.signingPublicKey = signingKey ? publicKeyDer(createPublicKey(signingKey)) : undefined;
    db.exec(`
      CREATE TABLE IF NOT EXISTS group_authorities (group_id TEXT PRIMARY KEY, binding TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_commits (
        ordinal INTEGER PRIMARY KEY, group_id TEXT NOT NULL, commit_json TEXT NOT NULL,
        UNIQUE (group_id, commit_json)
      );
    `);
    for (const profile of profiles) this.load(profile);
  }

  get enabled(): boolean { return this.groups.size > 0; }

  private load(profile: GroupProfile): void {
    if (this.groups.has(profile.groupId)) throw new TypeError("duplicate group profile");
    const verifyCommit = membershipVerifier(profile.authorityKey);
    let state = createGroupState(profile);
    const authority = [state.authority.principalId, state.authority.deviceId, publicKeyDer(profile.authorityKey).toString("base64")];
    const coordinator = profile.mlsCoordinatorDeviceId;
    const binding = JSON.stringify(coordinator === undefined ? authority : [...authority, coordinator]);
    this.db.prepare("INSERT OR IGNORE INTO group_authorities (group_id, binding) VALUES (?, ?)").run(profile.groupId, binding);
    const previous = this.db.prepare("SELECT binding FROM group_authorities WHERE group_id = ?").get(profile.groupId);
    if (previous?.binding !== binding) throw new TypeError("group authority or MLS coordinator differs from the persisted binding");
    for (const row of this.db.prepare("SELECT commit_json FROM group_commits WHERE group_id = ? ORDER BY ordinal").iterate(profile.groupId)) {
      if (typeof row.commit_json !== "string") throw new TypeError("invalid stored group commit");
      const value: unknown = JSON.parse(row.commit_json);
      const commit = parseMembershipCommit(value);
      if (commit === null) throw new TypeError("invalid stored group commit");
      const result = applyCommit(state, commit, { verifyCommit });
      if (result.reason === "invalid-signature") throw new TypeError("invalid stored group commit signature");
      state = result.state;
    }
    const sourcePeerId = profile.membershipSourcePeerId;
    this.groups.set(profile.groupId, {
      state, verifyCommit, deviceKeys: profile.deviceKeys, mlsRemovalCatchup: profile.mlsRemovalCatchup === true,
      mlsBootstrapCatchup: profile.mlsBootstrapCatchup === true,
      mlsRejoinCatchup: profile.mlsRemovalCatchup === true && profile.mlsRejoinCatchup === true,
      ...(sourcePeerId === undefined ? {} : { sourcePeerId }),
      ...(coordinator === undefined ? {} : { mlsCoordinatorDeviceId: coordinator }),
    });
  }

  private require(groupId: unknown): Membership {
    const group = typeof groupId === "string" ? this.groups.get(groupId) : undefined;
    if (!group) throw new StoreError("GROUP_NOT_FOUND", "group is not configured", 404);
    return group;
  }

  inspect(groupId: unknown): ReturnType<typeof view> {
    return view(this.require(groupId).state);
  }

  sources(): Array<{ groupId: string; peerId: string }> {
    const sources: Array<{ groupId: string; peerId: string }> = [];
    for (const [groupId, { sourcePeerId }] of this.groups) {
      if (sourcePeerId !== undefined) sources.push({ groupId, peerId: sourcePeerId });
    }
    return sources;
  }

  mlsCatchupGroups(): Array<{ groupId: string; coordinator: string }> {
    const groups: Array<{ groupId: string; coordinator: string }> = [];
    for (const [groupId, group] of this.groups) {
      if ((group.mlsBootstrapCatchup || group.mlsRemovalCatchup) && group.mlsCoordinatorDeviceId !== undefined) {
        groups.push({ groupId, coordinator: group.mlsCoordinatorDeviceId });
      }
    }
    return groups;
  }

  cursor(groupId: string): MembershipCursor | null {
    const { state } = this.require(groupId);
    return state.blocked ? null : { groupId, sequence: state.sequence, headHash: state.headHash };
  }

  serveCommits(value: unknown, localNodeId: string, peerId: string): { commits: readonly SignedMembershipCommit[] } {
    const { groupId, sequence, headHash } = parseMembershipCursor(value);
    const { state } = this.authorizeHistory(groupId, localNodeId, peerId);
    const anchor = state.accepted[sequence - 1]?.commit;
    const commits = anchor && anchor.commitHash !== headHash ? [anchor]
      : state.accepted.slice(sequence, sequence + MEMBERSHIP_PAGE_SIZE).map(({ commit }) => commit);
    return { commits };
  }

  private authorizeHistory(groupId: string, localNodeId: string, peerId: string): Membership {
    const group = this.groups.get(groupId);
    if (!group || ![localNodeId, peerId].every((deviceId) =>
      group.deviceKeys.has(deviceId) && group.state.members.filter((member) => member.deviceId === deviceId).length === 1)) {
      throw new StoreError("GROUP_NOT_AVAILABLE", "group history is unavailable to this peer", 404);
    }
    if (group.state.blocked) throw new StoreError("GROUP_MEMBERSHIP_BLOCKED", "group history is blocked by conflict", 409);
    return group;
  }

  mlsBootstrap(groupId: string, localNodeId: string): MlsBootstrap | null {
    const { state, mlsBootstrapCatchup, mlsCoordinatorDeviceId: coordinator } = this.require(groupId);
    if (!mlsBootstrapCatchup || state.blocked || coordinator === undefined || state.sequence !== 1 || !state.headHash
      || state.members.length < 2 || state.members.length > 3) return null;
    const operations = state.accepted[0]?.commit.operations;
    if (operations?.length !== state.members.length || operations.some((operation) => operation.kind !== "add")) return null;
    const members = state.members.map((member) => member.deviceId);
    if (!members.includes(localNodeId) || !members.includes(coordinator)) return null;
    const invitees = members.filter((device) => device !== coordinator).sort();
    return { groupId, sequence: state.sequence, headHash: state.headHash, coordinator, invitees };
  }

  authorizeMlsBootstrap(value: unknown, localNodeId: string, peerId: string): MlsBootstrap {
    const { groupId, sequence, headHash } = parseMembershipCursor(value);
    const group = this.authorizeHistory(groupId, localNodeId, peerId);
    if (!group.mlsBootstrapCatchup || localNodeId === peerId || ![localNodeId, peerId].includes(group.mlsCoordinatorDeviceId ?? "")) {
      throw new StoreError("GROUP_NOT_AVAILABLE", "MLS bootstrap is unavailable to this peer", 404);
    }
    const bootstrap = this.mlsBootstrap(groupId, localNodeId);
    if (!bootstrap || bootstrap.sequence !== sequence || bootstrap.headHash !== headHash) {
      throw new StoreError("MLS_BOOTSTRAP_UNAVAILABLE", "MLS bootstrap requires the current signed bootstrap head", 409);
    }
    return bootstrap;
  }

  private controlState(group: Membership, sequence: number, localNodeId: string): GroupState | null {
    const { state, verifyCommit } = group;
    const age = state.sequence - sequence;
    if (state.blocked || sequence < 2 || age < 0 || age > MLS_CONTROL_HISTORY
      || (age > 0 && !group.mlsRejoinCatchup)
      || !state.members.some((member) => member.deviceId === localNodeId)) return null;
    if (age === 0) return state;
    const commits = state.accepted.slice(0, sequence).map(({ commit }) => commit);
    return applyCommits(createGroupState(state), commits, { verifyCommit }).state;
  }

  mlsRemoval(groupId: string, localNodeId: string, sequence: number): MlsRemoval | null {
    const group = this.require(groupId);
    const coordinator = group.mlsCoordinatorDeviceId;
    const state = this.controlState(group, sequence, localNodeId);
    if (!group.mlsRemovalCatchup || coordinator === undefined || state?.sequence !== sequence
      || state.members.length !== 2 || !group.state.members.some((member) => member.deviceId === coordinator)
      || ![localNodeId, coordinator].every((id) => state.members.some((member) => member.deviceId === id))) return null;
    const commit = state.accepted[sequence - 1]?.commit;
    if (!commit || commit.commitHash !== state.headHash || commit.parentHash === null
      || commit.operations.length !== 1 || commit.operations[0]?.kind !== "remove") return null;
    return { groupId, sequence, headHash: commit.commitHash, parentHash: commit.parentHash, coordinator };
  }

  authorizeMlsRemoval(value: unknown, localNodeId: string, peerId: string): MlsRemoval {
    const { groupId, sequence, headHash } = parseMembershipCursor(value);
    const group = this.authorizeHistory(groupId, localNodeId, peerId);
    if (!group.mlsRemovalCatchup || group.mlsCoordinatorDeviceId !== localNodeId || peerId === localNodeId) {
      throw new StoreError("GROUP_NOT_AVAILABLE", "MLS removal is unavailable to this peer", 404);
    }
    const removal = this.mlsRemoval(groupId, peerId, sequence);
    if (!removal || removal.headHash !== headHash) {
      throw new StoreError("MLS_REMOVAL_UNAVAILABLE", "MLS removal requires a retained signed removal for this device", 409);
    }
    return removal;
  }

  mlsRejoin(groupId: string, localNodeId: string, sequence: number): MlsRejoin | null {
    const group = this.require(groupId);
    const { mlsRejoinCatchup, deviceKeys, mlsCoordinatorDeviceId: coordinator } = group;
    const state = this.controlState(group, sequence, localNodeId);
    if (!mlsRejoinCatchup || coordinator === undefined || state?.sequence !== sequence
      || !group.state.members.some((member) => member.deviceId === coordinator)
      || ![localNodeId, coordinator].every((id) => state.members.some((member) => member.deviceId === id))) return null;
    const deviceId = this.rejoinDeviceId(state, deviceKeys);
    const parentHash = state.accepted[sequence - 1]?.commit.parentHash;
    if (deviceId === null || !parentHash || !state.headHash) return null;
    return { groupId, sequence, headHash: state.headHash, parentHash, coordinator, deviceId };
  }

  mlsJoiningControl(groupId: string, localNodeId: string): MlsRejoin | null {
    const { state, mlsRejoinCatchup } = this.require(groupId);
    if (!mlsRejoinCatchup) return null;
    const earliest = Math.max(3, state.sequence - MLS_CONTROL_HISTORY);
    for (let sequence = state.sequence; sequence >= earliest; sequence -= 1) {
      const commit = state.accepted[sequence - 1]?.commit;
      if (commit?.operations[0]?.kind !== "add" || commit.operations[0].deviceId !== localNodeId) continue;
      const control = this.mlsRejoin(groupId, localNodeId, sequence);
      if (control?.deviceId === localNodeId) return control;
    }
    return null;
  }

  authorizeMlsRejoin(value: unknown, localNodeId: string, peerId: string): MlsRejoin {
    const { groupId, sequence, headHash } = parseMembershipCursor(value);
    const group = this.authorizeHistory(groupId, localNodeId, peerId);
    if (!group.mlsRejoinCatchup || group.mlsCoordinatorDeviceId !== localNodeId || peerId === localNodeId) {
      throw new StoreError("GROUP_NOT_AVAILABLE", "MLS rejoin is unavailable to this peer", 404);
    }
    const rejoin = this.mlsRejoin(groupId, peerId, sequence);
    if (!rejoin || rejoin.headHash !== headHash) {
      throw new StoreError("MLS_REJOIN_UNAVAILABLE", "MLS rejoin requires a retained signed addition for this device", 409);
    }
    return rejoin;
  }

  applyPage(requested: MembershipCursor, value: unknown): void {
    const current = this.cursor(requested.groupId);
    if (!current || current.sequence !== requested.sequence || current.headHash !== requested.headHash) return;
    const items: unknown = policyRecord(value)?.commits;
    if (!Array.isArray(items) || items.length > MEMBERSHIP_PAGE_SIZE) throw new Error("invalid membership page");
    const entries: unknown[] = items;
    const commits = entries.map(parseMembershipCommit);
    let sequence = requested.sequence;
    let headHash = requested.headHash;
    for (const commit of commits) {
      if (!commit || commit.groupId !== requested.groupId) throw new Error("invalid group membership commit");
      const conflictingAnchor = commits.length === 1 && commit.sequence === sequence && commit.commitHash !== headHash;
      if (!conflictingAnchor && (commit.sequence !== sequence + 1 || commit.parentHash !== headHash)) {
        throw new Error("membership page does not extend the requested head");
      }
      sequence = commit.sequence;
      headHash = commit.commitHash;
    }
    for (const commit of commits) {
      const outcome = this.import(commit);
      if (outcome.blocked) return;
      if (outcome.kind !== "applied" && outcome.kind !== "duplicate") {
        throw new Error("membership page commit rejected: " + (outcome.reason ?? outcome.kind));
      }
    }
  }

  import(value: unknown): ReturnType<typeof view> & Pick<ReturnType<typeof applyCommit>, "kind" | "reason" | "commitHash" | "advanced"> {
    if (Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") > DEFAULT_MAX_COMMIT_BYTES) {
      throw new StoreError("GROUP_COMMIT_TOO_LARGE", "membership commit exceeds 64 KiB", 413);
    }
    const commit = parseMembershipCommit(value);
    if (!commit) throw new StoreError("GROUP_COMMIT_INVALID", "malformed membership commit");
    const group = this.require(commit.groupId);
    const result = applyCommit(group.state, commit, { verifyCommit: group.verifyCommit });
    // Persist any reducer change, including a conflict that stops advancement
    // when the quarantine budget is already full.
    if (JSON.stringify(group.state) !== JSON.stringify(result.state)) {
      this.db.prepare("INSERT OR IGNORE INTO group_commits (group_id, commit_json) VALUES (?, ?)").run(commit.groupId, JSON.stringify(commit));
      group.state = result.state;
    }
    const { kind, reason, commitHash, advanced } = result;
    return { ...view(result.state), kind, commitHash, advanced, ...(reason === undefined ? {} : { reason }) };
  }

  deliveryRoster(groupId: unknown, localNodeId: string): DeliveryRoster {
    const { state, deviceKeys } = this.require(groupId);
    return this.roster(state, localNodeId, deviceKeys);
  }

  private roster(state: GroupState, localNodeId: string, deviceKeys: ReadonlyMap<string, KeyObject>): DeliveryRoster {
    if (state.blocked) throw new StoreError("GROUP_MEMBERSHIP_BLOCKED", "group membership is blocked by a conflict", 409);
    if (state.headHash === null) throw new StoreError("GROUP_HEAD_REQUIRED", "group needs a signed membership head", 409);
    const local = state.members.find((member) => member.deviceId === localNodeId);
    if (!local) throw new StoreError("GROUP_NOT_MEMBER", "local node is not an active group member", 403);
    if (state.members.length < 2) {
      throw new StoreError("GROUP_PAIR_REQUIRED", "group delivery needs at least two active devices", 409);
    }
    const devices = new Set(state.members.map((member) => member.deviceId));
    if (devices.size !== state.members.length) {
      throw new StoreError("GROUP_DEVICE_CONFLICT", "active group principals must use distinct device IDs", 409);
    }
    if (state.members.some((member) => !deviceKeys.has(member.deviceId))) {
      throw new StoreError("GROUP_DEVICE_KEY_REQUIRED", "active group devices need provisioned public keys", 409);
    }
    return {
      local,
      recipients: state.members.filter((member) => member.deviceId !== localNodeId),
      scope: { groupId: state.groupId, sequence: state.sequence, headHash: state.headHash },
    };
  }

  mlsRoster(groupId: unknown, localNodeId: string, headHash: unknown, controlSequence?: number) {
    const group = this.require(groupId);
    const { mlsCoordinatorDeviceId: coordinator, deviceKeys } = group;
    if (coordinator === undefined) throw new StoreError("MLS_NOT_CONFIGURED", "group has no MLS coordinator", 404);
    const state = controlSequence === undefined ? group.state : this.controlState(group, controlSequence, localNodeId);
    if (!state) throw new StoreError("MLS_CONTROL_UNAVAILABLE", "MLS control requires a current member and retained signed head", 409);
    const roster = this.roster(state, localNodeId, deviceKeys);
    const active = [roster.local, ...roster.recipients];
    if (roster.scope.headHash !== headHash) throw new StoreError("GROUP_HEAD_MISMATCH", "MLS request needs the applicable signed head", 409);
    if (active.length > 3 || !active.some((member) => member.deviceId === coordinator)) {
      throw new StoreError("MLS_ROSTER_UNSUPPORTED", "MLS experiment requires two or three active devices including the coordinator", 409);
    }
    const members = active.map(({ deviceId }) => {
      const publicKey = deviceKeys.get(deviceId)?.export({ format: "jwk" }).x;
      if (!publicKey) throw new StoreError("GROUP_DEVICE_KEY_REQUIRED", "MLS device needs a provisioned key", 403);
      return { deviceId, publicKey };
    });
    const parentHash = state.accepted[state.sequence - 1]?.commit.parentHash ?? null;
    const rejoinDeviceId = this.rejoinDeviceId(state, deviceKeys);
    return { ...roster.scope, parentHash, coordinator, members, principalId: roster.local.principalId, rejoinDeviceId };
  }

  private rejoinDeviceId(state: GroupState, deviceKeys: ReadonlyMap<string, KeyObject>): string | null {
    if (state.sequence < 3 || state.members.length !== 3) return null;
    const removal = state.accepted.at(-2)?.commit.operations;
    const rejoin = state.accepted.at(-1)?.commit.operations;
    if (removal?.length !== 1 || rejoin?.length !== 1) return null;
    const removed = removal[0];
    const added = rejoin[0];
    if (removed?.kind !== "remove" || added?.kind !== "add" || removed.principalId !== added.principalId) return null;
    const key = deviceKeys.get(added.deviceId);
    if (!key) return null;
    const newPublicKey = publicKeyDer(key);
    for (const { commit } of state.accepted.slice(0, -1)) {
      for (const operation of commit.operations) {
        const deviceId = operation.kind === "replace" ? operation.newDeviceId : operation.deviceId;
        if (deviceId === undefined) continue;
        if (deviceId === added.deviceId) return null;
        const oldKey = deviceKeys.get(deviceId);
        if (!oldKey || newPublicKey.equals(publicKeyDer(oldKey))) return null;
      }
    }
    return added.deviceId;
  }

  inspectMls(groupId: unknown): ReturnType<typeof view> {
    const group = this.require(groupId);
    if (group.mlsCoordinatorDeviceId === undefined) {
      throw new StoreError("MLS_NOT_CONFIGURED", "group has no MLS coordinator", 404);
    }
    return view(group.state);
  }

  requireProtection(envelope: Envelope, principalId: string): void {
    const scope = scopeOf(envelope);
    const protectedGroup = this.require(scope.groupId).mlsCoordinatorDeviceId !== undefined;
    requireMessageProtection(envelope, principalId, scope.headHash, protectedGroup);
  }

  requireCurrent(envelope: Envelope, localNodeId: string, peerId: string, direction: "inbound" | "outbound", now: string): number {
    const scope = scopeOf(envelope);
    const roster = this.deliveryRoster(scope.groupId, localNodeId);
    if (roster.scope.sequence !== scope.sequence || roster.scope.headHash !== scope.headHash) {
      throw new StoreError("GROUP_HEAD_MISMATCH", "group post does not match the current membership head", 409);
    }
    const remote = roster.recipients.find((member) => member.deviceId === peerId);
    if (!remote) throw new StoreError("GROUP_NOT_MEMBER", "paired peer is not an active group device", 403);
    const author = direction === "inbound" ? remote : roster.local;
    requireHumanPost(envelope, author.principalId, scope.groupId, now);
    this.requireProtection(envelope, author.principalId);
    return roster.recipients.length;
  }

  signPost(digest: string, scope: GroupScope, deviceId: string): string {
    const key = this.require(scope.groupId).deviceKeys.get(deviceId);
    if (!key || !this.signingKey || !this.signingPublicKey?.equals(publicKeyDer(key))) {
      throw new StoreError("GROUP_SIGNING_KEY_REQUIRED", "local device needs its configured group signing key", 403);
    }
    return sign(null, Buffer.from(postDomain + digest), this.signingKey).toString("base64url");
  }

  verifyPost(envelope: Envelope, digest: string, deviceId: string): void {
    const key = this.require(scopeOf(envelope).groupId).deviceKeys.get(deviceId);
    if (!key || !verifies(key, Buffer.from(postDomain + digest), envelope.groupSignature)) {
      throw new StoreError("GROUP_SIGNATURE_INVALID", "group post signature does not match the sending device", 403);
    }
  }
}
