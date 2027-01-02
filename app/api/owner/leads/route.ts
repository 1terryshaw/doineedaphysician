import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getActiveOwnerAuth } from "@/lib/auth";
import { supabaseAdmin, LISTINGS_TABLE } from "@/lib/supabase";
import { healthLpRule, leadFormOn } from "@/lib/health-leads-plus";
import { loadOwnerLeads } from "@/lib/owner-leads";

export const dynamic = "force-dynamic";

export async function GET() {
  const cookieStore = await cookies();
  const auth = await getActiveOwnerAuth(cookieStore);

  if (!auth) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  // Verify token against listing
  const { data: listing, error: listingErr } = await supabaseAdmin
    .from(LISTINGS_TABLE)
    .select("id, slug, owner_auth_token, claimed, owner_email, leads_plus_enabled")
    .eq("slug", auth.slug)
    .eq("owner_auth_token", auth.token)
    .single();

  if (listingErr || !listing) {
    return NextResponse.json({ error: "Not authorized" }, { status: 401 });
  }

  try {
    const rule = await healthLpRule(listing.slug);
    if (!leadFormOn(listing, rule)) return NextResponse.json({ leads: [] });
    const leads = await loadOwnerLeads(supabaseAdmin, listing.slug);
    return NextResponse.json({ leads });
  } catch (e) {
    console.error("Failed to fetch leads:", (e as Error).message);
    return NextResponse.json({ leads: [] });
  }
}
