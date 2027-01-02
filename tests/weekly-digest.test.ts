// team-a/digest-repair-20270102: weekly lead digest and its duplicate guard. Fully offline.
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
process.env.CRON_SECRET = "cron-test";
process.env.RESEND_API_KEY = "re_test";
import assert from "node:assert/strict";
import test from "node:test";
import { FakeDb } from "./fake-supabase";
import { PAUSED_VIEW, isDemoListing, reportingWindow, runWeeklyDigest, type DigestMailer } from "../lib/weekly-digest";
import { GUARD_TABLE, classifySend } from "../lib/weekly-digest-guard";
// Required after the environment is set: lib/supabase builds its client at load time.
const { healthSource } = require("../lib/weekly-digest-source") as typeof import("../lib/weekly-digest-source");
const { loadOwnerLeads } = require("../lib/owner-leads") as typeof import("../lib/owner-leads");

const SITE = "doineedaphysician", LISTINGS = "physician_listings", LEADS = "health_lp_leads", VERTICAL = "physicians", NAME = "name", CLAIMED = "claimed";
const ID = "11111111-1111-4111-8111-111111111111", OWNER = "owner@realbiz.ca";
const listing = (over: Record<string, unknown> = {}): any => ({
  id: ID, slug: "acme", stripe_subscription_id: "sub_live", name: "Acme Ltd", owner_email: OWNER, tier: "reviews_plus", subscription_tier: "reviews_plus",
  claimed: true, is_published: true, payment_error_review: false, leads_plus_enabled: true, ...over,
});
let n = 0;
const lead = (over: Record<string, unknown> = {}): any => ({ id: `lead-${n++}`, listing_slug: "acme", vertical_slug: VERTICAL, is_test: false, created_at: IN_WEEK, ...over });
const TEST_LEADS = [1, 2].map(() => ({ id: `t${n++}`, listing_slug: "acme", vertical_slug: VERTICAL, is_test: true, created_at: "2027-01-02T10:00:00Z" }));
const LEAD_QUERY = (q: URLSearchParams) => {
  assert.equal(q.get("is_test"), "eq.false");
  assert.equal(q.get("listing_slug"), "eq.acme");
  assert.equal(q.get("vertical_slug"), `eq.${VERTICAL}`);
  assert.equal(q.get("select"), "id");
};
const NOW = new Date("2027-01-04T14:00:20Z"); // the scheduled Monday run
const IN_WEEK = "2027-01-02T10:00:00Z";
const WEEK = "2026-12-28";

type Sent = { email: any; options: { idempotencyKey: string } };
function setup(listings: any[], leads: any[], guard: any[] | null = [], eligible = true) {
  const tables: Record<string, any[]> = { [PAUSED_VIEW]: [], [LISTINGS]: listings, [LEADS]: leads, leads_forwarded: [] };
  if (guard) tables[GUARD_TABLE] = guard;
  const db = new FakeDb(tables);
  const sent: Sent[] = [];
  const mailer: DigestMailer = {
    async send(email, options) { sent.push({ email, options }); return { data: { id: `re_${sent.length}` }, error: null }; },
    async get() { return { data: null, error: { name: "not_found", statusCode: 404 } }; },
    async list() { return { data: { data: [], has_more: false }, error: null }; },
  };
  const run = (now: Date = NOW) =>
    runWeeklyDigest({
      db: db.client, mailer, source: healthSource(async () => ({ eligible })), now: () => now,
      renderEmail: (l, { count }) => ({ from: "a@b.ca", replyTo: "a@b.ca", to: l.owner_email!, subject: `${count} leads this week`, html: "" }),
    });
  return { db, mailer, sent, run, guard: () => db.tables[GUARD_TABLE] };
}

// Reporting window.
test("window: two schedulers minutes apart, a slightly early clock and a Tuesday rerun all get the same week", () => {
  const want = { start: "2026-12-28T14:00:00.000Z", end: "2027-01-04T14:00:00.000Z", weekStart: WEEK };
  for (const t of ["2027-01-04T13:58:00Z", "2027-01-04T14:00:00Z", "2027-01-04T14:07:31Z", "2027-01-05T09:00:00Z", "2027-01-11T13:00:00Z"]) {
    assert.deepEqual(reportingWindow(new Date(t)), want, t);
  }
  assert.equal(reportingWindow(new Date("2027-01-04T13:00:00Z")).weekStart, "2026-12-21");
  assert.equal(reportingWindow(new Date("2027-01-11T14:00:00Z")).start, want.end); // weeks join with no gap
});

