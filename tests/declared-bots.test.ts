// Declared bots get 204 from /api/event with no body parse and no database call; browsers still log.
// No network, no DB. Run: npx tsx --test tests/declared-bots.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://offline.invalid";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "offline-anon";
process.env.SUPABASE_SERVICE_ROLE_KEY = "offline-service";
process.env.SIM107_MEASURE = "on";

let calls: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  calls.push(String(input instanceof Request ? input.url : input));
  return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;
beforeEach(() => { calls = []; });

const BOTS = [
  "meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
  "Mozilla/5.0 (compatible; SERankingBacklinksBot/1.0; +https://seranking.com/backlinks-crawler)",
  "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
  "Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1)",
  "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  "ShapBot/0.1.0", "GOOGLEBOT/2.1", "Querit-SearchBot/1.0", "ElevenlabsCrawler/1.0", "Baiduspider/2.0", "example crawler",
];
const BROWSERS = {
  chrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
};
const EVENT = { surface: "directory", event_type: "started", session_id: "test-session" };

async function post(ua: string | null, body: unknown = EVENT) {
  const { NextRequest } = await import("next/server");
  const { POST } = await import("../app/api/event/route");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ua !== null) headers["user-agent"] = ua;
  const req = new NextRequest("https://example.test/api/event", { method: "POST", headers, body: JSON.stringify(body) });
  return { req, res: await POST(req) };
}

test("declared bots get an empty 204 before the body is read or the database is called", async () => {
  for (const ua of BOTS) {
    for (const body of [EVENT, { surface: "sim107", action: "page_view", placement: "footer" }]) {
      const { req, res } = await post(ua, body);
      assert.equal(res.status, 204, ua);
      assert.equal(await res.text(), "");
      assert.equal(req.bodyUsed, false, ua);
    }
  }
  assert.deepEqual(calls, []);
});

test("browsers and a missing User-Agent still log and get the normal response", async () => {
  for (const ua of [...Object.values(BROWSERS), null]) {
    calls = [];
    const { res } = await post(ua);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls.length, 1, String(ua));
    assert.match(calls[0], /rpc\/log_event/);
  }
  assert.equal((await post(BROWSERS.chrome, { surface: "nope" })).res.status, 400);
});

test("the generic tokens do not match ordinary words or the CUBOT phone brand", async () => {
  const { isDeclaredBot } = await import("../lib/declared-bots");
  for (const ua of ["Mozilla/5.0 (Linux; Android 9; CUBOT_X19) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 11; CUBOT KINGKONG) Chrome/120.0", "RoboticsApp/1.0", "BottleRocket/2.0", "", null, undefined]) {
    assert.equal(isDeclaredBot(ua), false, String(ua));
  }
  assert.equal(isDeclaredBot("Mozilla/5.0 (Linux; Android 9; CUBOT_X19) (compatible; Googlebot/2.1)"), true);
});

test("the browser tracker sends for people, stays silent for crawlers, and never throws", async () => {
  const { emitEvent } = await import("../components/AnalyticsTracker");
  const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true });
  const store = new Map<string, string>();
  set("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  let sent = 0;
  const visit = (userAgent: string | undefined) => {
    sent = 0;
    set("navigator", { userAgent, sendBeacon: () => { sent++; return true; } });
    emitEvent({ surface: "directory", event_type: "started" });
    return sent;
  };
  for (const ua of Object.values(BROWSERS)) assert.equal(visit(ua), 1);
  assert.equal(visit(undefined), 1);
  for (const ua of BOTS) assert.equal(visit(ua), 0, ua);
});

test("the simulator beacon has the same check", () => {
  const src = readFileSync(new URL("../components/sim107/SimulatorMeasure.tsx", import.meta.url), "utf8");
  assert.match(src, /try \{\s+if \(isDeclaredBot\(navigator\.userAgent\)\) return;/);
});
