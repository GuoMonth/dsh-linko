import { checkApprovalPolicy, policyRecord as record, policyTimestamp, requestedActions, type LocalActionPolicy } from "./agent-policy.js";
import type { ActionState, Envelope } from "./types.js";

export type ActionDecision = "approved" | "rejected";

export interface ActionBinding {
  eventDigest: string;
  actionId: string;
  audience: string | null;
  authority: string | null;
  policyVersion: string | null;
  deviceId: string;
}

export interface ActionAttempt {
  status: ActionState;
  binding: ActionBinding;
}

export interface ActionDecisionInput {
  eventDigest: string;
  envelope: Envelope;
  actionId: string;
  decision: ActionDecision;
  deviceId: string;
  at: string;
  previous: ActionAttempt | null;
  localPolicy?: LocalActionPolicy;
}

export type ActionDecisionResult =
  | { ok: true; duplicate: boolean; status: ActionDecision; binding: ActionBinding }
  | { ok: false; code: string; message: string };

type JsonRecord = Record<string, unknown>;

function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new Error("identity value is too deep");
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("identity value is not finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const object = value as JsonRecord;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key], depth + 1)}`).join(",")}}`;
  }
  throw new Error("identity value is unsupported");
}

function identityValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try { return canonical(value); } catch { return null; }
}

function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null) ?? null;
}

/**
 * Extract the identity dimensions that the current node can persist. Missing
 * protocol fields remain null and are documented as deferred until signed
 * audience/authority policy is implemented.
 */
export function actionBinding(envelope: Envelope, eventDigest: string, actionId: string, deviceId: string): ActionBinding {
  const policy = record(envelope.policy);
  const seal = record(envelope.seal);
  const cover = record(envelope.cover);
  const actor = firstDefined(envelope.authority, policy?.authority, seal?.authority, envelope.actor, cover?.actor);
  const audience = firstDefined(envelope.audience, policy?.audience, seal?.audience);
  const policyVersion = firstDefined(envelope.policyVersion, policy?.policyVersion, policy?.version);
  return {
    eventDigest,
    actionId,
    audience: identityValue(audience),
    authority: identityValue(actor),
    policyVersion: identityValue(policyVersion),
    deviceId,
  };
}

function sameBinding(left: ActionBinding, right: ActionBinding): boolean {
  return left.eventDigest === right.eventDigest
    && left.actionId === right.actionId
    && left.audience === right.audience
    && left.authority === right.authority
    && left.policyVersion === right.policyVersion
    && left.deviceId === right.deviceId;
}

/**
 * Pure approval/rejection boundary. It does not execute anything and has no
 * clock or storage side effects; callers provide the evaluation instant.
 */
export function reduceActionDecision(input: ActionDecisionInput): ActionDecisionResult {
  if (!requestedActions(input.envelope).includes(input.actionId)) {
    return { ok: false, code: "ACTION_NOT_REQUESTED", message: "action is not requested by this envelope" };
  }
  const evaluatedAt = policyTimestamp(input.at);
  if (evaluatedAt === null) return { ok: false, code: "INVALID_INPUT", message: "decision timestamp is invalid" };

  const binding = actionBinding(input.envelope, input.eventDigest, input.actionId, input.deviceId);
  if (input.previous !== null) {
    const previous = input.previous.status;
    if (previous !== "requested" && previous !== "awaiting_approval") {
      if (previous === input.decision && sameBinding(input.previous.binding, binding)) {
        return { ok: true, duplicate: true, status: input.decision, binding };
      }
      if (previous === "approved" || previous === "rejected") {
        if (input.previous.binding.eventDigest !== binding.eventDigest
          || input.previous.binding.actionId !== binding.actionId
          || input.previous.binding.audience !== binding.audience
          || input.previous.binding.authority !== binding.authority
          || input.previous.binding.policyVersion !== binding.policyVersion
          || input.previous.binding.deviceId !== binding.deviceId) {
          return { ok: false, code: "ACTION_IDENTITY_MISMATCH", message: "action decision identity does not match the original attempt" };
        }
        return { ok: false, code: "INVALID_TRANSITION", message: `action ${input.actionId} cannot move from ${previous} to ${input.decision}` };
      }
      return { ok: false, code: "INVALID_TRANSITION", message: `action ${input.actionId} cannot move from ${previous} to ${input.decision}` };
    }
    // Rows created before optional identity columns existed remain bound to
    // the immutable event/action pair; newly persisted dimensions constrain
    // the transition when they are present.
    const stored = input.previous.binding;
    if (stored.eventDigest !== binding.eventDigest || stored.actionId !== binding.actionId
      || (stored.audience !== null && stored.audience !== binding.audience)
      || (stored.authority !== null && stored.authority !== binding.authority)
      || (stored.policyVersion !== null && stored.policyVersion !== binding.policyVersion)
      || (stored.deviceId !== "" && stored.deviceId !== binding.deviceId)) {
      return { ok: false, code: "ACTION_IDENTITY_MISMATCH", message: "action decision identity does not match the requested action" };
    }
  }
  if (input.decision === "approved") {
    const policy = record(input.envelope.policy);
    if (policy?.requiresApproval !== true) {
      return { ok: false, code: "APPROVAL_NOT_REQUIRED", message: "approval requires policy.requiresApproval=true" };
    }
    const declaredExpiry = policy.expiresAt;
    const expiresAt = policyTimestamp(declaredExpiry);
    if (declaredExpiry !== undefined && declaredExpiry !== null && expiresAt === null) {
      return { ok: false, code: "POLICY_INVALID_EXPIRY", message: "policy expiresAt must be an ISO timestamp or null" };
    }
    if (expiresAt !== null && evaluatedAt >= expiresAt) {
      return { ok: false, code: "APPROVAL_EXPIRED", message: "the envelope approval window has expired" };
    }
    const failure = checkApprovalPolicy(input.envelope, input.actionId, evaluatedAt, expiresAt, input.localPolicy);
    if (failure) return { ok: false, ...failure };
  }
  return { ok: true, duplicate: false, status: input.decision, binding };
}
