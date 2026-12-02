import { execFile } from "node:child_process";
import { policyRecord } from "./agent-policy.js";
import { MLS_CONTROL_BYTES } from "./mls-envelope.js";
import { MLS_MAILBOX_PATH, postPairedJson } from "./peer-transport.js";
import { StoreError } from "./store-error.js";
import type { NodeStore } from "./store.js";

export const MAILBOX_REQUEST_BYTES = MLS_CONTROL_BYTES + 8 * 1024;
const PAGE_SIZE = 2;
const MAILBOX_REPLY_BYTES = PAGE_SIZE * MAILBOX_REQUEST_BYTES + 1024;
const MAX_GROUPS = 4;
const MAX_ROWS_PER_RECIPIENT = 32;
const MAX_ROWS = 128;
const RETENTION_MS = 15 * 60_000;
const PURGE_INTERVAL_MS = 30_000;

function object(value: unknown) {
  const input = policyRecord(value);
  if (!input) throw new StoreError("INVALID_INPUT", "mailbox requires a JSON object");
  return input;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 256) {
    throw new StoreError("INVALID_INPUT", `mailbox requires a valid ${field}`);
  }
  return value;
}

function eventId(value: unknown): string {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new StoreError("INVALID_INPUT", "mailbox requires a canonical event ID");
  }
  return value;
}

export class MlsMailbox {
  private readonly groups: ReadonlySet<string>;
  private readonly purgeTimer: NodeJS.Timeout;
  private validating = false;

