// Weekly lead digest duplicate guard (team-a/digest-repair-20270102). Server only.
// This file is identical in every repo that uses it: copy it, do not fork it.
//
// One row per (listing_table, listing_id, week_start) in public.weekly_lead_digest_sends. The site is recorded
// but is not part of the key: several sites can serve one listing table (legal_listings, camp_listings), and
// the owner must still get one digest, not one per site.
// The row is reserved BEFORE the email is sent, so two schedulers, two deployments or a manual
// rerun can never both send the same digest.
//
//   reserved   a runner owns this send right now (or crashed while it did)
//   sent       Resend accepted the email and returned a message id. Terminal.
//   failed     Resend definitively rejected the request. Safe to retry.
//   uncertain  a timeout, network error or 5xx: the email may or may not exist. Reconcile first.
//
// `attempts` doubles as the fencing token: every takeover is an UPDATE filtered on the exact status
// and attempts value that was read, so Postgres lets exactly one of several racing runners win.
//
// Schema: drafts/weekly-lead-digest/weekly_lead_digest_sends.draft.sql
import type { SupabaseClient } from "@supabase/supabase-js";

export const GUARD_TABLE = "weekly_lead_digest_sends";
const CONFLICT_TARGET = "listing_table,listing_id,week_start";

/** A reserved or uncertain row younger than this may still belong to a live runner (the route's
 *  maxDuration is 60 seconds), so it is left alone. Older rows are reconciled, never blindly resent. */
export const STALE_AFTER_MS = 10 * 60_000;
/** Allowed clock difference between this server and Resend when searching for an email. */
const CLOCK_SKEW_MS = 10 * 60_000;
const LIST_PAGE_SIZE = 100;
const MAX_LIST_PAGES = 30;

export const DIGEST_TAG = "digest_key";

export type DigestKey = { site: string; listingTable: string; listingId: string; weekStart: string };
export type GuardStatus = "reserved" | "sent" | "failed" | "uncertain";
export type GuardRow = {
  id: string;
  recipient_email: string;
  status: GuardStatus;
  resend_id: string | null;
  attempts: number;
  reserved_at: string;
  updated_at: string;
};

/** The part of the Resend SDK this guard needs (resend.emails satisfies it). */
type ProviderError = { name?: string; message?: string; statusCode?: number | null } | null;
type ListedEmail = { id: string; to: string[] | string | null; subject?: string | null; created_at: string };
type RetrievedEmail = { id: string; tags?: { name: string; value: string }[] | null };
export type EmailLookup = {
  get(id: string): Promise<{ data: unknown; error: ProviderError }>;
  list(options: { limit: number; after?: string }): Promise<{ data: unknown; error: ProviderError }>;
};

export type ReserveResult =
  | { outcome: "reserved"; row: GuardRow }
  | { outcome: "duplicate"; reason: "already_sent" | "in_flight" | "lost_race" | "reconciled_sent" }
  | { outcome: "unresolved"; reason: string }
  | { outcome: "guard_error"; reason: string };

export function idempotencyKey(k: DigestKey): string {
  return `weekly-digest/${k.listingTable}/${k.listingId}/${k.weekStart}`;
}

