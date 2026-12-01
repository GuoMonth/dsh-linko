import type { Envelope } from "./types.js";

export const MAX_ENVELOPE_BYTES = 1024 * 1024;
const MAX_ACTION_PEERS = 8;
const MAX_GRANTS = 256;
const capabilities = ["peer.send", "context.share", "agent.delegate"] as const;
type Capability = (typeof capabilities)[number];

export interface ActionGrant {
  eventId: string;
  actionId: string;
  capability: Capability;
  peerIds: readonly string[];
  maxBytes: number;
  expiresAt: number;
}

export interface LocalActionPolicy {
  grants: readonly ActionGrant[];
  hasPeer: (peerId: string) => boolean;
}

export interface PolicyFailure {
  code: string;
  message: string;
}

export function policyRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function isActionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function peerIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ACTION_PEERS) return null;
  const entries: unknown[] = value;
  if (!entries.every(isIdentifier) || new Set(entries).size !== entries.length) return null;
  return entries;
}

export function policyTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  const offsetHour = Number(match[9] ?? 0);
  const offsetMinute = Number(match[10] ?? 0);
  const maxDay = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0;
  if (day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function requestedActions(envelope: Envelope): string[] {
  const values = policyRecord(envelope.semantic)?.availableActions;
  return Array.isArray(values) ? values.filter(isIdentifier) : [];
}

export function decisionActionId(envelope: Envelope): string | null {
  const actions = requestedActions(envelope);
  const plan = policyRecord(envelope.policy)?.action;
  if (plan !== undefined) {
    const actionId = policyRecord(plan)?.actionId;
    return isActionId(actionId) && actions.includes(actionId) ? actionId : null;
  }
  if (actions.includes("approve")) return "approve";
  if (actions.includes("primary")) return "primary";
  return actions.length === 1 ? actions[0] ?? null : null;
}

export function readGrantDocument(value: unknown): ActionGrant[] {
  const source = policyRecord(value)?.grants;
  if (!Array.isArray(source) || source.length > MAX_GRANTS) {
    throw new Error(`action policy must contain a grants array of at most ${MAX_GRANTS} entries`);
  }
  const entries: unknown[] = source;
  const keys = new Set<string>();
  return entries.map((value, index) => {
    const grant = policyRecord(value);
    const targets = peerIds(grant?.peerIds);
    const capability = capabilities.find((name) => name === grant?.capability);
    const expiresAt = policyTimestamp(grant?.expiresAt);
    if (!grant || typeof grant.eventId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(grant.eventId)
      || !isActionId(grant.actionId) || !capability || targets === null || expiresAt === null
      || !isCount(grant.maxBytes) || grant.maxBytes > MAX_ENVELOPE_BYTES) {
      throw new Error(`invalid action policy grant at index ${index}`);
    }
    const key = `${grant.eventId}:${grant.actionId}`;
    if (keys.has(key)) throw new Error(`duplicate event/action grant at index ${index}`);
    keys.add(key);
    return { eventId: grant.eventId, actionId: grant.actionId, capability, peerIds: targets, maxBytes: grant.maxBytes, expiresAt };
  });
}

function checkBudget(fanout: number, bytes: number, fanoutLimit: unknown, byteLimit: unknown): PolicyFailure | null {
  if (!isCount(fanoutLimit) || !isCount(byteLimit)) {
    return { code: "POLICY_INVALID_BUDGET", message: "fanoutLimit and byteLimit must be non-negative integers" };
  }
  if (fanout > fanoutLimit) return { code: "POLICY_FANOUT_LIMIT", message: "action exceeds its allowed peer count" };
  if (bytes > Math.min(byteLimit, MAX_ENVELOPE_BYTES)) return { code: "POLICY_BYTE_LIMIT", message: "action exceeds its allowed byte count" };
  return null;
}

export function checkOutboundBudget(envelope: Envelope, bytes: number, recipientCount: number, defaultFanoutLimit: number): PolicyFailure | null {
  const policy = policyRecord(envelope.policy);
  return checkBudget(recipientCount, bytes, policy?.fanoutLimit ?? defaultFanoutLimit, policy?.byteLimit ?? MAX_ENVELOPE_BYTES);
}

export function checkApprovalPolicy(
  envelope: Envelope,
  actionId: string,
  evaluatedAt: number,
  expiresAt: number | null,
  local?: LocalActionPolicy,
): PolicyFailure | null {
  const policy = policyRecord(envelope.policy);
  const declaredIntent = policyRecord(envelope.semantic)?.intent;
  const declaredRisk = policy?.risk;
  const intent = declaredIntent === undefined ? "request" : declaredIntent;
  const risk = declaredRisk === undefined ? "low" : declaredRisk;
  if (risk !== "low" && risk !== "medium" && risk !== "high") {
    return { code: "POLICY_INVALID_RISK", message: "policy risk must be low, medium, or high" };
  }
  if (intent !== "request" && intent !== "delegate" && intent !== "command") {
    return { code: "POLICY_INTENT_DENIED", message: "only a request, command, or delegation can be approved" };
  }
  if (policy?.action === undefined) {
    return intent === "request" && risk !== "high"
      ? null
      : { code: "POLICY_CAPABILITY_REQUIRED", message: "high-risk requests, commands, and delegations require a scoped action plan" };
  }
  const action = policyRecord(policy.action);
  const targets = peerIds(action?.peerIds);
  const capability = capabilities.find((name) => name === action?.capability);
  if (!action || !isActionId(action.actionId) || !capability || targets === null || !isCount(action.bytes)) {
    return { code: "POLICY_INVALID_ACTION", message: "action plan must name an action, capability, distinct peers, and byte count" };
  }
  if (action.actionId !== actionId) return { code: "POLICY_ACTION_MISMATCH", message: "selected action does not match the scoped action plan" };
  if ((intent === "delegate") !== (capability === "agent.delegate")) {
    return { code: "POLICY_INTENT_DENIED", message: "delegation intent and delegation capability must be used together" };
  }
  if (expiresAt === null) return { code: "POLICY_EXPIRY_REQUIRED", message: "a scoped action requires an approval expiry" };
  const budgetFailure = checkBudget(targets.length, action.bytes, policy.fanoutLimit, policy.byteLimit);
  if (budgetFailure) return budgetFailure;
  const grant = local?.grants.find((candidate) => candidate.eventId === envelope.id
    && candidate.actionId === actionId && candidate.capability === capability);
  if (!grant || evaluatedAt >= grant.expiresAt) {
    return { code: "POLICY_CAPABILITY_DENIED", message: "no active local capability grant matches this event and action" };
  }
  if (targets.some((target) => !grant.peerIds.includes(target) || local?.hasPeer(target) !== true)) {
    return { code: "POLICY_PEER_DENIED", message: "an action target is outside the configured peer grant" };
  }
  if (action.bytes > grant.maxBytes) return { code: "POLICY_BYTE_LIMIT", message: "action exceeds the local grant's byte count" };
  return null;
}
