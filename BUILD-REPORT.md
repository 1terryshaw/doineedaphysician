# Wave 1g | physicians

GitHub `1terryshaw/doineedaphysician` | `feat/wave1g-canary-dec21` | Verified master base `caf47dc` | December 21, 2026

## Files changed

- `app/api/owner-central-redirect/route.ts` adds the missing POST bridge. It matches barber `a25a630` byte for byte and uses this site's `getAuthFromCookies` and `verifyOwnerAccess`.
- `app/owner/[slug]/page.tsx` adds the barber form above the existing dashboard. The form contains no owner token.
- `app/pricing/page.tsx` replaces both the shared table and the separate `HealthLeadsPlusCard` with one table. The canonical URL is unchanged.
- `app/pricing/PricingTable.tsx` uses the barber cards with practice-specific wording and the doineedaphysician.com sample request.
- `components/pizzazz/ShareButtons.tsx` hides the email share link only on the pricing route.
- `app/layout.tsx` normalizes punctuation in the Open Graph image description inherited by pricing.
- `lib/vertical.config.ts` normalizes punctuation, including the directory description in the pricing HTML and organization data.
- `BUILD-REPORT.md` records the implementation and checks.

## Verification

- The repo had no test suite or test script. The barber source tests were omitted as specified. Both route checks below ran against the local Next.js server.
- `npm run type-check -- --incremental false` passed.
- Local GET `/pricing` returned 200. The complete HTML, including the layout, contained exactly three cards in order, Free ($0), Sales Team ($49) and Sales Team + Agentic Growth Engine ($199). Each linked to `/claim` with "Claim Your Free Listing". Only the two paid cards showed "7-day free trial included."
- Verified the exact subheading, Canada CA$49 or CA$199 plus HST, US US$49 or US$199 with no HST, free claim before dashboard upgrade and a card up front for the 7-day trial. No other prices, legacy offers, mailto links or long dashes appeared.
- All 12 local POST checks passed with synthetic cookies and a loopback mock. Missing, malformed, mismatched, revoked, expired and unclaimed credentials or failed lookups returned 303 to login. The valid owner received a 303 to billing's `/api/owner-entry` with the expected vertical, slug and encoded token.

## Production site bridge environment

- `BILLING_SERVICE_URL`
- `BILLING_VERTICAL_SLUG`
- `NEXT_PUBLIC_BASE_URL`
- `NEXT_PUBLIC_SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

## Deviations and scope

The table lives beside the pricing page to preserve the shared pricing components, checkout and intake flows. The site uses an apex host. The central adapter uses the specified www registry host. The rendered page retains the emergency call and disclaimer links.

No project database access, live billing calls, pushes, merges or deployments.