// Lead source.
test("counts leads from the site's real source, inside the window only", async () => {
  const s = setup([listing()], [
    lead(), lead(), lead({ created_at: "2026-12-28T14:00:00Z" }),
    lead({ created_at: "2026-12-28T13:59:59Z" }), lead({ created_at: "2027-01-04T14:00:00Z" }), // previous and next week
    lead({ listing_slug: "other" }), lead({ vertical_slug: "other" }),
  ]);
  s.db.tables.leads_forwarded.push({ listing_id: `${LISTINGS}:${ID}`, created_at: IN_WEEK });
  const { report, httpStatus } = await s.run();
  assert.equal(httpStatus, 200);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].email.subject, "3 leads this week");
  assert.ok(!s.db.calls.some((c) => c.table === "leads_forwarded"), "leads_forwarded must not be read");
  assert.deepEqual([report.success, report.listings_processed, report.eligible, report.emails_sent, report.emails_failed, report.skipped_duplicate], [true, 1, 1, 1, 0, 0]);
});

test("test rows are excluded, and zero leads means zero emails and no reservation", async () => {
  const s = setup([listing()], TEST_LEADS);
  const { report } = await s.run();
  assert.equal(s.sent.length, 0);
  assert.deepEqual([report.success, report.eligible, report.no_leads], [true, 1, 1]);
  assert.equal(s.guard().length, 0);
});

test("a week with more than 1000 leads is counted in full", async () => {
  const s = setup([listing()], Array.from({ length: 1203 }, () => lead()));
  await s.run();
  assert.equal(s.sent[0].email.subject, "1203 leads this week");
});

// Eligibility.
async function excluded(over: Record<string, unknown>): Promise<string> {
  const s = setup([listing(over)], [lead()]);
  const { report } = await s.run();
  assert.equal(s.sent.length, 0, JSON.stringify(over));
  assert.equal(report.eligible, 0);
  return Object.keys(report.excluded)[0];
}

test("demo and test listings are excluded; Demolition is not", async () => {
  assert.equal(await excluded({ slug: "test-leadsplus-demo-x" }), "demo_or_test");
  assert.equal(await excluded({ [NAME]: "Acme (TEST)" }), "demo_or_test");
  assert.equal(await excluded({ [NAME]: "Demo Business" }), "demo_or_test");
  assert.equal(isDemoListing("acme", "Acme Demolition"), false);
});

test("health eligibility follows the rule and flag independently of tier", async () => {
  const s = setup([listing({ tier: "claimed", subscription_tier: "free" })], [lead()]);
  assert.equal((await s.run()).report.emails_sent, 1);
  const denied = setup([listing({ tier: "growth", subscription_tier: "growth" })], [lead()], [], false);
  assert.equal((await denied.run()).report.excluded.health_form_closed, 1);
  assert.equal(denied.guard().length, 0);
  assert.equal(denied.sent.length, 0);
});

test("unclaimed, unpublished and junk-email listings are excluded", async () => {
  assert.equal(await excluded({ is_published: false }), "unpublished");
  assert.equal(await excluded({ owner_email: "john@doe.com" }), "health_form_closed");
  for (const over of [{ [CLAIMED]: false }, { owner_email: null }]) {
    const s = setup([listing(over)], [lead()]);
    assert.equal((await s.run()).report.listings_processed, 0);
    assert.equal(s.sent.length, 0);
  }
});

test("payment holds are excluded, by flag or by either tier column", async () => {
  assert.equal(await excluded({ payment_error_review: true }), "payment_hold");
  assert.equal(await excluded({ tier: "payment_error_review" }), "payment_hold"); // subscription_tier still says paid
  assert.equal(await excluded({ subscription_tier: "payment_error_review" }), "payment_hold");
});

