-- DRAFT ROLLBACK. DO NOT RUN WITHOUT TERRY'S APPROVAL.
-- Drops the duplicate guard and its send history for EVERY site, not just this one.
-- While the guarded route is deployed, dropping this table stops all digests (the route fails closed
-- with 503). Redeploying the older, unguarded route afterwards brings back the risk of double sends.
begin;
drop table if exists public.weekly_lead_digest_sends;
notify pgrst, 'reload schema';
commit;
