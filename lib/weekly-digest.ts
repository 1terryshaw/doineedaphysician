// Weekly lead digest runner (team-a/digest-repair-20270102). Server only.
// Health sites check an asynchronous jurisdiction rule. Site details (lead source, columns,
// entitlement) lives in lib/weekly-digest-source.ts, and the email markup lives in the cron route.
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  DIGEST_TAG, classifySend, digestTagValue, guardReady, idempotencyKey, recordOutcome, reserveDigest,
  type DigestKey, type EmailLookup, type SendOutcome,
} from "@/lib/weekly-digest-guard";

const DAY_MS = 86_400_000;
const RUN_HOUR_UTC = 14; // vercel.json: "0 14 * * 1"
/** A scheduler whose clock is slightly fast still gets the week that is ending now. */
const EARLY_GRACE_MS = 5 * 60_000;
const PAGE = 1000; // PostgREST row cap per request

export type DigestWindow = { start: string; end: string; weekStart: string };

/** The fixed reporting week: the 7 days ending at the latest Monday 14:00 UTC run.
 *  It depends only on which week it is, not on the minute the run starts, so two schedulers minutes
 *  apart (or a manual rerun on Tuesday) count the same leads and compute the same guard key. Weeks
 *  join end to end, so no lead is counted twice or missed. week_start is the Monday it begins on. */
export function reportingWindow(now: Date): DigestWindow {
  const t = now.getTime() + EARLY_GRACE_MS;
  const d = new Date(t);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  let end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday, RUN_HOUR_UTC);
  if (end > t) end -= 7 * DAY_MS;
  const start = new Date(end - 7 * DAY_MS).toISOString();
  return { start, end: new Date(end).toISOString(), weekStart: start.slice(0, 10) };
}

/** Demo and test listings never get a digest. Three markers, any one is enough:
 *  the reserved fixture slug prefix (no real listing uses it), "(TEST)" in the name, or the whole
 *  word "Demo" in the name. Whole word, so "Demolition" and "Democracy" businesses are not excluded. */
export function isDemoListing(slug: string | null | undefined, name: string | null | undefined): boolean {
  return (slug ?? "").toLowerCase().startsWith("test-leadsplus-") || /\(test\)|\bdemo\b/i.test(name ?? "");
}

/** Read every row of a query, past the per-request cap. `query` must apply a stable order. */
export async function fetchAll<T>(
  query: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < PAGE) return rows;
  }
}

/** Written by the empire-billing webhook: every listing whose subscription is paused in Stripe. */
export const PAUSED_VIEW = "billing_paused_listings";
type PausedRow = { stripe_subscription_id: string; listing_slug: string };

/** Order both columns so a pause beyond the API row cap is still respected. */
function loadPaused(db: SupabaseClient, listingTable: string): Promise<PausedRow[]> {
  return fetchAll<PausedRow>(async (from, to) => {
    const page = await db.from(PAUSED_VIEW).select("stripe_subscription_id, listing_slug").eq("listings_table", listingTable)
      .order("stripe_subscription_id").order("listing_slug").range(from, to);
    if (page.error) return page;
    if (!Array.isArray(page.data)) throw new Error("Expected a billing pause array");
    for (const row of page.data) {
      if (typeof row?.stripe_subscription_id !== "string" || !row.stripe_subscription_id.trim()
        || typeof row.listing_slug !== "string" || !row.listing_slug.trim()) {
        throw new Error("Invalid billing pause row");
      }
    }
    return page;
  });
}

/** A listing's own subscription decides. Only a listing with none (a manual grant that rides on another listing's
 *  subscription) is matched by slug, so a paused old plan never silences an owner whose current plan is active. */
export function isPaused(listing: { slug: string; stripe_subscription_id: string | null }, paused: PausedRow[]): boolean {
  return paused.some((p) =>
    listing.stripe_subscription_id ? p.stripe_subscription_id === listing.stripe_subscription_id : p.listing_slug === listing.slug,
  );
}

export type DigestLeads = { count: number; breakdown: Record<string, number> };
export type DigestSource<L> = {
  site: string;
  listingTable: string;
  /** Claimed listings with an owner email. Entitlement is decided by exclusionReason, not by SQL. */
  loadListings(db: SupabaseClient): Promise<L[]>;
  /** null when the listing may receive a digest, otherwise a short reason for the run report. */
  exclusionReason(listing: L): Promise<string | null>;
  loadLeads(db: SupabaseClient, listing: L, window: DigestWindow): Promise<DigestLeads>;
};

export type DigestEmail = { from: string; replyTo: string; to: string; subject: string; html: string };
export type DigestMailer = EmailLookup & {
  send(
    email: DigestEmail & { tags: { name: string; value: string }[] },
    options: { idempotencyKey: string },
  ): Promise<{ data?: { id?: string } | null; error?: { name?: string; message?: string; statusCode?: number | null } | null }>;
};