// Send accounting.
test("a Resend error is counted as failed, not sent, and is retried safely on the next run", async () => {
  const s = setup([listing()], [lead()]);
  const ok = s.mailer.send;
  s.mailer.send = async () => ({ data: null, error: { name: "validation_error", statusCode: 403, message: "domain not verified" } });
  const first = await s.run();
  assert.deepEqual([first.report.success, first.report.emails_sent, first.report.emails_failed, first.httpStatus], [false, 0, 1, 500]);
  assert.equal(s.guard()[0].status, "failed");
  s.mailer.send = ok;
  const second = await s.run();
  assert.deepEqual([second.report.success, second.report.emails_sent], [true, 1]);
  assert.deepEqual([s.guard()[0].status, s.guard()[0].attempts, s.guard()[0].resend_id], ["sent", 2, "re_1"]);
});

test("only an explicit 4xx is a confirmed failure", () => {
  const c = (statusCode: number | null) => classifySend({ data: null, error: { name: "x", statusCode } }).status;
  for (const code of [400, 401, 403, 404, 422, 429]) assert.equal(c(code), "failed", String(code));
  for (const code of [null, 408, 409, 500, 502, 503]) assert.equal(c(code), "uncertain", String(code));
  assert.equal(classifySend({ data: {}, error: null }).status, "uncertain"); // no message id
  assert.equal(classifySend({ data: { id: "re_1" }, error: null }).status, "sent");
});

// Duplicate guard.
test("a second run in the same week skips, with a stable idempotency key and tag", async () => {
  const s = setup([listing()], [lead()]);
  await s.run();
  const { report } = await s.run(new Date("2027-01-04T14:06:00Z"));
  assert.equal(s.sent.length, 1);
  assert.deepEqual([report.success, report.emails_sent, report.skipped_duplicate], [true, 0, 1]);
  assert.equal(s.sent[0].options.idempotencyKey, `weekly-digest/${LISTINGS}/${ID}/${WEEK}`);
  assert.deepEqual(s.sent[0].email.tags, [{ name: "digest_key", value: `${LISTINGS}_${ID}_${WEEK}` }]);
  const late = await s.run(new Date("2027-01-06T09:00:00Z")); // days later a sent row is still final, with no lookup needed
  assert.deepEqual([late.report.success, late.report.skipped_duplicate, late.report.skipped_unresolved], [true, 1, 0]);
  await s.run(new Date("2027-01-11T14:00:00Z")); // next week has no leads
  assert.equal(s.sent.length, 1);
});

test("two runs at the same moment send one email", async () => {
  const s = setup([listing()], [lead()]);
  const [a, b] = await Promise.all([s.run(), s.run()]);
  assert.equal(s.sent.length, 1);
  assert.equal(a.report.emails_sent + b.report.emails_sent, 1);
  assert.equal(a.report.skipped_duplicate + b.report.skipped_duplicate, 1);
});

test("missing guard table: nothing is read, nothing is sent, 503", async () => {
  const s = setup([listing()], [lead()], null);
  const { report, httpStatus } = await s.run();
  assert.equal(httpStatus, 503);
  assert.deepEqual([report.success, report.emails_sent, s.sent.length], [false, 0, 0]);
  assert.match(report.message!, /guard unavailable/i);
});

test("a database error while reserving or reading leads sends nothing and is reported", async () => {
  for (const [table, op] of [[GUARD_TABLE, "insert"], [LEADS, "select"]]) {
    const s = setup([listing()], [lead()]);
    s.db.fail = (t, o) => (t === table && o === op ? { message: "boom" } : null);
    const { report } = await s.run();
    assert.equal(s.sent.length, 0);
    assert.deepEqual([report.success, report.errors], [false, 1]);
  }
});

// Uncertain outcomes.
async function uncertainSetup() {
  const s = setup([listing()], [lead()]);
  const ok = s.mailer.send;
  s.mailer.send = async () => ({ data: null, error: { name: "application_error", statusCode: null, message: "Unable to fetch data" } });
  const { report } = await s.run();
  assert.deepEqual([report.success, report.emails_sent, report.emails_uncertain, s.guard()[0].status], [false, 0, 1, "uncertain"]);
  s.mailer.send = ok;
  return s;
}
const LATER = new Date("2027-01-04T15:00:00Z");
const item = (over = {}) => ({ id: "re_old", to: [OWNER], subject: "x", created_at: "2027-01-04 14:00:21.5+00", ...over });
const TAG = { name: "digest_key", value: `${LISTINGS}_${ID}_${WEEK}` };

