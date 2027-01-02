// Health requests are shared across directories. Both slugs must match.
import { REGISTRY_SLUG, healthLpRule, leadFormOn } from "@/lib/health-leads-plus";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LISTINGS_TABLE } from "@/lib/supabase";
import { getEffectiveTier } from "@/lib/tier-capabilities";
import { fetchAll, isDemoListing, type DigestSource } from "@/lib/weekly-digest";

export type DigestListing = {
  id: string;
  slug: string;
  stripe_subscription_id: string | null;
  name: string;
  owner_email: string | null;
  tier: string | null;
  subscription_tier: string | null;
  claimed: boolean | null;
  is_published: boolean | null;
  payment_error_review: boolean | null;
  leads_plus_enabled: boolean | null;
};

const COLUMNS =
  "id, slug, stripe_subscription_id, name, owner_email, tier, subscription_tier, claimed, is_published, payment_error_review, leads_plus_enabled";

// Health purchases set the enable flag without changing tier or placement.
export function healthSource(ruleFor = healthLpRule): DigestSource<DigestListing> {
  return {
    site: "doineedaphysician",
    listingTable: LISTINGS_TABLE,
    async exclusionReason(listing) {
      if (isDemoListing(listing.slug, listing.name)) return "demo_or_test";
      if (listing.payment_error_review === true || listing.tier === "payment_error_review" || getEffectiveTier(listing) === "payment_error_review") {
        return "payment_hold";
      }
      if (listing.is_published === false) return "unpublished";
      if (!listing.leads_plus_enabled) return "canary_off";
      const rule = await ruleFor(listing.slug);
      return leadFormOn(listing, rule) ? null : "health_form_closed";
    },
    loadListings: (db: SupabaseClient) =>
      fetchAll<DigestListing>((from, to) =>
        db.from(LISTINGS_TABLE).select(COLUMNS).eq("claimed", true).not("owner_email", "is", null).order("id").range(from, to),
      ),
    async loadLeads(db, listing, window) {
      const rows = await fetchAll<{ id: string }>((from, to) =>
        db.from("health_lp_leads").select("id").eq("vertical_slug", REGISTRY_SLUG)
          .eq("listing_slug", listing.slug).eq("is_test", false)
          .gte("created_at", window.start).lt("created_at", window.end)
          .order("created_at").order("id").range(from, to),
      );
      return { count: rows.length, breakdown: {} };
    },
  };
}

export const digestSource = healthSource();