export type DigestReport = {
  success: boolean;
  /** Claimed listings with an owner email that were examined. */
  listings_processed: number;
  /** Passed every eligibility rule (before looking at whether they had leads). */
  eligible: number;
  no_leads: number;
  emails_sent: number;
  emails_failed: number;
  /** The provider's answer was lost. Not counted as sent, not resent until reconciled. */
  emails_uncertain: number;
  skipped_duplicate: number;
  /** An earlier uncertain send that could not be reconciled. Needs a person. */
  skipped_unresolved: number;
  /** Database errors. The listing was not emailed unless it is also in emails_sent. */
  errors: number;
  excluded: Record<string, number>;
  /** No sends unless pause state could be verified. */
  pause_check: "not_checked" | "ok" | "unavailable";
  week_start: string;
  window_start: string;
  window_end: string;
  message?: string;
};

export async function runWeeklyDigest<
  L extends { id: string | number; slug: string; owner_email: string | null; stripe_subscription_id: string | null },
>(opts: {
  db: SupabaseClient;
  mailer: DigestMailer;
  source: DigestSource<L>;
  renderEmail: (listing: L, leads: DigestLeads) => DigestEmail;
  now?: () => Date;
}): Promise<{ httpStatus: number; report: DigestReport }> {
  const { db, mailer, source, renderEmail } = opts;
  const now = opts.now ?? (() => new Date());
  const window = reportingWindow(now());
  const report: DigestReport = {
    success: true, listings_processed: 0, eligible: 0, no_leads: 0, emails_sent: 0, emails_failed: 0,
    emails_uncertain: 0, skipped_duplicate: 0, skipped_unresolved: 0, errors: 0, excluded: {}, pause_check: "not_checked",
    week_start: window.weekStart, window_start: window.start, window_end: window.end,
  };

  // Fail closed: without the guard table nothing prevents a double send, so send nothing at all.
  const guard = await guardReady(db);
  if (!guard.ok) {
    console.error(`[weekly-digest] guard unavailable, nothing sent: ${guard.reason}`);
    return { httpStatus: 503, report: { ...report, success: false, message: "Duplicate guard unavailable. No emails were sent." } };
  }

  let listings: L[];
  try {
    listings = await source.loadListings(db);
  } catch (e) {
    console.error(`[weekly-digest] listing read failed: ${(e as Error).message}`);
    return { httpStatus: 500, report: { ...report, success: false, errors: 1, message: "Listing read failed. No emails were sent." } };
  }
  report.listings_processed = listings.length;

  // Missing or unreadable pause storage means eligibility is unknown. Retry after repair.
  let paused: PausedRow[];
  try {
    paused = await loadPaused(db, source.listingTable);
    report.pause_check = "ok";
  } catch (e) {
    console.error(`[weekly-digest] pause read failed: ${(e as Error).message}`);
    return { httpStatus: 503, report: { ...report, success: false, pause_check: "unavailable", errors: 1,
      message: "Pause state unavailable. No emails were sent." } };
  }

  for (const listing of listings) {
    const excluded = (await source.exclusionReason(listing)) ?? (isPaused(listing, paused) ? "subscription_paused" : null);
    if (excluded) {
      report.excluded[excluded] = (report.excluded[excluded] ?? 0) + 1;
      continue;
    }
    report.eligible++;
    const key: DigestKey = {
      site: source.site, listingTable: source.listingTable, listingId: String(listing.id), weekStart: window.weekStart,
    };
    const where = `${key.listingTable}:${key.listingId} ${key.weekStart}`;

    let leads: DigestLeads;
    try {
      leads = await source.loadLeads(db, listing, window);
    } catch (e) {
      report.errors++;
      console.error(`[weekly-digest] lead read failed ${where}: ${(e as Error).message}`);
      continue;
    }
    if (leads.count === 0) {
      report.no_leads++;
      continue;
    }

    const email = renderEmail(listing, leads);
    const reservation = await reserveDigest(db, key, email.to, mailer, now());
    if (reservation.outcome === "duplicate") {
      report.skipped_duplicate++;
      continue;
    }
    if (reservation.outcome === "unresolved") {
      report.skipped_unresolved++;
      console.error(`[weekly-digest] unresolved earlier send, not resent ${where}: ${reservation.reason}`);
      continue;
    }
    if (reservation.outcome === "guard_error") {
      report.errors++;
      console.error(`[weekly-digest] reservation failed, not sent ${where}: ${reservation.reason}`);
      continue;
    }

    let outcome: SendOutcome;
    try {
      outcome = classifySend(
        await mailer.send(
          { ...email, tags: [{ name: DIGEST_TAG, value: digestTagValue(key) }] },
          { idempotencyKey: idempotencyKey(key) },
        ),
      );
    } catch (e) {
      outcome = { status: "uncertain", error: `send threw: ${(e as Error).message}`.slice(0, 500) };
    }
    if (outcome.status === "sent") report.emails_sent++;
    else {
      if (outcome.status === "failed") report.emails_failed++;
      else report.emails_uncertain++;
      console.error(`[weekly-digest] send ${outcome.status} ${where}: ${outcome.error}`);
    }
    if (!(await recordOutcome(db, reservation.row, outcome, now()))) {
      report.errors++;
      console.error(`[weekly-digest] could not record "${outcome.status}" ${where}; the row stays reserved and blocks a resend`);
    }
  }

  report.success = report.emails_failed + report.emails_uncertain + report.skipped_unresolved + report.errors === 0;
  return { httpStatus: report.success ? 200 : 500, report };
}