test("uncertain: young rows are left alone", async () => {
  const s = await uncertainSetup();
  const { report } = await s.run(new Date("2027-01-04T14:05:00Z"));
  assert.deepEqual([s.sent.length, report.skipped_duplicate], [0, 1]);
});

test("uncertain, then found at Resend by tag: marked sent, not resent", async () => {
  const s = await uncertainSetup();
  s.mailer.list = async () => ({ data: { data: [item()], has_more: false }, error: null });
  s.mailer.get = async () => ({ data: { id: "re_old", tags: [TAG] }, error: null });
  const { report } = await s.run(LATER);
  assert.deepEqual([s.sent.length, report.skipped_duplicate, s.guard()[0].status, s.guard()[0].resend_id], [0, 1, "sent", "re_old"]);
});

test("uncertain, then confirmed absent: retried once with the same key", async () => {
  const s = await uncertainSetup();
  s.mailer.list = async () => ({ data: { data: [item({ to: ["someone@else.ca"] }), item({ id: "older", created_at: "2026-12-30 10:00:00+00" })], has_more: false }, error: null });
  const { report } = await s.run(LATER);
  assert.deepEqual([s.sent.length, report.emails_sent, s.guard()[0].status, s.guard()[0].attempts], [1, 1, "sent", 2]);
  assert.equal(s.sent[0].options.idempotencyKey, `weekly-digest/${LISTINGS}/${ID}/${WEEK}`);
});

test("uncertain, and Resend cannot answer: stays uncertain, never resent", async () => {
  const answers: Record<string, Partial<DigestMailer>> = {
    "send-only key": { list: async () => ({ data: null, error: { name: "restricted_api_key", statusCode: 401 } }) },
    "list throws": { list: async () => { throw new Error("socket"); } },
    "retrieve fails": { list: async () => ({ data: { data: [item()], has_more: false }, error: null }) },
    "untagged lookalike": {
      list: async () => ({ data: { data: [item({ subject: "3 leads this week" })], has_more: false }, error: null }),
      get: async () => ({ data: { id: "re_old" }, error: null }),
    },
    "history too long": { list: async () => ({ data: { data: [item({ to: ["x@y.ca"] })], has_more: true }, error: null }) },
  };
  for (const [name, answer] of Object.entries(answers)) {
    const s = await uncertainSetup();
    Object.assign(s.mailer, answer);
    const { report } = await s.run(LATER);
    assert.deepEqual([s.sent.length, report.skipped_unresolved, report.success, s.guard()[0].status], [0, 1, false, "uncertain"], name);
  }
});

test("email sent but the result could not be saved: the row stays reserved and is reconciled, not resent", async () => {
  const s = setup([listing()], [lead()]);
  s.db.fail = (t, op, p) => (t === GUARD_TABLE && op === "update" && p?.status === "sent" ? { message: "db down" } : null);
  const first = await s.run();
  assert.deepEqual([first.report.emails_sent, first.report.errors, first.report.success, s.guard()[0].status], [1, 1, false, "reserved"]);
  s.db.fail = () => null;
  s.mailer.list = async () => ({ data: { data: [item({ id: "re_1" })], has_more: false }, error: null });
  s.mailer.get = async () => ({ data: { id: "re_1", tags: [TAG] }, error: null });
  await s.run(LATER);
  assert.deepEqual([s.sent.length, s.guard()[0].status], [1, "sent"]);
});

// The real route, with the real supabase-js and Resend clients over a stubbed fetch.
type Call = { method: string; url: URL; headers: Headers; body: any };
async function callRoute(respond: (c: Call) => { status?: number; body: unknown }, auth = "Bearer cron-test") {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const call = { method: init.method ?? "GET", url: new URL(String(input)), headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const r = respond(call);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../app/api/cron/weekly-lead-digest/route");
    const res = await GET(new NextRequest("https://x.test/api/cron/weekly-lead-digest", { headers: { authorization: auth } }));
    return { status: res.status, json: await res.json(), calls };
  } finally { globalThis.fetch = real; }
}

test("route: wrong cron secret is 401 and touches nothing", async () => {
  const r = await callRoute(() => ({ body: [] }), "Bearer nope");
  assert.deepEqual([r.status, r.calls.length], [401, 0]);
});