  constructor(
    private readonly store: NodeStore,
    private readonly helper: string,
    groupIds: readonly string[],
  ) {
    this.groups = new Set(groupIds);
    if (groupIds.length === 0 || groupIds.length > MAX_GROUPS || this.groups.size !== groupIds.length) {
      throw new TypeError("mailbox requires one to four distinct protected groups");
    }
    for (const groupId of groupIds) this.store.groups.inspectMls(groupId);
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS mls_mailbox (
        group_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        head_hash TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, recipient_id, event_id)
      )
    `);
    this.purge();
    this.purgeTimer = setInterval(() => {
      try { this.purge(); } catch { /* The next purge or peer request retries. */ }
    }, PURGE_INTERVAL_MS).unref();
  }

  close(): void {
    clearInterval(this.purgeTimer);
  }

  private purge(): void {
    this.store.db.prepare("DELETE FROM mls_mailbox WHERE expires_at <= ?").run(Date.now());
    const removeStale = this.store.db.prepare("DELETE FROM mls_mailbox WHERE group_id = ? AND head_hash IS NOT ?");
    for (const { group_id: groupId } of this.store.db.prepare("SELECT DISTINCT group_id FROM mls_mailbox").all()) {
      if (typeof groupId !== "string") continue;
      const roster = this.groups.has(groupId) ? this.store.groups.inspectMls(groupId) : undefined;
      removeStale.run(groupId, roster && !roster.blocked ? roster.headHash : null);
    }
  }

  private requireAccess(groupId: string, peerId: string): void {
    if (this.groups.has(groupId)) {
      const roster = this.store.groups.inspectMls(groupId);
      if (!roster.blocked && roster.headHash !== null
        && !roster.members.some((member) => member.deviceId === this.store.nodeId)
        && roster.members.some((member) => member.deviceId === peerId)) return;
    }
    throw new StoreError("MAILBOX_NOT_AVAILABLE", "protected mailbox is unavailable to this device", 404);
  }

  private async checkCiphertext(input: { groupId: string; sequence: number; ciphertext: unknown }): Promise<void> {
    if (this.validating) throw new StoreError("MAILBOX_BUSY", "mailbox is checking another message", 429);
    this.validating = true;
    try {
      await new Promise<void>((resolve, reject) => {
        const child = execFile(this.helper, ["--check-mailbox-message"], {
          env: {}, timeout: 2000, maxBuffer: 4096,
        }, (error, stdout) => {
          if (error) {
            reject(new StoreError("MAILBOX_CHECK_UNAVAILABLE", "OpenMLS mailbox validation is unavailable", 503));
            return;
          }
          try {
            const result = policyRecord(policyRecord(JSON.parse(stdout))?.result);
            if (result?.valid === true) {
              resolve();
              return;
            }
          } catch {
            reject(new StoreError("MAILBOX_CHECK_UNAVAILABLE", "OpenMLS mailbox validation is unavailable", 503));
            return;
          }
          reject(new StoreError("MLS_CIPHERTEXT_REQUIRED", "mailbox requires an MLS private application message for this group and epoch", 409));
        });
        child.stdin?.on("error", () => {});
        child.stdin?.end(JSON.stringify(input));
      });
    } finally {
      this.validating = false;
    }
  }

  private async put(groupId: string, senderId: string, recipientId: string, value: unknown) {
    this.store.peer(recipientId);
    const { envelope, sequence } = this.store.verifyMailboxPost(value, groupId, senderId, recipientId);
    await this.checkCiphertext({ groupId, sequence, ciphertext: policyRecord(envelope.body)?.ciphertext });
    this.requireAccess(groupId, senderId);
    const { headHash } = this.store.verifyMailboxPost(envelope, groupId, senderId, recipientId);
    this.purge();
    const db = this.store.db;
    const inserted = db.prepare(`
      INSERT INTO mls_mailbox (group_id, recipient_id, sender_id, event_id, head_hash, envelope_json, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM mls_mailbox) < ?
        AND (SELECT COUNT(*) FROM mls_mailbox WHERE recipient_id = ?) < ?
      ON CONFLICT (group_id, recipient_id, event_id) DO NOTHING
    `).run(groupId, recipientId, senderId, envelope.id, headHash, JSON.stringify(envelope), Date.now() + RETENTION_MS,
      MAX_ROWS, recipientId, MAX_ROWS_PER_RECIPIENT);
    if (inserted.changes === 0) {
      const existing = db.prepare("SELECT sender_id FROM mls_mailbox WHERE group_id = ? AND recipient_id = ? AND event_id = ?")
        .get(groupId, recipientId, envelope.id);
      if (existing?.sender_id !== senderId) throw new StoreError("MAILBOX_FULL", "mailbox delivery budget is full", 429);
    }
    return { stored: true, eventId: envelope.id };
  }

  async serve(value: unknown, peerId: string) {
    const input = object(value);
    const groupId = identifier(input.groupId, "group ID");
    this.requireAccess(groupId, peerId);
    if (input.operation === "put") {
      return this.put(groupId, peerId, identifier(input.recipientId, "recipient ID"), input.envelope);
    }
    this.purge();
    if (input.operation === "pull") {
      const rows = this.store.db.prepare(`
        SELECT sender_id, envelope_json FROM mls_mailbox
        WHERE group_id = ? AND recipient_id = ? ORDER BY rowid LIMIT ?
      `).all(groupId, peerId, PAGE_SIZE);
      return { posts: rows.map((row) => {
        const envelope: unknown = JSON.parse(String(row.envelope_json));
        return { senderId: row.sender_id, envelope };
      }) };
    }
    if (input.operation === "ack" && Array.isArray(input.eventIds) && input.eventIds.length <= PAGE_SIZE) {
      const ids = input.eventIds.map(eventId);
      const remove = this.store.db.prepare("DELETE FROM mls_mailbox WHERE group_id = ? AND recipient_id = ? AND event_id = ?");
      for (const id of ids) remove.run(groupId, peerId, id);
      return { acknowledged: true };
    }
    throw new StoreError("INVALID_INPUT", "unknown mailbox operation or acknowledgement batch");
  }
}

export async function useMlsMailbox(store: NodeStore, value: unknown) {
  const input = object(value);
  const peer = store.peer(identifier(input.relayPeerId, "paired relay ID"));
  const groupId = identifier(input.groupId, "group ID");
  store.groups.inspectMls(groupId);
  const signal = new AbortController().signal;
  const send = async (body: Record<string, unknown>) => {
    try {
      return object(await postPairedJson(peer, MLS_MAILBOX_PATH, { ...body, groupId }, signal, MAILBOX_REPLY_BYTES));
    } catch {
      throw new StoreError("MAILBOX_UNAVAILABLE", "paired mailbox could not complete the request", 503);
    }
  };
  if (input.operation === "put") {
    const id = eventId(input.eventId);
    const recipientId = identifier(input.recipientId, "recipient ID");
    const item = store.getItem(id);
    if (item.originPeerId !== null || !store.outboxForEvent(id).some((job) => job.peerId === recipientId)) {
      throw new StoreError("MAILBOX_OWN_POST_REQUIRED", "only an authored post for this recipient can be copied", 403);
    }
    const { envelope } = store.verifyMailboxPost(item.envelope, groupId, store.nodeId, recipientId);
    const response = await send({ operation: "put", recipientId, envelope });
    if (response.stored !== true || response.eventId !== id) {
      throw new StoreError("MAILBOX_RESPONSE_INVALID", "relay did not acknowledge storage of the requested copy", 503);
    }
    return { stored: true, eventId: id };
  }
  if (input.operation !== "pull") throw new StoreError("INVALID_INPUT", "mailbox client supports put and pull");
  const { posts } = await send({ operation: "pull" });
  if (!Array.isArray(posts) || posts.length > PAGE_SIZE) {
    throw new StoreError("MAILBOX_RESPONSE_INVALID", "relay returned an invalid mailbox batch", 503);
  }
  const eventIds: string[] = [];
  for (const value of posts) {
    const post = object(value);
    const senderId = identifier(post.senderId, "origin sender ID");
    store.peer(senderId);
    const { envelope } = store.verifyMailboxPost(post.envelope, groupId, senderId, store.nodeId);
    const result = store.receivePeer(envelope, "attempt:mailbox:" + envelope.id, senderId);
    eventIds.push(result.eventId);
  }
  let acknowledged = true;
  if (eventIds.length > 0) {
    try {
      acknowledged = (await send({ operation: "ack", eventIds })).acknowledged === true;
    } catch {
      acknowledged = false;
    }
  }
  return { eventIds, acknowledged };
}
