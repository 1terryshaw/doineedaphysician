import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { verifyCron } from "@/lib/cron-auth";
import { Resend } from "resend";
import verticalConfig from "@/lib/vertical.config";
import { runWeeklyDigest, type DigestEmail, type DigestLeads } from "@/lib/weekly-digest";
import { digestSource, type DigestListing } from "@/lib/weekly-digest-source";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function getResend(): Resend {
  return new Resend(process.env.RESEND_API_KEY);
}
const FROM_ADDRESS = "notifications@smartwebsitemanagement.ca";
// owner-funnel-recovery-p1p4-v1 (2026-09-26): this digest goes ONLY to paid owners, so it rides the
// owner-only transactional domain. replyTo = FROM_ADDRESS preserves reply routing (doineedanetwork.com has no MX).
const OWNER_FROM_ADDRESS = "notifications@doineedanetwork.com";

export async function GET(request: NextRequest) {
  const authError = verifyCron(request);
  if (authError) return authError;

  // Checked before anything is reserved, so a missing key cannot leave rows in an uncertain state.
  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json(
      { success: false, emails_sent: 0, message: "RESEND_API_KEY not configured. No emails were sent." },
      { status: 500 }
    );
  }

  const directoryName = verticalConfig.name;
  const domain = verticalConfig.domain;
  const displayDomain = verticalConfig.displayDomain;

  const renderEmail = (listing: DigestListing, { count, breakdown }: DigestLeads): DigestEmail => {
    const breakdownLines = Object.entries(breakdown)
      .map(([u, n]) => `${u}: ${n}`)
      .join(" | ");

    const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;">
  <div style="background:${verticalConfig.primaryColor};padding:20px 24px;border-radius:8px 8px 0 0;">
    <h1 style="color:#fff;margin:0;font-size:20px;">Weekly Lead Report</h1>
    <p style="color:rgba(255,255,255,0.85);margin:4px 0 0;font-size:13px;">${directoryName} (${displayDomain})</p>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 8px 8px;">
    <p style="font-size:15px;margin:0 0 16px;">Hi <strong>${listing.name}</strong>,</p>
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:16px;text-align:center;margin-bottom:16px;">
      <div style="font-size:36px;font-weight:700;color:#16a34a;">${count}</div>
      <div style="font-size:14px;color:#15803d;">leads received this week</div>
    </div>
    ${breakdownLines ? `<p style="font-size:13px;color:#6b7280;margin:0 0 16px;">${breakdownLines}</p>` : ""}
    <a href="https://${domain}/owner/login" style="display:inline-block;padding:12px 24px;background:${verticalConfig.primaryColor};color:#fff;text-decoration:none;border-radius:6px;font-weight:600;font-size:14px;">View your leads →</a>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0 12px;" />
    <p style="font-size:11px;color:#9ca3af;margin:0;">Sent by ${directoryName}. Manage your listing at https://${domain}/owner/login</p>
  </div>
</div>`;

      return {
        from: `${directoryName} <${OWNER_FROM_ADDRESS}>`,
        replyTo: FROM_ADDRESS,
        to: listing.owner_email!.trim(),
        subject: `${directoryName} - ${count} lead${count === 1 ? "" : "s"} this week`,
        html,
      };
  };

  // Who qualifies and which leads count: lib/weekly-digest-source.ts. Window, duplicate guard and
  // send accounting: lib/weekly-digest.ts and lib/weekly-digest-guard.ts.
  const emails = getResend().emails;
  const { httpStatus, report } = await runWeeklyDigest({
    db: supabaseAdmin,
    source: digestSource,
    renderEmail,
    mailer: {
      send: (email, options) => emails.send(email, options),
      get: (id) => emails.get(id),
      list: (options) => emails.list(options),
    },
  });
  return NextResponse.json(report, { status: httpStatus });
}