test("route: migration not applied gives 503 and no call to Resend", async () => {
  const r = await callRoute(() => ({ status: 404, body: { code: "PGRST205", message: "no table" } }));
  assert.deepEqual([r.status, r.json.success, r.json.emails_sent], [503, false, 0]);
  assert.deepEqual(r.calls.map((c) => c.url.pathname), [`/rest/v1/${GUARD_TABLE}`]);
});

function runEligibleRoute(pausePage: (offset: number) => unknown) {
  const row = { id: "g1", status: "reserved", attempts: 1 };
  return callRoute((c) => {
    if (c.url.pathname.endsWith("health_lp_listing_eligible")) return { body: { eligible: true } };
    if (c.url.host === "api.resend.com") return { body: { id: "re_live" } };
    if (c.url.pathname.endsWith(GUARD_TABLE)) return { body: c.method === "GET" ? [] : [row] };
    if (c.url.pathname.endsWith(PAUSED_VIEW)) return { body: pausePage(Number(c.url.searchParams.get("offset"))) };
    return { body: c.url.pathname.endsWith(LISTINGS) ? [listing()] : [lead(), lead()] };
  });
}

for (const offset of [0, 1000]) {
  for (const body of [null, [{}]]) {
    const problem = body === null ? "null data" : "row missing both keys";
    test(`route: ${problem} at pause offset ${offset} stops before reservation and send`, async () => {
      const offsets: number[] = [];
      const r = await runEligibleRoute((from) => {
        offsets.push(from);
        if (offset === 1000 && offsets.length === 1) {
          return Array.from({ length: 1000 }, (_, i) => ({ stripe_subscription_id: "a" + i, listing_slug: "other" }));
        }
        return body;
      });
      assert.deepEqual(offsets, offset ? [0, 1000] : [0]);
      const reservations = r.calls.filter(c => c.method === "POST" && c.url.pathname.endsWith(GUARD_TABLE));
      const emails = r.calls.filter(c => c.url.host === "api.resend.com");
      assert.deepEqual(
        [r.status, r.json.pause_check, r.json.success, r.json.emails_sent, reservations.length, emails.length],
        [503, "unavailable", false, 0, 0, 0],
      );
    });
  }
}

test("route: full run reserves first, then sends with the idempotency key, then records the message id", async () => {
  const r = await runEligibleRoute(() => []);
  assert.deepEqual([r.status, r.json.success, r.json.emails_sent], [200, true, 1]);
  const order = r.calls.map((c) => `${c.method} ${c.url.pathname.split("/").pop()}`);
  assert.deepEqual(order, [`GET ${GUARD_TABLE}`, `GET ${LISTINGS}`, `GET ${PAUSED_VIEW}`, "POST health_lp_listing_eligible", `GET ${LEADS}`, `POST ${GUARD_TABLE}`, "POST emails", `PATCH ${GUARD_TABLE}`]);
  const [, listingRead, pauseRead, rule, leadRead, reserve, send, record] = r.calls;
  assert.deepEqual(rule.body, { p_vertical: VERTICAL, p_slug: "acme" });
  assert.match(listingRead.url.searchParams.get("select")!, /stripe_subscription_id/);
  assert.equal(pauseRead.url.searchParams.get("listings_table"), `eq.${LISTINGS}`);
  LEAD_QUERY(leadRead.url.searchParams);
  assert.match(reserve.headers.get("prefer")!, /resolution=ignore-duplicates/);
  assert.equal(reserve.url.searchParams.get("on_conflict"), "listing_table,listing_id,week_start");
  assert.match(send.headers.get("idempotency-key")!, new RegExp(`^weekly-digest/${LISTINGS}/${ID}/\\d{4}-\\d\\d-\\d\\d$`));
  assert.equal(send.body.to, OWNER);
  assert.match(send.body.subject, /2 leads this week$/);
  assert.match(send.body.html, /Hi <strong>Acme Ltd<\/strong>/);
  assert.equal(send.body.tags[0].name, "digest_key");
  assert.deepEqual([record.body.status, record.body.resend_id, record.url.searchParams.get("attempts")], ["sent", "re_live", "eq.1"]);
});

// Differences from the lead form gate, and this site's owner view.
test("the lead form's own flag is respected: leads_plus_enabled off means no digest", async () => {
  assert.equal(await excluded({ leads_plus_enabled: false }), "canary_off");
});

