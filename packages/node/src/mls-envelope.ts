import { policyRecord } from "./agent-policy.js";
import { StoreError } from "./store-error.js";
import type { Envelope } from "./types.js";

export const MLS_ENVELOPE_FORMAT = "mls-experiment-v1";
const MAX_ENCODED_MLS_BYTES = 96 * 1024;
export const MLS_CONTROL_BYTES = MAX_ENCODED_MLS_BYTES + 1024;
const title = "Encrypted group post";
const preview = "Open on a recipient device";
const status = "message";

function fields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function mlsCiphertext(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ENCODED_MLS_BYTES && /^[A-Za-z0-9_-]+$/.test(value)
    && Buffer.from(value, "base64url").toString("base64url") === value;
}

export function mlsEnvelope(principalId: string, headHash: string, ciphertext: string) {
  return {
    kind: "message.human",
    cover: { title, preview, status, actor: { kind: "human", id: principalId } },
    semantic: { intent: "inform", availableActions: [] },
    body: { format: MLS_ENVELOPE_FORMAT, headHash, ciphertext },
  };
}

export function requireMessageProtection(envelope: Envelope, principalId: string, headHash: string, required: boolean): void {
  const body = policyRecord(envelope.body);
  if (!required) {
    if (body?.format === MLS_ENVELOPE_FORMAT) throw new StoreError("MLS_NOT_CONFIGURED", "group has no MLS profile", 409);
    return;
  }
  if (body?.headHash !== undefined && body.headHash !== headHash) {
    throw new StoreError("GROUP_HEAD_MISMATCH", "protected post needs the current signed head", 409);
  }
  const cover = policyRecord(envelope.cover);
  const actor = policyRecord(cover?.actor);
  const semantic = policyRecord(envelope.semantic);
  const group = policyRecord(envelope.group);
  if (!fields(envelope, ["id", "nonce", "createdAt", "kind", "audience", "cover", "semantic", "body", "group", "groupSignature"])
    || !body || !fields(body, ["format", "headHash", "ciphertext"]) || body.format !== MLS_ENVELOPE_FORMAT
    || body.headHash !== headHash || !mlsCiphertext(body.ciphertext)
    || !cover || !fields(cover, ["title", "preview", "status", "actor"])
    || cover.title !== title || cover.preview !== preview || cover.status !== status
    || !actor || !fields(actor, ["kind", "id"]) || actor.kind !== "human" || actor.id !== principalId
    || !semantic || !fields(semantic, ["intent", "availableActions"])
    || !group || !fields(group, ["groupId", "sequence", "headHash"])
    || typeof envelope.nonce !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(envelope.nonce)
    || typeof envelope.createdAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(envelope.createdAt)) {
    throw new StoreError("MLS_CIPHERTEXT_REQUIRED", "protected group posts require an opaque MLS envelope", 409);
  }
}
