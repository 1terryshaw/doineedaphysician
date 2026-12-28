// Offline production-build regression for the public listing page cache. A local stub stands in
// for the database: no real credentials, data or paid APIs.
// Run: node tests/listing-isr.mjs   (SKIP_BUILD=1 reuses a .next built by an earlier run)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TABLE = "physician_listings";
const WINDOW_SECONDS = 3600;
const STUB_PORT = 45711; // fixed, because NEXT_PUBLIC_* is inlined at build time
const run = randomUUID().slice(0, 8);
const fixtures = new Map();
const reads = [];
const failures = new Set();
const rules = { eligible: true, review_bodies: true, crisis_line: false, free_text: false };
let gate = "normal";

function fixture(slug, extra = {}) {
  const row = {
    id: `id-${slug}`, slug, name: "ISR Canary Clinic", business_name: "ISR Canary Clinic",
    city: "Austin", province_state: "TX", country: "US", listing_type: null, is_published: true,
    tier: "reviews_plus", subscription_tier: "reviews_plus", claimed: true, featured: false,
    google_place_id: "ChIJ-isr-canary", google_rating: 4.8, google_review_count: 12,
    address: "PRIVATE STREET MUST NOT RENDER", postal_code: "PRIVATE POSTAL", show_address: false,
    description: "Canary description version one", services: [], service_area: [],
    leads_plus_enabled: true, owner_email: "offline@example.invalid", created_at: "2026-01-01T00:00:00Z", ...extra,
  };
  fixtures.set(slug, row);
  return row;
}

const seed = fixture("isr-seed-listing");

const db = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const table = url.pathname.split("/").at(-1);
  const slug = url.searchParams.get("slug")?.replace(/^eq\./, "");
  const stage = { [TABLE]: "listing", listing_photos: "photos", listings_reviews_cache: "reviews",
    health_lp_listing_eligible: "eligibility", is_deserved_listing: "gate" }[table] ?? table;
  const send = (status, value) => {
    res.writeHead(status, { "Content-Type": "application/json", "Content-Range": "0-0/1" });
    res.end(req.method === "HEAD" ? "" : JSON.stringify(value));
  };
  if (stage !== "gate") reads.push({ stage, slug, query: url.searchParams.toString() });
  if (failures.has(stage)) return send(503, { message: `Injected ${stage} failure`, code: "offline_test" });
  if (stage === "gate") {
    if (gate === "timeout") return void setTimeout(() => send(200, false), 1200);
    return send(200, gate === "gone");
  }
  if (stage === "eligibility") return send(200, rules);
  if (stage === "listing" && slug) {
    const row = fixtures.get(slug);
    return send(200, row && row.is_published !== false && ["CA", "US"].includes(row.country) ? [row] : []);
  }
  if (stage === "listing") return send(200, [seed]); // sitemap and hub builds refuse an empty corpus
  if (stage === "reviews") {
    return send(200, [{ google_place_id: "ChIJ-isr-canary", rating: 4.8, user_ratings_total: 12, expires_at: "2099-01-01T00:00:00Z",
      top_reviews: [{ text: "Original canary review", author_name: "Canary", relative_time: "recently" }] }]);
  }
  return send(200, []);
});
db.listen(STUB_PORT, "127.0.0.1");
await once(db, "listening");