test("owner view scopes real requests to this vertical and listing", async () => {
  const real = lead({ name: "Ann", phone: "555 0100", preferred_contact_time: "Morning", delivered: true });
  const db = new FakeDb({ [LEADS]: [real, lead({ is_test: true }), lead({ listing_slug: "other" }), lead({ vertical_slug: "other" })] });
  assert.deepEqual(await loadOwnerLeads(db.client, "acme"), [{
    id: real.id, visitor_name: "Ann", visitor_email: "", visitor_phone: "555 0100", message: "Preferred contact time: Morning",
    service_needed: null, urgency: "flexible", delivery_status: "email_sent", created_at: IN_WEEK,
  }]);
});

test("route: a failed health rule lookup blocks the lead read and reservation", async () => {
  const r = await callRoute((c) => {
    if (c.url.pathname.endsWith("health_lp_listing_eligible")) return { status: 403, body: { message: "denied" } };
    return { body: c.url.pathname.endsWith(LISTINGS) ? [listing()] : [] };
  });
  assert.equal(r.json.excluded.health_form_closed, 1);
  assert.equal(r.json.emails_sent, 0);
  assert.deepEqual(r.calls.map(c => c.url.pathname.split("/").pop()), [GUARD_TABLE, LISTINGS, PAUSED_VIEW, "health_lp_listing_eligible"]);
});

test("active subscription receives one digest", async () => {
  const s = setup([listing()], [lead()]);
  s.db.tables[PAUSED_VIEW].push({ listings_table: LISTINGS, listing_slug: "acme", stripe_subscription_id: "old" });
  const { report } = await s.run();
  assert.deepEqual([report.pause_check, report.emails_sent, s.sent.length], ["ok", 1, 1]);
});

test("paused subscription is excluded even beyond the first page, then eligible on resume", async () => {
  const s = setup([listing()], [lead()]);
  const rows = s.db.tables[PAUSED_VIEW];
  for (let i = 0; i < 1000; i++) rows.push({ listings_table: LISTINGS, listing_slug: "other", stripe_subscription_id: "a" + i });
  rows.push({ listings_table: LISTINGS, listing_slug: "acme", stripe_subscription_id: "sub_live" });
  const { report } = await s.run();
  assert.deepEqual([report.excluded.subscription_paused, s.sent.length, s.guard().length], [1, 0, 0]);
  rows.pop();
  assert.equal((await s.run()).report.emails_sent, 1);
});

test("paused grant without its own subscription matches table and slug", async () => {
  const s = setup([listing({ stripe_subscription_id: null })], [lead()]);
  s.db.tables[PAUSED_VIEW].push({ listings_table: LISTINGS, listing_slug: "acme", stripe_subscription_id: "grant" });
  assert.equal((await s.run()).report.excluded.subscription_paused, 1);
  s.db.tables[PAUSED_VIEW][0].listings_table = "other";
  assert.equal((await s.run()).report.emails_sent, 1);
});

test("delinquent owner on payment hold gets no reservation", async () => {
  const s = setup([listing({ payment_error_review: true })], [lead()]);
  assert.deepEqual([(await s.run()).report.excluded.payment_hold, s.guard().length, s.sent.length], [1, 0, 0]);
});

test("recovered owner qualifies once the payment hold clears", async () => {
  const owner = listing({ payment_error_review: true });
  const s = setup([owner], [lead()]);
  assert.equal((await s.run()).report.emails_sent, 0);
  owner.payment_error_review = false;
  assert.equal((await s.run()).report.emails_sent, 1);
});

test("missing or unreadable pause storage stops before reservation", async () => {
  for (const code of ["PGRST205", "42P01", "42501", "57014"]) {
    const s = setup([listing()], [lead()]);
    s.db.fail = t => t === PAUSED_VIEW ? { code, message: "unavailable" } : null;
    const { httpStatus, report } = await s.run();
    assert.deepEqual([httpStatus, report.pause_check, report.success, s.sent.length, s.guard().length], [503, "unavailable", false, 0, 0]);
  }
});

test("two sites sharing the listing table cannot send the same week twice", async () => {
  const s = setup([listing()], [lead()]);
  await s.run();
  assert.equal(s.guard()[0].site, SITE);
  s.guard()[0].site = "other-site";
  assert.equal((await s.run()).report.skipped_duplicate, 1);
  assert.equal(s.sent.length, 1);
});
