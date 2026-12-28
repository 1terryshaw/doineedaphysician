// Declared bots and crawlers, recognised by the name they put in their User-Agent.
//
// ANALYTICS ONLY. Used to skip /api/event beacons, in the browser and in the route. It must never
// gate page access: crawlers keep reading and indexing every page exactly as before.
//
// The generic tokens must END a word ("SomeBot/1.0", "Baiduspider", "my-crawler"), so "robotics" or
// "bottle" do not match. Known false positive risks: CUBOT is a phone brand and is excluded below;
// any other device or app whose name ends in "bot" would lose its analytics events, nothing more.
// No lookbehind here: Safari before 16.4 cannot parse it, and this file ships to browsers.
const NAMED =
  /meta-webindexer|facebookexternalhit|googlebot|bingbot|serankingbacklinksbot|ahrefsbot|semrushbot|applebot|bytespider|gptbot|claudebot|shapbot/i;
const GENERIC = /(?:bot|crawler|spider)(?![a-z])/i;
const PHONE_BRAND = /cubot/gi;

/** True for a self-declared bot. A missing User-Agent is a normal client. Never throws. */
export function isDeclaredBot(userAgent: string | null | undefined): boolean {
  if (typeof userAgent !== "string" || !userAgent) return false;
  return NAMED.test(userAgent) || GENERIC.test(userAgent.replace(PHONE_BRAND, ""));
}
