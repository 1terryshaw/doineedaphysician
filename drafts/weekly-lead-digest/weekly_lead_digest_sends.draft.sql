-- DRAFT MIGRATION. NOT APPLIED. Do not run without Terry's GO.
-- team-a/digest-repair-20270102: duplicate guard for the weekly owner lead digest.
--
-- This file is deliberately outside supabase/migrations and sql/, so no migration tool picks it up.
-- All directory sites share one database, so it is applied ONCE for the whole fleet. Each repo only
-- carries a copy. Running it again is harmless.
--
-- Apply this BEFORE deploying the route. If the route ships first it finds no table, sends nothing
-- and returns 503.
--
-- Key: listing_table + listing_id + week_start. site is left out on purpose. Listing ids are unique within a
-- table, and several sites can share one table (legal_listings, camp_listings). With site in the key, each of
-- those sites could send the same owner the same week's digest.
begin;

create table if not exists public.weekly_lead_digest_sends (
  id               uuid primary key default gen_random_uuid(),
  site             text not null,          -- repo that sent it, for example doineedabookkeeper. Not part of the key
  listing_table    text not null,          -- for example bookkeeper_listings
  listing_id       text not null,          -- text: most sites use uuid ids, ontarioforyou uses bigint
  week_start       date not null check (extract(isodow from week_start) = 1),  -- Monday the reporting week begins on
  recipient_email  text not null,
  status           text not null default 'reserved' check (status in ('reserved', 'sent', 'failed', 'uncertain')),
  resend_id        text,
  idempotency_key  text not null,
  attempts         integer not null default 1 check (attempts >= 1),  -- also the fencing token for takeovers
  last_error       text,
  reserved_at      timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint weekly_lead_digest_sends_once unique (listing_table, listing_id, week_start),
  constraint weekly_lead_digest_sends_sent_has_id check (status <> 'sent' or resend_id is not null)
);

-- "if not exists" would silently keep a table made from an earlier draft with a different key. Refuse instead.
do $$
begin
  if (select pg_get_constraintdef(oid) from pg_constraint
       where conrelid = 'public.weekly_lead_digest_sends'::regclass and conname = 'weekly_lead_digest_sends_once')
     is distinct from 'UNIQUE (listing_table, listing_id, week_start)' then
    raise exception 'weekly_lead_digest_sends exists with a different key. Roll it back, then apply this file again.';
  end if;
end $$;

comment on table public.weekly_lead_digest_sends is
  'One row per weekly owner lead digest. Reserved before sending so a digest can never go out twice.';

-- Holds owner email addresses. New tables are reachable by anon by default here, so close that.
alter table public.weekly_lead_digest_sends enable row level security;
-- service_role is listed too: by default it also gets DELETE and TRUNCATE, and deleting a row would allow a resend.
revoke all on public.weekly_lead_digest_sends from public, anon, authenticated, service_role;
grant select, insert, update on public.weekly_lead_digest_sends to service_role;

-- Make the new table visible to the API at once.
notify pgrst, 'reload schema';

commit;