// NODE_OPTIONS stays: it carries the shared one-build-at-a-time guard on the build host.
const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "NODE_OPTIONS"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
Object.assign(env, {
  NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${STUB_PORT}`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "offline-placeholder-anon", SUPABASE_SERVICE_ROLE_KEY: "offline-placeholder-service",
  STRIPE_SECRET_KEY: "sk_test_offline_placeholder", RESEND_API_KEY: "re_offline_placeholder",
  REVALIDATE_SECRET: "offline-placeholder-revalidation",
});
const logPath = join(tmpdir(), `listing-isr-${TABLE}-${run}.log`);
const log = createWriteStream(logPath);
const child = (command, args) => {
  const p = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.pipe(log, { end: false });
  p.stderr.pipe(log, { end: false });
  return p;
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let app, base;
async function start() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  app = child("node", ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)]);
  for (let i = 0; ; i++) {
    try { await fetch(`${base}/robots.txt`); return; } catch {
      if (i > 150) throw new Error("local Next server did not start");
      await pause(100);
    }
  }
}
async function stop() {
  if (!app) return;
  const done = once(app, "exit");
  app.kill("SIGTERM");
  await done;
  app = null;
}
const get = async (path, options) => {
  const response = await fetch(`${base}${path}`, { redirect: "manual", ...options });
  return { status: response.status, headers: response.headers, cache: response.headers.get("x-nextjs-cache"),
    cc: response.headers.get("cache-control") ?? "", html: await response.text() };
};
const page = (slug, options) => get(`/directory/${slug}`, options);
async function purge(slug) {
  const r = await fetch(`${base}/api/admin/revalidate`, { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer offline-placeholder-revalidation" },
    body: JSON.stringify({ slugs: [slug] }) });
  assert.equal(r.status, 200);
}

try {
  if (!process.env.SKIP_BUILD) {
    const [code] = await once(child("npm", ["run", "build"]), "exit");
    assert.equal(code, 0, `build failed; see ${logPath}`);
    assert.ok(!readFileSync(logPath, "utf8").includes("Dynamic server usage"), "no dynamic bailout");
  }
  const manifest = JSON.parse(readFileSync(".next/prerender-manifest.json", "utf8"));
  assert.ok(manifest.dynamicRoutes["/directory/[slug]"], "listing detail is on-demand ISR");
  for (const route of Object.keys({ ...manifest.routes, ...manifest.dynamicRoutes })) {
    assert.ok(!/^\/(api|owner)\//.test(route) && !route.startsWith("/claim/["), `${route} must stay dynamic`);
  }
  await start();

  // MISS then HIT, no DB read on repeat, cookies cannot personalize the cached page.
  const main = `isr-${run}-main`;
  fixture(main);
  const first = await page(main);
  assert.equal(first.status, 200, `see ${logPath}`);
  assert.equal(first.cache, "MISS");
  assert.match(first.cc, new RegExp(`s-maxage=${WINDOW_SECONDS}, stale-while-revalidate`));
  assert.equal(first.headers.get("set-cookie"), null);
  const before = reads.length;
  const second = await page(main, { headers: { Cookie: `physician_owner_token=${main}:offline` } });
  assert.equal(second.cache, "HIT");
  assert.equal(second.html, first.html);
  assert.equal(reads.length, before, "repeat view must not read the DB");

  // Content rules survive: hidden address, health form and review gate.
  assert.ok(!first.html.includes("PRIVATE STREET MUST NOT RENDER") && !first.html.includes("PRIVATE POSTAL"));
  assert.ok(first.html.includes("Original canary review"));
  assert.ok(first.html.includes('data-testid="health-lead-form"'));
  rules.review_bodies = false; rules.eligible = false;
  await purge(main);
  const held = await page(main);
  assert.ok(!held.html.includes("Original canary review") && !held.html.includes('data-testid="health-lead-form"'));
  rules.review_bodies = true; rules.eligible = true;

  // TDL #1391: the reserved fixture stays noindex; ordinary listings do not.
  const reserved = `test-leadsplus-${run}`;
  fixture(reserved);
  assert.match((await page(reserved)).html, /<meta name="robots" content="noindex/);
  assert.ok(!/<meta name="robots" content="noindex/.test(first.html));

  // The page carries the listing:<slug> tag, so a tag-only purge reaches it too.
  const meta = JSON.parse(readFileSync(`.next/server/app/directory/${main}.meta`, "utf8"));
  assert.ok(meta.headers["x-next-cache-tags"].split(",").includes(`listing:${main}`));

  // Purge, unpublish, country and genuine-miss contracts.
  fixtures.get(main).description = "Canary description version two";
  await purge(main);
  assert.ok((await page(main)).html.includes("version two"));
  fixtures.get(main).is_published = false;
  await purge(main);
  assert.equal((await page(main)).status, 404);
  fixtures.get(main).is_published = true;
  await purge(main);
  assert.equal((await page(main)).status, 200);
  assert.equal((await page(`isr-${run}-missing`)).status, 404);
  fixture(`isr-${run}-gb`, { country: "GB" });
  assert.equal((await page(`isr-${run}-gb`)).status, 404);

  // TDL #994: a failed read is an uncached 500, never a 404 or a cached partial page.
  for (const stage of ["listing", "photos", "reviews", "eligibility"]) {
    const slug = `isr-${run}-fail-${stage}`;
    fixture(slug);
    failures.add(stage);
    const failed = await page(slug);
    assert.equal(failed.status, 500, `${stage} failure`);
    assert.doesNotMatch(failed.cc, /s-maxage/);
    failures.delete(stage);
    const recovered = await page(slug);
    assert.equal(recovered.status, 200, `${stage} recovery`);
    assert.equal(recovered.cache, "MISS");
  }

  // Middleware 410 gate runs in front of a cached page, and still fails open.
  await page(main);
  gate = "gone";
  const gone = await page(main);
  assert.equal(gone.status, 410);
  assert.equal(gone.headers.get("x-robots-tag"), "noindex");
  assert.equal(gone.cc, "no-store");
  assert.ok(!gone.html.includes("ISR Canary Clinic"));
  gate = "timeout";
  assert.equal((await page(main)).status, 200);
  gate = "normal";

  // Claim and owner routes stay live.
  fixture(`isr-${run}-claim`, { claimed: false });
  const claim = await get(`/claim/isr-${run}-claim`);
  assert.equal(claim.status, 200);
  assert.match(claim.cc, /no-store/);
  const owner = await get(`/owner/${main}`);
  assert.match(owner.cc, /no-store/);
  assert.notEqual(owner.cache, "HIT");

  // Window expiry with no purge: age the stored page past the window, then check that a DB failure
  // keeps the last good page and that ONE regeneration is enough to pick up new data.
  // Uses its own slug: a purge newer than the backdated file would count as an eviction, not an expiry.
  const aged = `isr-${run}-aged`;
  fixture(aged);
  assert.equal((await page(aged)).status, 200);
  await stop();
  const dir = ".next/server/app/directory";
  const old = new Date(Date.now() - 2 * WINDOW_SECONDS * 1000);
  for (const f of readdirSync(dir)) if (f.startsWith(`${aged}.`)) utimesSync(join(dir, f), old, old);
  const fetchCache = ".next/cache/fetch-cache";
  if (existsSync(fetchCache)) for (const f of readdirSync(fetchCache)) utimesSync(join(fetchCache, f), old, old);
  await start();
  fixtures.get(aged).description = "Canary description version three";
  failures.add("listing");
  const kept = await page(aged);
  assert.equal(kept.status, 200);
  assert.ok(kept.html.includes("version one"));
  await pause(700);
  assert.equal((await page(aged)).status, 200, "failed regeneration keeps the last good page");
  failures.delete("listing");
  let fresh = false;
  for (let i = 0; i < 60 && !fresh; i++) {
    await pause(1000);
    fresh = (await page(aged)).html.includes("version three");
  }
  assert.ok(fresh, "one regeneration must serve current data");
  console.log(`PASS ${TABLE}: first=${first.cache} repeat=${second.cache} cache-control="${first.cc}" claim="${claim.cc}" owner=${owner.status} "${owner.cc}"`);
} catch (e) {
  console.error(`FAILED; server log: ${logPath}`);
  throw e;
} finally {
  await stop();
  db.close();
  db.closeAllConnections();
  log.end();
}