/** Resend tag values allow only ASCII letters, digits, underscore and dash. */
export function digestTagValue(k: DigestKey): string {
  return `${k.listingTable}_${k.listingId}_${k.weekStart}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);
}

/** Call once before doing anything else. Any error, including "table does not exist" (code deployed
 *  before the migration), means the guard cannot protect a send, so the caller must send nothing. */
export async function guardReady(db: SupabaseClient): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { error } = await db.from(GUARD_TABLE).select("id").limit(1);
  return error ? { ok: false, reason: `${error.code ?? "error"}: ${error.message}` } : { ok: true };
}

/** Atomically win the right to send this digest, or explain why this runner must not send it. */
export async function reserveDigest(
  db: SupabaseClient,
  key: DigestKey,
  recipient: string,
  lookup: EmailLookup,
  now: Date,
): Promise<ReserveResult> {
  const nowIso = now.toISOString();
  // INSERT ... ON CONFLICT DO NOTHING RETURNING *: a row comes back only to the runner that created it.
  const { data: inserted, error: insertError } = await db
    .from(GUARD_TABLE)
    .upsert(
      {
        site: key.site,
        listing_table: key.listingTable,
        listing_id: key.listingId,
        week_start: key.weekStart,
        recipient_email: recipient,
        status: "reserved",
        idempotency_key: idempotencyKey(key),
        attempts: 1,
        reserved_at: nowIso,
        updated_at: nowIso,
      },
      { onConflict: CONFLICT_TARGET, ignoreDuplicates: true },
    )
    .select("*");
  if (insertError) return { outcome: "guard_error", reason: insertError.message };
  if (inserted?.length) return { outcome: "reserved", row: inserted[0] as GuardRow };

  const { data: existing, error: readError } = await db
    .from(GUARD_TABLE)
    .select("*")
    .eq("listing_table", key.listingTable)
    .eq("listing_id", key.listingId)
    .eq("week_start", key.weekStart)
    .maybeSingle();
  if (readError || !existing) {
    return { outcome: "guard_error", reason: readError?.message ?? "reservation conflict but no row found" };
  }
  const row = existing as GuardRow;

  if (row.status === "sent") return { outcome: "duplicate", reason: "already_sent" };
  if (row.status === "failed") return reclaim(db, row, key.site, recipient, now);

  if (now.getTime() - Date.parse(row.updated_at) < STALE_AFTER_MS) {
    return { outcome: "duplicate", reason: "in_flight" };
  }
  const found = await findDigestEmail(lookup, row, digestTagValue(key));
  if (found.result === "sent") {
    const saved = await transition(db, row, { status: "sent", resend_id: found.id, last_error: null }, now);
    return saved.error
      ? { outcome: "guard_error", reason: saved.error }
      : { outcome: "duplicate", reason: "reconciled_sent" };
  }
  if (found.result === "absent") return reclaim(db, row, key.site, recipient, now);
  await transition(db, row, { status: "uncertain", last_error: `reconcile: ${found.reason}`.slice(0, 500) }, now);
  return { outcome: "unresolved", reason: found.reason };
}

async function reclaim(db: SupabaseClient, row: GuardRow, site: string, recipient: string, now: Date): Promise<ReserveResult> {
  const r = await transition(
    db,
    row,
    { status: "reserved", attempts: row.attempts + 1, site, recipient_email: recipient, resend_id: null, reserved_at: now.toISOString() },
    now,
  );
  if (r.error) return { outcome: "guard_error", reason: r.error };
  return r.row ? { outcome: "reserved", row: r.row } : { outcome: "duplicate", reason: "lost_race" };
}

/** Compare-and-swap on (id, status, attempts). No row back means another runner changed it first. */
async function transition(
  db: SupabaseClient,
  from: GuardRow,
  patch: Record<string, unknown>,
  now: Date,
): Promise<{ row: GuardRow | null; error: string | null }> {
  const { data, error } = await db
    .from(GUARD_TABLE)
    .update({ ...patch, updated_at: now.toISOString() })
    .eq("id", from.id)
    .eq("status", from.status)
    .eq("attempts", from.attempts)
    .select("*");
  return { row: (data?.[0] as GuardRow | undefined) ?? null, error: error?.message ?? null };
}

export type SendOutcome =
  | { status: "sent"; resendId: string }
  | { status: "failed"; error: string }
  | { status: "uncertain"; error: string };

/** Resend returns { data, error } instead of throwing. Only an explicit 4xx proves nothing was sent.
 *  408 (timeout) and 409 (this idempotency key is in progress, or was already used with a different
 *  payload) do not prove that, and neither does a 5xx, a network error or a reply with no id. */
export function classifySend(result: { data?: { id?: string } | null; error?: ProviderError }): SendOutcome {
  const { data, error } = result;
  if (!error) {
    return data?.id ? { status: "sent", resendId: data.id } : { status: "uncertain", error: "no error and no message id" };
  }
  const code = Number(error.statusCode ?? 0);
  const text = `${code || "no status"} ${error.name ?? "error"}: ${error.message ?? ""}`.slice(0, 500);
  const rejected = code >= 400 && code < 500 && code !== 408 && code !== 409;
  return { status: rejected ? "failed" : "uncertain", error: text };
}

/** Record the result. Returns false if it could not be saved: the row then stays reserved, which
 *  blocks any resend until reconciliation finds the email. */
export async function recordOutcome(db: SupabaseClient, row: GuardRow, outcome: SendOutcome, now: Date): Promise<boolean> {
  const patch =
    outcome.status === "sent"
      ? { status: "sent", resend_id: outcome.resendId, last_error: null }
      : { status: outcome.status, last_error: outcome.error };
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await transition(db, row, patch, now);
    if (!r.error) return r.row !== null;
  }
  return false;
}

type LookupResult = { result: "sent"; id: string } | { result: "absent" } | { result: "unknown"; reason: string };

/** Did an uncertain send actually go out?
 *  Resend has no lookup by idempotency key, and its list endpoint has no filters and omits tags. So:
 *  use the stored message id if there is one; otherwise page through recent emails (newest first),
 *  keep those to this recipient, and retrieve each one to compare its digest_key tag.
 *  "absent" is returned only after the whole period since the reservation was read. Any error, a
 *  send-only API key (401), or too many pages gives "unknown", and unknown is never resent. */
export async function findDigestEmail(
  lookup: EmailLookup,
  row: Pick<GuardRow, "resend_id" | "recipient_email" | "reserved_at">,
  tagValue: string,
): Promise<LookupResult> {
  try {
    if (row.resend_id) {
      const { data, error } = await lookup.get(row.resend_id);
      if (!error && data) return { result: "sent", id: row.resend_id };
      return { result: "unknown", reason: `stored message id not confirmed: ${error?.name ?? "no data"}` };
    }
    const since = Date.parse(row.reserved_at) - CLOCK_SKEW_MS;
    const recipient = row.recipient_email.trim().toLowerCase();
    let after: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { data, error } = await lookup.list({ limit: LIST_PAGE_SIZE, ...(after ? { after } : {}) });
      if (error) return { result: "unknown", reason: `list failed: ${error.name ?? error.message ?? "error"}` };
      const body = data as { data?: ListedEmail[]; has_more?: boolean } | null;
      if (!body || !Array.isArray(body.data)) return { result: "unknown", reason: "unexpected list response" };

      let allOlder = body.data.length > 0;
      for (const email of body.data) {
        const created = parseProviderTime(email.created_at);
        if (Number.isNaN(created)) return { result: "unknown", reason: "unreadable email timestamp" };
        if (created < since) continue;
        allOlder = false;
        const to = ([] as string[]).concat(email.to ?? []).map((a) => a.toLowerCase());
        if (!to.some((a) => a === recipient || a.includes(`<${recipient}>`))) continue;
        const full = await lookup.get(email.id);
        if (full.error || !full.data) return { result: "unknown", reason: `retrieve failed: ${full.error?.name ?? "no data"}` };
        const tags = (full.data as RetrievedEmail).tags;
        if (tags?.some((t) => t.name === DIGEST_TAG && t.value === tagValue)) return { result: "sent", id: email.id };
        // Untagged mail that looks like a digest cannot be ruled out.
        if (!tags?.length && /\bleads? this week\b/i.test(email.subject ?? "")) {
          return { result: "unknown", reason: "similar email without tags" };
        }
      }
      if (allOlder || body.has_more === false) return { result: "absent" };
      if (!body.data.length) return { result: "unknown", reason: "empty page before the end of the list" };
      after = body.data[body.data.length - 1].id;
    }
    return { result: "unknown", reason: `not found in the newest ${MAX_LIST_PAGES * LIST_PAGE_SIZE} emails` };
  } catch (e) {
    return { result: "unknown", reason: `lookup threw: ${(e as Error).message}` };
  }
}

/** Resend timestamps look like "2026-12-28 14:00:03.123456+00". */
export function parseProviderTime(s: string): number {
  return Date.parse(String(s).replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
}
