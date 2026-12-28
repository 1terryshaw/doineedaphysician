import { unstable_cache } from "next/cache";
import { listPhotosForListing } from "@/lib/listing-photos";
import { healthLpRule } from "@/lib/health-leads-plus";

// Reads for the public ISR listing page only (app/directory/[slug]/page.tsx). Each one throws on
// a DB error so the regeneration aborts instead of caching a page with missing data. Owner, auth
// and API callers keep the original non-throwing behavior.
//
// The DB reads are deliberately NOT wrapped in unstable_cache. Next 14 returns a stale
// unstable_cache entry while refreshing it in the background, so a page regenerated after its
// window expired would be rebuilt from the OLD row and stay stale for a second window.

/** Attach `listing:<slug>` to the page so revalidateTag() on that tag evicts it. No DB read. */
export function tagListingPage(slug: string): Promise<boolean> {
  return unstable_cache(async () => true, ["listing-page-tag-v1", slug], {
    tags: [`listing:${slug}`],
    revalidate: 3600,
  })();
}

export function readListingPhotos(listingId: string) {
  return listPhotosForListing(listingId, { throwOnError: true });
}

export function readHealthLpRule(slug: string) {
  return healthLpRule(slug, { throwOnError: true });
}
