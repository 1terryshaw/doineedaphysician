// Only after owner authentication and the health form gate. No message text is stored.
import type { SupabaseClient } from "@supabase/supabase-js";
import { REGISTRY_SLUG } from "@/lib/health-leads-plus";

export async function loadOwnerLeads(db: SupabaseClient, slug: string) {
  const { data, error } = await db.from("health_lp_leads")
    .select("id, name, email, phone, preferred_contact_time, delivered, created_at")
    .eq("vertical_slug", REGISTRY_SLUG)
    .eq("listing_slug", slug)
    .eq("is_test", false)
    .order("created_at", { ascending: false })
    .limit(10);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id,
    visitor_name: row.name,
    visitor_email: row.email ?? "",
    visitor_phone: row.phone,
    message: row.preferred_contact_time ? `Preferred contact time: ${row.preferred_contact_time}` : "Contact request",
    service_needed: null,
    urgency: "flexible",
    delivery_status: row.delivered ? "email_sent" : "unconfirmed",
    created_at: row.created_at,
  }));
}
